import './style.css';
import { Deck, MapView, FlyToInterpolator, type PickingInfo } from '@deck.gl/core';
import { PathLayer, ScatterplotLayer, LineLayer } from '@deck.gl/layers';
import { TripsLayer } from '@deck.gl/geo-layers';
import { HeatmapLayer } from '@deck.gl/aggregation-layers';
import { chart, fmtInt } from './charts';
import { PRESETS } from './sim/presets';
import { DEFAULT_ASSUMPTIONS, type Intervention, type InterventionKind, type RawNetwork, type ScenarioInput } from './sim/model';
import type { ScenarioResult } from './sim/scenario';

// ======================================================================= data
const DATA = new URL('data/', document.baseURI).href;
const FILES = ['basemap', 'network', 'transit_routes', 'transit_trips', 'transit_speeds', 'cycling', 'ksi', 'ksi_hotspots',
  'counts', 'count_profiles'] as const;
type Key = typeof FILES[number];
const APPROX_BYTES = 17_500_000;
const D = {} as Record<Key, any>;
let net: RawNetwork;

const $ = <T extends HTMLElement = HTMLElement>(s: string) => document.querySelector(s) as T;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const hex = (h: string, a = 255): [number, number, number, number] =>
  [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), a];
const hhmm = (s: number) => { const m = Math.floor(s / 60) % 1440; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
const pct = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)}%`;

async function load() {
  let got = 0;
  const bar = $('#load-bar'), msg = $('#load-msg');
  const one = async (k: Key) => {
    const r = await fetch(`${DATA}${k}.json`);
    if (!r.ok || !r.body) throw new Error(`${k}.json: ${r.status}`);
    const reader = r.body.getReader(), parts: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length;
      bar.style.width = `${Math.min(98, (got / APPROX_BYTES) * 100)}%`;
      msg.textContent = `Loading open data… ${(got / 1e6).toFixed(1)} MB`;
    }
    D[k] = JSON.parse(await new Blob(parts as BlobPart[]).text());
  };
  await Promise.all(FILES.map(one));
  net = D.network;
}

// ======================================================================= colours
const C = {
  street: hex('#2a2a2a'), trail: hex('#24302a'), water: hex('#1d3a4c'), shore: hex('#3f6b80'), rail: hex('#3a3a3a'),
  road: hex('#4a4a4a'), expressway: hex('#5e5e5e'),
  protected: hex('#00a888'), painted: hex('#338ced'), shared: hex('#6f6f6f'),
  fatal: hex('#eb6263'), serious: hex('#d28e05'),
  cyan: hex('#338ced'), white: hex('#ffffff'), red: hex('#e4002b'),
};
// sequential (one hue, dim -> bright on the dark map): congestion and slowness
const SEQ = ['#3a2c25', '#6e3417', '#a6461b', '#e76624', '#f79a5f', '#ffd2ad'].map(h => hex(h));
const seq = (t: number) => SEQ[Math.max(0, Math.min(SEQ.length - 1, Math.floor(t * SEQ.length)))];
const vcColor = (vc: number) => seq(vc < 0.5 ? 0 : vc < 0.7 ? 0.2 : vc < 0.85 ? 0.35 : vc < 1 ? 0.55 : vc < 1.2 ? 0.75 : 0.95);
// diverging: blue = less, grey = no change, red = more
const DIV_NEG = ['#1757ac', '#338ced', '#84b9f3'], DIV_POS = ['#f2a3a3', '#eb6263', '#b3262a'];
const divColor = (d: number, scale: number): [number, number, number, number] => {
  const t = d / scale;
  if (Math.abs(t) < 0.08) return hex('#3a3a3a');
  const arm = t < 0 ? DIV_NEG : DIV_POS, a = Math.min(1, Math.abs(t));
  return hex(t < 0 ? arm[a > 0.66 ? 0 : a > 0.33 ? 1 : 2] : arm[a > 0.66 ? 2 : a > 0.33 ? 1 : 0]);
};

// ======================================================================= state
type Tab = 'network' | 'day' | 'choke' | 'safety' | 'simulate';
const S = {
  tab: 'network' as Tab,
  time: 8 * 3600, playing: false, speed: 300,
  layers: { subway: true, streetcar: true, bus: false, vehicles: true, protected: true, painted: true, shared: false, roads: true },
  bikeYear: 2026,
  dayMode: 'veh' as 'veh' | 'bike' | 'ped',
  choke: 'roads' as 'roads' | 'transit' | 'intersections',
  chokePeriod: 0, chokeMode: 's' as 's' | 'b',
  ksiFrom: 2016, ksiTo: 2026, ksiUser: 'all' as 'all' | 'pedestrian' | 'cyclist' | 'motorcyclist', ksiFatal: false, heat: false,
  focus: null as null | { lon: number; lat: number },
  // simulate
  ready: false, fit: null as any,
  baseline: null as ScenarioResult | null,
  result: null as ScenarioResult | null, resultId: 0,
  running: false, progress: 0,
  sel: [] as number[], selSeed: -1, selRadius: 2,
  action: 'add_protected_bike' as InterventionKind,
  ivs: [] as Intervention[], preset: '' as string,
  hour: 8, demand: 1,
  A: { ...DEFAULT_ASSUMPTIONS },
  view: 'vc' as 'vc' | 'diff' | 'ksi',
};

// ======================================================================= derived data
let trips: { path: [number, number][]; ts: number[]; color: [number, number, number, number]; mode: string }[] = [];
let linkMid: [number, number][] = [];

function derive() {
  const T = D.transit_trips;
  trips = T.trips.map(([r, st, ts]: [number, number[], number[]]) => {
    const route = T.routes[r];
    return { path: st.map(i => T.stops[i]), ts, color: hex(route.color), mode: route.mode };
  });
  linkMid = net.links.map(l => l.g[Math.floor(l.g.length / 2)]);
}

// ======================================================================= map
let deck: Deck<any>;
let viewState = { longitude: -79.39, latitude: 43.705, zoom: 10.4, pitch: 0, bearing: 0 };

function initMap() {
  const z = window.innerWidth < 760 ? 9.6 : 10.4;
  viewState.zoom = z;
  deck = new Deck({
    parent: $('#map'),
    views: new MapView({ repeat: false }),
    initialViewState: viewState,
    controller: { doubleClickZoom: true },
    pickingRadius: 8,
    onViewStateChange: ({ viewState: v }) => { viewState = v as any; return v; },
    getCursor: ({ isHovering }) => (isHovering ? 'pointer' : 'grab'),
    onHover: showTip,
    onClick: onMapClick,
    layers: [],
  });
}

function flyTo(lon: number, lat: number, zoom = 14) {
  S.focus = { lon, lat };
  deck.setProps({
    initialViewState: { ...viewState, longitude: lon, latitude: lat, zoom, transitionDuration: 900, transitionInterpolator: new FlyToInterpolator() },
  });
  render();
}

function basemapLayers() {
  const B = D.basemap;
  return [
    new PathLayer({ id: 'bm-street', data: B.street, getPath: d => d, getColor: C.street, widthMinPixels: 0.6, widthUnits: 'pixels', getWidth: 0.8 }),
    new PathLayer({ id: 'bm-trail', data: B.trail, getPath: d => d, getColor: C.trail, widthUnits: 'pixels', getWidth: 0.8 }),
    new PathLayer({ id: 'bm-water', data: B.water, getPath: d => d, getColor: C.water, widthUnits: 'pixels', getWidth: 1.5 }),
    new PathLayer({ id: 'bm-shore', data: B.shore, getPath: d => d, getColor: C.shore, widthUnits: 'pixels', getWidth: 1.6 }),
    new PathLayer({ id: 'bm-rail', data: B.rail, getPath: d => d, getColor: C.rail, widthUnits: 'pixels', getWidth: 1 }),
  ];
}

function roadLayer(dim = false) {
  return new PathLayer({
    id: 'roads', data: net.links, getPath: (l: any) => l.g, widthUnits: 'pixels',
    getColor: (l: any) => (l.c === 'X' || l.c === 'XR' ? C.expressway : dim ? C.street : C.road),
    getWidth: (l: any) => (l.c === 'X' ? 2.4 : l.c === 'MA' ? 1.6 : 1),
  });
}

function transitRouteLayer(modes: string[], opacity = 255) {
  const f = D.transit_routes.features.filter((x: any) => modes.includes(x.properties.mode) && !x.properties.night);
  return new PathLayer({
    id: `routes-${modes.join('')}`, data: f, pickable: true, widthUnits: 'pixels', jointRounded: true, capRounded: true,
    getPath: (x: any) => x.geometry.coordinates,
    getColor: (x: any) => x.properties.mode === 'bus' ? hex('#8a8a8a', 140) : hex(x.properties.color, opacity),
    getWidth: (x: any) => ({ subway: 5, lrt: 4, streetcar: 2.5, bus: 1 } as any)[x.properties.mode],
  });
}

function vehicleLayer() {
  const show = trips.filter(t => (t.mode === 'subway' || t.mode === 'lrt') ? S.layers.subway : S.layers.streetcar);
  return new TripsLayer({
    id: 'vehicles', data: show, getPath: (d: any) => d.path, getTimestamps: (d: any) => d.ts,
    getColor: (d: any) => d.mode === 'streetcar' ? hex('#ff4d4d') : d.color, currentTime: S.time, trailLength: 150,
    widthUnits: 'pixels', getWidth: 4, capRounded: true, jointRounded: true, fadeTrail: true,
    updateTriggers: { getColor: S.layers.subway },
  });
}

function bikeLayer() {
  const cls = new Set([S.layers.protected && 'protected', S.layers.painted && 'painted', S.layers.shared && 'shared', S.layers.shared && 'trail'].filter(Boolean));
  const f = D.cycling.features.filter((x: any) => cls.has(x.properties.cls) && (x.properties.installed || 0) <= S.bikeYear);
  return new PathLayer({
    id: `bike-${S.bikeYear}-${[...cls].join()}`, data: f, pickable: true, widthUnits: 'pixels', capRounded: true,
    getPath: (x: any) => x.geometry.coordinates,
    getColor: (x: any) => (C as any)[x.properties.cls === 'trail' ? 'shared' : x.properties.cls],
    getWidth: (x: any) => x.properties.cls === 'protected' ? 3 : x.properties.cls === 'painted' ? 2.2 : 1.2,
  });
}

function countBin() { return Math.floor((S.time - 6 * 3600) / 900); }

function countLayer() {
  const bin = countBin(), k = S.dayMode === 'veh' ? 5 : S.dayMode === 'bike' ? 6 : 7;
  const scale = S.dayMode === 'veh' ? 9 : 26; // metres per sqrt(count)
  const rows = bin >= 0 && bin < 56 ? D.count_profiles.rows.filter((r: any) => r[k][bin] > 0) : [];
  const color = S.dayMode === 'veh' ? hex('#e76624', 170) : S.dayMode === 'bike' ? hex('#00a888', 200) : hex('#338ced', 200);
  return new ScatterplotLayer({
    id: 'counts', data: rows, pickable: true, radiusUnits: 'meters', radiusMinPixels: 1.2, radiusMaxPixels: 40,
    getPosition: (r: any) => [r[2], r[3]], getRadius: (r: any) => Math.sqrt(r[k][bin]) * scale,
    getFillColor: color, stroked: true, getLineColor: hex('#0e0e0e', 200), lineWidthUnits: 'pixels', getLineWidth: 0.5,
    updateTriggers: { getRadius: [bin, k] },
  });
}

function ksiRows() {
  const flags: string[] = D.ksi.flags;
  const bit = S.ksiUser === 'all' ? 0 : 1 << flags.indexOf(S.ksiUser);
  return D.ksi.rows.filter((r: number[]) => r[2] >= S.ksiFrom && r[2] <= S.ksiTo && (!bit || r[7] & bit) && (!S.ksiFatal || r[4]));
}

function safetyLayers() {
  const rows = ksiRows();
  const out: any[] = [];
  if (S.heat) {
    out.push(new HeatmapLayer({ id: 'ksi-heat', data: rows, getPosition: (r: any) => [r[0], r[1]], getWeight: (r: any) => r[4] ? 3 : 1, radiusPixels: 28, intensity: 1.2,
      colorRange: SEQ.map(c => c.slice(0, 3) as [number, number, number]) }));
  } else {
    out.push(new ScatterplotLayer({
      id: 'ksi', data: rows, pickable: true, radiusUnits: 'pixels', getPosition: (r: any) => [r[0], r[1]],
      getRadius: (r: any) => (r[4] ? 4 : 2.6), getFillColor: (r: any) => (r[4] ? C.fatal : hex('#d28e05', 210)),
      stroked: true, getLineColor: hex('#0e0e0e'), lineWidthUnits: 'pixels', getLineWidth: 0.6,
    }));
  }
  out.push(new ScatterplotLayer({
    id: 'hotspots', data: hotspots().slice(0, 20), pickable: true, radiusUnits: 'pixels', filled: false, stroked: true,
    getPosition: (h: any) => [h.lon, h.lat], getRadius: (h: any) => 6 + Math.sqrt(h.collisions) * 3,
    getLineColor: C.white, lineWidthUnits: 'pixels', getLineWidth: 1.5,
  }));
  return out;
}

function transitSpeedLayer() {
  const P = S.chokePeriod, rows = D.transit_speeds.rows.filter((r: any) => r[1] === S.chokeMode && r[7][P] != null && r[8][P] >= 1);
  return new LineLayer({
    id: 'tspeed', data: rows, pickable: true, widthUnits: 'pixels',
    getSourcePosition: (r: any) => [r[2], r[3]], getTargetPosition: (r: any) => [r[4], r[5]],
    getColor: (r: any) => { const v = r[7][P]; return seq(v < 8 ? 0.95 : v < 11 ? 0.75 : v < 14 ? 0.55 : v < 18 ? 0.35 : v < 24 ? 0.2 : 0); },
    getWidth: (r: any) => 1.5 + Math.min(5, r[8][P] / 4),
    updateTriggers: { getColor: P, getWidth: P },
  });
}

function modelLayers(res: ScenarioResult | null, pickable: boolean) {
  if (!res) {
    // before the first model run: plain roads, still selectable
    const out: any[] = [new PathLayer({
      id: 'model', data: net.links.map((_, i) => i), pickable, widthUnits: 'pixels',
      getPath: (i: number) => net.links[i].g, getColor: (i: number) => (net.links[i].c === 'X' ? C.expressway : C.road),
      getWidth: (i: number) => (net.links[i].c === 'X' ? 2.4 : net.links[i].c === 'MA' ? 1.8 : 1.1),
    })];
    if (S.tab === 'simulate' && S.sel.length) out.push(new PathLayer({ id: 'sel', data: S.sel.map(i => net.links[i]), getPath: (l: any) => l.g, getColor: C.red, widthUnits: 'pixels', getWidth: 5, capRounded: true }));
    return out;
  }
  const view = S.tab === 'simulate' ? S.view : 'vc';
  const scen = S.tab === 'simulate' ? res : res;
  const maxFlow = 4000;
  const out: any[] = [];
  const changed = new Set(scen.changed);
  if (changed.size) {
    out.push(new PathLayer({ id: 'changed', data: [...changed].map(i => net.links[i]), getPath: (l: any) => l.g, getColor: hex('#ffffff', 230), widthUnits: 'pixels', getWidth: 8, capRounded: true }));
  }
  out.push(new PathLayer({
    id: 'model', data: net.links.map((l, i) => i), pickable, widthUnits: 'pixels', capRounded: true,
    getPath: (i: number) => net.links[i].g,
    getColor: (i: number) => view === 'vc' ? vcColor(scen.linkVC[i])
      : view === 'diff' ? divColor(scen.linkFlow[i] - scen.baseFlow[i], 400)
      : divColor(scen.linkKsi[i] - scen.baseKsi[i], 0.05),
    getWidth: (i: number) => {
      const f = view === 'vc' ? scen.linkFlow[i] : Math.max(scen.linkFlow[i], scen.baseFlow[i]);
      return 0.8 + Math.min(1, f / maxFlow) * 5;
    },
    updateTriggers: { getColor: [S.resultId, view, S.tab], getWidth: [S.resultId, view, S.tab] },
  }));
  if (S.tab === 'simulate' && S.sel.length) {
    out.push(new PathLayer({ id: 'sel', data: S.sel.map(i => net.links[i]), getPath: (l: any) => l.g, getColor: C.red, widthUnits: 'pixels', getWidth: 5, capRounded: true }));
  }
  return out;
}

function focusLayer() {
  if (!S.focus) return [];
  return [new ScatterplotLayer({ id: 'focus', data: [S.focus], getPosition: (d: any) => [d.lon, d.lat], radiusUnits: 'pixels', getRadius: 18,
    filled: false, stroked: true, getLineColor: C.red, lineWidthUnits: 'pixels', getLineWidth: 3 })];
}

let baseCache: any[] | null = null;
function render() {
  if (!deck) return;
  baseCache ??= basemapLayers();
  const L: any[] = [...baseCache];
  const t = S.tab;
  if (t === 'network') {
    if (S.layers.roads) L.push(roadLayer());
    if (S.layers.bus) L.push(transitRouteLayer(['bus']));
    L.push(bikeLayer());
    const rail = [S.layers.streetcar && 'streetcar', S.layers.subway && 'subway', S.layers.subway && 'lrt'].filter(Boolean) as string[];
    if (rail.length) L.push(transitRouteLayer(rail, S.layers.vehicles ? 110 : 255));
    if (S.layers.vehicles) L.push(vehicleLayer());
  } else if (t === 'day') {
    L.push(roadLayer(true), transitRouteLayer(['subway', 'lrt', 'streetcar'], 70), vehicleLayer(), countLayer());
  } else if (t === 'choke') {
    if (S.choke === 'roads') L.push(...modelLayers(S.baseline, false));
    else if (S.choke === 'transit') L.push(roadLayer(true), transitSpeedLayer());
    else L.push(roadLayer(), busyLayer());
  } else if (t === 'safety') {
    L.push(roadLayer(), ...safetyLayers());
  } else if (t === 'simulate') {
    L.push(...modelLayers(S.result ?? S.baseline, true));
  }
  L.push(...focusLayer());
  deck.setProps({ layers: L });
  renderLegend();
  $('#timebar').hidden = !(t === 'network' && S.layers.vehicles) && t !== 'day';
}

function busyLayer() {
  return new ScatterplotLayer({
    id: 'busy', data: busiest(), pickable: true, radiusUnits: 'pixels', getPosition: (r: any) => [r[2], r[3]],
    getRadius: (r: any) => Math.sqrt(r[8]) * 0.28, getFillColor: hex('#e76624', 200), stroked: true, getLineColor: hex('#ffffff', 200), lineWidthUnits: 'pixels', getLineWidth: 1,
  });
}

// ======================================================================= tooltip + click
function showTip(info: PickingInfo) {
  const tip = $('#tip'), o: any = info.object;
  if (!o || !info.layer) { tip.hidden = true; return; }
  const id = info.layer.id;
  let h = '';
  if (id.startsWith('routes')) h = `<b>${esc(o.properties.name)}</b>${esc(o.properties.mode)} · ${fmtInt(o.properties.trips)} weekday trips`;
  else if (id.startsWith('bike')) h = `<b>${esc(o.properties.name)}</b>${esc(o.properties.type)}<br>${esc(o.properties.from)} → ${esc(o.properties.to)}${o.properties.installed ? `<br>Installed ${o.properties.installed}` : ''}`;
  else if (id === 'counts') {
    const bin = countBin(), k = S.dayMode === 'veh' ? 5 : S.dayMode === 'bike' ? 6 : 7;
    h = `<b>${esc(o[1])}</b>${fmtInt(o[k][bin] * 4)} ${S.dayMode === 'veh' ? 'vehicles' : S.dayMode === 'bike' ? 'bikes' : 'pedestrians'}/hour at ${hhmm(S.time)}<br>Counted ${esc(o[4])}`;
  } else if (id === 'ksi') {
    const f: string[] = D.ksi.flags, who = f.filter((_, i) => o[7] & (1 << i)).map(s => s.replace('_', ' ')).join(', ');
    h = `<b>${o[4] ? 'Fatal collision' : 'Serious-injury collision'}, ${o[2]}</b>${o[5] ? `${o[5]} killed · ` : ''}${o[6] ? `${o[6]} seriously injured` : ''}<br>${esc(who || 'drivers/passengers')}, ${String(o[3]).padStart(2, '0')}:00`;
  } else if (id === 'hotspots') h = hotspotTip(o);
  else if (id === 'tspeed') h = `<b>${esc(D.transit_speeds.routes[o[0]] ?? o[0])}</b>${esc(o[9])} → ${esc(o[10])}<br>${o[7][S.chokePeriod]} km/h scheduled · ${o[8][S.chokePeriod]} trips/hour`;
  else if (id === 'busy') h = `<b>${esc(o[1])}</b>${fmtInt(o[8])} vehicles in the AM peak hour · ${fmtInt(o[9])} PM<br>Counted ${esc(o[4])}`;
  else if (id === 'model') {
    const i = o as number, l = net.links[i], r = S.tab === 'simulate' ? (S.result ?? S.baseline) : S.baseline;
    if (!r) h = `<b>${esc(l.n)}</b>Click to select`;
    else {
      const d = r.linkFlow[i] - r.baseFlow[i];
      h = `<b>${esc(l.n)}</b>${fmtInt(r.linkFlow[i])} veh/h modelled · V/C ${r.linkVC[i].toFixed(2)}` +
        (S.tab === 'simulate' && S.result ? `<br>Change: ${d >= 0 ? '+' : ''}${fmtInt(d)} veh/h` : '') +
        `<br>${l.ln} lane${l.ln > 1 ? 's' : ''} each way${l.bk === 'P' ? ' · cycle track' : l.bk === 'L' ? ' · bike lane' : ''}${l.sc ? ' · streetcar' : ''}${l.tp ? ' · transit priority' : ''}` +
        (S.tab === 'simulate' ? '<br><i>Click to select</i>' : '');
    }
  }
  if (!h) { tip.hidden = true; return; }
  tip.innerHTML = h; tip.hidden = false;
  const w = $('#mapwrap').clientWidth;
  tip.style.left = `${Math.min(info.x + 14, w - 290)}px`; tip.style.top = `${info.y + 14}px`;
}

function onMapClick(info: PickingInfo) {
  if (S.tab === 'simulate' && info.layer?.id === 'model' && info.object != null) {
    S.selSeed = info.object as number;
    S.sel = [S.selSeed];
    renderSimulate(); render();
  }
}

// ======================================================================= legend
function renderLegend() {
  const el = $('#legend');
  const li = (sw: string, t: string) => `<div class="li">${sw}<span>${esc(t)}</span></div>`;
  const line = (c: string, w = 4) => `<i class="sw" style="background:${c};height:${w}px"></i>`;
  const dot = (c: string) => `<i class="sw dot" style="background:${c}"></i>`;
  const ramp = (stops: string[], a: string, b: string, title: string) =>
    `<h4>${esc(title)}</h4><div class="ramp" style="background:linear-gradient(90deg,${stops.join(',')})"></div><div class="ends"><span>${esc(a)}</span><span>${esc(b)}</span></div>`;
  const seqHex = ['#3a2c25', '#6e3417', '#a6461b', '#e76624', '#f79a5f', '#ffd2ad'];
  let h = '';
  if (S.tab === 'network') {
    h = '<h4>Network</h4>' +
      (S.layers.subway ? li(line('#D5C82B', 5), 'Subway (route colours)') + li(line('#FF8000', 4), 'LRT: Lines 5 & 6') : '') +
      (S.layers.streetcar ? li(line('#ED1C24', 3), 'Streetcar') : '') +
      (S.layers.bus ? li(line('#8a8a8a', 1), 'Bus routes') : '') +
      (S.layers.protected ? li(line('#00a888', 3), 'Cycle track (protected)') : '') +
      (S.layers.painted ? li(line('#338ced', 2), 'Painted bike lane') : '') +
      (S.layers.shared ? li(line('#6f6f6f', 2), 'Trail or shared route') : '');
  } else if (S.tab === 'day') {
    h = `<h4>${hhmm(S.time)} weekday</h4>` + li(dot(S.dayMode === 'veh' ? '#e76624' : S.dayMode === 'bike' ? '#00a888' : '#338ced'),
      `${S.dayMode === 'veh' ? 'Vehicles' : S.dayMode === 'bike' ? 'Cyclists' : 'Pedestrians'} through a counted intersection (circle area)`) +
      li(line('#ff4d4d', 4), 'Moving trains & streetcars (TTC schedule)');
  } else if (S.tab === 'choke' && S.choke === 'roads' || S.tab === 'simulate' && S.view === 'vc') {
    h = ramp(seqHex, '< 0.5', '> 1.2', 'Volume / capacity, modelled') + '<div class="note" style="color:#aaa">Line width: traffic volume</div>';
  } else if (S.tab === 'choke' && S.choke === 'transit') {
    h = ramp(seqHex, '> 24 km/h', '< 8 km/h', 'Scheduled speed, stop to stop') + '<div style="color:#aaa">Line width: trips per hour</div>';
  } else if (S.tab === 'choke') {
    h = '<h4>Busiest counted intersections</h4>' + li(dot('#e76624'), 'AM peak hour vehicles (circle area)');
  } else if (S.tab === 'safety') {
    h = '<h4>Killed or seriously injured</h4>' + (S.heat ? ramp(seqHex, 'fewer', 'more', 'Collision density') :
      li(dot('#eb6263'), 'Fatal collision') + li(dot('#d28e05'), 'Serious injury')) +
      li('<i class="sw dot" style="border:1.5px solid #fff;background:none"></i>', 'Top 20 hotspots');
  } else if (S.tab === 'simulate') {
    h = S.view === 'diff' ? ramp(['#1757ac', '#338ced', '#3a3a3a', '#eb6263', '#b3262a'], 'less traffic', 'more', 'Change in traffic')
      : ramp(['#1757ac', '#338ced', '#3a3a3a', '#eb6263', '#b3262a'], 'safer', 'riskier', 'Change in expected KSI');
    if (S.result?.changed.length) h += li(line('#ffffff', 4), 'Changed streets');
  }
  el.innerHTML = h;
}

// ======================================================================= tabs
const tabs: Record<Tab, () => void> = {
  network: renderNetwork, day: renderDay, choke: renderChoke, safety: renderSafety, simulate: renderSimulate,
};
function setTab(t: Tab) {
  S.tab = t; S.focus = null;
  document.querySelectorAll<HTMLAnchorElement>('#tabs a').forEach(a => a.setAttribute('aria-selected', String(a.hash === `#${t}`)));
  document.querySelectorAll('.tab').forEach(s => s.classList.toggle('on', s.id === `tab-${t}`));
  tabs[t]();
  render();
}
function route() {
  const h = location.hash.slice(1) as Tab;
  setTab(h in tabs ? h : 'network');
}

