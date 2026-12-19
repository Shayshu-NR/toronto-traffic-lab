"""Turn raw Toronto Open Data into compact, map-ready files for the web app.

    python3 pipeline/build.py

Inputs : data/raw/*            (see pipeline/fetch.py)
Outputs: web/public/data/*.json

Every output is plain JSON with coordinates rounded to ~1 m so the whole
bundle stays small enough to ship as static files.
"""
from __future__ import annotations

import json
import math
import re
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
OUT = ROOT / "web" / "public" / "data"

WEEKDAY_SERVICE = "1"  # TTC GTFS: service_id 1 runs Monday-Friday
LAT0 = 43.7
M_PER_DEG_LAT = 111_320.0
M_PER_DEG_LON = 111_320.0 * math.cos(math.radians(LAT0))


# --------------------------------------------------------------------------- utils
def r5(x: float) -> float:
    return round(float(x), 5)


def to_xy(lon, lat):
    """Local equirectangular metres; accurate to <0.5% across Toronto."""
    return (np.asarray(lon) + 79.4) * M_PER_DEG_LON, (np.asarray(lat) - LAT0) * M_PER_DEG_LAT


def simplify(coords: list[list[float]], tol_m: float) -> list[list[float]]:
    """Douglas-Peucker on lon/lat using local metres."""
    if len(coords) <= 2:
        return [[r5(x), r5(y)] for x, y in coords]
    a = np.asarray(coords, dtype=float)
    x, y = to_xy(a[:, 0], a[:, 1])
    keep = np.zeros(len(a), dtype=bool)
    keep[0] = keep[-1] = True
    stack = [(0, len(a) - 1)]
    while stack:
        i, j = stack.pop()
        if j <= i + 1:
            continue
        dx, dy = x[j] - x[i], y[j] - y[i]
        seg = dx * dx + dy * dy
        px, py = x[i + 1 : j] - x[i], y[i + 1 : j] - y[i]
        if seg == 0:
            d = np.hypot(px, py)
        else:
            d = np.abs(px * dy - py * dx) / math.sqrt(seg)
        k = int(np.argmax(d))
        if d[k] > tol_m:
            m = i + 1 + k
            keep[m] = True
            stack += [(i, m), (m, j)]
    return [[r5(p[0]), r5(p[1])] for p in a[keep]]


def line_length_m(coords) -> float:
    a = np.asarray(coords, dtype=float)
    x, y = to_xy(a[:, 0], a[:, 1])
    return float(np.hypot(np.diff(x), np.diff(y)).sum())


def bearing(coords) -> float:
    """Undirected bearing in degrees [0, 180) of a polyline's chord."""
    (x0, y0), (x1, y1) = coords[0], coords[-1]
    dx, dy = (x1 - x0) * M_PER_DEG_LON, (y1 - y0) * M_PER_DEG_LAT
    return math.degrees(math.atan2(dy, dx)) % 180.0


def angle_diff(a: float, b: float) -> float:
    d = abs(a - b) % 180.0
    return min(d, 180.0 - d)


