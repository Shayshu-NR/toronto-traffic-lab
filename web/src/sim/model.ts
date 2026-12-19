/**
 * Toronto Traffic Lab: static traffic-assignment model.
 *
 * A macroscopic model of the city's arterial + expressway network for one
 * hour of the weekday:
 *   1. Demand: a gravity model between ~2 km zones, calibrated so assigned
 *      volumes match the City's intersection counts (scripts/calibrate.ts).
 *   2. Supply: every centreline segment becomes 1-2 directed arcs whose
 *      capacity comes from road class, lanes, streetcars and bike lanes.
 *   3. Route choice: user equilibrium by Frank-Wolfe with BPR delay curves.
 *   4. Outcomes: vehicle-hours, delay, congestion, a KSI (killed/seriously
 *      injured) safety index, transit delay and mode shift.
 *
 * Shared by the browser worker and the Node calibration script: no DOM here.
 */

// ----------------------------------------------------------------- input data
export interface RawLink {
  id: number; n: string; c: string; a: number; b: number; ow: number; len: number;
  ln: number; cap: number; ff: number; bk: '' | 'P' | 'L' | 'S'; sc: number; tp: number;
  tr: string[]; ksi: number; sig: number; g: [number, number][];
}
export interface RawNetwork {
  classes: Record<string, { name: string; lanes: number; cap: number; ff: number }>;
  nodes: [number, number][];
  links: RawLink[];
  counts: [number, number, number, number][]; // node, am peak veh, pm peak veh, year
  transit_freq: Record<string, Record<string, number>>;
  transit_mode: Record<string, string>;
  transit_name: Record<string, string>;
  ksi_years: [number, number];
}
/** A demand zone. `ext` marks a gateway where a road leaves the city (trips from York, Peel, Durham). */
export interface Zone { lon: number; lat: number; w: number; conn: number[]; ext?: 1 }
export interface ZoneFile {
  cell_km: number; beta: number; scale: number; zones: Zone[];
  fit?: { n: number; r2: number; slope: number; rmse_pct: number; mape: number; rounds: number };
}

// ----------------------------------------------------------------- scenario input
export type InterventionKind =
  | 'add_protected_bike' | 'add_painted_bike' | 'remove_bike'
  | 'transit_lane' | 'remove_transit_priority'
  | 'add_lane' | 'remove_lane' | 'close_to_cars' | 'speed_40' | 'speed_30';

export interface Intervention { kind: InterventionKind; links: number[]; label: string }

export interface Assumptions {
  /** share of short car trips near a new protected bike lane that switch to cycling */
  bikeShift: number;
  /** share of car trips near a new transit lane that switch to transit */
  transitShift: number;
  /** average riders on board a bus / streetcar (converts vehicle delay to person delay) */
  busLoad: number; streetcarLoad: number;
  /** Frank-Wolfe iterations */
  iterations: number;
}
export const DEFAULT_ASSUMPTIONS: Assumptions = {
  bikeShift: 0.06, transitShift: 0.03, busLoad: 35, streetcarLoad: 60, iterations: 12,
};

export interface ScenarioInput {
  interventions: Intervention[];
  demandFactor: number; // 1 = calibrated demand
  hour: number;         // 6..19 (hour start, local time)
  assumptions: Assumptions;
}

// ----------------------------------------------------------------- link state
const NON_ARTERIAL = new Set(['X', 'XR']);
const BPR: Record<string, [number, number]> = {
  X: [0.15, 4], XR: [0.3, 4], MA: [0.5, 4], MR: [0.5, 4], mA: [0.5, 4], C: [0.5, 4], CR: [0.5, 4],
};
const SIGNAL_DELAY_H = 12 / 3600; // average free-flow wait at a signal (12 s)
const STREETCAR_CAP = 0.85;       // a streetcar stopping in the curb-side lane blocks it
const KING_CAP = 0.3;             // King St pilot: cars must turn off, no through traffic
const NARROW_CAP = 0.92;          // bike lane that takes parking/width but not a lane