// ---------------------------------------------------------------- network tab
function renderNetwork() {
  const el = $('#tab-network');
  const km = (cls: string) => D.cycling.features.filter((f: any) => f.properties.cls === cls).reduce((s: number, f: any) => s + f.properties.km, 0);
  const routes = D.transit_routes.features.filter((f: any) => !f.properties.night);
  const count = (m: string) => routes.filter((f: any) => f.properties.mode === m).length;
  const toggles: [keyof typeof S.layers, string, string, string][] = [
    ['subway', 'Subway & LRT lines', line('#D5C82B'), `${count('subway') + count('lrt')} lines`],
    ['streetcar', 'Streetcar routes', line('#ED1C24'), `${count('streetcar')} routes`],
    ['vehicles', 'Animate trains & streetcars', line('#ff4d4d'), `${fmtInt(trips.length)} trips/day`],
    ['bus', 'Bus routes', line('#8a8a8a'), `${count('bus')} routes`],
    ['protected', 'Cycle tracks (protected)', line('#00a888'), `${km('protected').toFixed(0)} km`],
    ['painted', 'Painted bike lanes', line('#338ced'), `${km('painted').toFixed(0)} km`],
    ['shared', 'Trails & shared routes', line('#6f6f6f'), `${(km('trail') + km('shared')).toFixed(0)} km`],
    ['roads', 'Arterials & expressways', line('#5e5e5e'), `${fmtInt(net.links.length)} segments`],
  ];
  function line(c: string) { return `<i class="sw" style="background:${c}"></i>`; }
  el.innerHTML = `
    <h2>The network today</h2>
    <p class="lede">Rapid transit, streetcars and the cycling grid, from the TTC’s current schedule and the City’s cycling network file. Press play on the map to run a weekday.</p>
    <div class="figs">
      <div class="fig"><b>${km('protected').toFixed(0)}</b><span>km of cycle tracks</span></div>
      <div class="fig"><b>${km('painted').toFixed(0)}</b><span>km of painted lanes</span></div>
      <div class="fig"><b>${fmtInt(trips.length)}</b><span>rail trips each weekday</span></div>
    </div>
    <h3>Layers</h3>
    ${toggles.map(([k, t, sw, n]) => `<label class="toggle"><input type="checkbox" data-layer="${k}" ${S.layers[k] ? 'checked' : ''}>${sw}<span>${t}</span><span class="n">${n}</span></label>`).join('')}
    <h2>How the bike grid grew</h2>
    <p class="note">Kilometres of cycle track and painted lane by year installed. Drag to see the network as it stood in any year.</p>
    <div id="bike-chart"></div>
    <label class="row"><span style="width:7em">As of <b id="bike-year-out">${S.bikeYear}</b></span><input id="bike-year" type="range" min="1980" max="2026" value="${S.bikeYear}"></label>`;
  el.querySelectorAll<HTMLInputElement>('[data-layer]').forEach(i => i.onchange = () => {
    (S.layers as any)[i.dataset.layer!] = i.checked; render();
  });
  const years = Array.from({ length: 2026 - 1990 + 1 }, (_, i) => 1990 + i);
  const by = (cls: string) => years.map(y => D.cycling.features.filter((f: any) => f.properties.cls === cls && f.properties.installed === y).reduce((s: number, f: any) => s + f.properties.km, 0));
  chart($('#bike-chart'), {
    kind: 'bar', stacked: true, labels: years, height: 140, yfmt: v => v.toFixed(0),
    series: [{ name: 'Cycle track', color: '#00a888', values: by('protected') }, { name: 'Painted lane', color: '#338ced', values: by('painted') }],
    xTick: (l, i) => (i % 6 === 0 ? String(l) : null),
  });
  const yr = $<HTMLInputElement>('#bike-year');
  yr.oninput = () => { S.bikeYear = +yr.value; $('#bike-year-out').textContent = yr.value; render(); };
}

