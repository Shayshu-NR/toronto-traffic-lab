/**
 * Scenario evaluation on top of the assignment model: applies interventions,
 * mode shift, and computes the outcome metrics compared with a baseline.
 */
import {
  RawNetwork, ZoneFile, ScenarioInput, LinkState, Graph, Supply, InterventionKind,
  baseState, applyIntervention, designRisk, buildGraph, buildSupply, baseDemand, equilibrium, distKm,
} from './model';

export interface Metrics {
  vht: number;            // vehicle-hours travelled in the hour
  vkt: number;            // vehicle-km travelled
  delay: number;          // vehicle-hours lost to congestion (vs free flow)
  avgSpeed: number;       // km/h
  congestedKm: number;    // directional km with V/C > 0.9
  carTrips: number;       // car trips in the hour
  ksiPerYear: number;     // expected killed + seriously injured collisions per year (network)
  transitVehDelay: number;// transit vehicle-hours on mapped street segments
  transitPaxHours: number;// rider-hours on those segments
  toBike: number;         // car trips/hour switched to cycling vs baseline
  toTransit: number;      // car trips/hour switched to transit vs baseline
  gap: number;            // equilibrium relative gap
}

export interface Bottleneck { link: number; name: string; vc: number; delay: number; flow: number; lon: number; lat: number }
export interface RouteImpact { route: string; name: string; mode: string; deltaMin: number; trips: number }

export interface ScenarioResult {
  metrics: Metrics; base: Metrics;
  linkFlow: Float32Array; linkVC: Float32Array; linkDelay: Float32Array; baseFlow: Float32Array; baseVC: Float32Array;
  linkKsi: Float32Array; baseKsi: Float32Array;
  changed: number[]; bottlenecks: Bottleneck[]; routes: RouteImpact[];
  ms: number;
}

const PERIOD_OF_HOUR = (h: number) => (h >= 7 && h <= 9 ? 'am' : h >= 10 && h <= 15 ? 'mid' : h >= 16 && h <= 18 ? 'pm' : 'eve');

interface Equil { flow: Float64Array; time: Float64Array; gap: number; supply: Supply; states: LinkState[]; T: Float32Array; start?: Float64Array }

export class Simulator {
  readonly g: Graph;
  readonly nz: number;
  private T0: Float32Array;
  private baseStates: LinkState[];
  private baseSupply: Supply;
  private baseCache = new Map<string, Equil>();
  private ksiBase: Float64Array;           // expected KSI/yr per link at AM-peak exposure
  private linkArcs: number[][];
  private linkMid: [number, number][];

  /** `seed`: precomputed equilibrium arc flows at 08:00 (public/data/baseline_start.json) to skip the cold start. */
  constructor(readonly net: RawNetwork, readonly zf: ZoneFile, readonly hourFactor: (number | null)[],
              private seed?: { hour: number; flow: number[] }) {
    this.g = buildGraph(net, zf.zones);
    this.nz = zf.zones.length;
    this.T0 = baseDemand(this.g, zf.zones, zf.beta, zf.scale);
    this.baseStates = net.links.map(baseState);
    this.baseSupply = buildSupply(this.g, net, this.baseStates);
    this.linkArcs = net.links.map(() => []);
    for (let a = 0; a < this.g.nRoadArcs; a++) this.linkArcs[this.g.arcLink[a]].push(a);
    this.linkMid = net.links.map(l => l.g[Math.floor(l.g.length / 2)]);
    this.ksiBase = new Float64Array(net.links.length);
  }

  factorForHour(h: number): number {
    const i = Math.max(0, Math.min(this.hourFactor.length - 1, (h - 6) * 4));
    for (let k = i; k >= 0; k--) if (this.hourFactor[k] != null) return this.hourFactor[k]!;
    return 1;
  }