export interface LinkState {
  lanes: number; capMult: number; ff: number; bike: '' | 'P' | 'L' | 'S';
  priority: '' | 'king' | 'lane'; closed: boolean;
}

export function baseState(l: RawLink): LinkState {
  return {
    lanes: l.ln,
    capMult: (l.tp ? KING_CAP : 1) * (l.sc && !l.tp ? STREETCAR_CAP : 1),
    ff: l.ff, bike: l.bk, priority: l.tp ? 'king' : '', closed: false,
  };
}

/** Apply one intervention to one link's state; returns false if it doesn't apply. */
export function applyIntervention(kind: InterventionKind, l: RawLink, s: LinkState): boolean {
  const arterial = !NON_ARTERIAL.has(l.c);
  switch (kind) {
    case 'add_protected_bike':
    case 'add_painted_bike': {
      if (!arterial) return false;
      const target = kind === 'add_protected_bike' ? 'P' : 'L';
      if (s.bike === 'P' || s.bike === target) return false;
      if (s.bike !== 'L') { // painted -> protected keeps the lane already taken
        if (s.lanes >= 2) s.lanes -= 1; else s.capMult *= NARROW_CAP;
      }
      s.bike = target;
      return true;
    }
    case 'remove_bike': {
      if (s.bike !== 'P' && s.bike !== 'L') return false;
      if (l.c === 'MA' && s.lanes === 1) s.lanes += 1; else s.capMult /= NARROW_CAP;
      s.bike = '';
      return true;
    }
    case 'transit_lane': {
      if (!arterial || s.priority) return false;
      if (s.lanes >= 2) { s.lanes -= 1; s.priority = 'lane'; } else { s.capMult *= KING_CAP; s.priority = 'king'; }
      if (l.sc) s.capMult /= STREETCAR_CAP; // streetcar no longer blocks general traffic
      return true;
    }
    case 'remove_transit_priority': {
      if (!s.priority) return false;
      if (s.priority === 'king') s.capMult /= KING_CAP; else s.lanes += 1;
      if (l.sc) s.capMult *= STREETCAR_CAP;
      s.priority = '';
      return true;
    }
    case 'add_lane': s.lanes += 1; return true;
    case 'remove_lane': if (s.lanes <= 1) return false; s.lanes -= 1; return true;
    case 'close_to_cars': s.closed = true; return true;
    case 'speed_40': if (!arterial || s.ff <= 40) return false; s.ff = 40; return true;
    case 'speed_30': if (!arterial || s.ff <= 30) return false; s.ff = 30; return true;
  }
}

/** Relative KSI risk of a link's design (volume handled separately). */
export function designRisk(l: RawLink, s: LinkState): number {
  if (s.closed) return 0.15; // residual: pedestrians, cyclists, local access
  let r = 1;
  if (!NON_ARTERIAL.has(l.c)) {
    r *= 1 + 0.25 * (Math.max(1, s.lanes) - 1);               // road diets: 2->1 lanes ≈ -20%
    r *= s.bike === 'P' ? 0.85 : s.bike === 'L' ? 0.93 : 1;   // separation from cyclists
    // Nilsson power model on mean speed (mean moves about half as much as the limit)
    const v0 = l.ff, v = v0 - 0.5 * (v0 - s.ff);
    r *= Math.pow(v / v0, 3);
  }
  return r;
}

// ----------------------------------------------------------------- graph
export interface Graph {
  nRoadNodes: number; nNodes: number; nRoadArcs: number; nArcs: number;
  from: Int32Array; to: Int32Array; arcLink: Int32Array; // -1 for connectors
  lenKm: Float64Array;
  outStart: Int32Array; outArcs: Int32Array;
  isZone: Uint8Array;
  connCost: Float64Array; // fixed cost of connector arcs (hours)
  zoneNode: Int32Array;
  zoneDist: Float32Array; // zone-to-zone straight-line km
}