// ---------------------------------------------------------------- day tab
let dayStatic: { labels: string[]; veh: (number | null)[]; bike: (number | null)[]; ped: (number | null)[]; service: Record<string, number[]>; svcLabels: string[] } | null = null;
function dayData() {
  if (dayStatic) return dayStatic;
  const rows = D.count_profiles.rows;
  const mean = (k: number) => Array.from({ length: 56 }, (_, b) => {
    let s = 0, n = 0;
    for (const r of rows) if (r[k][b] >= 0) { s += r[k][b]; n++; }
    return n > 200 ? (s / n) * 4 : null; // per hour
  });
  const svcLabels: string[] = [], service: Record<string, number[]> = { subway: [], lrt: [], streetcar: [] };
  for (let t = 5 * 3600; t < 25 * 3600; t += 600) {
    svcLabels.push(hhmm(t));
    const c: Record<string, number> = { subway: 0, lrt: 0, streetcar: 0 };
    for (const tr of trips) if (tr.ts[0] <= t && tr.ts[tr.ts.length - 1] >= t) c[tr.mode]++;
    for (const m in service) service[m].push(c[m]);
  }
  dayStatic = { labels: Array.from({ length: 56 }, (_, b) => hhmm(6 * 3600 + b * 900)), veh: mean(5), bike: mean(6), ped: mean(7), service, svcLabels };
  return dayStatic;
}

