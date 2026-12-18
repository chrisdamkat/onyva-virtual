"""Bake roadside AHN crown estimates and BGT entrances. Requires pyproj, Pillow, numpy and Shapely 2."""

import io
import json
import math
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from time import sleep
from urllib.error import HTTPError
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
SECTION = 400


def raster(layer, bounds):
    west, south, east, north = bounds
    url = (f"{WCS}&coverageId={layer}_05m&subset=x({west},{east})"
           f"&subset=y({south},{north})&format=image/tiff")
    for attempt in range(4):
        try:
            with urlopen(url, timeout=60) as response:
                a = np.asarray(Image.open(io.BytesIO(response.read())))
            break
        except (HTTPError, TimeoutError) as exc:
            if attempt == 3 or isinstance(exc, HTTPError) and exc.code not in (429, 502, 503, 504):
                raise
            sleep(2 ** attempt)
    if a.shape != (2 * (north-south), 2 * (east-west)):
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
    warmup = json.loads((DATA / "onyva27-warmup-bgt.json").read_text())
    footprints = warmup["buildings"] + json.loads((DATA / "onyva27-buildings.json").read_text())
    buildings = STRtree([Polygon(list(zip(b["p"][::2], b["p"][1::2]))) for b in footprints])

    def survey(start):
        end = min(start+SECTION, math.ceil(route.length))
        points = [route.interpolate(i) for i in range(start, end+10, 10)]
        east, north = rd.transform([lon+p.x/kx for p in points], [lat-p.y/kz for p in points])
        bounds = (math.floor(min(east))-18, math.floor(min(north))-18,
                  math.ceil(max(east))+18, math.ceil(max(north))+18)
        surface, ground = (raster(layer, bounds) for layer in ("dsm", "dtm"))
        # Look for broad elevated patches, not individual lamp posts or roof ridges.
        crowns = []
        for s in range(start, end, 2):
            p, q = route.interpolate(s), route.interpolate(s+2)
            h = math.atan2(q.x-p.x, p.y-q.y)
            for side in (-1, 1):
                offsets = np.arange(3, 10, 0.5) * side
                xs = p.x + offsets * math.cos(h)
                zs = p.y + offsets * math.sin(h)
                east, north = rd.transform(lon+xs/kx, lat-zs/kz)
                i, j = ((bounds[3]-north)*2).astype(int), ((east-bounds[0])*2).astype(int)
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
        return crowns

    boxes = []
    for s in range(6700, int(route.length), 800):
        points = [route.interpolate(i) for i in range(s, s+801, 20)]
        x0, z0, x1, z1 = LineString(points).bounds
        boxes.append(f"{lon+(x0-25)/kx},{lat-(z1+25)/kz},{lon+(x1+25)/kx},{lat-(z0-25)/kz}")
    drives = []
    seen = set()
    with ThreadPoolExecutor(max_workers=3) as pool:
        peaks = []
        for i, group in enumerate(pool.map(survey, range(0, math.ceil(route.length), SECTION))):
            peaks.extend(group)
            if i % 25 == 0:
                print(f"AHN: {i * SECTION} m", flush=True)
        # Thin across tile boundaries and repeated sections of the GPX.
        trees = []
        grid = {}
        for height, a, b in sorted(peaks, reverse=True):
            cell = math.floor(a/10), math.floor(b/10)
            nearby = (p for i in (-1, 0, 1) for j in (-1, 0, 1)
                      for p in grid.get((cell[0]+i, cell[1]+j), ()))
            if all(math.hypot(a-u, b-v) > min(10, 3+height*0.38) for u, v in nearby):
                grid.setdefault(cell, []).append((a, b))
                trees.append([a, b, height])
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
    result = {"trees": sorted(trees), "drives": sorted(drives)}
    (DATA / "onyva27-roadside.json").write_text(json.dumps(result, separators=(",", ":")) + "\n")


if __name__ == "__main__":
    main()