  /** Equilibrium of the unchanged city at an hour and demand level (cached). */
  baseline(hour: number, demandFactor: number, iterations: number, onProgress?: (i: number, g: number) => void): Equil {
    const key = `${hour}|${demandFactor.toFixed(3)}`;
    const hit = this.baseCache.get(key);
    if (hit) return hit;
    const f = this.factorForHour(hour) * demandFactor;
    const T = this.T0.map(v => v * f);
    // 1) converge a starting point, warm-started from the shipped seed or another cached hour
    const seedOk = this.seed && this.seed.flow.length === this.g.nArcs;
    const exact = seedOk && this.seed!.hour === hour && Math.abs(demandFactor - 1) < 1e-9;
    const warm = exact ? Float64Array.from(this.seed!.flow)
      : [...this.baseCache.values()][0]?.start ?? (seedOk ? Float64Array.from(this.seed!.flow) : undefined);
    const preIters = exact ? 2 : warm ? iterations * 2 : iterations * 3;
    const pre = equilibrium(this.g, this.baseSupply, T, this.nz, preIters, warm, onProgress);
    // 2) the comparison baseline gets exactly the iterations a scenario gets from
    //    that start, so residual convergence drift cancels out of every delta
    const r = equilibrium(this.g, this.baseSupply, T, this.nz, iterations, pre.flow, onProgress);
    const eq: Equil = { ...r, supply: this.baseSupply, states: this.baseStates, T, start: pre.flow };
    this.baseCache.set(key, eq);
    if (this.ksiBase.every(v => v === 0)) this.initSafety(eq.flow);
    return eq;
  }

  /** Expected KSI per link: half observed (2016+), half a safety performance function. */
  private initSafety(flow: Float64Array) {
    const { net } = this;
    const linkFlow = this.perLink(flow, (a, x) => x);
    const obsBy: Record<string, number> = {}, predBy: Record<string, number> = {};
    const spf = (i: number) => (net.links[i].len / 1000) * Math.pow(linkFlow[i] + 1, 0.8) * designRisk(net.links[i], this.baseStates[i]);
    net.links.forEach((l, i) => { obsBy[l.c] = (obsBy[l.c] ?? 0) + l.ksi; predBy[l.c] = (predBy[l.c] ?? 0) + spf(i); });
    net.links.forEach((l, i) => {
      const k = predBy[l.c] > 0 ? obsBy[l.c] / predBy[l.c] : 0;
      this.ksiBase[i] = 0.5 * l.ksi + 0.5 * k * spf(i);
    });
  }

  private perLink(arcVals: Float64Array, f: (a: number, x: number) => number, reduce: 'sum' | 'max' = 'sum'): Float64Array {
    const out = new Float64Array(this.net.links.length);
    this.linkArcs.forEach((arcs, i) => {
      let v = reduce === 'max' ? -Infinity : 0;
      for (const a of arcs) { const x = f(a, arcVals[a]); v = reduce === 'max' ? Math.max(v, x) : v + x; }
      out[i] = arcs.length ? v : 0;
    });
    return out;
  }

