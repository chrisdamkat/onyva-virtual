"""Bake RVO BRP field polygons for the route. Run python scripts/bake_fields.py (Shapely 2)."""

import json
import math
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import urlopen

from shapely import get_parts, set_precision
from shapely.geometry import LineString

from bake_warmup_bgt import DEG, EARTH_R, ROOT, load_route, project_poly, ring_to_flat

WFS = ("https://service.pdok.nl/rvo/brpgewaspercelen/wfs/v1_0?service=WFS&version=2.0.0"
       "&request=GetFeature&typeNames=brpgewaspercelen:BrpGewas&outputFormat=application/json"
       "&srsName=EPSG:4326&count=1000")


def fetch(bbox):
    with urlopen(f"{WFS}&bbox={bbox},EPSG:4326", timeout=60) as response:
        items = json.load(response)["features"]
    if len(items) >= 1000:
        raise ValueError(f"Subdivide saturated parcel request: {bbox}")
    return items


def crop_type(name):
    if name.startswith(("Grasland", "Graszaad")):
        return "grass"
    if name.startswith(("Mais", "Maïs")):
        return "maize"
    if name.startswith("Aardappelen"):
        return "potato"
    if name.startswith(("Tarwe", "Gerst", "Rogge", "Haver", "Triticale")):
        return "grain"
    if name.startswith(("Bieten", "Uien", "Asperges", "Prei", "Wortelen", "Suikerbieten")):
        return "rows"
    return None


def main():
    points, _ = load_route()
    lat, lon = points[0]
    kz = DEG * EARTH_R
    kx = kz * math.cos(lat * DEG)

    def project(x, y):
        return (x - lon) * kx, (lat - y) * kz

    route = LineString(project(x, y) for y, x in points)
    corridor = route.simplify(2).buffer(210).simplify(3)
    boxes = []
    for s in range(0, math.ceil(route.length), 2000):
        sample = [route.interpolate(i) for i in range(s, s + 2001, 100)]
        x0, z0, x1, z1 = LineString(sample).bounds
        boxes.append(f"{lat-(z1+270)/kz:.7f},{lon+(x0-270)/kx:.7f},"
                     f"{lat-(z0-270)/kz:.7f},{lon+(x1+270)/kx:.7f}")

    seen = set()
    fields = []
    years = set()
    with ThreadPoolExecutor(max_workers=3) as pool:
        for items in pool.map(fetch, boxes):
            for item in items:
                if item["id"] in seen:
                    continue
                seen.add(item["id"])
                props = item["properties"]
                kind = crop_type(props["gewas"])
                if not kind:
                    continue
                years.add(int(props["jaar"]))
                for poly in project_poly(item["geometry"], project):
                    # Estimate planting direction from the full parcel, before corridor clipping.
                    rect = list(poly.minimum_rotated_rectangle.exterior.coords)
                    a, b = max(zip(rect, rect[1:]), key=lambda pair: math.dist(*pair))
                    angle = round(math.degrees(math.atan2(b[1]-a[1], b[0]-a[0]))) % 180
                    clipped = set_precision(poly.intersection(corridor).simplify(0.65), 0.5)
                    for part in get_parts(clipped):
                        if part.area < 350:
                            continue
                        rings = [ring_to_flat(r.coords) for r in [part.exterior, *part.interiors]]
                        fields.append({"crop": kind, "angle": angle, "rings": rings})
    if not fields or len(years) != 1:
        raise ValueError(f"Expected one BRP crop year, got {years}")
    fields.sort(key=lambda f: f["rings"][0])
    print(years, Counter(f["crop"] for f in fields))
    output = {"year": years.pop(), "fields": fields}
    Path(ROOT, "src", "data", "onyva27-fields.json").write_text(json.dumps(output, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
