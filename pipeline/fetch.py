"""Download the raw Toronto Open Data inputs into data/raw/.

Resources are resolved by name through the CKAN API, so the script keeps
working when the City republishes a dataset with new resource ids.

    python3 pipeline/fetch.py            # download anything missing
    python3 pipeline/fetch.py --force    # re-download everything
"""
from __future__ import annotations

import json
import sys
import urllib.request
from pathlib import Path

CKAN = "https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action"
RAW = Path(__file__).resolve().parent.parent / "data" / "raw"

# local file name -> (CKAN package id, resource name)
SOURCES = {
    "gtfs.zip": ("ttc-routes-and-schedules", "TTC Routes and Schedules Data"),
    "cycling.geojson": ("cycling-network", "cycling-network - 4326.geojson"),
    "ksi.csv": (
        "motor-vehicle-collisions-involving-killed-or-seriously-injured-persons",
        "Motor Vehicle Collisions with KSI Data - 4326.csv",
    ),
    "tmc_summary.csv": ("traffic-volumes-at-intersections-for-all-modes", "tmc_summary_data.csv"),
    "tmc_raw_2020s.csv": ("traffic-volumes-at-intersections-for-all-modes", "tmc_raw_data_2020_2029.csv"),
    "signals.geojson": ("traffic-signals-tabular", "Traffic Signal - 4326.geojson"),
    "centreline.geojson": ("toronto-centreline-tcl", "Centreline - Version 2 - 4326.geojson"),
}


def resource_url(package: str, name: str) -> str:
    with urllib.request.urlopen(f"{CKAN}/package_show?id={package}", timeout=60) as r:
        pkg = json.load(r)["result"]
    for res in pkg["resources"]:
        if res["name"] == name:
            return res["url"]
    raise SystemExit(f"resource {name!r} not found in {package}")


def main() -> None:
    force = "--force" in sys.argv
    RAW.mkdir(parents=True, exist_ok=True)
    for fname, (pkg, name) in SOURCES.items():
        dest = RAW / fname
        if dest.exists() and not force:
            print(f"  have {fname}")
            continue
        url = resource_url(pkg, name)
        print(f"  get  {fname}  <- {pkg}")
        tmp = dest.with_suffix(dest.suffix + ".part")
        urllib.request.urlretrieve(url, tmp)
        tmp.rename(dest)
    print("done")


if __name__ == "__main__":
    main()
