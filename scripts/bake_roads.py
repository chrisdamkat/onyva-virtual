"""Bake the PDOK BRT TOP10NL road network around ONYVA27.gpx into src/data/onyva27-roads.json.

Roads are projected into the same local metre frame as src/route.ts (origin = first GPX point,
x = east, z = -north). Pieces of road that coincide with the route itself are removed, and
junctions where side roads meet the route are detected and stored by route distance `s`.

Usage: python scripts/bake_roads.py
"""

import json
import math
import os
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GPX_PATH = os.path.join(ROOT, "ONYVA27.gpx")
OUT_PATH = os.path.join(ROOT, "src", "data", "onyva27-roads.json")

API = "https://api.pdok.nl/brt/top10nl/ogc/v1/collections/wegdeel_hartlijn/items"
EARTH_R = 6371000.0
DEG = math.pi / 180.0
CORRIDOR_M = 380.0
PIECE_M = 8.0
ROUTE_DUP_DIST_M = 6.5
JUNCTION_DIST_M = 9.0
SIMPLIFY_TOL_M = 1.5

# Road kind codes shared with src/roads.ts
KIND_PAVED, KIND_CYCLE, KIND_UNPAVED, KIND_FOOT, KIND_AIRFIELD, KIND_MAJOR = range(6)


def haversine(a, b):
    dlat = (b[0] - a[0]) * DEG
    dlon = (b[1] - a[1]) * DEG
    x = math.sin(dlat / 2) ** 2 + math.cos(a[0] * DEG) * math.cos(b[0] * DEG) * math.sin(dlon / 2) ** 2
    return 2 * EARTH_R * math.asin(min(1.0, math.sqrt(x)))


def load_route():
    ns = {"g": "http://www.topografix.com/GPX/1/1"}
    pts = [(float(p.attrib["lat"]), float(p.attrib["lon"])) for p in ET.parse(GPX_PATH).findall(".//g:trkpt", ns)]
    cum = [0.0]
    for i in range(1, len(pts)):
        cum.append(cum[-1] + haversine(pts[i - 1], pts[i]))
    return pts, cum


def rdp(points, tol):
    if len(points) < 3:
        return points
    (ax, az), (bx, bz) = points[0], points[-1]
    dx, dz = bx - ax, bz - az
    n = math.hypot(dx, dz) or 1e-9
    idx, dmax = 0, -1.0
    for i in range(1, len(points) - 1):
        px, pz = points[i]
        d = abs(dz * px - dx * pz + bx * az - bz * ax) / n
        if d > dmax:
            idx, dmax = i, d
    if dmax > tol:
        return rdp(points[: idx + 1], tol)[:-1] + rdp(points[idx:], tol)
    return [points[0], points[-1]]


def classify(pr):
    typeweg = (pr.get("typeweg") or "").lower()
    use = (pr.get("hoofdverkeersgebruik") or "").lower()
    surface = (pr.get("verhardingstype") or "").lower()
    width_cls = pr.get("verhardingsbreedteklasse") or ""
    width = {"< 2 meter": 1.8, "2 - 4 meter": 3.2, "4 - 7 meter": 5.4, "> 7 meter": 8.0}.get(width_cls, 3.2)
    if "vlieg" in use or "baan" in typeweg or "platform" in typeweg:
        return KIND_AIRFIELD, max(width, 30.0 if "start" in typeweg else 12.0)
    if "voetganger" in use:
        return KIND_FOOT, min(width, 2.0)
    if "fiets" in use:
        return KIND_CYCLE, min(max(width, 2.2), 3.5)
    if typeweg in ("autosnelweg", "hoofdweg", "regionale weg"):
        return KIND_MAJOR, max(width, 6.5)
    if "onverhard" in surface or "half verhard" in surface:
        return KIND_UNPAVED, min(width, 3.2)
    return KIND_PAVED, width