function renderDay() {
  const el = $('#tab-day'), d = dayData();
  const yearly = D.counts.yearly.filter((y: any) => y.n >= 100 && y.year >= 1995);
  const peakAm = d.veh.slice(0, 16).reduce<number>((a, b, i, arr) => (b ?? 0) > (arr[a] ?? 0) ? i : a, 0);
  const peakPm = 32 + d.veh.slice(32).reduce<number>((a, b, i, arr) => (b ?? 0) > (arr[a] ?? 0) ? i : a, 0);
  el.innerHTML = `
    <h2>The city’s rush is in the afternoon</h2>
    <p class="lede">Across ${fmtInt(D.count_profiles.rows.length)} intersections counted since 2020, traffic builds to a morning peak at ${d.labels[peakAm]} and a higher, longer one around ${d.labels[peakPm]}.</p>
    <div class="seg" role="group" aria-label="Count type">
      ${(['veh', 'bike', 'ped'] as const).map(m => `<button data-m="${m}" aria-pressed="${S.dayMode === m}">${m === 'veh' ? 'Vehicles' : m === 'bike' ? 'Cyclists' : 'Pedestrians'}</button>`).join('')}
    </div>
    <h3 id="day-h3"></h3>
    <div id="day-chart"></div>
    <h3>Trains & streetcars in service</h3>
    <div id="svc-chart"></div>
    <h2>Twenty-five years of counts</h2>
    <p class="note">Median vehicles through an intersection in an 8-hour count, by year. Different intersections are counted each year, and 2024 onward uses 14-hour counts, so read the trend, not single years.</p>
    <div id="year-chart"></div>`;
  el.querySelectorAll<HTMLButtonElement>('.seg button').forEach(b => b.onclick = () => { S.dayMode = b.dataset.m as any; renderDay(); render(); });
  updateDayCharts();
  chart($('#svc-chart'), {
    kind: 'line', labels: d.svcLabels, height: 130,
    series: [{ name: 'Subway', color: '#338ced', values: d.service.subway }, { name: 'Streetcar', color: '#e76624', values: d.service.streetcar }, { name: 'LRT', color: '#00a888', values: d.service.lrt }],
    xTick: (l, i) => (i % 24 === 0 ? String(l) : null),
    cursor: Math.floor((S.time - 5 * 3600) / 600),
  });
  chart($('#year-chart'), {
    kind: 'bar', labels: yearly.map((y: any) => y.year), height: 130,
    series: [{ name: 'Median 8-hour vehicles', color: '#e76624', values: yearly.map((y: any) => y.veh) }],
    xTick: (l, i) => (i % 5 === 0 ? String(l) : null),
  });
}
function updateDayCharts() {
  if (S.tab !== 'day' || !$('#day-chart')) return;
  const d = dayData(), k = S.dayMode;
  $('#day-h3').textContent = `Average ${k === 'veh' ? 'vehicles' : k === 'bike' ? 'cyclists' : 'pedestrians'} per hour through a counted intersection`;
  chart($('#day-chart'), {
    kind: 'line', labels: d.labels, height: 140,
    series: [{ name: k, color: k === 'veh' ? '#e76624' : k === 'bike' ? '#00a888' : '#338ced', values: d[k] }],
    xTick: (l, i) => (i % 8 === 0 ? String(l) : null), cursor: countBin(),
  });
  const svc = $('#svc-chart');
  if (svc?.firstChild) {
    chart(svc, {
      kind: 'line', labels: d.svcLabels, height: 130,
      series: [{ name: 'Subway', color: '#338ced', values: d.service.subway }, { name: 'Streetcar', color: '#e76624', values: d.service.streetcar }, { name: 'LRT', color: '#00a888', values: d.service.lrt }],
      xTick: (l, i) => (i % 24 === 0 ? String(l) : null), cursor: Math.floor((S.time - 5 * 3600) / 600),
    });
  }
}

