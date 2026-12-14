"""Bake PDOK BGT pand footprints beyond the warmup. Run python scripts/bake_buildings.py with Shapely 2."""

import json
import math
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import sleep
from urllib.error import HTTPError

from shapely import set_precision
from shapely.geometry import LineString, Polygon

from bake_warmup_bgt import ACTIVE_FILTER, BGT_BASE, DEG, EARTH_R, ROOT, load_route, project_poly, ring_to_flat


def fetch_tile(bbox):
    url = f"{BGT_BASE}/pand/items?bbox={bbox}&limit=1000&f=json&{ACTIVE_FILTER}"
    features = []
    while url:
        for attempt in range(4):
            try:
                with urllib.request.urlopen(url, timeout=45) as response:
                    page = json.load(response)
                break
            except (HTTPError, TimeoutError) as exc:
                if attempt == 3 or isinstance(exc, HTTPError) and exc.code not in (429, 502, 503, 504):
                    raise
                sleep(2 ** attempt)
        features.extend(page["features"])
        url = next((link["href"] for link in page["links"] if link["rel"] == "next"), None)
    return features


def main():
    pts, distances = load_route()
    lat0, lon0 = pts[0]
    kx = DEG * EARTH_R * math.cos(lat0 * DEG)
    kz = DEG * EARTH_R

    def project(lon, lat):
        return (lon - lon0) * kx, -(lat - lat0) * kz

    data = Path(ROOT, "src", "data")
    warmup = json.loads((data / "onyva27-warmup-bgt.json").read_text())
    existing = [Polygon(list(zip(b["p"][::2], b["p"][1::2]))) for b in warmup["buildings"]]
    start = next(i for i, s in enumerate(distances) if s >= warmup["maxS"] - 300)
    line = LineString(project(lon, lat) for lat, lon in pts[start:])
    radius = 135
    tiles = []
    i = start
    while i < len(pts) - 1:
        j = i + 1
        while j < len(pts) - 1 and distances[j] - distances[i] < 900:
            j += 1
        lats, lons = zip(*pts[i:j + 1])
        tiles.append(f"{min(lons)-radius/kx:.7f},{min(lats)-radius/kz:.7f},"
                     f"{max(lons)+radius/kx:.7f},{max(lats)+radius/kz:.7f}")
        i = j

    seen = set()
    buildings = []
    with ThreadPoolExecutor(max_workers=3) as pool:
        for tile in pool.map(fetch_tile, tiles):
            for feature in tile:
                props = feature["properties"]
                key = props["lokaal_id"]
                if key in seen or props.get("eind_registratie"):
                    continue
                seen.add(key)
                for poly in project_poly(feature["geometry"], project):
                    if poly.area < 12 or line.distance(poly) > radius:
                        continue
                    if line.project(poly.centroid) < 1000 and any(p.contains(poly.representative_point()) for p in existing):
                        continue
                    footprint = set_precision(poly.simplify(0.35, preserve_topology=True), 0.1)
                    h = 3.2 if poly.area < 35 else 5.8 if poly.area < 140 else 7.4 if poly.area < 400 else 9
                    pieces = footprint.geoms if footprint.geom_type == "MultiPolygon" else [footprint]
                    for piece in pieces:
                        if piece.area >= 12:
                            buildings.append({"p": ring_to_flat(piece.exterior.coords), "h": h})
    if not buildings:
        raise ValueError("No active BGT buildings in corridor")
    buildings.sort(key=lambda b: b["p"])
    print(f"{len(buildings)} footprints from {len(tiles)} tiles")
    (data / "onyva27-buildings.json").write_text(json.dumps(buildings, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
