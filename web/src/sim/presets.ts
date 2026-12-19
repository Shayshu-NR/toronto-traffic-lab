/**
 * Ready-made scenarios drawn from real Toronto debates. Each builds a list of
 * interventions from the network, so they keep working when the data refreshes.
 */
import type { Intervention, RawNetwork } from './model';

export interface Preset { id: string; title: string; blurb: string; build: (net: RawNetwork) => Intervention[] }

const pick = (net: RawNetwork, f: (l: RawNetwork['links'][number], i: number) => boolean) =>
  net.links.flatMap((l, i) => (f(l, i) ? [i] : []));
const mid = (l: RawNetwork['links'][number]) => l.g[Math.floor(l.g.length / 2)];

export const PRESETS: Preset[] = [
  {
    id: 'bill212',
    title: 'Remove the Bloor, Yonge & University bike lanes',
    blurb: 'The removal Ontario’s Bill 212 (2024) called for: the cycle tracks come out and a general traffic lane goes back in.',
    build: net => [{
      kind: 'remove_bike', label: 'Remove bike lanes: Bloor, Yonge, University',
      links: pick(net, l => ['Bloor St W', 'Bloor St E', 'Yonge St', 'University Ave'].includes(l.n) && (l.bk === 'P' || l.bk === 'L') && mid(l)[1] < 43.72),
    }],
  },
  {
    id: 'king',
    title: 'End the King St transit priority corridor',
    blurb: 'Re-open King St between Bathurst and Jarvis to through traffic, as it was before the 2017 pilot.',
    build: net => [{ kind: 'remove_transit_priority', label: 'Re-open King St to through traffic', links: pick(net, l => l.tp === 1) }],
  },
  {
    id: 'dundas505',
    title: 'Transit lanes for the 505 Dundas streetcar',
    blurb: 'Convert a general lane (or ban through traffic where there is only one) along Dundas St where the 505 runs.',
    build: net => [{ kind: 'transit_lane', label: 'Transit priority: Dundas St (505)', links: pick(net, l => /^Dundas St [EW]$/.test(l.n) && l.tr.includes('505')) }],
  },
  {
    id: 'jane',
    title: 'RapidTO bus lanes on Jane St',
    blurb: 'Red bus-only lanes on Jane St, one of the corridors the City has studied for RapidTO.',
    build: net => [{ kind: 'transit_lane', label: 'Bus lanes: Jane St', links: pick(net, l => l.n === 'Jane St' && l.c === 'MA') }],
  },
  {
    id: 'yonge-north',
    title: 'Protected bike lanes on Yonge St, Bloor to Steeles',
    blurb: 'Extend cycle tracks the length of Yonge St north of Bloor, taking one lane each way.',
    build: net => [{ kind: 'add_protected_bike', label: 'Cycle tracks: Yonge St north', links: pick(net, l => l.n === 'Yonge St' && mid(l)[1] > 43.671 && l.bk !== 'P') }],
  },
  {
    id: 'vz40',
    title: 'Vision Zero: 40 km/h on every arterial south of Bloor',
    blurb: 'Lower the limit on the remaining 50 km/h arterials in the old city core.',
    build: net => [{
      kind: 'speed_40', label: '40 km/h: arterials south of Bloor',
      links: pick(net, l => (l.c === 'MA' || l.c === 'mA') && mid(l)[1] < 43.668 && mid(l)[0] > -79.47 && mid(l)[0] < -79.30),
    }],
  },
];