  run(input: ScenarioInput, onProgress?: (phase: string, i: number, gap: number) => void): ScenarioResult {
    const t0 = performance.now();
    const { net, g, nz } = this;
    const A = input.assumptions;
    const base = this.baseline(input.hour, input.demandFactor, A.iterations, (i, gap) => onProgress?.('baseline', i, gap));

    // ---- supply changes
    const states = this.baseStates.map(s => ({ ...s }));
    const changed = new Set<number>();
    const effects: { kind: InterventionKind; mids: [number, number][] }[] = [];
    for (const iv of input.interventions) {
      const mids: [number, number][] = [];
      for (const li of iv.links) {
        if (applyIntervention(iv.kind, net.links[li], states[li])) { changed.add(li); mids.push(this.linkMid[li]); }
      }
      if (mids.length) effects.push({ kind: iv.kind, mids });
    }
    const supply = changed.size ? buildSupply(g, net, states) : base.supply;

    // ---- mode shift on demand near the changed corridors
    let T = base.T, toBike = 0, toTransit = 0;
    const shiftKinds: Partial<Record<InterventionKind, ['bike' | 'transit', number, number]>> = {
      // kind: [mode, sign*strength, max trip km]
      add_protected_bike: ['bike', A.bikeShift, 8], add_painted_bike: ['bike', A.bikeShift * 0.4, 8],
      remove_bike: ['bike', -A.bikeShift, 8],
      transit_lane: ['transit', A.transitShift, 20], remove_transit_priority: ['transit', -A.transitShift, 20],
    };
    const relevant = effects.filter(e => shiftKinds[e.kind]);
    if (relevant.length) {
      T = Float32Array.from(base.T);
      const zs = this.zf.zones;
      const infl = relevant.map(e => {
        // sample corridor points (≤150) to keep this cheap
        const step = Math.max(1, Math.floor(e.mids.length / 150));
        const pts = e.mids.filter((_, i) => i % step === 0);
        return zs.map(z => {
          if (z.ext) return 0;
          let d = Infinity;
          for (const p of pts) d = Math.min(d, distKm([z.lon, z.lat], p));
          return Math.max(0, Math.min(1, 2 - d)); // full within 1 km, none past 2 km
        });
      });
      for (let i = 0; i < nz; i++) for (let j = 0; j < nz; j++) {
        const q = base.T[i * nz + j];
        if (!q) continue;
        const d = g.zoneDist[i * nz + j];
        let f = 1, bike = 0, tr = 0;
        relevant.forEach((e, k) => {
          const [mode, s, maxKm] = shiftKinds[e.kind]!;
          const w = Math.max(infl[k][i], infl[k][j]) * Math.max(0, Math.min(1, (maxKm - d) / (maxKm * 0.4)));
          if (!w) return;
          f -= s * w;
          if (mode === 'bike') bike += s * w; else tr += s * w;
        });
        f = Math.max(0.5, Math.min(1.5, f));
        T[i * nz + j] = q * f;
        toBike += q * bike; toTransit += q * tr;
      }
    }

    // ---- equilibrium (warm-started from the baseline)
    const scen: Equil = changed.size || T !== base.T
      ? { ...equilibrium(g, supply, T, nz, A.iterations, base.start, (i, gap) => onProgress?.('scenario', i, gap)), supply, states, T }
      : base;

    // ---- per-link outputs
    const flowOf = (e: Equil) => this.perLink(e.flow, (a, x) => x);
    const vcOf = (e: Equil) => this.perLink(e.flow, (a, x) => x / e.supply.cap[a], 'max');
    const sf = flowOf(scen), bf = flowOf(base);
    const linkDelay = this.perLink(scen.flow, (a, x) => x * (scen.time[a] - scen.supply.t0[a]));
    // expected KSI scales with volume^0.8 relative to the same-hour baseline, times design risk
    const ksiOf = (e: Equil, f: Float64Array) => Float32Array.from(net.links, (l, i) =>
      this.ksiBase[i] * Math.min(3, Math.pow((f[i] + 50) / (bf[i] + 50), 0.8)) *
      designRisk(l, e.states[i]) / designRisk(l, this.baseStates[i]));
    const linkKsi = ksiOf(scen, sf), baseKsi = ksiOf(base, bf);
    const bm = this.metrics(base, input.hour, A, 0, 0, baseKsi);
    const sm = this.metrics(scen, input.hour, A, toBike, toTransit, linkKsi);

    return {
      metrics: sm, base: bm,
      linkFlow: Float32Array.from(sf), linkVC: Float32Array.from(vcOf(scen)), linkDelay: Float32Array.from(linkDelay),
      baseFlow: Float32Array.from(bf), baseVC: Float32Array.from(vcOf(base)),
      linkKsi, baseKsi,
      changed: [...changed], bottlenecks: this.bottlenecks(linkDelay, vcOf(scen), sf),
      routes: this.routeImpacts(base, scen, input.hour),
      ms: performance.now() - t0,
    };
  }

