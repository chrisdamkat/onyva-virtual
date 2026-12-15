"""Bake BGT yard boundaries near surveyed farm and residential entrances. Requires Shapely 2."""

import json
import math
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from shapely import STRtree, get_parts, set_precision
from shapely.geometry import LineString, Point

from bake_road_widths import fetch
from bake_warmup_bgt import DEG, EARTH_R, ROOT, load_route, project_poly, ring_to_flat


def main():
    data = Path(ROOT, "src", "data")
    pts, _ = load_route()
    lat, lon = pts[0]
    kz = DEG * EARTH_R
    kx = kz * math.cos(lat * DEG)

    def project(x, y):
        return (x-lon)*kx, (lat-y)*kz

    route = LineString(project(x, y) for y, x in pts)
    corridor = route.simplify(1).buffer(50).simplify(1)
    drives = json.loads((data / "onyva27-roadside.json").read_text())["drives"]
    entrances = STRtree([Point(x, z) for x, z, _, _ in drives])
    boxes = []
    for s in range(6600, int(route.length), 800):
        section = LineString(route.interpolate(i) for i in range(s, s+801, 20))
        if not len(entrances.query(section, "dwithin", distance=15)):
            continue
        x0, z0, x1, z1 = section.bounds
        boxes.append(f"{lon+(x0-25)/kx},{lat-(z1+25)/kz},{lon+(x1+25)/kx},{lat-(z0-25)/kz}")

    yards = []
    seen = set()
    with ThreadPoolExecutor(max_workers=3) as pool:
        for items in pool.map(lambda box: fetch(box, "onbegroeidterreindeel"), boxes):
            for f in items:
                props = f["properties"]
                if props["fysiek_voorkomen"] != "erf" or props["lokaal_id"] in seen:
                    continue
                seen.add(props["lokaal_id"])
                for poly in project_poly(f["geometry"], project):
                    if not len(entrances.query(poly, "dwithin", distance=6)):
                        continue
                    clipped = set_precision(poly.intersection(corridor).simplify(0.65), 0.5)
                    for part in get_parts(clipped):
                        if part.area >= 40:
                            yards.append([ring_to_flat(r.coords) for r in [part.exterior, *part.interiors]])
    if not yards:
        raise ValueError("No BGT yards adjacent to entrances")
    print(len(yards), "yard polygons")
    (data / "onyva27-yards.json").write_text(json.dumps(sorted(yards), separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