const R_EARTH_KM = 6371;
export function distKm(a: [number, number], b: [number, number]): number {
  const toR = Math.PI / 180;
  const x = (b[0] - a[0]) * toR * Math.cos(((a[1] + b[1]) / 2) * toR);
  const y = (b[1] - a[1]) * toR;
  return Math.sqrt(x * x + y * y) * R_EARTH_KM;
}

export function buildGraph(net: RawNetwork, zones: Zone[]): Graph {
  const nRoad = net.nodes.length;
  const from: number[] = [], to: number[] = [], arcLink: number[] = [], lenKm: number[] = [];
  net.links.forEach((l, i) => {
    const km = Math.max(l.len, 5) / 1000;
    if (l.ow >= 0) { from.push(l.a); to.push(l.b); arcLink.push(i); lenKm.push(km); }
    if (l.ow <= 0) { from.push(l.b); to.push(l.a); arcLink.push(i); lenKm.push(km); }
  });
  const nRoadArcs = from.length;
  const connCost: number[] = new Array(nRoadArcs).fill(0);
  const zoneNode = new Int32Array(zones.length);
  zones.forEach((z, zi) => {
    const zn = nRoad + zi;
    zoneNode[zi] = zn;
    for (const n of z.conn) {
      const km = distKm([z.lon, z.lat], net.nodes[n]);
      const cost = 1 / 60 + km / 25; // 1 min + local streets at 25 km/h
      from.push(zn); to.push(n); arcLink.push(-1); lenKm.push(km); connCost.push(cost);
      from.push(n); to.push(zn); arcLink.push(-1); lenKm.push(km); connCost.push(cost);
    }
  });
  const nNodes = nRoad + zones.length, nArcs = from.length;
  const outStart = new Int32Array(nNodes + 1);
  for (const f of from) outStart[f + 1]++;
  for (let i = 0; i < nNodes; i++) outStart[i + 1] += outStart[i];
  const fill = outStart.slice(0, nNodes);
  const outArcs = new Int32Array(nArcs);
  for (let a = 0; a < nArcs; a++) outArcs[fill[from[a]]++] = a;
  const isZone = new Uint8Array(nNodes);
  for (let z = 0; z < zones.length; z++) isZone[nRoad + z] = 1;
  const nz = zones.length;
  const zoneDist = new Float32Array(nz * nz);
  for (let i = 0; i < nz; i++) for (let j = 0; j < nz; j++)
    zoneDist[i * nz + j] = distKm([zones[i].lon, zones[i].lat], [zones[j].lon, zones[j].lat]);
  return {
    nRoadNodes: nRoad, nNodes, nRoadArcs, nArcs,
    from: Int32Array.from(from), to: Int32Array.from(to), arcLink: Int32Array.from(arcLink),
    lenKm: Float64Array.from(lenKm), outStart, outArcs, isZone,
    connCost: Float64Array.from(connCost), zoneNode, zoneDist,
  };
}

/** Per-arc free-flow time (h), capacity (veh/h) and BPR parameters for a set of link states. */
export interface Supply { t0: Float64Array; cap: Float64Array; alpha: Float64Array; beta: Float64Array }

export function buildSupply(g: Graph, net: RawNetwork, states: LinkState[]): Supply {
  const t0 = new Float64Array(g.nArcs), cap = new Float64Array(g.nArcs);
  const alpha = new Float64Array(g.nArcs), beta = new Float64Array(g.nArcs);
  for (let a = 0; a < g.nArcs; a++) {
    const li = g.arcLink[a];
    if (li < 0) { t0[a] = g.connCost[a]; cap[a] = Infinity; continue; }
    const l = net.links[li], s = states[li];
    const sigAtEnd = g.to[a] === l.b ? (l.sig >> 1) & 1 : l.sig & 1;
    t0[a] = g.lenKm[a] / s.ff + sigAtEnd * SIGNAL_DELAY_H + (s.closed ? 10 : 0);
    cap[a] = s.closed ? 1 : Math.max(50, s.lanes * l.cap * s.capMult);
    [alpha[a], beta[a]] = BPR[l.c] ?? [0.5, 4];
  }
  return { t0, cap, alpha, beta };
}

