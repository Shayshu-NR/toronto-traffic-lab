# Toronto Traffic Lab

An interactive map of how Toronto moves, built entirely from the City of Toronto's
open data. You can see the transit and cycling network, watch a weekday of TTC
service, find choke points and collision hotspots, and change streets (bike lanes,
transit lanes, speed limits, lane changes) in a traffic model that reports what happens.

| Tab | What it shows | Source |
|---|---|---|
| **Network** | Subway, LRT, streetcar and bus routes; cycle tracks, painted lanes and trails; how the bike grid grew year by year | TTC GTFS, Cycling Network |
| **Day** | Animated trains and streetcars from the weekday schedule; vehicle, cyclist and pedestrian volumes at ~4,300 intersections every 15 minutes; 25 years of counts | TTC GTFS, Traffic Volumes at Intersections (TMC) |
| **Choke points** | Modelled road bottlenecks (vehicle-hours of delay), the slowest scheduled streetcar and bus stretches, and the busiest counted intersections | Model, GTFS, TMC |
| **Safety** | Every killed-or-seriously-injured (KSI) collision since 2006, filterable by road user, year and severity, plus ranked hotspots | Motor Vehicle Collisions with KSI Data |
| **Simulate** | Presets (e.g. removing the Bloor/Yonge/University bike lanes, ending the King St priority corridor, RapidTO on Jane) or your own edits on any arterial; compares delay, speed, congestion, mode shift, transit delay and expected KSI against today | Model |

## Run it

Requires Node 22+ and Python 3.11+ with `numpy` and `pandas`.

```bash
cd web
npm install
npm run data      # download raw data (~270 MB), build web/public/data, calibrate the model
npm run dev       # http://localhost:5173
```

The processed data in `web/public/data/` is committed, so `npm install && npm run dev`
works without the download. The data steps can also be run one at a time:

```bash
npm run data:fetch   # pipeline/fetch.py   -> data/raw/        (resolves resources by name via the CKAN API)
npm run data:build   # pipeline/build.py   -> web/public/data/ (GTFS, cycling, KSI, counts, road network, basemap)
npm run calibrate    # scripts/calibrate.ts -> zones.json + baseline_start.json
npm run smoke        # runs every preset through the simulator in Node and prints the results
```

`npm run build` produces a static site in `web/dist/` (about 16 MB including data) that
runs from any folder or static host. It loads nothing from other servers except Google
Fonts: the basemap is drawn from the City's own centreline file.

## Layout

```
pipeline/fetch.py        download raw datasets from open.toronto.ca (CKAN API)
pipeline/build.py        raw data -> compact JSON for the app
web/src/sim/model.ts     road graph, link capacities, Dijkstra, conjugate Frank-Wolfe assignment
web/src/sim/scenario.ts  interventions, mode shift, safety, transit delay, metrics, bottlenecks
web/src/sim/presets.ts   ready-made scenarios
web/src/sim/worker.ts    runs the simulator in a Web Worker
web/src/main.ts          map (deck.gl), tabs, UI
web/src/charts.ts        small SVG charts
web/scripts/calibrate.ts demand zones + calibration against intersection counts
```

## How the model works

1. **Network.** 18,229 expressway, arterial and collector segments from the Toronto
   Centreline, with one-way directions. Capacity comes from road class (lanes per
   direction × vehicles per lane per hour). It drops where a streetcar runs in the curb
   lane (−15%) or where an existing bike lane took a general lane. Signalized
   intersections (Traffic Signals dataset) add free-flow delay. Bike lanes and transit
   routes are matched to road segments by location, bearing and street name.
2. **Demand.** Car trips for one weekday hour move between ~1.5 km zones and gateways
   where expressways and arterials cross the city limit, using a gravity model. Zone
   weights are calibrated iteratively so that modelled vehicles entering each
   intersection match the City's AM-peak turning-movement counts. The current fit is
   r ≈ 0.55 against ~2,500 arterial intersections, which is enough to compare scenarios
   but not to forecast one intersection. Other hours scale demand by the citywide
   time-of-day profile from the 15-minute counts.
3. **Route choice.** Static user equilibrium with BPR delay curves, solved by
   conjugate Frank-Wolfe. Scenarios warm-start from the baseline. The baseline gets
   the same number of iterations, so leftover convergence drift cancels out of every
   comparison.
4. **Interventions.**
   - Cycle track or painted lane: takes a lane where there are two or more each way;
     otherwise it narrows the road (capacity −8%).
   - Transit lane: takes a lane. On one-lane streets it bans through traffic, as on
     King St.
   - Also available: add or remove a lane, close a street to cars, and 40 or 30 km/h
     limits.
5. **Mode shift.** New protected lanes move a share of short (<8 km) car trips with an
   end within ~1–2 km of the corridor to cycling. Transit lanes do the same for transit
   (<20 km). Removals do the reverse. Both shares can be changed under
   *Assumptions*.
6. **Safety.** Each segment's expected KSI collisions per year blend its 2016+ record
   with a safety performance function (∝ length × volume^0.8, calibrated per road
   class). Design changes apply crash-modification factors:
   - Road diet (2→1 lanes each way): ≈ −20%
   - Protected lane: −15%
   - Painted lane: −7%
   - Speed: Nilsson power model on mean speed
7. **Transit.** Buses and streetcars on mapped street segments run at congested car
   speed unless they have a priority lane. Route-level minutes and rider-hours (using
   the riders-per-vehicle assumption) are compared to today.

### Limits

It is a one-hour, macroscopic planning sketch. It doesn't model:

- signal timing, turn restrictions, parking or queue spillback
- induced demand
- reliability benefits of transit lanes, beyond removing congestion delay
- detailed land use, since demand comes from a calibrated gravity model rather than
  population and employment data

The 1.5 km zones put traffic onto a few connector intersections, and gateway roads
(Steeles, Highway 427) carry approximate cross-boundary volumes. Treat results as
directional: compare scenarios with each other rather than reading a single number
as a forecast.

## Data

All from [open.toronto.ca](https://open.toronto.ca) under the Open Government Licence – Toronto:
TTC Routes and Schedules (GTFS), Cycling Network, Traffic Volumes at Intersections for
All Modes, Motor Vehicle Collisions involving Killed or Seriously Injured Persons, Toronto
Centreline (TCL), Traffic Signals. Most refresh daily or monthly: re-run `npm run data`
to update.

The weekday schedule is the TTC's current GTFS service (`service_id` 1). It reflects
detours in effect when it was downloaded, such as the 501 Queen diversion downtown.
