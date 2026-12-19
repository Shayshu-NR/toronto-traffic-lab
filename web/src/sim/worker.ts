/// <reference lib="webworker" />
/**
 * Runs the simulator off the main thread.
 *   in : {type:'init', base}            base URL of the data folder
 *        {type:'run', id, input}        a ScenarioInput
 *   out: {type:'progress', id, phase, i, gap}
 *        {type:'ready', fit, zones}
 *        {type:'result', id, result}    ScenarioResult (typed arrays transferred)
 *        {type:'error', id, message}
 */
import { Simulator, ScenarioResult } from './scenario';
import type { ScenarioInput } from './model';

let sim: Simulator | null = null;

async function getJSON(url: string) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}

self.onmessage = async (e: MessageEvent) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      const [net, zf, prof, seed] = await Promise.all([
        getJSON(msg.base + 'network.json'), getJSON(msg.base + 'zones.json'),
        getJSON(msg.base + 'count_profiles.json'), getJSON(msg.base + 'baseline_start.json').catch(() => undefined),
      ]);
      sim = new Simulator(net, zf, prof.citywide_hour_factor, seed);
      self.postMessage({ type: 'ready', fit: zf.fit, zones: zf.zones.length });
    } else if (msg.type === 'run') {
      if (!sim) throw new Error('simulator not initialised');
      const input: ScenarioInput = msg.input;
      const res: ScenarioResult = sim.run(input, (phase, i, gap) =>
        self.postMessage({ type: 'progress', id: msg.id, phase, i, gap, of: input.assumptions.iterations }));
      const transfer = [res.linkFlow, res.linkVC, res.linkDelay, res.baseFlow, res.baseVC, res.linkKsi, res.baseKsi].map(a => a.buffer);
      self.postMessage({ type: 'result', id: msg.id, result: res }, transfer);
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: msg.id, message: (err as Error).message });
  }
};