class SegmentIndex:
    """Grid index over many polyline segments for nearest-line queries."""

    def __init__(self, lines: list[list[list[float]]], cell_m: float = 60.0):
        self.cell = cell_m
        xs0, ys0, xs1, ys1, owner = [], [], [], [], []
        for idx, line in enumerate(lines):
            a = np.asarray(line, dtype=float)
            x, y = to_xy(a[:, 0], a[:, 1])
            xs0 += list(x[:-1]); ys0 += list(y[:-1]); xs1 += list(x[1:]); ys1 += list(y[1:])
            owner += [idx] * (len(a) - 1)
        self.x0, self.y0 = np.array(xs0), np.array(ys0)
        self.x1, self.y1 = np.array(xs1), np.array(ys1)
        self.owner = np.array(owner)
        self.grid: dict[tuple[int, int], list[int]] = defaultdict(list)
        for s in range(len(self.owner)):
            cx0, cx1 = sorted((int(self.x0[s] // cell_m), int(self.x1[s] // cell_m)))
            cy0, cy1 = sorted((int(self.y0[s] // cell_m), int(self.y1[s] // cell_m)))
            for cx in range(cx0, cx1 + 1):
                for cy in range(cy0, cy1 + 1):
                    self.grid[(cx, cy)].append(s)

    def near(self, lon: float, lat: float, radius_m: float) -> dict[int, float]:
        """Owner index -> distance (m) for every line within radius."""
        px, py = to_xy(lon, lat)
        px, py = float(px), float(py)
        r = int(math.ceil(radius_m / self.cell))
        cx, cy = int(px // self.cell), int(py // self.cell)
        cand = set()
        for i in range(cx - r, cx + r + 1):
            for j in range(cy - r, cy + r + 1):
                cand.update(self.grid.get((i, j), ()))
        if not cand:
            return {}
        s = np.fromiter(cand, dtype=int)
        x0, y0, x1, y1 = self.x0[s], self.y0[s], self.x1[s], self.y1[s]
        dx, dy = x1 - x0, y1 - y0
        L = dx * dx + dy * dy
        t = np.clip(np.where(L > 0, ((px - x0) * dx + (py - y0) * dy) / np.where(L > 0, L, 1), 0), 0, 1)
        d = np.hypot(x0 + t * dx - px, y0 + t * dy - py)
        out: dict[int, float] = {}
        for o, dist in zip(self.owner[s], d):
            if dist <= radius_m and dist < out.get(int(o), 1e9):
                out[int(o)] = float(dist)
        return out


def dump(name: str, obj) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    p = OUT / name
    p.write_text(json.dumps(obj, separators=(",", ":")))
    print(f"  wrote {name:28s} {p.stat().st_size / 1e6:6.2f} MB")


def norm_street(s: str) -> str:
    s = (s or "").upper().strip()
    s = re.sub(r"\b(STREET)\b", "ST", s)
    s = re.sub(r"\b(AVENUE)\b", "AVE", s)
    s = re.sub(r"\b(ROAD)\b", "RD", s)
    s = re.sub(r"\b(DRIVE)\b", "DR", s)
    s = re.sub(r"\b(BOULEVARD)\b", "BLVD", s)
    s = re.sub(r"\s+(E|W|N|S)$", "", s)
    return s


# --------------------------------------------------------------------------- transit
def build_transit():
    print("transit (GTFS)")
    z = zipfile.ZipFile(RAW / "gtfs.zip")
    routes = pd.read_csv(z.open("routes.txt"), dtype={"route_id": str})
    trips = pd.read_csv(z.open("trips.txt"), dtype={"route_id": str, "service_id": str, "trip_id": str, "shape_id": str})
    stops = pd.read_csv(z.open("stops.txt"), dtype={"stop_id": str})
    shapes = pd.read_csv(z.open("shapes.txt"), dtype={"shape_id": str})

    trips = trips[trips.service_id == WEEKDAY_SERVICE]
    routes = routes[routes.route_id.isin(trips.route_id.unique())].copy()
    mode_of = {0: "streetcar", 1: "subway", 3: "bus"}
    routes["mode"] = routes.route_type.map(mode_of)
    # Lines 5 and 6 are typed as streetcars (0) in TTC GTFS; call them LRT.
    routes.loc[routes.route_short_name.astype(str).isin(["5", "6"]), "mode"] = "lrt"
    routes["night"] = routes.route_short_name.astype(str).str.match(r"^3\d\d$")

    # ---- route shapes: the busiest shape per route/direction
    shape_pts = {sid: g.sort_values("shape_pt_sequence")[["shape_pt_lon", "shape_pt_lat"]].values.tolist()
                 for sid, g in shapes.groupby("shape_id")}
    feats = []
    route_shapes: dict[str, list] = {}
    for rid, g in trips.groupby("route_id"):
        r = routes[routes.route_id == rid].iloc[0]
        top = g.groupby(["direction_id", "shape_id"]).size().reset_index(name="n")
        top = top.sort_values("n", ascending=False).drop_duplicates("direction_id")
        for sid in top.shape_id:
            tol = 4.0 if r["mode"] != "bus" else 8.0
            coords = simplify(shape_pts[sid], tol)
            route_shapes.setdefault(rid, []).append(coords)
        # keep one direction for drawing (directions overlap)
        feats.append({
            "type": "Feature",
            "properties": {
                "id": rid, "name": f"{r.route_short_name} {r.route_long_name}", "mode": r["mode"],
                "color": f"#{r.route_color}" if isinstance(r.route_color, str) else "#888888",
                "night": bool(r.night), "trips": int(len(g)),
            },
            "geometry": {"type": "LineString", "coordinates": route_shapes[rid][0]},
        })
    dump("transit_routes.json", {"type": "FeatureCollection", "features": feats})

    # ---- stop_times for weekday trips (streamed; the file is ~300 MB)
    keep_trips = set(trips.trip_id)
    parts = []
    for chunk in pd.read_csv(z.open("stop_times.txt"), chunksize=1_000_000,
                             usecols=["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"],
                             dtype={"trip_id": str, "stop_id": str}):
        parts.append(chunk[chunk.trip_id.isin(keep_trips)])
    st = pd.concat(parts)

    def secs(s: pd.Series) -> np.ndarray:
        p = s.str.split(":", expand=True).astype(int)
        return (p[0] * 3600 + p[1] * 60 + p[2]).values

    st["arr"] = secs(st.arrival_time)
    st["dep"] = secs(st.departure_time)
    st = st.merge(trips[["trip_id", "route_id", "direction_id"]], on="trip_id")
    st = st.merge(routes[["route_id", "mode"]], on="route_id")
    st = st.merge(stops[["stop_id", "stop_lat", "stop_lon"]], on="stop_id")
    st = st.sort_values(["trip_id", "stop_sequence"])
    print(f"  weekday stop events: {len(st):,}")

    # ---- animated vehicles: rail trips only (subway, streetcar, LRT)
    rail = st[st["mode"] != "bus"]
    rail_stops = rail[["stop_id", "stop_lon", "stop_lat"]].drop_duplicates("stop_id").reset_index(drop=True)
    sidx = {s: i for i, s in enumerate(rail_stops.stop_id)}
    rail_routes = sorted(rail.route_id.unique(), key=lambda x: int(x))
    ridx = {r: i for i, r in enumerate(rail_routes)}
    trip_list = []
    for tid, g in rail.groupby("trip_id", sort=False):
        t = g.arr.values.tolist()
        trip_list.append([ridx[g.route_id.iat[0]], [sidx[s] for s in g.stop_id], [int(v) for v in t]])
    rr = routes.set_index("route_id")
    dump("transit_trips.json", {
        "routes": [{"id": r, "name": f"{rr.at[r, 'route_short_name']} {rr.at[r, 'route_long_name']}",
                    "mode": rr.at[r, "mode"], "color": f"#{rr.at[r, 'route_color']}"} for r in rail_routes],
        "stops": [[r5(a), r5(b)] for a, b in zip(rail_stops.stop_lon, rail_stops.stop_lat)],
        "trips": trip_list,
    })

    # ---- scheduled stop-to-stop speeds by time period, all modes
    st["n_stop"] = st.groupby("trip_id").stop_id.shift(-1)
    st["n_arr"] = st.groupby("trip_id").arr.shift(-1)
    st["n_lat"] = st.groupby("trip_id").stop_lat.shift(-1)
    st["n_lon"] = st.groupby("trip_id").stop_lon.shift(-1)
    # the first and last hop of a trip hide terminal layover/recovery time: skip them
    first = st.groupby("trip_id").stop_sequence.transform("min")
    last = st.groupby("trip_id").stop_sequence.transform("max")
    st["n_seq"] = st.groupby("trip_id").stop_sequence.shift(-1)
    st = st[(st.stop_sequence != first) & (st.n_seq != last)]
    seg = st.dropna(subset=["n_stop"]).copy()
    x0, y0 = to_xy(seg.stop_lon.values, seg.stop_lat.values)
    x1, y1 = to_xy(seg.n_lon.values, seg.n_lat.values)
    seg["dist"] = np.hypot(x1 - x0, y1 - y0) * 1.08  # chord -> street distance
    seg["dt"] = seg.n_arr - seg.dep
    seg = seg[(seg.dt > 0) & (seg.dist > 30)]
    seg["hour"] = (seg.dep // 3600) % 24
    periods = {"am": (7, 9), "mid": (10, 15), "pm": (16, 18), "eve": (19, 22)}
    seg["period"] = None
    for p, (h0, h1) in periods.items():
        seg.loc[(seg.hour >= h0) & (seg.hour <= h1), "period"] = p
    seg = seg.dropna(subset=["period"])
    agg = seg.groupby(["route_id", "stop_id", "n_stop", "period"]).agg(
        dist=("dist", "first"), dt=("dt", "median"), n=("dt", "size"),
        a_lon=("stop_lon", "first"), a_lat=("stop_lat", "first"), b_lon=("n_lon", "first"), b_lat=("n_lat", "first"),
    ).reset_index()
    agg["kmh"] = agg.dist / agg.dt * 3.6
    pv = agg.pivot_table(index=["route_id", "stop_id", "n_stop"], columns="period", values=["kmh", "n"]).reset_index()
    geo = agg.drop_duplicates(["route_id", "stop_id", "n_stop"]).set_index(["route_id", "stop_id", "n_stop"])
    stop_name = dict(zip(stops.stop_id, stops.stop_name.str.title()))
    out_seg = []
    for _, row in pv.iterrows():
        key = (row[("route_id", "")], row[("stop_id", "")], row[("n_stop", "")])
        g = geo.loc[key]
        mode = rr.at[key[0], "mode"]
        if mode == "subway":
            continue  # grade separated: not a street choke point
        spd = [None if pd.isna(row[("kmh", p)]) else round(float(row[("kmh", p)]), 1) for p in periods]
        trips_hr = [0 if pd.isna(row[("n", p)]) else round(float(row[("n", p)]) / (periods[p][1] - periods[p][0] + 1), 1)
                    for p in periods]
        out_seg.append([key[0], mode[0], r5(g.a_lon), r5(g.a_lat), r5(g.b_lon), r5(g.b_lat), round(float(g.dist)), spd, trips_hr,
                        stop_name.get(key[1], ""), stop_name.get(key[2], "")])
    dump("transit_speeds.json", {"periods": list(periods), "fields": ["route", "mode", "alon", "alat", "blon", "blat", "dist_m", "kmh", "trips_per_hr", "from_stop", "to_stop"],
                                  "routes": {r: f"{rr.at[r, 'route_short_name']} {rr.at[r, 'route_long_name']}" for r in rr.index},
                                  "rows": out_seg})

    # route-level weekday frequency (used by the simulator)
    freq = {}
    for rid, g in seg.groupby("route_id"):
        first = g.drop_duplicates("trip_id")
        freq[rid] = {p: round(float((first.period == p).sum()) / (periods[p][1] - periods[p][0] + 1), 2) for p in periods}
    return routes, route_shapes, freq


# --------------------------------------------------------------------------- cycling
BIKE_CLASS = {
    "Cycle Track": "protected", "Bi-Directional Cycle Track": "protected", "Cycle Track - Contraflow": "protected",
    "Bike Lane": "painted", "Bike Lane - Buffered": "painted", "Bike Lane - Contraflow": "painted",
    "Multi-Use Trail": "trail", "Multi-Use Trail - Entrance": "trail", "Multi-Use Trail - Boulevard": "trail",
    "Multi-Use Trail - Existing Connector": "trail", "Multi-Use Trail - Connector": "trail", "Park Road": "trail",
}


def build_cycling():
    print("cycling network")
    d = json.loads((RAW / "cycling.geojson").read_text())
    feats, lines, meta = [], [], []
    for f in d["features"]:
        p = f["properties"]
        cls = BIKE_CLASS.get(p["INFRA_HIGHORDER"], "shared")
        year = p.get("UPGRADED") or p.get("INSTALLED") or 0
        g = f["geometry"]
        parts = g["coordinates"] if g["type"] == "MultiLineString" else [g["coordinates"]]
        for part in parts:
            c = simplify(part, 3.0)
            if len(c) < 2:
                continue
            feats.append({"type": "Feature", "properties": {
                "name": p["STREET_NAME"], "from": p["FROM_STREET"], "to": p["TO_STREET"], "type": p["INFRA_HIGHORDER"],
                "cls": cls, "installed": int(p.get("INSTALLED") or 0), "upgraded": int(p.get("UPGRADED") or 0),
                "km": round(line_length_m(c) / 1000, 3)}, "geometry": {"type": "LineString", "coordinates": c}})
            lines.append(c)
            meta.append((cls, norm_street(p["STREET_NAME"]), int(year)))
    dump("cycling.json", {"type": "FeatureCollection", "features": feats})
    return lines, meta


# --------------------------------------------------------------------------- KSI collisions
def build_ksi():
    print("KSI collisions")
    k = pd.read_csv(RAW / "ksi.csv", low_memory=False)
    k = k[k.acclass.isin(["Fatal Injury", "Non-Fatal Injury"])]
    k["fatal_person"] = k.injury.eq("Fatal")
    k["major_person"] = k.injury.eq("Major")
    flags = ["pedestrian", "cyclist", "motorcyclist", "aggressive", "distracted", "red_light", "older_adult", "heavy_truck"]
    for f in flags:
        k[f] = k[f].astype(str).str.lower().eq("true")
    g = k.groupby("collision_id").agg(
        date=("accdate", "first"), lon=("longitude", "first"), lat=("latitude", "first"),
        cls=("acclass", "first"), road=("road_class", "first"), st1=("stname1", "first"), st2=("stname2", "first"),
        light=("light", "first"), killed=("fatal_person", "sum"), major=("major_person", "sum"),
        hood=("neighbourhood", "first"), **{f: (f, "max") for f in flags},
    ).reset_index()
    g = g.dropna(subset=["lon", "lat"])
    g["year"] = g.date.str[:4].astype(int)
    g["hour"] = g.date.str[11:13].astype(int)
    g["fatal"] = g.cls.eq("Fatal Injury")
    bits = sum(g[f].astype(int) * (1 << i) for i, f in enumerate(flags))
    rows = [[r5(a), r5(b), int(y), int(h), int(f), int(kill), int(maj), int(bt)]
            for a, b, y, h, f, kill, maj, bt in zip(g.lon, g.lat, g.year, g.hour, g.fatal, g.killed, g.major, bits)]
    dump("ksi.json", {"fields": ["lon", "lat", "year", "hour", "fatal", "killed", "major_injured", "flags"],
                      "flags": flags, "rows": rows})

    # hotspots: greedy clustering within 40 m of the densest points
    x, y = to_xy(g.lon.values, g.lat.values)
    cell = 40.0
    grid = defaultdict(list)
    for i, (a, b) in enumerate(zip(x, y)):
        grid[(int(a // cell), int(b // cell))].append(i)
    density = np.zeros(len(g), dtype=int)
    for i, (a, b) in enumerate(zip(x, y)):
        ci, cj = int(a // cell), int(b // cell)
        for di in (-1, 0, 1):
            for dj in (-1, 0, 1):
                for j in grid.get((ci + di, cj + dj), ()):
                    if (x[j] - a) ** 2 + (y[j] - b) ** 2 <= cell * cell:
                        density[i] += 1
    taken = np.zeros(len(g), dtype=bool)
    hotspots = []
    for i in np.argsort(-density):
        if taken[i] or density[i] < 3:
            continue
        ci, cj = int(x[i] // cell), int(y[i] // cell)
        members = [j for di in (-1, 0, 1) for dj in (-1, 0, 1) for j in grid.get((ci + di, cj + dj), ())
                   if not taken[j] and (x[j] - x[i]) ** 2 + (y[j] - y[i]) ** 2 <= cell * cell]
        taken[members] = True
        m = g.iloc[members]
        names = Counter()
        for a, b in zip(m.st1.fillna(""), m.st2.fillna("")):
            if a and b:
                names[" & ".join(sorted([a.title(), b.title()]))] += 1
            elif a:
                names[a.title()] += 1
        hotspots.append({
            "lon": r5(m.lon.mean()), "lat": r5(m.lat.mean()), "name": names.most_common(1)[0][0] if names else "Unknown",
            "collisions": int(len(m)), "fatal": int(m.fatal.sum()), "killed": int(m.killed.sum()),
            "pedestrian": int(m.pedestrian.sum()), "cyclist": int(m.cyclist.sum()),
            "recent": int((m.year >= 2016).sum()), "years": [int(m.year.min()), int(m.year.max())],
            "hood": Counter(m.hood.dropna()).most_common(1)[0][0] if m.hood.notna().any() else "",
        })
    hotspots.sort(key=lambda h: (-(h["fatal"] * 3 + h["collisions"]), -h["collisions"]))
    dump("ksi_hotspots.json", hotspots[:150])
    return g


# --------------------------------------------------------------------------- traffic counts
def build_counts():
    print("traffic counts (TMC)")
    s = pd.read_csv(RAW / "tmc_summary.csv")
    s = s.dropna(subset=["longitude", "latitude"])
    s["year"] = s.count_date.str[:4].astype(int)
    # latest count per location
    latest = s.sort_values("count_date").drop_duplicates("centreline_id", keep="last")
    loc = []
    for r in latest.itertuples():
        loc.append([int(r.centreline_id), r.location_name, r5(r.longitude), r5(r.latitude), r.count_date,
                    int(r.total_vehicle), int(r.total_bike), int(r.total_pedestrian),
                    int(r.am_peak_vehicle), int(r.pm_peak_vehicle), str(r.count_duration)])
    # year-over-year at locations counted repeatedly (8-hour counts only, comparable)
    eight = s[s.count_duration.astype(str).str.startswith("8")]
    yearly = eight.groupby("year").agg(n=("total_vehicle", "size"), veh=("total_vehicle", "median"),
                                       bike=("total_bike", "median"), ped=("total_pedestrian", "median"),
                                       am=("am_peak_vehicle", "median"), pm=("pm_peak_vehicle", "median")).reset_index()
    yearly = yearly[yearly.year >= 1990]
    hist = {}
    for cid, g in s.groupby("centreline_id"):
        if len(g) > 1:
            g = g.sort_values("count_date")
            hist[int(cid)] = [[d, int(v), int(b), int(p)] for d, v, b, p in
                              zip(g.count_date, g.total_vehicle, g.total_bike, g.total_pedestrian)]

    # 15-minute time-of-day profiles from the 2020s raw counts
    cols_v = [f"{d}_appr_{m}_{t}" for d in "nsew" for m in ("cars", "truck", "bus") for t in "rtl"]
    cols_b = [f"{d}_appr_bike" for d in "nsew"]
    cols_p = [f"{d}_appr_peds" for d in "nsew"]
    raw = pd.read_csv(RAW / "tmc_raw_2020s.csv", usecols=["count_id", "count_date", "centreline_id", "longitude",
                                                           "latitude", "location_name", "start_time"] + cols_v + cols_b + cols_p)
    raw["veh"] = raw[cols_v].sum(axis=1)
    raw["bike"] = raw[cols_b].sum(axis=1)
    raw["ped"] = raw[cols_p].sum(axis=1)
    t = pd.to_datetime(raw.start_time)
    raw["bin"] = ((t.dt.hour - 6) * 4 + t.dt.minute // 15)
    raw = raw[(raw.bin >= 0) & (raw.bin < 56)]  # 06:00 - 20:00
    last = raw.groupby("centreline_id").count_date.transform("max")
    raw = raw[raw.count_date == last]
    prof = []
    for (cid, date), g in raw.groupby(["centreline_id", "count_date"]):
        v = np.full(56, -1, dtype=int); b = np.full(56, -1, dtype=int); p = np.full(56, -1, dtype=int)
        gg = g.groupby("bin")[["veh", "bike", "ped"]].sum()
        v[gg.index] = gg.veh; b[gg.index] = gg.bike; p[gg.index] = gg.ped
        r = g.iloc[0]
        prof.append([int(cid), r.location_name, r5(r.longitude), r5(r.latitude), date, v.tolist(), b.tolist(), p.tolist()])
    # city-wide average profile normalised to the AM peak hour
    allv = np.array([p[5] for p in prof], dtype=float)
    allv[allv < 0] = np.nan
    mean = np.nanmean(allv, axis=0)
    hourly = np.array([np.nansum(mean[i:i + 4]) if i <= 52 and not np.isnan(mean[i:i + 4]).any() else np.nan for i in range(56)])
    am_peak = np.nanmax(hourly[:16])
    profile = [round(float(h / am_peak), 3) if not math.isnan(h) else None for h in hourly]
    dump("counts.json", {"fields": ["id", "name", "lon", "lat", "date", "veh", "bike", "ped", "am_peak", "pm_peak", "duration"],
                         "rows": loc, "history": hist,
                         "yearly": yearly.round(0).astype(int).to_dict(orient="records")})
    dump("count_profiles.json", {"start": "06:00", "bin_minutes": 15, "fields": ["id", "name", "lon", "lat", "date", "veh", "bike", "ped"],
                                 "rows": prof, "citywide_hour_factor": profile})
    return latest, profile


# --------------------------------------------------------------------------- road network
ROAD_CLASSES = {
    # class: (lanes per direction, veh/hr/lane, free-flow km/h)
    "Expressway": (3, 1900, 90),
    "Expressway Ramp": (1, 1500, 60),
    "Major Arterial": (2, 850, 50),
    "Major Arterial Ramp": (1, 900, 40),
    "Minor Arterial": (1, 900, 45),
    "Collector": (1, 750, 40),
    "Collector Ramp": (1, 700, 35),
}
# Streets where the streetcar runs in its own right-of-way, not in a traffic lane.
RESERVED_ROW = {"Spadina Ave", "St Clair Ave W", "St Clair Ave E", "Queens Quay W", "Queens Quay E", "The Queensway"}
SHORT = {"Expressway": "X", "Expressway Ramp": "XR", "Major Arterial": "MA", "Major Arterial Ramp": "MR",
         "Minor Arterial": "mA", "Collector": "C", "Collector Ramp": "CR"}


def build_network(bike_lines, bike_meta, route_shapes, routes, freq, ksi, counts_latest):
    print("road network")
    d = json.loads((RAW / "centreline.geojson").read_text())
    segs = []
    for f in d["features"]:
        p = f["properties"]
        if p["FEATURE_CODE_DESC"] not in ROAD_CLASSES:
            continue
        g = f["geometry"]
        coords = g["coordinates"][0] if g["type"] == "MultiLineString" else g["coordinates"]
        if g["type"] == "MultiLineString" and len(g["coordinates"]) > 1:
            coords = [c for part in g["coordinates"] for c in part]
        segs.append({"id": p["CENTRELINE_ID"], "name": p["LINEAR_NAME_FULL"], "cls": p["FEATURE_CODE_DESC"],
                     "a": p["FROM_INTERSECTION_ID"], "b": p["TO_INTERSECTION_ID"], "ow": p["ONEWAY_DIR_CODE"] or 0,
                     "coords": coords})
    print(f"  {len(segs):,} road segments")

    # largest connected component (undirected)
    parent = {}

    def find(u):
        while parent.setdefault(u, u) != u:
            parent[u] = parent[parent[u]]
            u = parent[u]
        return u

    for s in segs:
        parent[find(s["a"])] = find(s["b"])
    comp = Counter(find(s["a"]) for s in segs)
    main = comp.most_common(1)[0][0]
    segs = [s for s in segs if find(s["a"]) == main]
    print(f"  {len(segs):,} in largest component")

    # ---- tag bike infrastructure (spatial + name match)
    bidx = SegmentIndex(bike_lines, 50.0)
    rank = {"protected": 3, "painted": 2, "trail": 0, "shared": 1}
    for s in segs:
        mid = s["coords"][len(s["coords"]) // 2]
        hits = bidx.near(mid[0], mid[1], 18.0)
        best = None
        nm = norm_street(s["name"])
        for o, dist in hits.items():
            cls, bname, _yr = bike_meta[o]
            if cls == "trail":
                continue
            if bname and nm and bname != nm and dist > 6:
                continue
            if best is None or rank[cls] > rank[best]:
                best = cls
        s["bike"] = best or ""

    # ---- tag surface transit routes that run along each segment
    surf = routes[routes["mode"].isin(["streetcar", "bus", "lrt"]) & ~routes.night]
    lines, owners = [], []
    for rid in surf.route_id:
        for c in route_shapes.get(rid, []):
            lines.append(c)
            owners.append(rid)
    tidx = SegmentIndex(lines, 60.0)
    mode = surf.set_index("route_id")["mode"].to_dict()
    for s in segs:
        c = s["coords"]
        mid = c[len(c) // 2]
        brg = bearing(c)
        found = set()
        for o, dist in tidx.near(mid[0], mid[1], 15.0).items():
            line = lines[o]
            # local bearing of the transit shape near the midpoint
            a = np.asarray(line)
            k = int(np.argmin((a[:, 0] - mid[0]) ** 2 + (a[:, 1] - mid[1]) ** 2))
            k0, k1 = max(0, k - 1), min(len(line) - 1, k + 1)
            if angle_diff(bearing([line[k0], line[k1]]), brg) < 25:
                found.add(owners[o])
        s["transit"] = sorted(found)
        # LRT lines 5/6 run in a reserved right-of-way; only streetcars share the lane
        s["streetcar"] = any(mode[r] == "streetcar" for r in found) and s["name"] not in RESERVED_ROW

    # ---- link-level KSI exposure (2016+ collisions snapped within 30 m)
    lidx = SegmentIndex([s["coords"] for s in segs], 60.0)
    k = ksi[ksi.year >= 2016]
    ksi_count = np.zeros(len(segs))
    for lon, lat in zip(k.lon, k.lat):
        hits = lidx.near(lon, lat, 30.0)
        if hits:
            ksi_count[min(hits, key=hits.get)] += 1
    years = max(1, ksi.year.max() - 2016 + 1)

    # ---- signals at nodes
    sig = json.loads((RAW / "signals.geojson").read_text())
    signal_nodes = {f["properties"]["NODE_ID"] for f in sig["features"] if f["properties"].get("NODE_ID")}

    # ---- King St Transit Priority Corridor: through traffic banned Bathurst <-> Jarvis
    for s in segs:
        lon = s["coords"][len(s["coords"]) // 2][0]
        s["priority"] = bool(re.match(r"^King St [EW]$", s["name"] or "") and -79.4045 < lon < -79.3712)

    # ---- emit links
    nodes: dict[int, list[float]] = {}
    links = []
    for i, s in enumerate(segs):
        c = s["coords"]
        nodes[s["a"]] = [r5(c[0][0]), r5(c[0][1])]
        nodes[s["b"]] = [r5(c[-1][0]), r5(c[-1][1])]
    node_ids = list(nodes)
    nidx = {n: i for i, n in enumerate(node_ids)}
    for i, s in enumerate(segs):
        lanes, cap, ff = ROAD_CLASSES[s["cls"]]
        # existing bike lanes on two-lane arterials already took a general lane
        if s["bike"] in ("protected", "painted") and s["cls"] == "Major Arterial":
            lanes = 1
        links.append({
            "id": s["id"], "n": s["name"], "c": SHORT[s["cls"]], "a": nidx[s["a"]], "b": nidx[s["b"]],
            "ow": s["ow"], "len": round(line_length_m(s["coords"])), "ln": lanes, "cap": cap, "ff": ff,
            "bk": {"protected": "P", "painted": "L", "shared": "S"}.get(s["bike"], ""), "sc": int(s["streetcar"]), "tp": int(s["priority"]),
            "tr": s["transit"], "ksi": round(ksi_count[i] / years, 3),
            "sig": int(s["a"] in signal_nodes) | (int(s["b"] in signal_nodes) << 1),  # bit0: from-node, bit1: to-node
            "g": simplify(s["coords"], 4.0),
        })

    # count stations keyed to network nodes (centreline_type 2 = intersection)
    count_nodes = []
    for r in counts_latest.itertuples():
        if int(r.centreline_type) == 2 and int(r.centreline_id) in nidx and int(r.year) >= 2015:
            count_nodes.append([nidx[int(r.centreline_id)], int(r.am_peak_vehicle), int(r.pm_peak_vehicle), int(r.year)])

    dump("network.json", {
        "classes": {SHORT[k]: {"name": k, "lanes": v[0], "cap": v[1], "ff": v[2]} for k, v in ROAD_CLASSES.items()},
        "nodes": [nodes[n] for n in node_ids], "links": links, "counts": count_nodes,
        "transit_freq": freq, "transit_mode": routes.set_index("route_id")["mode"].to_dict(),
        "transit_name": {r: f"{a} {b}" for r, a, b in zip(routes.route_id, routes.route_short_name, routes.route_long_name)},
        "ksi_years": [2016, int(ksi.year.max())],
    })
    print(f"  {len(links):,} links, {len(nodes):,} nodes, {len(count_nodes):,} count stations, "
          f"{sum(1 for l in links if l['bk'] in ('P', 'L')):,} with bike lanes, {sum(l['sc'] for l in links):,} streetcar")


# --------------------------------------------------------------------------- basemap
BASEMAP_CLASSES = {
    "Local": "street", "Laneway": None, "Access Road": "street", "Other": None,
    "River": "water", "Creek/Tributary": "water", "Major Shoreline": "shore", "Minor Shoreline (Land locked)": "shore",
    "Major Railway": "rail", "Minor Railway": "rail", "Trail": "trail",
}


def build_basemap():
    """Streets, water and rail drawn from the centreline itself: no tile server needed."""
    print("basemap")
    d = json.loads((RAW / "centreline.geojson").read_text())
    out = {"street": [], "water": [], "shore": [], "rail": [], "trail": []}
    tol = {"street": 6.0, "water": 10.0, "shore": 8.0, "rail": 8.0, "trail": 8.0}
    for f in d["features"]:
        k = BASEMAP_CLASSES.get(f["properties"]["FEATURE_CODE_DESC"])
        if not k:
            continue
        g = f["geometry"]
        parts = g["coordinates"] if g["type"] == "MultiLineString" else [g["coordinates"]]
        for part in parts:
            c = simplify(part, tol[k])
            if len(c) >= 2:
                out[k].append(c)
    dump("basemap.json", out)


def main():
    routes, route_shapes, freq = build_transit()
    bike_lines, bike_meta = build_cycling()
    ksi = build_ksi()
    latest, _ = build_counts()
    build_network(bike_lines, bike_meta, route_shapes, routes, freq, ksi, latest)
    build_basemap()


if __name__ == "__main__":
    main()
