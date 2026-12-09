"""Bake the PDOK BRT TOP10NL road network, structures and water around ONYVA27.gpx.

Outputs:
- src/data/onyva27-roads.json: side roads (local metre frame) and junctions with the route.
- src/data/onyva27-structures.json: bridges, viaducts and underpasses along the route
  (by route distance `s`, with a deck rise used to build real ramps), plus dissolved water bodies.

Roads are projected into the same local metre frame as src/route.ts (origin = first GPX point,
x = east, z = -north). Pieces of road that coincide with the route itself are removed.

Usage: python scripts/bake_roads.py   (requires shapely)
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
STRUCT_PATH = os.path.join(ROOT, "src", "data", "onyva27-structures.json")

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
    # Structure evidence along the route: (s, kind, extra)
    #   route_bridge: the route's own road is on a bridge (extra = movable flag)
    #   route_under:  the route's own road is below ground level (passes under something)
    #   road_above:   a crossing road is on a bridge over the route (extra = (dir_x, dir_z, width))
    #   road_below:   a crossing road passes under the route (extra = kind)
    struct_hits = []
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
        on_bridge = "brug" in (pr.get("fysiekvoorkomen") or "")
        movable = "beweegbaar" in (pr.get("fysiekvoorkomen") or "")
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
                    is_route_dup = d < ROUTE_DUP_DIST_M and cosang > 0.8
                    if is_route_dup:
                        if on_bridge:
                            struct_hits.append((r[2], "route_bridge", movable))
                        elif level < 0:
                            struct_hits.append((r[2], "route_under", None))
                    elif d < JUNCTION_DIST_M and cosang < 0.75:
                        if on_bridge and level >= 0:
                            struct_hits.append((r[2], "road_above", ((p1[0] - p0[0]) / plen, (p1[1] - p0[1]) / plen, width)))
                        elif level < 0:
                            struct_hits.append((r[2], "road_below", kind))
                        elif kind != KIND_FOOT:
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
                    roads.append((kind, width, max(0, level), name, run))
                    run = []
            if run:
                roads.append((kind, width, level, name, run))

    # ---- Structures (bridges, viaducts, underpasses) and water ----
    structures, overpasses = detect_structures(struct_hits, route, nearest, tiles, project)
    water = bake_water(tiles, project, route)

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
        lift = overpass_for_road(kind, width, simp, overpasses)
        if lift is not None:
            item["o"] = lift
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
    with open(STRUCT_PATH, "w", encoding="utf-8") as f:
        json.dump({"structures": structures, "water": water}, f, ensure_ascii=False, separators=(",", ":"))

    kinds = {}
    for r in out_roads:
        kinds[r["k"]] = kinds.get(r["k"], 0) + 1
    print(f"Roads: {len(out_roads)} polylines, {vert_count} vertices, kinds={kinds}")
    print(f"Overpass roads lifted: {sum(1 for r in out_roads if 'o' in r)}")
    print(f"Junctions: {len(out_junctions)} (named: {sum(1 for j in out_junctions if 'n' in j)})")
    print("Structures:")
    for st in structures:
        print(f"  {st['s0'] / 1000:6.2f}-{st['s1'] / 1000:6.2f} km  {st['t']:9s} rise={st['h']:+.1f} m  {st.get('n', '')}")
    print(f"Water bodies: {len(water)} (carved: {sum(1 for w in water if w['c'])})")
    print(f"Wrote {OUT_PATH} ({os.path.getsize(OUT_PATH)} bytes)")
    print(f"Wrote {STRUCT_PATH} ({os.path.getsize(STRUCT_PATH)} bytes)")


# Structure types and their deck height relative to the surrounding ground (metres)
STRUCT_RISE = {
    "canal": 5.0,  # fixed bridge over a navigable canal (Beatrix-/Wilhelminakanaal)
    "movable": 2.4,  # low bascule/lift bridge
    "stream": 0.9,  # small bridge over a beek / omleidingskanaal
    "overroad": 6.5,  # route on a viaduct over a motorway
    "underpass": -2.5,  # route dips under a motorway viaduct
    "minor": 0.6,
}


def detect_structures(struct_hits, route, nearest, tiles, project):
    """Cluster structure evidence along the route into bridges / viaducts / underpasses."""
    water_hits = fetch_water_crossings(tiles, project, route, nearest)
    items = [(s, s, kind, extra) for s, kind, extra in struct_hits]
    items += [(s0, s1, "water", (width, name)) for s0, s1, width, name in water_hits]
    items.sort(key=lambda it: it[0])

    clusters = []
    for it in items:
        if clusters and it[0] - clusters[-1]["s1"] <= 40:
            clusters[-1]["s1"] = max(clusters[-1]["s1"], it[1])
            clusters[-1]["items"].append(it)
        else:
            clusters.append({"s0": it[0], "s1": it[1], "items": [it]})

    structures = []
    overpasses = []
    for c in clusters:
        kinds = [it[2] for it in c["items"]]
        waters = [it for it in c["items"] if it[2] == "water"]
        big_water = [w for w in waters if w[3][0] >= 12]
        name = next((w[3][1] for w in waters if w[3][1]), None)

        if "route_under" in kinds:
            above = [it for it in c["items"] if it[2] == "road_above"] or [it for it in c["items"] if it[2] == "route_under"]
            s0 = min(it[0] for it in above)
            s1 = max(it[1] for it in above)
            mid = (s0 + s1) / 2
            dirs = [it[3] for it in above if it[2] == "road_above"]
            r = route[min(len(route) - 1, int(round(mid / 5.0)))]
            if dirs:
                # Align all directions to the first one before averaging
                ref = dirs[0]
                ax = sum(d[0] if d[0] * ref[0] + d[1] * ref[1] >= 0 else -d[0] for d in dirs)
                az = sum(d[1] if d[0] * ref[0] + d[1] * ref[1] >= 0 else -d[1] for d in dirs)
                n = math.hypot(ax, az) or 1.0
                ax, az = ax / n, az / n
            else:
                ax, az = -r[4], r[3]
            deck_len = max(26.0, (s1 - s0) + 10)
            st = {"t": "underpass", "s0": round(mid - deck_len / 2), "s1": round(mid + deck_len / 2), "h": STRUCT_RISE["underpass"],
                  "x": round(r[0], 1), "z": round(r[1], 1), "a": [round(ax, 3), round(az, 3)], "n": "Viaduct"}
            overpasses.append((len(structures), r[0], r[1], ax, az))
            structures.append(st)
            continue

        bridge_hits = [it for it in c["items"] if it[2] == "route_bridge"]
        movable = any(it[3] for it in bridge_hits)
        span_items = big_water + bridge_hits if big_water else c["items"]
        s0 = min(it[0] for it in span_items)
        s1 = max(it[1] for it in span_items)
        if big_water:
            t = "movable" if movable else "canal"
            min_span = 24
        elif "road_below" in kinds and bridge_hits:
            t = "overroad"
            min_span = 34
            name = name or "Viaduct"
        elif waters:
            t = "stream"
            min_span = 12
        elif bridge_hits:
            t = "minor"
            min_span = 10
        else:
            continue
        mid = (s0 + s1) / 2
        half = max(min_span, s1 - s0 + 8) / 2
        st = {"t": t, "s0": round(mid - half), "s1": round(mid + half), "h": STRUCT_RISE[t]}
        if name:
            st["n"] = name
        structures.append(st)

    return structures, overpasses


def overpass_for_road(kind, width, pts, overpasses):
    """Index of the underpass structure whose viaduct this road belongs to, if any."""
    if kind not in (KIND_MAJOR, KIND_PAVED) or (kind == KIND_PAVED and width < 5):
        return None
    for idx, cx, cz, ax, az in overpasses:
        for (x0, z0), (x1, z1) in zip(pts, pts[1:]):
            mx, mz = (x0 + x1) / 2, (z0 + z1) / 2
            if math.hypot(mx - cx, mz - cz) > 320:
                continue
            seg = math.hypot(x1 - x0, z1 - z0) or 1.0
            dx, dz = (x1 - x0) / seg, (z1 - z0) / seg
            if abs(dx * ax + dz * az) < 0.85:
                continue
            # Perpendicular distance from the crossing point to this segment's line
            if abs((cx - x0) * dz - (cz - z0) * dx) < 30:
                return idx
    return None


def fetch_features(collection, tiles):
    def fetch_tile(bbox):
        feats = []
        url = f"https://api.pdok.nl/brt/top10nl/ogc/v1/collections/{collection}/items?bbox={bbox}&limit=1000&f=json"
        while url:
            req = urllib.request.Request(url, headers={"User-Agent": "onyva-virtual/1.0"})
            with urllib.request.urlopen(req, timeout=40) as r:
                d = json.loads(r.read().decode("utf-8"))
            feats.extend(d.get("features", []))
            url = next((l["href"] for l in d.get("links", []) if l.get("rel") == "next"), None)
        return feats

    seen = {}
    with ThreadPoolExecutor(max_workers=8) as ex:
        for feats in ex.map(fetch_tile, tiles):
            for ft in feats:
                seen[ft["properties"].get("lokaal_id")] = ft
    return list(seen.values())


_WATER_CACHE = {}


def water_polygons(tiles, project):
    """Projected TOP10NL water polygons (excluding swimming pools) with their attributes."""
    if "polys" in _WATER_CACHE:
        return _WATER_CACHE["polys"]
    from shapely.geometry import shape
    from shapely.ops import transform

    polys = []
    for ft in fetch_features("waterdeel_vlak", tiles):
        pr = ft["properties"]
        if pr.get("functie") == "zwembad" or not ft.get("geometry"):
            continue
        geom = transform(lambda x, y, z=None: project(x, y), shape(ft["geometry"]))
        if not geom.is_valid:
            geom = geom.buffer(0)
        width_cls = pr.get("breedteklasse") or ""
        width = 30 if width_cls.startswith("12") or width_cls.startswith(">") else 8 if width_cls.startswith("6") else 3 if width_cls else 0
        polys.append((geom, width, pr.get("naamnl")))
    _WATER_CACHE["polys"] = polys
    return polys


def fetch_water_crossings(tiles, project, route, nearest):
    from shapely.geometry import LineString

    line = LineString([(r[0], r[1]) for r in route])
    hits = []
    for geom, width, name in water_polygons(tiles, project):
        if not geom.intersects(line):
            continue
        inter = geom.intersection(line)
        for seg in getattr(inter, "geoms", [inter]):
            if seg.geom_type != "LineString" or seg.length < 1:
                continue
            sa = route[nearest(*seg.coords[0])[0]][2]
            sb = route[nearest(*seg.coords[-1])[0]][2]
            w = width or (30 if seg.length >= 15 else 8)
            hits.append((min(sa, sb), max(sa, sb), w, name))
    return hits


def bake_water(tiles, project, route):
    """Dissolved water bodies within ~650 m of the route, as simplified rings."""
    from shapely.geometry import LineString
    from shapely.ops import unary_union

    corridor = LineString([(r[0], r[1]) for r in route]).buffer(650)
    polys = water_polygons(tiles, project)
    merged = unary_union([g for g, _, _ in polys]).intersection(corridor)
    out = []
    for poly in getattr(merged, "geoms", [merged]):
        if poly.geom_type != "Polygon" or poly.area < 150:
            continue
        simp = poly.simplify(1.5, preserve_topology=True)
        ring = list(simp.exterior.coords)[:-1]
        if len(ring) < 3:
            continue
        # Mean width ~ 2 * area / perimeter; wide water gets carved banks, small ponds are painted flat
        mean_width = 2 * poly.area / max(1.0, poly.exterior.length)
        name = next((n for g, _, n in polys if n and g.intersects(poly)), None)
        flat = []
        for x, z in ring:
            flat.extend([round(x, 1), round(z, 1)])
        item = {"c": 1 if mean_width >= 9 else 0, "p": flat}
        if name:
            item["n"] = name
        out.append(item)
    return out


if __name__ == "__main__":
    main()