def main():
    pts, cum = load_route()
    lat0, lon0 = pts[0]
    kx = DEG * EARTH_R * math.cos(lat0 * DEG)
    kz = DEG * EARTH_R

    def project(lon, lat):
        return (lon - lon0) * kx, -(lat - lat0) * kz

    # Densify route at 5 m with s and unit direction, indexed in a 50 m grid hash
    total = cum[-1]
    route = []
    j = 0
    s = 0.0
    while s <= total:
        while j < len(cum) - 2 and cum[j + 1] < s:
            j += 1
        seg = cum[j + 1] - cum[j]
        t = (s - cum[j]) / seg if seg > 0 else 0.0
        x, z = project(pts[j][1] + (pts[j + 1][1] - pts[j][1]) * t, pts[j][0] + (pts[j + 1][0] - pts[j][0]) * t)
        route.append([x, z, s, 0.0, 0.0])
        s += 5.0
    for i in range(len(route)):
        a = route[max(0, i - 2)]
        b = route[min(len(route) - 1, i + 2)]
        dx, dz = b[0] - a[0], b[1] - a[1]
        n = math.hypot(dx, dz) or 1.0
        route[i][3], route[i][4] = dx / n, dz / n

    cell = 50.0
    grid = {}
    for i, r in enumerate(route):
        grid.setdefault((int(math.floor(r[0] / cell)), int(math.floor(r[1] / cell))), []).append(i)

    def nearest(x, z, max_ring=9):
        cx, cz = int(math.floor(x / cell)), int(math.floor(z / cell))
        best_i, best_d2 = -1, float("inf")
        for ring in range(max_ring + 1):
            for gx in range(cx - ring, cx + ring + 1):
                for gz in range(cz - ring, cz + ring + 1):
                    if max(abs(gx - cx), abs(gz - cz)) != ring:
                        continue
                    for i in grid.get((gx, gz), ()):
                        d2 = (route[i][0] - x) ** 2 + (route[i][1] - z) ** 2
                        if d2 < best_d2:
                            best_d2, best_i = d2, i
            if best_i >= 0 and (ring - 1) * cell > math.sqrt(best_d2):
                break
        return best_i, math.sqrt(best_d2)

    # Fetch road centerlines in overlapping tiles along the route
    tiles = []
    k = 0
    for s_tile in range(0, int(total) + 1, 900):
        while k < len(cum) - 1 and cum[k] < s_tile:
            k += 1
        lat, lon = pts[k]
        tiles.append(f"{lon - 0.0085:.5f},{lat - 0.0055:.5f},{lon + 0.0085:.5f},{lat + 0.0055:.5f}")

    def fetch_tile(bbox):
        feats = []
        url = f"{API}?bbox={bbox}&limit=1000&f=json"
        while url:
            req = urllib.request.Request(url, headers={"User-Agent": "onyva-virtual/1.0"})
            with urllib.request.urlopen(req, timeout=40) as r:
                d = json.loads(r.read().decode("utf-8"))
            feats.extend(d.get("features", []))
            url = next((l["href"] for l in d.get("links", []) if l.get("rel") == "next"), None)
        return feats

    print(f"Fetching {len(tiles)} tiles of TOP10NL road centerlines...")
    seen = {}
    with ThreadPoolExecutor(max_workers=8) as ex:
        for feats in ex.map(fetch_tile, tiles):
            for ft in feats:
                lid = ft["properties"].get("lokaal_id")
                if lid and lid not in seen:
                    seen[lid] = ft
    print(f"Unique road features: {len(seen)}")

    roads = []
    junction_hits = []
    for ft in seen.values():
        pr = ft["properties"]
        geom = ft.get("geometry") or {}
        if geom.get("type") == "LineString":
            lines = [geom["coordinates"]]
        elif geom.get("type") == "MultiLineString":
            lines = geom["coordinates"]
        else:
            continue
        level = int(pr.get("hoogteniveau") or 0)
        if level < 0:
            continue
        kind, width = classify(pr)
        name = pr.get("naam") if pr.get("naam") and pr.get("naam") != "ja" else None

        for line in lines:
            xy = [project(c[0], c[1]) for c in line]
            pieces = []
            for a, b in zip(xy, xy[1:]):
                seg = math.hypot(b[0] - a[0], b[1] - a[1])
                n = max(1, int(math.ceil(seg / PIECE_M)))
                for q in range(n):
                    p0 = (a[0] + (b[0] - a[0]) * q / n, a[1] + (b[1] - a[1]) * q / n)
                    p1 = (a[0] + (b[0] - a[0]) * (q + 1) / n, a[1] + (b[1] - a[1]) * (q + 1) / n)
                    mx, mz = (p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2
                    ri, d = nearest(mx, mz)
                    if ri < 0 or d > CORRIDOR_M:
                        pieces.append((p0, p1, False))
                        continue
                    r = route[ri]
                    plen = math.hypot(p1[0] - p0[0], p1[1] - p0[1]) or 1.0
                    cosang = abs(((p1[0] - p0[0]) * r[3] + (p1[1] - p0[1]) * r[4]) / plen)
                    is_route_dup = level == 0 and d < ROUTE_DUP_DIST_M and cosang > 0.8
                    if level == 0 and not is_route_dup and d < JUNCTION_DIST_M and cosang < 0.75 and kind != KIND_FOOT:
                        # Right-of-travel unit vector is (-dir.z, dir.x) in this frame
                        lat_sign = 1 if ((mx - r[0]) * (-r[4]) + (mz - r[1]) * r[3]) >= 0 else -1
                        junction_hits.append((r[2], lat_sign, name, kind))
                    pieces.append((p0, p1, not is_route_dup))

            run = []
            for p0, p1, keep in pieces:
                if keep:
                    if not run:
                        run.append(p0)
                    run.append(p1)
                elif run:
                    roads.append((kind, width, level, name, run))
                    run = []
            if run:
                roads.append((kind, width, level, name, run))

    out_roads = []
    vert_count = 0
    for kind, width, level, name, run in roads:
        length = sum(math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(run, run[1:]))
        if len(run) < 2 or length < 6:
            continue
        simp = rdp(run, SIMPLIFY_TOL_M)
        flat = []
        for x, z in simp:
            flat.extend([round(x), round(z)])
        vert_count += len(simp)
        item = {"k": kind, "w": width, "p": flat}
        if level > 0:
            item["l"] = level
        if name:
            item["n"] = name
        out_roads.append(item)

    # Cluster junction hits within 22 m along the route
    junction_hits.sort(key=lambda h: h[0])
    clusters = []
    for s_hit, side, name, kind in junction_hits:
        if clusters and s_hit - clusters[-1]["s1"] <= 22:
            c = clusters[-1]
            c["s1"] = s_hit
            c["sides"].add(side)
            c["kinds"].add(kind)
            if name and not c["n"]:
                c["n"] = name
        else:
            clusters.append({"s0": s_hit, "s1": s_hit, "sides": {side}, "kinds": {kind}, "n": name})
    out_junctions = []
    for c in clusters:
        main_kind = KIND_MAJOR if KIND_MAJOR in c["kinds"] else KIND_PAVED if KIND_PAVED in c["kinds"] else min(c["kinds"])
        item = {"s": round((c["s0"] + c["s1"]) / 2), "d": 0 if len(c["sides"]) == 2 else next(iter(c["sides"])), "k": main_kind}
        if c["n"]:
            item["n"] = c["n"]
        out_junctions.append(item)

    os.makedirs(os.path.dirname(OUT_PATH), exist_ok=True)
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump({"roads": out_roads, "junctions": out_junctions}, f, ensure_ascii=False, separators=(",", ":"))

    kinds = {}
    for r in out_roads:
        kinds[r["k"]] = kinds.get(r["k"], 0) + 1
    print(f"Roads: {len(out_roads)} polylines, {vert_count} vertices, kinds={kinds}")
    print(f"Junctions: {len(out_junctions)} (named: {sum(1 for j in out_junctions if 'n' in j)})")
    print(f"Wrote {OUT_PATH} ({os.path.getsize(OUT_PATH)} bytes)")


if __name__ == "__main__":
    main()
