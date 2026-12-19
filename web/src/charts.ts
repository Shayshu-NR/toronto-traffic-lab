/**
 * Small dependency-free SVG charts: bar (optionally stacked) and line.
 * Each redraws at its container width, shows a hover tooltip, a legend when
 * there are 2+ series, and a collapsible table of the underlying numbers.
 */
export interface Series { name: string; color: string; values: (number | null)[] }
export interface ChartOpts {
  labels: (string | number)[];
  series: Series[];
  kind: 'bar' | 'line';
  stacked?: boolean;
  height?: number;
  yfmt?: (v: number) => string;
  xTick?: (label: string | number, i: number) => string | null;
  cursor?: number | null; // index to mark (line charts)
  table?: boolean;
}

const esc = (s: unknown) => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const nice = (v: number) => {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v))), m = v / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
};
export const fmtInt = (v: number) => Math.round(v).toLocaleString('en-CA');

const charts = new WeakMap<HTMLElement, { opts: ChartOpts; ro: ResizeObserver }>();

export function chart(el: HTMLElement, opts: ChartOpts) {
  const prev = charts.get(el);
  if (prev) { prev.opts = opts; draw(el, opts); return; }
  el.classList.add('chart');
  const ro = new ResizeObserver(() => draw(el, charts.get(el)!.opts));
  charts.set(el, { opts, ro });
  ro.observe(el);
  draw(el, opts);
}

function draw(el: HTMLElement, o: ChartOpts) {
  const W = el.clientWidth || 340, H = o.height ?? 150;
  const L = 40, R = 6, T = 8, B = 20, pw = W - L - R, ph = H - T - B;
  const n = o.labels.length, yfmt = o.yfmt ?? fmtInt;
  const totals = o.labels.map((_, i) => o.stacked
    ? o.series.reduce((s, se) => s + (se.values[i] ?? 0), 0)
    : Math.max(...o.series.map(se => se.values[i] ?? 0)));
  const ymax = nice(Math.max(...totals, 1));
  const y = (v: number) => T + ph - (v / ymax) * ph;
  const bw = pw / n;
  const x = (i: number) => L + bw * i + bw / 2;
  let g = '';
  for (let k = 0; k <= 4; k++) {
    const v = (ymax * k) / 4, yy = y(v);
    g += `<line class="grid" x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}"/><text x="${L - 6}" y="${yy + 4}" text-anchor="end">${esc(yfmt(v))}</text>`;
  }
  const tick = o.xTick ?? ((lab, i) => (n <= 12 || i % Math.ceil(n / 8) === 0 ? String(lab) : null));
  o.labels.forEach((lab, i) => {
    const t = tick(lab, i);
    if (t != null) g += `<text x="${x(i)}" y="${H - 5}" text-anchor="middle">${esc(t)}</text>`;
  });
  let marks = '';
  if (o.kind === 'bar') {
    const w = Math.max(1, Math.min(28, bw - 2));
    o.labels.forEach((_, i) => {
      let base = 0;
      o.series.forEach((se, si) => {
        const v = se.values[i] ?? 0;
        if (!o.stacked && si > 0) base = 0;
        const sw = o.stacked ? w : w / o.series.length;
        const xx = o.stacked ? x(i) - w / 2 : x(i) - w / 2 + sw * si;
        const y0 = y(base), y1 = y(base + v), h = Math.max(0, y0 - y1 - (o.stacked && si > 0 ? 2 : 0));
        if (v > 0) marks += `<rect x="${xx}" y="${y1}" width="${Math.max(1, sw - (o.stacked ? 0 : 1))}" height="${h}" fill="${se.color}" rx="${Math.min(2, sw / 4)}"/>`;
        if (o.stacked) base += v;
      });
    });
  } else {
    o.series.forEach(se => {
      let d = '', pen = false;
      se.values.forEach((v, i) => {
        if (v == null) { pen = false; return; }
        d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`; pen = true;
      });
      marks += `<path d="${d}" fill="none" stroke="${se.color}" stroke-width="2" stroke-linejoin="round"/>`;
    });
    if (o.cursor != null && o.cursor >= 0 && o.cursor < n)
      marks += `<line class="cursor" x1="${x(o.cursor)}" x2="${x(o.cursor)}" y1="${T}" y2="${T + ph}"/>`;
  }
  const legend = o.series.length > 1
    ? `<div class="legend-row">${o.series.map(s => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join('')}</div>` : '';
  const table = o.table === false ? '' : `<details><summary>Table</summary><div style="max-height:180px;overflow:auto"><table class="data">
    <tr><th></th>${o.series.map(s => `<th>${esc(s.name)}</th>`).join('')}</tr>
    ${o.labels.map((lab, i) => `<tr><td>${esc(lab)}</td>${o.series.map(s => `<td>${s.values[i] == null ? '–' : esc(yfmt(s.values[i]!))}</td>`).join('')}</tr>`).join('')}
  </table></div></details>`;
  const wasOpen = el.querySelector('details')?.open;
  el.innerHTML = `${legend}<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${g}${marks}<line class="hov cursor" x1="0" x2="0" y1="${T}" y2="${T + ph}" opacity=".5" visibility="hidden"/><rect x="${L}" y="${T}" width="${pw}" height="${ph}" fill="transparent"/></svg><div class="ctip" hidden></div>${table}`;
  if (wasOpen) el.querySelector('details')!.open = true;
  const svg = el.querySelector('svg')!, tip = el.querySelector('.ctip') as HTMLElement, hov = el.querySelector('.hov')!;
  svg.addEventListener('pointermove', ev => {
    const r = svg.getBoundingClientRect();
    const i = Math.max(0, Math.min(n - 1, Math.floor((ev.clientX - r.left - L) / bw)));
    hov.setAttribute('x1', String(x(i))); hov.setAttribute('x2', String(x(i))); hov.setAttribute('visibility', 'visible');
    tip.hidden = false;
    tip.innerHTML = `<b>${esc(o.labels[i])}</b> ${o.series.map(s => `${o.series.length > 1 ? esc(s.name) + ': ' : ''}${s.values[i] == null ? '–' : esc(yfmt(s.values[i]!))}`).join(' · ')}`;
    tip.style.left = `${Math.min(Math.max(x(i), 80), W - 80)}px`;
    tip.style.top = `${(legend ? 20 : 0) + T}px`;
  });
  svg.addEventListener('pointerleave', () => { tip.hidden = true; hov.setAttribute('visibility', 'hidden'); });
}