// ---------------------------------------------------------------- choke tab
function busiest() {
  return D.counts.rows.filter((r: any) => r[4] >= '2020' && r[8] > 0).sort((a: any, b: any) => b[8] - a[8]).slice(0, 25);
}
function slowTransit() {
  const P = S.chokePeriod;
  const rows = D.transit_speeds.rows.filter((r: any) => r[1] === S.chokeMode && r[7][P] != null && r[6] >= 150 && r[8][P] >= 4);
  rows.sort((a: any, b: any) => a[7][P] - b[7][P]);
  const out: any[] = [];
  for (const r of rows) {
    if (out.length >= 15) break;
    if (out.some(o => Math.hypot((o[2] - r[2]) * 72, (o[3] - r[3]) * 111) < 0.4)) continue;
    out.push(r);
  }
  return out;
}
function renderChoke() {
  const el = $('#tab-choke');
  const periods = ['7–10 AM', '10 AM–4 PM', '4–7 PM', '7–11 PM'];
  let body = '';
  if (S.choke === 'roads') {
    const b = S.baseline?.bottlenecks ?? [];
    body = `<p class="lede">Where the modelled 8–9 AM network loses the most vehicle-hours to congestion. Colour is volume over capacity; past 1.0, queues form.</p>
      ${S.baseline ? `<ol class="rank">${b.slice(0, 20).map(x => `<li tabindex="0" data-lon="${x.lon}" data-lat="${x.lat}"><span>${esc(x.name)}</span><span class="v">${fmtInt(x.delay)} veh-h</span><small>V/C ${x.vc.toFixed(2)} · ${fmtInt(x.flow)} vehicles/hour</small></li>`).join('')}</ol>`
        : `<p class="note">${S.ready ? 'Computing the baseline…' : 'Starting the traffic model…'}</p>`}
      <p class="note">Gateway roads at the city limit (Steeles, Highway 427) carry traffic from York and Peel that the model can only approximate.</p>`;
  } else if (S.choke === 'transit') {
    const r = slowTransit();
    body = `<div class="seg" role="group" aria-label="Mode">${[['s', 'Streetcar'], ['b', 'Bus']].map(([k, t]) => `<button data-mode="${k}" aria-pressed="${S.chokeMode === k}">${t}</button>`).join('')}</div>
      <div class="seg" role="group" aria-label="Period">${periods.map((p, i) => `<button data-p="${i}" aria-pressed="${S.chokePeriod === i}">${p}</button>`).join('')}</div>
      <p class="lede">The TTC schedules more time where vehicles crawl. These are the slowest scheduled stop-to-stop stretches with at least 4 trips an hour.</p>
      <ol class="rank">${r.map((x: any) => `<li tabindex="0" data-lon="${(x[2] + x[4]) / 2}" data-lat="${(x[3] + x[5]) / 2}"><span>${esc(D.transit_speeds.routes[x[0]] ?? x[0])}</span><span class="v">${x[7][S.chokePeriod]} km/h</span><small>${esc(x[9])} → ${esc(x[10])} · ${fmtInt(x[6])} m · ${x[8][S.chokePeriod]} trips/hour</small></li>`).join('')}</ol>
      <p class="note">Schedules are planned times, padded where delays are routine; the first and last stop of each trip are left out because they include layover.</p>`;
  } else {
    const r = busiest();
    body = `<p class="lede">The most vehicles through one intersection in the morning peak hour, from counts taken since 2020.</p>
      <ol class="rank">${r.slice(0, 20).map((x: any) => `<li tabindex="0" data-lon="${x[2]}" data-lat="${x[3]}"><span>${esc(x[1])}</span><span class="v">${fmtInt(x[8])}/h</span><small>Counted ${esc(x[4])} · ${fmtInt(x[9])}/h in the PM peak</small></li>`).join('')}</ol>`;
  }
  el.innerHTML = `
    <h2>Choke points</h2>
    <div class="seg" role="group" aria-label="Choke point type">
      ${[['roads', 'Roads'], ['transit', 'Transit'], ['intersections', 'Intersections']].map(([k, t]) => `<button data-c="${k}" aria-pressed="${S.choke === k}">${t}</button>`).join('')}
    </div>${body}`;
  el.querySelectorAll<HTMLButtonElement>('[data-c]').forEach(b => b.onclick = () => { S.choke = b.dataset.c as any; S.focus = null; renderChoke(); render(); });
  el.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach(b => b.onclick = () => { S.chokeMode = b.dataset.mode as any; renderChoke(); render(); });
  el.querySelectorAll<HTMLButtonElement>('[data-p]').forEach(b => b.onclick = () => { S.chokePeriod = +b.dataset.p!; renderChoke(); render(); });
  bindRank(el);
}
function bindRank(el: HTMLElement) {
  el.querySelectorAll<HTMLLIElement>('ol.rank li').forEach(li => {
    const go = () => flyTo(+li.dataset.lon!, +li.dataset.lat!, 14.5);
    li.onclick = go; li.onkeydown = e => { if (e.key === 'Enter') go(); };
  });
}

