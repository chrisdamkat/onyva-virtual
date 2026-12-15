"""Bake roadside AHN crown estimates and BGT entrances. Requires pyproj, Pillow, numpy and Shapely 2."""

import io
import json
import math
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import urlopen

import numpy as np
from PIL import Image
from pyproj import Transformer
from shapely import STRtree
from shapely.geometry import LineString, Point, Polygon

from bake_road_widths import fetch
from bake_road_profile import DEG, EARTH_R, ROOT, load_route, project_geom

DATA = Path(ROOT, "src", "data")
WCS = "https://service.pdok.nl/rws/ahn/wcs/v1_0?service=WCS&version=2.0.1&request=GetCoverage"
# GPX chainages before the collection approach. Include open controls as well as tree avenues.
CENTRES = [11780, 13520, 16270, 22160, 25320, 30930, 36330, 37570, 39220,
           41220, 42350, 43930, 47020, 49420, 55980, 57640, 57940, 58240, 58540]


def raster(layer, x, y):
    url = (f"{WCS}&coverageId={layer}_05m&subset=x({x-180},{x+180})"
           f"&subset=y({y-180},{y+180})&format=image/tiff")
    with urlopen(url, timeout=60) as response:
        a = np.asarray(Image.open(io.BytesIO(response.read())))
    if a.shape != (720, 720):
        raise ValueError(f"Unexpected AHN raster dimensions: {a.shape}")
    return np.where(np.abs(a) < 150, a, np.nan)


def main():
    pts, _ = load_route()
    lat, lon = pts[0]
    kz = DEG * EARTH_R
    kx = kz * math.cos(lat * DEG)

    def project(x, y):
        return (x-lon)*kx, (lat-y)*kz

    route = LineString(project(x, y) for y, x in pts)
    rd = Transformer.from_crs(4326, 28992, always_xy=True)
    buildings = STRtree([Polygon(list(zip(b["p"][::2], b["p"][1::2])))
                         for b in json.loads((DATA / "onyva27-buildings.json").read_text())])

    def survey(centre):
        mid = route.interpolate(centre)
        x, y = map(round, rd.transform(lon+mid.x/kx, lat-mid.y/kz))
        surface, ground = (raster(layer, x, y) for layer in ("dsm", "dtm"))
        # Look for broad elevated patches, not individual lamp posts or roof ridges.
        crowns = []
        for s in range(centre-150, centre+150, 2):
            p, q = route.interpolate(s), route.interpolate(s+2)
            h = math.atan2(q.x-p.x, p.y-q.y)
            for side in (-1, 1):
                offsets = np.arange(3, 10, 0.5) * side
                xs = p.x + offsets * math.cos(h)
                zs = p.y + offsets * math.sin(h)
                east, north = rd.transform(lon+xs/kx, lat-zs/kz)
                i, j = ((y+180-north)*2).astype(int), ((east-x+180)*2).astype(int)
                levels = ground[i, j]
                if not np.isfinite(levels).any():
                    continue
                heights = surface[i, j] - np.nanmedian(levels)
                if np.count_nonzero(heights > 5) < 4:
                    continue
                k = np.nanargmax(heights)
                if not 6 <= heights[k] <= 36 or len(buildings.query(Point(xs[k], zs[k]), 'dwithin', distance=2)):
                    continue
                crowns.append((round(float(heights[k]), 1), round(float(xs[k]), 1), round(float(zs[k]), 1)))
        trees = []
        for height, a, b in sorted(crowns, reverse=True):
            if all(math.hypot(a-u, b-v) > min(10, 3+height*0.38) for u, v, _ in trees):
                trees.append([a, b, height])
        return trees

    boxes = []
    for s in range(6700, int(route.length), 800):
        points = [route.interpolate(i) for i in range(s, s+801, 20)]
        x0, z0, x1, z1 = LineString(points).bounds
        boxes.append(f"{lon+(x0-25)/kx},{lat-(z1+25)/kz},{lon+(x1+25)/kx},{lat-(z0-25)/kz}")
    drives = []
    seen = set()
    with ThreadPoolExecutor(max_workers=3) as pool:
        trees = [tree for group in pool.map(survey, CENTRES) for tree in group]
        for items in pool.map(fetch, boxes):
            for f in items:
                props = f["properties"]
                if props["functie"] != "inrit" or props["lokaal_id"] in seen:
                    continue
                seen.add(props["lokaal_id"])
                g = project_geom(f["geometry"], project)
                if not 5 <= g.area <= 300 or g.distance(route) > 5:
                    continue
                p = g.centroid
                s = route.project(p)
                a, b = route.interpolate(s-1), route.interpolate(s+1)
                h = math.atan2(b.x-a.x, a.y-b.y)
                line = LineString([(p.x+d*math.sin(h), p.y-d*math.cos(h)) for d in (-10, 10)])
                width = g.intersection(line).length
                if 2 <= width <= 13 and 2 <= p.distance(route) <= 12:
                    drives.append([round(p.x, 1), round(p.y, 1), round(width, 1), round(min(15, g.area/width), 1)])
    if not trees or not drives:
        raise ValueError("No roadside survey results")
    print(len(trees), "crowns,", len(drives), "entrances")
    result = {"centres": CENTRES, "trees": trees, "drives": sorted(drives)}
    (DATA / "onyva27-roadside.json").write_text(json.dumps(result, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