function arcTime(s: Supply, a: number, x: number): number {
  const c = s.cap[a];
  if (c === Infinity) return s.t0[a];
  const r = x / c;
  return s.t0[a] * (1 + s.alpha[a] * r * r * r * r);
}

// ----------------------------------------------------------------- demand
export function baseDemand(g: Graph, zones: Zone[], beta: number, scale: number): Float32Array {
  const nz = zones.length, T = new Float32Array(nz * nz);
  for (let i = 0; i < nz; i++) for (let j = 0; j < nz; j++) {
    if (i === j) continue;
    if (zones[i].ext && zones[j].ext) continue; // through trips bypass on the 407/401 outside the model
    // trips crossing the city limit are long: they decay at half the rate
    const b = zones[i].ext || zones[j].ext ? beta * 0.5 : beta;
    T[i * nz + j] = scale * zones[i].w * zones[j].w * Math.exp(-b * g.zoneDist[i * nz + j]);
  }
  return T;
}

// ----------------------------------------------------------------- assignment
class MinHeap {
  keys: Float64Array; vals: Int32Array; size = 0;
  constructor(cap: number) { this.keys = new Float64Array(cap); this.vals = new Int32Array(cap); }
  push(k: number, v: number) {
    if (this.size === this.keys.length) this.grow();
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= k) break;
      this.keys[i] = this.keys[p]; this.vals[i] = this.vals[p]; i = p;
    }
    this.keys[i] = k; this.vals[i] = v;
  }
  pop(): number {
    const top = this.vals[0];
    const k = this.keys[--this.size], v = this.vals[this.size];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= this.size) break;
      if (c + 1 < this.size && this.keys[c + 1] < this.keys[c]) c++;
      if (this.keys[c] >= k) break;
      this.keys[i] = this.keys[c]; this.vals[i] = this.vals[c]; i = c;
    }
    this.keys[i] = k; this.vals[i] = v;
    return top;
  }
  private grow() {
    const k = new Float64Array(this.keys.length * 2); k.set(this.keys); this.keys = k;
    const v = new Int32Array(this.vals.length * 2); v.set(this.vals); this.vals = v;
  }
}

/** All-or-nothing assignment of T on arc costs `cost`; returns arc flows. */
export function allOrNothing(g: Graph, T: Float32Array, nz: number, cost: Float64Array, out?: Float64Array): Float64Array {
  const flow = out ?? new Float64Array(g.nArcs);
  flow.fill(0);
  const dist = new Float64Array(g.nNodes), pred = new Int32Array(g.nNodes);
  const order = new Int32Array(g.nNodes), acc = new Float64Array(g.nNodes);
  const heap = new MinHeap(g.nArcs);
  for (let o = 0; o < nz; o++) {
    let any = false;
    for (let d = 0; d < nz; d++) if (T[o * nz + d] > 0) { any = true; break; }
    if (!any) continue;
    dist.fill(Infinity); pred.fill(-1);
    const src = g.zoneNode[o];
    dist[src] = 0; heap.size = 0; heap.push(0, src);
    let nOrder = 0;
    while (heap.size) {
      const k = heap.keys[0], u = heap.pop();
      if (k > dist[u]) continue;
      order[nOrder++] = u;
      if (g.isZone[u] && u !== src) continue; // never route through another zone
      for (let p = g.outStart[u]; p < g.outStart[u + 1]; p++) {
        const a = g.outArcs[p], v = g.to[a], nd = k + cost[a];
        if (nd < dist[v]) { dist[v] = nd; pred[v] = a; heap.push(nd, v); }
      }
    }
    acc.fill(0);
    for (let d = 0; d < nz; d++) acc[g.zoneNode[d]] = d === o ? 0 : T[o * nz + d];
    for (let i = nOrder - 1; i > 0; i--) {
      const v = order[i], q = acc[v];
      if (q <= 0) continue;
      const a = pred[v];
      flow[a] += q; acc[g.from[a]] += q;
    }
  }
  return flow;
}