// ---------------------------------------------------------------- safety tab
function hotspots() {
  const H: any[] = [...D.ksi_hotspots];
  const k = S.ksiUser === 'pedestrian' ? 'pedestrian' : S.ksiUser === 'cyclist' ? 'cyclist' : '';
  if (k) H.sort((a, b) => b[k] - a[k] || b.collisions - a.collisions);
  else if (S.ksiFatal) H.sort((a, b) => b.fatal - a.fatal || b.collisions - a.collisions);
  return H;
}
function hotspotTip(h: any) {
  return `<b>${esc(h.name)}</b>${h.collisions} KSI collisions (${h.years[0]}–${h.years[1]}), ${h.fatal} fatal<br>${h.pedestrian} involved pedestrians, ${h.cyclist} cyclists<br>${esc(h.hood)}`;
}
function renderSafety() {
  const el = $('#tab-safety');
  const rows = ksiRows();
  const fatal = rows.filter((r: number[]) => r[4]).length, killed = rows.reduce((s: number, r: number[]) => s + r[5], 0);
  const years = Array.from({ length: 2026 - 2006 + 1 }, (_, i) => 2006 + i);
  const users: [typeof S.ksiUser, string][] = [['all', 'Everyone'], ['pedestrian', 'Pedestrians'], ['cyclist', 'Cyclists'], ['motorcyclist', 'Motorcyclists']];
  const all = D.ksi.rows.filter((r: number[]) => S.ksiUser === 'all' || r[7] & (1 << D.ksi.flags.indexOf(S.ksiUser)));
  const ped = D.ksi.rows.filter((r: number[]) => r[2] >= S.ksiFrom && r[2] <= S.ksiTo).length;
  const pedShare = rows.length ? Math.round((D.ksi.rows.filter((r: number[]) => r[2] >= S.ksiFrom && r[2] <= S.ksiTo && r[7] & 1).length / ped) * 100) : 0;
  el.innerHTML = `
    <h2>${S.ksiUser === 'all' ? `Pedestrians were in ${pedShare}% of serious crashes, ${S.ksiFrom}–${S.ksiTo}` : 'Where people get hurt'}</h2>
    <p class="lede">Every collision where someone was killed or seriously injured (KSI), from Toronto Police data published by the City.</p>
    <div class="chips" role="group" aria-label="Road user">${users.map(([k, t]) => `<button data-u="${k}" aria-pressed="${S.ksiUser === k}">${t}</button>`).join('')}
      <button id="fatal" aria-pressed="${S.ksiFatal}">Fatal only</button><button id="heat" aria-pressed="${S.heat}">Heatmap</button></div>
    <div class="inline"><label class="row">From <select id="kfrom">${years.map(y => `<option ${y === S.ksiFrom ? 'selected' : ''}>${y}</option>`).join('')}</select></label>
      <label class="row">to <select id="kto">${years.map(y => `<option ${y === S.ksiTo ? 'selected' : ''}>${y}</option>`).join('')}</select></label></div>
    <div class="figs">
      <div class="fig"><b>${fmtInt(rows.length)}</b><span>KSI collisions</span></div>
      <div class="fig"><b>${fmtInt(fatal)}</b><span>fatal collisions</span></div>
      <div class="fig"><b>${fmtInt(killed)}</b><span>people killed</span></div>
    </div>
    <h3>By year</h3><div id="ksi-year"></div>
    <h3>By hour of day</h3><div id="ksi-hour"></div>
    <h2>Hotspots</h2>
    <p class="note">Places with the most KSI collisions within 40 m of each other, 2006 to now${S.ksiUser === 'pedestrian' || S.ksiUser === 'cyclist' ? `, ranked by ${S.ksiUser} collisions` : S.ksiFatal ? ', ranked by fatal collisions' : ''}. Click one to zoom.</p>
    <ol class="rank">${hotspots().slice(0, 20).map(h => `<li tabindex="0" data-lon="${h.lon}" data-lat="${h.lat}"><span>${esc(h.name)}</span><span class="v">${h.collisions}</span><small>${h.fatal} fatal · ${h.pedestrian} pedestrian · ${h.cyclist} cyclist · ${esc(h.hood)}</small></li>`).join('')}</ol>`;
  el.querySelectorAll<HTMLButtonElement>('[data-u]').forEach(b => b.onclick = () => { S.ksiUser = b.dataset.u as any; renderSafety(); render(); });
  $('#fatal').onclick = () => { S.ksiFatal = !S.ksiFatal; renderSafety(); render(); };
  $('#heat').onclick = () => { S.heat = !S.heat; renderSafety(); render(); };
  $<HTMLSelectElement>('#kfrom').onchange = e => { S.ksiFrom = +(e.target as HTMLSelectElement).value; if (S.ksiTo < S.ksiFrom) S.ksiTo = S.ksiFrom; renderSafety(); render(); };
  $<HTMLSelectElement>('#kto').onchange = e => { S.ksiTo = +(e.target as HTMLSelectElement).value; if (S.ksiFrom > S.ksiTo) S.ksiFrom = S.ksiTo; renderSafety(); render(); };
  const inYears = (r: number[]) => !S.ksiFatal || r[4];
  chart($('#ksi-year'), {
    kind: 'bar', stacked: true, labels: years, height: 130,
    series: [
      { name: 'Fatal', color: '#eb6263', values: years.map(y => all.filter((r: number[]) => r[2] === y && r[4]).length) },
      ...(S.ksiFatal ? [] : [{ name: 'Serious injury', color: '#d28e05', values: years.map(y => all.filter((r: number[]) => r[2] === y && !r[4]).length) }]),
    ],
    xTick: (l, i) => (i % 5 === 0 ? String(l) : null),
  });
  const hours = Array.from({ length: 24 }, (_, h) => h);
  chart($('#ksi-hour'), {
    kind: 'bar', labels: hours.map(h => `${String(h).padStart(2, '0')}:00`), height: 120,
    series: [{ name: 'KSI collisions', color: '#d28e05', values: hours.map(h => rows.filter((r: number[]) => r[3] === h && inYears(r)).length) }],
    xTick: (l, i) => (i % 6 === 0 ? String(l) : null),
  });
  bindRank(el);
}

// ---------------------------------------------------------------- simulate tab
const ACTIONS: [InterventionKind, string][] = [
  ['add_protected_bike', 'Add protected cycle track'], ['add_painted_bike', 'Add painted bike lane'], ['remove_bike', 'Remove bike lane'],
  ['transit_lane', 'Add bus/streetcar priority lane'], ['remove_transit_priority', 'Remove transit priority'],
  ['add_lane', 'Add a general traffic lane'], ['remove_lane', 'Remove a general traffic lane'],
  ['close_to_cars', 'Close to cars (pedestrian/transit street)'], ['speed_40', 'Lower limit to 40 km/h'], ['speed_30', 'Lower limit to 30 km/h'],
];

