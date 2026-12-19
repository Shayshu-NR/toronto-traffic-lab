/** Run every preset through the simulator from Node: a quick sanity check. */
import { readFileSync } from 'node:fs';
import { Simulator } from '../src/sim/scenario.ts';
import { PRESETS } from '../src/sim/presets.ts';
import { DEFAULT_ASSUMPTIONS } from '../src/sim/model.ts';
const D = new URL('../public/data/', import.meta.url);
const read = (f: string) => JSON.parse(readFileSync(new URL(f, D), 'utf8'));
const net = read('network.json'), zf = read('zones.json'), prof = read('count_profiles.json').citywide_hour_factor;
const sim = new Simulator(net, zf, prof);
const pct = (a: number, b: number) => `${(((a - b) / b) * 100).toFixed(2)}%`;
for (const p of PRESETS) {
  const iv = p.build(net);
  const r = sim.run({ interventions: iv, demandFactor: 1, hour: 8, assumptions: DEFAULT_ASSUMPTIONS });
  const m = r.metrics, b = r.base;
  console.log(`\n${p.title}  [${iv[0].links.length} links -> ${r.changed.length} changed, ${(r.ms / 1000).toFixed(1)}s, gap ${m.gap.toExponential(1)}]`);
  console.log(`  delay ${b.delay.toFixed(0)} -> ${m.delay.toFixed(0)} veh-h (${pct(m.delay, b.delay)}), VHT ${pct(m.vht, b.vht)}, speed ${b.avgSpeed.toFixed(1)}->${m.avgSpeed.toFixed(1)}`);
  console.log(`  KSI/yr ${b.ksiPerYear.toFixed(1)} -> ${m.ksiPerYear.toFixed(1)}; transit pax-h ${b.transitPaxHours.toFixed(0)} -> ${m.transitPaxHours.toFixed(0)}; toBike ${m.toBike.toFixed(0)} toTransit ${m.toTransit.toFixed(0)}`);
  console.log('  routes', r.routes.slice(0, 4).map(x => `${x.name} ${x.deltaMin.toFixed(1)}m`).join(', '));
}
const r = sim.run({ interventions: [], demandFactor: 1, hour: 8, assumptions: DEFAULT_ASSUMPTIONS });
console.log('\nbaseline bottlenecks:', r.bottlenecks.slice(0, 10).map(b => `${b.name} vc=${b.vc.toFixed(2)} d=${b.delay.toFixed(0)}`).join(' | '));
console.log('base metrics', Object.fromEntries(Object.entries(r.base).map(([k, v]) => [k, +v.toFixed(2)])));