export interface AssignResult { flow: Float64Array; time: Float64Array; gap: number; iterations: number }

export function equilibrium(
  g: Graph, s: Supply, T: Float32Array, nz: number, iterations: number,
  warm?: Float64Array, onProgress?: (i: number, gap: number) => void,
): AssignResult {
  const cost = new Float64Array(g.nArcs);
  const update = (x: Float64Array) => { for (let a = 0; a < g.nArcs; a++) cost[a] = arcTime(s, a, x[a]); };
  let x: Float64Array;
  if (warm) x = Float64Array.from(warm);
  else { cost.set(s.t0); x = allOrNothing(g, T, nz, cost); }
  // Conjugate Frank-Wolfe (Mitradjieva & Lindberg 2013): the search direction
  // mixes the new all-or-nothing solution with the previous direction so that
  // successive directions are conjugate w.r.t. the (diagonal) Hessian.
  const y = new Float64Array(g.nArcs), sdir = new Float64Array(g.nArcs);
  let haveDir = false;
  let gap = 1, it = 0;
  for (it = 0; it < iterations; it++) {
    update(x);
    allOrNothing(g, T, nz, cost, y);
    let tx = 0, ty = 0;
    for (let a = 0; a < g.nArcs; a++) { tx += x[a] * cost[a]; ty += y[a] * cost[a]; }
    gap = tx > 0 ? (tx - ty) / tx : 0;
    onProgress?.(it + 1, gap);
    if (gap < 1e-4) break;
    let alpha = 0;
    if (haveDir) {
      let N = 0, D = 0;
      for (let a = 0; a < g.nArcs; a++) {
        const c = s.cap[a];
        if (c === Infinity) continue;
        const r = x[a] / c, h = (s.t0[a] * s.alpha[a] * s.beta[a] * r * r * r) / c; // dt/dx for beta = 4
        const sx = sdir[a] - x[a];
        N += sx * h * (y[a] - x[a]);
        D += sx * h * (y[a] - sdir[a]);
      }
      if (D !== 0) { alpha = N / D; alpha = alpha > 0.99 ? 0.99 : alpha < 0 ? 0 : alpha; }
    }
    for (let a = 0; a < g.nArcs; a++) sdir[a] = alpha * sdir[a] + (1 - alpha) * y[a];
    haveDir = true;
    // bisection line search on the Beckmann objective's derivative along sdir - x
    let lo = 0, hi = 1;
    for (let k = 0; k < 18; k++) {
      const m = (lo + hi) / 2;
      let der = 0;
      for (let a = 0; a < g.nArcs; a++) {
        const d = sdir[a] - x[a];
        if (d !== 0) der += d * arcTime(s, a, x[a] + m * d);
      }
      if (der > 0) hi = m; else lo = m;
    }
    const lam = (lo + hi) / 2;
    for (let a = 0; a < g.nArcs; a++) x[a] += lam * (sdir[a] - x[a]);
  }
  update(x);
  return { flow: x, time: Float64Array.from(cost), gap, iterations: it };
}

/** Vehicles entering each road node (used to compare against intersection counts). */
export function nodeInflow(g: Graph, flow: Float64Array, net: RawNetwork): Float64Array {
  // expressway mainlines are grade separated: they never pass through the counted intersection
  const inflow = new Float64Array(g.nRoadNodes);
  for (let a = 0; a < g.nArcs; a++) {
    if (g.to[a] >= g.nRoadNodes) continue;
    const li = g.arcLink[a];
    if (li >= 0 && net.links[li].c === 'X') continue;
    inflow[g.to[a]] += flow[a];
  }
  return inflow;
}
