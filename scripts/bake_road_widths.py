"""Bake continuous pavement widths independently of the coarse road material segments."""

import json
import math
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from statistics import median
from urllib.request import urlopen

from shapely import STRtree, get_parts
from shapely.geometry import LineString, Point

from bake_road_profile import ACTIVE_FILTER, BGT_BASE, DEG, EARTH_R, ROOT, load_route, project_geom

STEP = 20


def fetch(bbox, collection="wegdeel"):
    url = f"{BGT_BASE}/{collection}/items?bbox={bbox}&limit=1000&f=json&{ACTIVE_FILTER}"
    items = []
    while url:
        with urlopen(url, timeout=45) as response:
            page = json.load(response)
        items.extend(page["features"])
        url = next((link["href"] for link in page["links"] if link["rel"] == "next"), None)
    return items


def width_at(line, tree, roads):
    sections = []
    for i in tree.query(line):
        shape, kind, level = roads[i]
        for piece in get_parts(shape.intersection(line)):
            if piece.length < 0.05:
                continue
            ends = [line.project(Point(piece.coords[j])) - 12 for j in (0, -1)]
            sections.append((min(ends), max(ends), kind, level))
    if not sections:
        return None
    # BGT splits coloured edge lanes from the centre. Join only touching pieces of
    # the same road type and level, never a parallel cycleway or a motorway below.
    spans = []
    for lo, hi, kind, level in sorted(sections, key=lambda v: (v[2], v[3], v[0])):
        if spans and spans[-1][2:] == (kind, level) and lo <= spans[-1][1] + 0.05:
            spans[-1] = (spans[-1][0], max(hi, spans[-1][1]), kind, level)
        else:
            spans.append((lo, hi, kind, level))
    lo, hi, _, _ = min(spans, key=lambda v: (max(0, v[0], -v[1]), abs(v[0] + v[1])))
    return hi - lo if max(lo, -hi) <= 4 and 1.8 <= hi - lo <= 9 else None


def main():
    points, distances = load_route()
    lat, lon = points[0]
    kz = EARTH_R * DEG
    kx = kz * math.cos(lat * DEG)

    def project(x, y):
        return (x - lon) * kx, (lat - y) * kz

    samples = []
    i = 0
    for s in range(0, int(distances[-1]) + 1, STEP):
        while distances[i + 1] < s:
            i += 1
        t = (s - distances[i]) / (distances[i + 1] - distances[i])
        y, x = (a + (b - a) * t for a, b in zip(points[i], points[i + 1]))
        samples.append(project(x, y))

    boxes = []
    for i in range(0, len(samples), 40):
        xs, zs = zip(*samples[i:i + 41])
        boxes.append(f"{lon+(min(xs)-25)/kx:.7f},{lat-(max(zs)+25)/kz:.7f},"
                     f"{lon+(max(xs)+25)/kx:.7f},{lat-(min(zs)-25)/kz:.7f}")
    roads = []
    seen = set()
    with ThreadPoolExecutor(max_workers=3) as pool:
        for items in pool.map(fetch, boxes):
            for feature in items:
                props = feature["properties"]
                kind = props.get("functie") or ""
                key = props["lokaal_id"]
                # The API filters at the requested survey date; later revisions may have retired this version.
                if key in seen or not kind.startswith(("rijbaan", "fietspad", "woonerf")):
                    continue
                seen.add(key)
                geom = project_geom(feature["geometry"], project)
                roads.append((geom if geom.is_valid else geom.buffer(0), kind, int(props.get("relatieve_hoogteligging") or 0)))

    tree = STRtree([r[0] for r in roads])
    widths = []
    for i, (x, z) in enumerate(samples):
        a, b = samples[max(0, i-1)], samples[min(i+1, len(samples)-1)]
        heading = math.atan2(b[0]-a[0], a[1]-b[1])
        line = LineString([(x+d*math.cos(heading), z+d*math.sin(heading)) for d in (-12, 12)])
        widths.append(width_at(line, tree, roads))
    print(f"{len(widths) - widths.count(None)}/{len(widths)} valid BGT transects")
    # Suppress junction flares. Zero requests the original segment estimate in gaps.
    dm = []
    for i in range(len(widths)):
        nearby = [w for w in widths[max(0, i-2):i+3] if w is not None]
        dm.append(round(10 * median(nearby)) if nearby else 0)
    print(f"{dm.count(0)} stations require the coarse profile after filtering")
    if dm.count(0) > len(dm) * 0.02:
        raise ValueError("Insufficient BGT coverage")
    output = Path(ROOT, "src", "data", "onyva27-road-widths.json")
    output.write_text(json.dumps({"step": STEP, "dm": dm}, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