function extendSelection() {
  if (S.selSeed < 0) return;
  const seed = net.links[S.selSeed], m0 = linkMid[S.selSeed];
  const R = S.selRadius;
  S.sel = net.links.flatMap((l, i) => l.n === seed.n && Math.hypot((linkMid[i][0] - m0[0]) * 80.5, (linkMid[i][1] - m0[1]) * 111.3) <= R ? [i] : []);
}

function kpiRows(r: ScenarioResult) {
  const m = r.metrics, b = r.base;
  const rows: [string, number, number, (v: number) => string, 'lower' | 'higher' | 'none'][] = [
    ['Car delay (vehicle-hours lost)', b.delay, m.delay, fmtInt, 'lower'],
    ['Average car speed', b.avgSpeed, m.avgSpeed, v => `${v.toFixed(1)} km/h`, 'higher'],
    ['Road km over 90% of capacity', b.congestedKm, m.congestedKm, v => v.toFixed(0), 'lower'],
    ['Car trips this hour', b.carTrips, m.carTrips, fmtInt, 'none'],
    ['Transit rider-hours on street segments', b.transitPaxHours, m.transitPaxHours, fmtInt, 'lower'],
    ['Expected KSI collisions per year', b.ksiPerYear, m.ksiPerYear, v => v.toFixed(1), 'lower'],
  ];
  return rows.map(([name, bv, sv, f, better]) => {
    const d = bv ? (sv - bv) / bv : 0;
    const tiny = Math.abs(d) < 0.001;
    const good = better === 'none' || tiny ? null : (better === 'lower') === (d < 0);
    const cls = good == null ? '' : good ? 'up-good' : 'up-bad';
    const tag = good == null ? '' : good ? ' better' : ' worse';
    return `<tr><td>${esc(name)}</td><td class="num">${f(bv)}</td><td class="num">${f(sv)}</td><td class="num ${cls}">${tiny ? 'no change' : `${d > 0 ? '▲' : '▼'} ${pct(d)}${tag}`}</td></tr>`;
  }).join('');
}

function renderSimulate() {
  const el = $('#tab-simulate');
  const r = S.result;
  const selName = S.sel.length ? net.links[S.sel[0]].n : '';
  const fit = S.fit;
  const progress = S.running ? `<div class="progress"><i style="width:${(S.progress * 100).toFixed(0)}%"></i></div><p class="note">Re-routing ${fmtInt(r?.base.carTrips ?? 300000)} car trips… iteration ${Math.round(S.progress * S.A.iterations)} of ${S.A.iterations}</p>` : '';
  el.innerHTML = `
    <h2>Change the city, see what happens</h2>
    <p class="lede">Pick a scenario, or click any arterial on the map and change it. The model re-routes every car trip in the chosen hour and reports delay, safety and transit effects.</p>
    <p class="note">${S.ready ? `Model ready: ${fmtInt(net.links.length)} road segments, calibrated against ${fit ? fmtInt(fit.n) : '…'} counted intersections (r = ${fit ? Math.sqrt(fit.r2).toFixed(2) : '…'}).` : 'Starting the traffic model…'}</p>
    <h3>Scenarios</h3>
    ${PRESETS.map(p => `<button class="preset" data-preset="${p.id}" aria-pressed="${S.preset === p.id}" ${S.ready ? '' : 'disabled'}><b>${esc(p.title)}</b><span>${esc(p.blurb)}</span></button>`).join('')}
    <h3>Build your own</h3>
    <div class="selbox">
      ${S.sel.length ? `<b>${esc(selName)}</b> · ${S.sel.length} segment${S.sel.length > 1 ? 's' : ''} selected
        <label class="row">Extend along the street <input id="rad" type="range" min="0" max="8" step="0.5" value="${S.selRadius}"><span style="width:4em">${S.selRadius} km</span></label>
        <div class="inline"><select id="act" aria-label="Change">${ACTIONS.map(([k, t]) => `<option value="${k}" ${S.action === k ? 'selected' : ''}>${t}</option>`).join('')}</select>
        <button id="add">Add</button><button id="clr">Clear</button></div>`
      : '<span class="note">Click a road on the map to select it.</span>'}
    </div>
    ${S.ivs.length ? `<ul class="ivs">${S.ivs.map((iv, i) => `<li><span>${esc(iv.label)} <small class="note">(${iv.links.length} segments)</small></span><button data-rm="${i}">Remove</button></li>`).join('')}</ul>` : ''}
    <div class="inline">
      <label class="row">Hour <select id="hour">${Array.from({ length: 14 }, (_, i) => 6 + i).map(h => `<option value="${h}" ${h === S.hour ? 'selected' : ''}>${String(h).padStart(2, '0')}:00–${String(h + 1).padStart(2, '0')}:00</option>`).join('')}</select></label>
      <label class="row">Demand <select id="dem">${[0.9, 0.95, 1, 1.05, 1.1, 1.2].map(v => `<option value="${v}" ${v === S.demand ? 'selected' : ''}>${v === 1 ? 'today' : pct(v - 1)}</option>`).join('')}</select></label>
    </div>
    <details><summary>Assumptions</summary>
      <label class="row">Short car trips near a new cycle track that switch to cycling <input id="as-bike" type="number" min="0" max="30" step="1" value="${Math.round(S.A.bikeShift * 100)}" style="width:5em">%</label>
      <label class="row">Car trips near a new transit lane that switch to transit <input id="as-tr" type="number" min="0" max="30" step="1" value="${Math.round(S.A.transitShift * 100)}" style="width:5em">%</label>
      <label class="row">Riders per bus <input id="as-bus" type="number" min="5" max="120" value="${S.A.busLoad}" style="width:5em"></label>
      <label class="row">Riders per streetcar <input id="as-sc" type="number" min="5" max="200" value="${S.A.streetcarLoad}" style="width:5em"></label>
    </details>
    <button id="run" class="primary" style="width:100%" ${S.ready && !S.running ? '' : 'disabled'}>${S.running ? 'Running…' : 'Run scenario'}</button>
    ${progress}
    ${r && r.changed.length ? `
      <h2>${headline(r)}</h2>
      <div class="seg" role="group" aria-label="Map view">${[['vc', 'Congestion'], ['diff', 'Traffic change'], ['ksi', 'Safety change']].map(([k, t]) => `<button data-v="${k}" aria-pressed="${S.view === k}">${t}</button>`).join('')}</div>
      <table class="kpi"><tr><th>${String(S.hour).padStart(2, '0')}:00–${String(S.hour + 1).padStart(2, '0')}:00</th><th class="num">Today</th><th class="num">Scenario</th><th class="num">Change</th></tr>${kpiRows(r)}</table>
      ${r.metrics.toBike || r.metrics.toTransit ? `<p class="note">Mode shift: ${r.metrics.toBike ? `${fmtInt(Math.abs(r.metrics.toBike))} car trips this hour ${r.metrics.toBike > 0 ? 'switch to cycling' : 'return to cars from cycling'}. ` : ''}${r.metrics.toTransit ? `${fmtInt(Math.abs(r.metrics.toTransit))} ${r.metrics.toTransit > 0 ? 'switch to transit' : 'return to cars from transit'}.` : ''}</p>` : ''}
      ${r.routes.length ? `<h3>Transit routes affected (minutes per trip on mapped streets)</h3><ol class="rank">${r.routes.slice(0, 10).map(x => `<li><span>${esc(x.name)}</span><span class="v ${x.deltaMin < 0 ? 'up-good' : 'up-bad'}">${x.deltaMin > 0 ? '+' : '−'}${Math.abs(x.deltaMin).toFixed(1)} min</span><small>${esc(x.mode)} · ${x.trips} trips/hour</small></li>`).join('')}</ol>` : ''}
      <p class="note">Solved in ${(r.ms / 1000).toFixed(1)} s · equilibrium gap ${(r.metrics.gap * 100).toFixed(2)}%.</p>`
      : r ? '<p class="note">None of the selected changes applied to those streets (for example, a bike lane where one already exists).</p>' : ''}
    <details><summary>How the model works</summary>
      <p class="note">Every arterial, collector and expressway segment in the City’s centreline becomes a road with a capacity from its class and lanes (streetcars in the curb lane and existing bike lanes reduce it). Car trips between ${S.ready ? '~1.5 km zones and city-limit gateways' : 'zones'} come from a gravity model calibrated to the City’s turning-movement counts, and are assigned to routes by user equilibrium (conjugate Frank–Wolfe, BPR delay curves). Bike and transit lanes shift a share of nearby short car trips (see Assumptions). Expected KSI per segment blends its 2016+ collision record with a safety performance function (volume<sup>0.8</sup>), adjusted by published crash-modification factors: road diets ≈ −20%, protected lanes −15%, painted −7%, speed via the power model. Transit on street segments runs at congested car speed unless it has a priority lane.</p>
      <p class="note">It is a planning sketch, not an engineering study: one hour, no signal timing, no parking, no induced demand, and zone-level demand. Compare scenarios with each other rather than reading single numbers as forecasts.</p>
    </details>`;
  el.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach(b => b.onclick = () => {
    const p = PRESETS.find(x => x.id === b.dataset.preset)!;
    S.preset = p.id; S.ivs = p.build(net); S.sel = []; S.selSeed = -1;
    const l = S.ivs[0]?.links;
    if (l?.length) { const m = linkMid[l[Math.floor(l.length / 2)]]; flyTo(m[0], m[1], 12.2); S.focus = null; }
    runScenario();
  });
  const rad = el.querySelector<HTMLInputElement>('#rad');
  if (rad) rad.oninput = () => { S.selRadius = +rad.value; extendSelection(); renderSimulate(); render(); };
  const act = el.querySelector<HTMLSelectElement>('#act');
  if (act) act.onchange = () => { S.action = act.value as InterventionKind; };
  el.querySelector<HTMLButtonElement>('#add')?.addEventListener('click', () => {
    const label = `${ACTIONS.find(a => a[0] === S.action)![1]}: ${net.links[S.sel[0]].n}`;
    S.ivs.push({ kind: S.action, links: [...S.sel], label }); S.preset = '';
    S.sel = []; S.selSeed = -1; renderSimulate(); render();
  });
  el.querySelector<HTMLButtonElement>('#clr')?.addEventListener('click', () => { S.sel = []; S.selSeed = -1; renderSimulate(); render(); });
  el.querySelectorAll<HTMLButtonElement>('[data-rm]').forEach(b => b.onclick = () => { S.ivs.splice(+b.dataset.rm!, 1); S.preset = ''; renderSimulate(); });
  $<HTMLSelectElement>('#hour').onchange = e => { S.hour = +(e.target as HTMLSelectElement).value; };
  $<HTMLSelectElement>('#dem').onchange = e => { S.demand = +(e.target as HTMLSelectElement).value; };
  const num = (id: string, f: (v: number) => void) => { const i = el.querySelector<HTMLInputElement>(id); if (i) i.onchange = () => f(+i.value); };
  num('#as-bike', v => S.A.bikeShift = v / 100); num('#as-tr', v => S.A.transitShift = v / 100);
  num('#as-bus', v => S.A.busLoad = v); num('#as-sc', v => S.A.streetcarLoad = v);
  $('#run').onclick = runScenario;
  el.querySelectorAll<HTMLButtonElement>('[data-v]').forEach(b => b.onclick = () => { S.view = b.dataset.v as any; renderSimulate(); render(); });
  if (S.sel.length && S.selSeed >= 0 && S.sel.length === 1) { extendSelection(); }
}

