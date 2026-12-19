/**
 * Build demand zones and calibrate the gravity model against the City's
 * AM-peak intersection counts (2015+). Writes public/data/zones.json.
 *
 *   npm run calibrate
 *
 * Calibration loop (a simple OD-matrix estimation):
 *   - assign demand to equilibrium,
 *   - fit one global scale factor by least squares (observed vs modelled
 *     vehicles entering each counted intersection),
 *   - nudge each zone's weight toward the ratio observed/modelled of the
 *     counts inside it,
 *   - repeat.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  RawNetwork, Zone, ZoneFile, buildGraph, buildSupply, baseState, baseDemand, equilibrium, nodeInflow,
} from '../src/sim/model.ts';

const DATA = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'data');
const net: RawNetwork = JSON.parse(readFileSync(join(DATA, 'network.json'), 'utf8'));

const CELL_KM = 1.5;
const BETA = 0.13;        // gravity decay per km
const ROUNDS = 10;
const ITER = 10;

// ---------------------------------------------------------------- zones
const lat0 = 43.7, kx = 111.32 * Math.cos((lat0 * Math.PI) / 180), ky = 111.32;
const minLon = Math.min(...net.nodes.map(n => n[0])), minLat = Math.min(...net.nodes.map(n => n[1]));
const cellOf = (p: [number, number]) =>
  `${Math.floor(((p[0] - minLon) * kx) / CELL_KM)},${Math.floor(((p[1] - minLat) * ky) / CELL_KM)}`;

// nodes touching an arterial/collector (zone connectors avoid expressway nodes)
const localNode = new Uint8Array(net.nodes.length);
const nodeDeg = new Uint16Array(net.nodes.length);
for (const l of net.links) {
  nodeDeg[l.a]++; nodeDeg[l.b]++;
  if (l.c !== 'X' && l.c !== 'XR') { localNode[l.a] = 1; localNode[l.b] = 1; }
}
const cells = new Map<string, number[]>();
net.nodes.forEach((p, i) => {
  if (!localNode[i]) return;
  const k = cellOf(p);
  (cells.get(k) ?? cells.set(k, []).get(k)!).push(i);
});

const zones: Zone[] = [];
for (const [k, nodes] of cells) {
  if (nodes.length < 4) continue;
  const [cx, cy] = k.split(',').map(Number);
  const lon = minLon + ((cx + 0.5) * CELL_KM) / kx, lat = minLat + ((cy + 0.5) * CELL_KM) / ky;
  // one connector per quadrant: the best-connected node nearest the quadrant centre
  const conn = new Set<number>();
  const Q = [1 / 6, 1 / 2, 5 / 6];
  for (const [qx, qy] of Q.flatMap(a => Q.map(b => [a, b]))) {
    const tl = minLon + ((cx + qx) * CELL_KM) / kx, tt = minLat + ((cy + qy) * CELL_KM) / ky;
    let best = -1, bd = Infinity;
    for (const n of nodes) {
      if (nodeDeg[n] < 3) continue;
      const p = net.nodes[n], d = ((p[0] - tl) * kx) ** 2 + ((p[1] - tt) * ky) ** 2;
      if (d < bd) { bd = d; best = n; }
    }
    if (best >= 0 && bd < (CELL_KM * 0.35) ** 2) conn.add(best);
  }
  if (!conn.size) continue;
  // centroid at the mean of its nodes; weight starts as street-grid density
  const mlon = nodes.reduce((s, n) => s + net.nodes[n][0], 0) / nodes.length;
  const mlat = nodes.reduce((s, n) => s + net.nodes[n][1], 0) / nodes.length;
  zones.push({ lon: +mlon.toFixed(5), lat: +mlat.toFixed(5), w: nodes.length, conn: [...conn] });
  void lon; void lat;
}

// ---------------------------------------------------------------- external gateways
// Dead-end arterial/expressway nodes close to the city's outer edge are where
// roads cross into York, Peel and Durham regions.
{
  const pts = net.nodes.map(p => [(p[0] - minLon) * kx, (p[1] - minLat) * ky] as [number, number]);
  // convex hull (monotone chain)
  const idx = pts.map((_, i) => i).sort((a, b) => pts[a][0] - pts[b][0] || pts[a][1] - pts[b][1]);
  const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: number[] = [], upper: number[] = [];
  for (const i of idx) { while (lower.length >= 2 && cross(pts[lower[lower.length - 2]], pts[lower[lower.length - 1]], pts[i]) <= 0) lower.pop(); lower.push(i); }
  for (const i of idx.reverse()) { while (upper.length >= 2 && cross(pts[upper[upper.length - 2]], pts[upper[upper.length - 1]], pts[i]) <= 0) upper.pop(); upper.push(i); }
  const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)].map(i => pts[i]);
  const distHull = (p: [number, number]) => {
    let best = Infinity;
    for (let i = 0; i < hull.length; i++) {
      const a = hull[i], b = hull[(i + 1) % hull.length];
      const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
      const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)) : 0;
      best = Math.min(best, Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]));
    }
    return best;
  };
  const deg = new Uint16Array(net.nodes.length), top = new Array<string>(net.nodes.length).fill('');
  const rank: Record<string, number> = { X: 4, XR: 1, MA: 3, mA: 2 };
  for (const l of net.links) for (const n of [l.a, l.b]) {
    deg[n]++;
    if ((rank[l.c] ?? 0) > (rank[top[n]] ?? 0)) top[n] = l.c;
  }
  // candidates: expressway / major-arterial nodes within 700 m of the outer edge
  const cand = net.nodes.map((_, i) => i).filter(i =>
    (top[i] === 'X' || top[i] === 'MA') && distHull(pts[i]) < 0.7 &&
    // the waterfront edge east of Etobicoke Creek is Lake Ontario, not a neighbouring region
    !(net.nodes[i][1] < 43.71 && net.nodes[i][0] > -79.5));
  cand.sort((a, b) => rank[top[b]] - rank[top[a]] || distHull(pts[a]) - distHull(pts[b]));
  const chosen: number[] = [];
  for (const i of cand) {
    if (chosen.some(j => Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]) < 1.5)) continue;
    chosen.push(i);
  }
  for (const i of chosen) {
    const p = net.nodes[i];
    zones.push({ lon: p[0], lat: p[1], w: top[i] === 'X' ? 8 : 2, conn: [i], ext: 1 });
  }
  const nExt = chosen.length;
  console.log(`${nExt} external gateways`);
}
const nz = zones.length;
console.log(`${nz} zones of ${CELL_KM} km`);

// ---------------------------------------------------------------- calibration
const g = buildGraph(net, zones);
const supply = buildSupply(g, net, net.links.map(baseState));
// compare only at arterial intersections that aren't zone connectors
const arterialNode = new Uint8Array(net.nodes.length);
for (const l of net.links) if (['MA', 'mA', 'X', 'XR', 'MR'].includes(l.c)) { arterialNode[l.a] = 1; arterialNode[l.b] = 1; }
const connNode = new Set(zones.flatMap(z => z.conn));
const counts = net.counts.filter(c => c[1] > 0 && arterialNode[c[0]] && !connNode.has(c[0]));
const zoneOfNode = new Int32Array(net.nodes.length).fill(-1);
{
  const zByCell = new Map<string, number>();
  zones.forEach((z, i) => zByCell.set(cellOf([z.lon, z.lat]), i));
  net.nodes.forEach((p, i) => { zoneOfNode[i] = zByCell.get(cellOf(p)) ?? -1; });
  // counts near a gateway also inform that gateway's weight
  zones.forEach((z, zi) => {
    if (!z.ext) return;
    net.nodes.forEach((p, i) => {
      if (((p[0] - z.lon) * kx) ** 2 + ((p[1] - z.lat) * ky) ** 2 < 1.5 ** 2) zoneOfNode[i] = zi;
    });
  });
}
// normalise weights so total demand is easy to reason about
const nInt = zones.filter(z => !z.ext).length;
const wsum = zones.filter(z => !z.ext).reduce((s, z) => s + z.w, 0);
for (const z of zones) if (!z.ext) z.w = (z.w / wsum) * nInt;

// A gateway can't send more traffic than the roads crossing the city limit carry.
const gatewayCap = zones.map(z => {
  if (!z.ext) return Infinity;
  let cap = 0;
  for (const l of net.links) if (l.a === z.conn[0] || l.b === z.conn[0]) cap += l.ln * l.cap;
  return 0.5 * cap; // links meeting at the node carry both directions
});
function capGateways(sc: number) {
  for (let pass = 0; pass < 3; pass++) {
    const T = baseDemand(g, zones, BETA, sc);
    zones.forEach((z, i) => {
      if (!z.ext) return;
      let row = 0;
      for (let j = 0; j < nz; j++) row += T[i * nz + j];
      if (row > gatewayCap[i]) z.w *= gatewayCap[i] / row;
    });
  }
}

let scale = 1;
{ // initial scale: aim for ~350k car trips in the AM peak hour
  const T = baseDemand(g, zones, BETA, 1);
  scale = 350_000 / T.reduce((s, v) => s + v, 0);
  capGateways(scale);
}

let fit = { n: 0, r2: 0, slope: 0, rmse_pct: 0, mape: 0, rounds: ROUNDS };
let warm: Float64Array | undefined;
for (let round = 1; round <= ROUNDS; round++) {
  const t = performance.now();
  const T = baseDemand(g, zones, BETA, scale);
  const res = equilibrium(g, supply, T, nz, round === ROUNDS ? 30 : ITER, warm);
  warm = res.flow;
  const inflow = nodeInflow(g, res.flow, net);
  const obs = counts.map(c => c[1]), mod = counts.map(c => inflow[c[0]]);
  // least-squares scale (through origin)
  const sxy = obs.reduce((s, o, i) => s + o * mod[i], 0), sxx = mod.reduce((s, m) => s + m * m, 0);
  const k = sxy / sxx;
  // fit statistics before re-scaling
  const mo = obs.reduce((s, v) => s + v, 0) / obs.length;
  const ssr = obs.reduce((s, o, i) => s + (o - mod[i]) ** 2, 0), sst = obs.reduce((s, o) => s + (o - mo) ** 2, 0);
  const pairs = obs.map((o, i) => [o, mod[i]]).filter(([o]) => o > 300);
  const mm = mod.reduce((s, v) => s + v, 0) / mod.length;
  const cov = obs.reduce((s, o, i) => s + (o - mo) * (mod[i] - mm), 0);
  const r = cov / Math.sqrt(sst * mod.reduce((s, m) => s + (m - mm) ** 2, 0));
  fit = {
    n: obs.length, r2: r * r, slope: 1 / k, rounds: round,
    rmse_pct: Math.sqrt(ssr / obs.length) / mo,
    mape: pairs.reduce((s, [o, m]) => s + Math.abs(m - o) / o, 0) / pairs.length,
  };
  console.log(`round ${round}: r²=${fit.r2.toFixed(3)} R²(1:1)=${(1 - ssr / sst).toFixed(2)} slope=${fit.slope.toFixed(2)} %RMSE=${(fit.rmse_pct * 100).toFixed(0)}% ` +
    `MAPE=${(fit.mape * 100).toFixed(0)}% gap=${res.gap.toExponential(1)} trips=${Math.round(T.reduce((s, v) => s + v, 0))} ` +
    `(${((performance.now() - t) / 1000).toFixed(1)}s)`);
  if (round === ROUNDS) break;
  scale *= k;
  // zone weight nudges (damped, bounded)
  const o = new Float64Array(nz), m = new Float64Array(nz);
  counts.forEach((c, i) => { const z = zoneOfNode[c[0]]; if (z >= 0) { o[z] += obs[i]; m[z] += mod[i] * k; } });
  zones.forEach((z, i) => {
    if (m[i] > 0 && o[i] > 0) z.w *= Math.pow(Math.min(2, Math.max(0.5, o[i] / m[i])), 0.7);
  });
  const ws = zones.filter(z => !z.ext).reduce((s, z) => s + z.w, 0);
  for (const z of zones) if (!z.ext) z.w = (z.w / ws) * nInt;
  capGateways(scale * k);
  warm = undefined; // demand changed shape: restart from free flow
}

const out: ZoneFile = {
  cell_km: CELL_KM, beta: BETA, scale: +scale.toPrecision(6),
  zones: zones.map(z => ({ ...z, w: +z.w.toFixed(4) })),
  fit: Object.fromEntries(Object.entries(fit).map(([k, v]) => [k, +(+v).toFixed(3)])) as ZoneFile['fit'],
};
writeFileSync(join(DATA, 'zones.json'), JSON.stringify(out));
console.log('wrote zones.json', out.fit);

// Seed the browser simulator with a converged 08:00 equilibrium so it starts instantly.
{
  const { Simulator } = await import('../src/sim/scenario.ts');
  const { DEFAULT_ASSUMPTIONS } = await import('../src/sim/model.ts');
  const prof = JSON.parse(readFileSync(join(DATA, 'count_profiles.json'), 'utf8')).citywide_hour_factor;
  const sim = new Simulator(net, out, prof);
  const eq = sim.baseline(8, 1, DEFAULT_ASSUMPTIONS.iterations * 2);
  writeFileSync(join(DATA, 'baseline_start.json'), JSON.stringify({ hour: 8, flow: Array.from(eq.start!, v => Math.round(v * 10) / 10) }));
  console.log('wrote baseline_start.json, gap', eq.gap.toExponential(2));
}