  private metrics(e: Equil, hour: number, A: ScenarioInput['assumptions'], toBike: number, toTransit: number, linkKsi: Float32Array): Metrics {
    const { g } = this;
    let vht = 0, vkt = 0, delay = 0, congested = 0;
    for (let a = 0; a < g.nRoadArcs; a++) {
      const x = e.flow[a];
      vht += x * e.time[a]; vkt += x * g.lenKm[a]; delay += x * (e.time[a] - e.supply.t0[a]);
      if (x / e.supply.cap[a] > 0.9) congested += g.lenKm[a];
    }
    const ksi = linkKsi.reduce((s, v) => s + v, 0);
    const { veh, pax } = this.transitHours(e, hour, A);
    return {
      vht, vkt, delay, avgSpeed: vkt / Math.max(vht, 1e-9), congestedKm: congested,
      carTrips: e.T.reduce((s, v) => s + v, 0), ksiPerYear: ksi,
      transitVehDelay: veh, transitPaxHours: pax, toBike, toTransit, gap: e.gap,
    };
  }

  /** Transit running time on mapped street segments: congested car time unless it has priority. */
  private transitLinkTime(e: Equil, li: number): number {
    const arcs = this.linkArcs[li];
    if (!arcs.length) return 0;
    let t = 0;
    for (const a of arcs) t += e.states[li].priority ? e.supply.t0[a] : e.time[a];
    return t / arcs.length;
  }

  private transitHours(e: Equil, hour: number, A: ScenarioInput['assumptions']) {
    const { net } = this;
    const p = PERIOD_OF_HOUR(hour);
    let veh = 0, pax = 0;
    net.links.forEach((l, i) => {
      if (!l.tr.length) return;
      const t = this.transitLinkTime(e, i);
      for (const r of l.tr) {
        const f = net.transit_freq[r]?.[p] ?? 0;
        const load = net.transit_mode[r] === 'bus' ? A.busLoad : A.streetcarLoad;
        veh += f * t; pax += f * t * load;
      }
    });
    return { veh, pax };
  }

  private routeImpacts(base: Equil, scen: Equil, hour: number): RouteImpact[] {
    if (base === scen) return [];
    const { net } = this;
    const p = PERIOD_OF_HOUR(hour);
    const d = new Map<string, number>();
    net.links.forEach((l, i) => {
      if (!l.tr.length) return;
      const dt = this.transitLinkTime(scen, i) - this.transitLinkTime(base, i);
      if (Math.abs(dt) < 1e-7) return;
      for (const r of l.tr) d.set(r, (d.get(r) ?? 0) + dt);
    });
    return [...d].map(([r, dt]) => ({
      route: r, name: net.transit_name[r] ?? r, mode: net.transit_mode[r] ?? 'bus',
      deltaMin: dt * 60, trips: net.transit_freq[r]?.[p] ?? 0,
    })).filter(x => Math.abs(x.deltaMin) >= 0.05).sort((a, b) => Math.abs(b.deltaMin) - Math.abs(a.deltaMin)).slice(0, 15);
  }

  /** Worst links by vehicle-hours of delay, one per street stretch. */
  private bottlenecks(delay: Float64Array, vc: Float64Array, flow: Float64Array): Bottleneck[] {
    const { net } = this;
    const order = [...delay.keys()].sort((a, b) => delay[b] - delay[a]);
    const out: Bottleneck[] = [];
    for (const i of order) {
      if (out.length >= 25 || delay[i] <= 0) break;
      const m = this.linkMid[i];
      if (out.some(b => b.name === net.links[i].n && distKm([b.lon, b.lat], m) < 1.2)) continue;
      out.push({ link: i, name: net.links[i].n, vc: vc[i], delay: delay[i], flow: flow[i], lon: m[0], lat: m[1] });
    }
    return out;
  }
}