function headline(r: ScenarioResult) {
  const d = (r.metrics.delay - r.base.delay) / r.base.delay, k = r.metrics.ksiPerYear - r.base.ksiPerYear;
  const delay = Math.abs(d) < 0.001 ? 'Car delay barely moves' : `Car delay ${d > 0 ? 'rises' : 'falls'} ${Math.abs(d * 100).toFixed(1)}%`;
  const safety = Math.abs(k) < 0.05 ? 'safety is unchanged' : `${Math.abs(k).toFixed(1)} ${k < 0 ? 'fewer' : 'more'} serious crashes a year`;
  return `${delay}; ${safety}`;
}

// ======================================================================= worker
const worker = new Worker(new URL('./sim/worker.ts', import.meta.url), { type: 'module' });
let runId = 0;
const pending = new Map<number, (r: ScenarioResult) => void>();
worker.onmessage = e => {
  const m = e.data;
  if (m.type === 'ready') {
    S.ready = true; S.fit = m.fit;
    request({ interventions: [], demandFactor: 1, hour: 8, assumptions: S.A }).then(r => {
      S.baseline = r; S.resultId++;
      if (S.tab === 'choke') renderChoke();
      if (S.tab === 'simulate') renderSimulate();
      render();
    });
    if (S.tab === 'simulate') renderSimulate();
  } else if (m.type === 'progress') {
    if (m.phase === 'scenario' && S.running) {
      S.progress = m.i / m.of;
      const bar = document.querySelector<HTMLElement>('#tab-simulate .progress i');
      if (bar) bar.style.width = `${(S.progress * 100).toFixed(0)}%`;
    }
  } else if (m.type === 'result') {
    pending.get(m.id)?.(m.result); pending.delete(m.id);
  } else if (m.type === 'error') {
    console.error(m.message);
    S.running = false;
    if (S.tab === 'simulate') { renderSimulate(); $('#tab-simulate').insertAdjacentHTML('beforeend', `<p class="note">Model error: ${esc(m.message)}</p>`); }
  }
};
function request(input: ScenarioInput): Promise<ScenarioResult> {
  const id = ++runId;
  return new Promise(res => { pending.set(id, res); worker.postMessage({ type: 'run', id, input }); });
}
async function runScenario() {
  if (!S.ready || S.running) return;
  S.running = true; S.progress = 0;
  renderSimulate();
  const r = await request({ interventions: S.ivs, demandFactor: S.demand, hour: S.hour, assumptions: { ...S.A } });
  S.result = r; S.resultId++; S.running = false;
  if (!r.changed.length) S.view = 'vc';
  else if (S.view === 'vc') S.view = 'diff';
  renderSimulate(); render();
  document.querySelector('#tab-simulate h2:nth-of-type(2)')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

// ======================================================================= time
function setTime(t: number) {
  S.time = t;
  $<HTMLInputElement>('#time').value = String(Math.round(t));
  $('#clock').textContent = hhmm(t);
}
let lastBin = -1, lastFrame = 0;
function tick(now: number) {
  if (S.playing) {
    const dt = lastFrame ? Math.min(0.1, (now - lastFrame) / 1000) : 0;
    let t = S.time + dt * S.speed;
    if (t > 25 * 3600) t = 5 * 3600;
    setTime(t);
    render();
    const b = countBin();
    if (b !== lastBin) { lastBin = b; updateDayCharts(); }
  }
  lastFrame = now;
  requestAnimationFrame(tick);
}
function bindTimebar() {
  const play = $<HTMLButtonElement>('#play');
  play.onclick = () => { S.playing = !S.playing; play.textContent = S.playing ? '❚❚' : '▶'; play.setAttribute('aria-label', S.playing ? 'Pause' : 'Play'); };
  $<HTMLInputElement>('#time').oninput = e => { setTime(+(e.target as HTMLInputElement).value); render(); updateDayCharts(); };
  $<HTMLSelectElement>('#speed').onchange = e => { S.speed = +(e.target as HTMLSelectElement).value; };
}

// ======================================================================= boot
{
  try {
    await load();
    derive();
    $('#loading').remove();
    worker.postMessage({ type: 'init', base: DATA });
    initMap();
    bindTimebar();
    window.addEventListener('hashchange', route);
    route();
    requestAnimationFrame(tick);
  } catch (err) {
    $('#load-msg').textContent = `Could not load the data: ${(err as Error).message}`;
  }
}
