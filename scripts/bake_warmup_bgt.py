"""Bake high-precision 1:500 PDOK BGT geometry for the ONYVA warmup section (s = 0..5721 m).

Outputs src/data/onyva27-warmup-bgt.json containing:
- roads: exact 1:500 BGT `wegdeel` polygons (roads, square intersections, parking bays,
  fietspaden, park footpaths) simplified to 0.4 m tolerance with surface category.
- islands: exact 1:500 BGT `ondersteunendwegdeel` traffic islands (`verkeerseiland`).
- buildings: exact 1:500 BGT `pand` building footprints within the warmup corridor.
- trees: exact BGT `vegetatieobject_punt` (`boom`) positions plus sampled trees inside
  BGT `begroeidterreindeel` forest polygons (keeping lawns, roads & water clear).

Usage: python scripts/bake_warmup_bgt.py   (requires shapely)
"""

import json
import math
import os
import random
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import unary_union
from shapely.strtree import STRtree

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GPX_PATH = os.path.join(ROOT, "ONYVA27.gpx")
OUT_PATH = os.path.join(ROOT, "src", "data", "onyva27-warmup-bgt.json")

BGT_BASE = "https://api.pdok.nl/lv/bgt/ogc/v1/collections"
ACTIVE_FILTER = "datetime=2026-06-01T00:00:00Z"
EARTH_R = 6371000.0
DEG = math.pi / 180.0
WARMUP_MAX_S = 5721.217
CORRIDOR_M = 175.0
COLLECTION_CORRIDOR_M = 230.0

# Surface codes shared with src/warmupBgt.ts
SURF_ASPHALT = 0
SURF_FIETSPAD = 1
SURF_KLINKERS = 2
SURF_CONCRETE = 3
SURF_GRAVEL = 4
SURF_FOOTPATH = 5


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


def fetch_bgt(collection, bbox, max_pages=6):
    feats = []
    url = f"{BGT_BASE}/{collection}/items?bbox={bbox}&limit=1000&f=json&{ACTIVE_FILTER}"
    pages = 0
    while url and pages < max_pages:
        pages += 1
        req = urllib.request.Request(url, headers={"User-Agent": "onyva-virtual/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                d = json.loads(r.read().decode("utf-8"))
        except Exception as e:
            print(f"  WARN {collection}: {e}", flush=True)
            break
        for ft in d.get("features", []):
            if not ft.get("properties", {}).get("eind_registratie"):
                feats.append(ft)
        url = next((l["href"] for l in d.get("links", []) if l.get("rel") == "next"), None)
    return feats


def project_poly(geom_dict, project):
    gtype = geom_dict.get("type")
    coords = geom_dict.get("coordinates")
    if not coords:
        return []
    polys = []
    raw_list = [coords] if gtype == "Polygon" else (coords if gtype == "MultiPolygon" else [])
    for poly in raw_list:
        if not poly or len(poly[0]) < 4:
            continue
        ext = [project(c[0], c[1]) for c in poly[0]]
        holes = [[project(c[0], c[1]) for c in r] for r in poly[1:] if len(r) >= 4]
        try:
            g = Polygon(ext, holes)
            if not g.is_valid:
                g = g.buffer(0)
            if g.is_empty:
                continue
            if g.geom_type == "Polygon":
                polys.append(g)
            elif g.geom_type == "MultiPolygon":
                polys.extend(list(g.geoms))
        except Exception:
            continue
    return polys


def classify_wegdeel(pr):
    f = (pr.get("functie") or "").lower()
    v = (pr.get("fysiek_voorkomen") or "").lower()
    pv = (pr.get("plus_fysiek_voorkomen") or "").lower()
    if "fietspad" in f:
        return SURF_CONCRETE if "beton" in pv else SURF_FIETSPAD
    if "voetpad" in f or "voetgangersgebied" in f:
        if "half verhard" in v or "onverhard" in v:
            return SURF_GRAVEL
        return SURF_FOOTPATH
    if "open verharding" in v or "klinker" in pv:
        return SURF_KLINKERS
    if "half verhard" in v or "onverhard" in v:
        return SURF_GRAVEL
    if "beton" in pv:
        return SURF_CONCRETE
    return SURF_ASPHALT


def ring_to_flat(coords, decimals=1):
    # Drop closing duplicate vertex
    pts = list(coords[:-1]) if len(coords) > 1 and coords[0] == coords[-1] else list(coords)
    out = []
    for x, z in pts:
        out.append(round(x, decimals))
        out.append(round(z, decimals))
    return out


def main():
    pts, cum = load_route()
    lat0, lon0 = pts[0]
    kx = DEG * EARTH_R * math.cos(lat0 * DEG)
    kz = DEG * EARTH_R

    def project(lon, lat):
        return (lon - lon0) * kx, -(lat - lat0) * kz

    # Build warmup route polyline & spatial helper
    warmup_samples = []
    j = 0
    s = 0.0
    while s <= WARMUP_MAX_S:
        while j < len(cum) - 2 and cum[j + 1] < s:
            j += 1
        seg = cum[j + 1] - cum[j]
        t = (s - cum[j]) / seg if seg > 0 else 0.0
        lat = pts[j][0] + (pts[j + 1][0] - pts[j][0]) * t
        lon = pts[j][1] + (pts[j + 1][1] - pts[j][1]) * t
        warmup_samples.append((project(lon, lat)[0], project(lon, lat)[1], s))
        s += 10.0

    # Tile bboxes covering s = 0..WARMUP_MAX_S (plus extra coverage around collection point s=0..300m)
    tiles = []
    # Extra-wide tile right around the Philips de Jongh Park collection intersection
    c_lat, c_lon = 51.4538, 5.4446
    tiles.append(f"{c_lon - 0.0038:.5f},{c_lat - 0.0024:.5f},{c_lon + 0.0038:.5f},{c_lat + 0.0024:.5f}")

    k = 0
    for s_tile in range(0, int(WARMUP_MAX_S) + 1, 450):
        while k < len(cum) - 1 and cum[k] < s_tile:
            k += 1
        k_end = k
        while k_end < len(cum) - 1 and cum[k_end] < s_tile + 450:
            k_end += 1
        seg_pts = pts[k : k_end + 1]
        min_lat = min(p[0] for p in seg_pts) - 0.0017
        max_lat = max(p[0] for p in seg_pts) + 0.0017
        min_lon = min(p[1] for p in seg_pts) - 0.0027
        max_lon = max(p[1] for p in seg_pts) + 0.0027
        tiles.append(f"{min_lon:.5f},{min_lat:.5f},{max_lon:.5f},{max_lat:.5f}")

    print(f"Fetching 1:500 BGT warmup layers across {len(tiles)} tiles...", flush=True)

    def fetch_all(collection, max_pages=5):
        seen = {}
        with ThreadPoolExecutor(max_workers=6) as ex:
            for feats in ex.map(lambda b: fetch_bgt(collection, b, max_pages=max_pages), tiles):
                for ft in feats:
                    lid = ft.get("properties", {}).get("lokaal_id")
                    if lid and lid not in seen:
                        seen[lid] = ft
        print(f"  {collection}: {len(seen)} active features", flush=True)
        return list(seen.values())

    weg_feats = fetch_all("wegdeel", max_pages=5)
    ond_feats = fetch_all("ondersteunendwegdeel", max_pages=3)
    pand_feats = fetch_all("pand", max_pages=4)
    tree_feats = fetch_all("vegetatieobject_punt", max_pages=4)
    veg_feats = fetch_all("begroeidterreindeel", max_pages=4)

    # Distance helper to warmup route
    def dist_to_warmup(px, pz):
        best_d2 = float("inf")
        best_s = 0.0
        for rx, rz, rs in warmup_samples:
            d2 = (rx - px) ** 2 + (rz - pz) ** 2
            if d2 < best_d2:
                best_d2 = d2
                best_s = rs
        return math.sqrt(best_d2), best_s

    def in_corridor(px, pz):
        d, rs = dist_to_warmup(px, pz)
        lim = COLLECTION_CORRIDOR_M if rs < 350.0 else CORRIDOR_M
        return d <= lim

    # Build route-corridor mask to remove duplicate main-road BGT overlap outside the Collection Square
    # (keeps the full 4-way park square, all flared junctions, parking bays, sidewalks & parallel fietspaden)
    route_line = LineString([(rx, rz) for rx, rz, _ in warmup_samples])
    # Collection square in local frame is at (77.0, 45.8) -> keep a 24 m radius around it completely intact
    square_keep = Point(77.0, 45.8).buffer(24.0)
    # Main road ribbon is ~2.9..4.2 m half-width; clipping 2.7 m around centerline removes overlap without gaps
    main_road_mask = route_line.buffer(2.7, cap_style=2).difference(square_keep)

    def chop_polygon(poly, tile_m=32.0):
        """Split long/large polygons into <= tile_m grid pieces so triangles hug elevation & bridge ramps."""
        minx, minz, maxx, maxz = poly.bounds
        if (maxx - minx) <= tile_m and (maxz - minz) <= tile_m:
            return [poly]
        pieces = []
        gx0 = int(math.floor(minx / tile_m))
        gx1 = int(math.floor(maxx / tile_m))
        gz0 = int(math.floor(minz / tile_m))
        gz1 = int(math.floor(maxz / tile_m))
        for gx in range(gx0, gx1 + 1):
            for gz in range(gz0, gz1 + 1):
                cell = box(gx * tile_m, gz * tile_m, (gx + 1) * tile_m, (gz + 1) * tile_m)
                inter = poly.intersection(cell)
                if inter.is_empty:
                    continue
                if inter.geom_type == "Polygon":
                    pieces.append(inter)
                elif inter.geom_type == "MultiPolygon":
                    pieces.extend(list(inter.geoms))
                elif inter.geom_type == "GeometryCollection":
                    for g in inter.geoms:
                        if g.geom_type == "Polygon":
                            pieces.append(g)
        return pieces

    # 1. Exact BGT wegdeel polygons (roads, square intersections, park paths, parking bays, fietspaden)
    roads_out = []
    road_polys = []
    for ft in weg_feats:
        pr = ft["properties"]
        level = int(pr.get("relatieve_hoogteligging") or 0)
        if level < 0:
            continue
        surf = classify_wegdeel(pr)
        for poly in project_poly(ft.get("geometry") or {}, project):
            if poly.area < 4.0:
                continue
            cx, cz = poly.centroid.x, poly.centroid.y
            if not in_corridor(cx, cz):
                continue
            # Keep original polygon for tree collision checks
            road_polys.append(poly)
            # Clip out the duplicate main-road ribbon (except at the Collection Square)
            clipped = poly if level > 0 else poly.difference(main_road_mask)
            if clipped.is_empty:
                continue
            sub_polys = [clipped] if clipped.geom_type == "Polygon" else (
                list(clipped.geoms) if clipped.geom_type == "MultiPolygon" else [g for g in clipped.geoms if g.geom_type == "Polygon"]
            )
            for sp in sub_polys:
                if sp.area < 3.0:
                    continue
                for piece in chop_polygon(sp, tile_m=32.0):
                    simp = piece.simplify(0.35, preserve_topology=True)
                    if simp.is_empty or simp.geom_type != "Polygon" or simp.area < 2.5:
                        continue
                    item = {"s": surf, "p": ring_to_flat(simp.exterior.coords, 1)}
                    if level > 0:
                        item["l"] = level
                    holes = [ring_to_flat(r.coords, 1) for r in simp.interiors if len(r.coords) >= 4]
                    if holes:
                        item["h"] = holes
                    roads_out.append(item)

    # 2. Exact BGT traffic islands (verkeerseiland), chopped to <= 32 m so long medians hug slopes
    islands_out = []
    for ft in ond_feats:
        pr = ft["properties"]
        f = (pr.get("functie") or "").lower()
        if "verkeerseiland" not in f:
            continue
        for poly in project_poly(ft.get("geometry") or {}, project):
            if poly.area < 2.0:
                continue
            if not in_corridor(poly.centroid.x, poly.centroid.y):
                continue
            for piece in chop_polygon(poly, tile_m=32.0):
                simp = piece.simplify(0.35, preserve_topology=True)
                if simp.is_empty or simp.geom_type != "Polygon" or simp.area < 1.5:
                    continue
                islands_out.append({"p": ring_to_flat(simp.exterior.coords, 1)})

    # 3. Exact BGT building footprints (pand)
    buildings_out = []
    building_polys = []
    for ft in pand_feats:
        for poly in project_poly(ft.get("geometry") or {}, project):
            if poly.area < 12.0:
                continue
            if not in_corridor(poly.centroid.x, poly.centroid.y):
                continue
            simp = poly.simplify(0.4, preserve_topology=True)
            if simp.is_empty or simp.geom_type != "Polygon" or simp.area < 12.0:
                continue
            building_polys.append(simp)
            # Estimate realistic Dutch height from footprint area (shed/house/large hall)
            area = simp.area
            if area < 35:
                h = 3.2
            elif area < 140:
                h = 5.8
            elif area < 400:
                h = 7.4
            else:
                h = 9.0
            buildings_out.append({"h": round(h, 1), "p": ring_to_flat(simp.exterior.coords, 1)})

    # 4. Exact BGT park & street trees (`boom`) + forest-polygon fill (`gemengd bos`/`loofbos`/`naaldbos`)
    road_tree = STRtree(road_polys) if road_polys else None
    bldg_tree = STRtree(building_polys) if building_polys else None

    def blocked_for_tree(px, pz):
        pt = Point(px, pz)
        if road_tree is not None:
            for idx in road_tree.query(pt.buffer(1.4)):
                if road_polys[idx].distance(pt) < 1.2:
                    return True
        if bldg_tree is not None:
            for idx in bldg_tree.query(pt.buffer(2.0)):
                if building_polys[idx].distance(pt) < 1.8:
                    return True
        return False

    # Tree tuple: [x, z, scale, kind] where kind: 0 = deciduous park/oak, 1 = pine
    trees_out = []
    tree_pts_set = []
    rng = random.Random(2701)

    for ft in tree_feats:
        g = ft.get("geometry") or {}
        if g.get("type") != "Point":
            continue
        px, pz = project(g["coordinates"][0], g["coordinates"][1])
        if not in_corridor(px, pz):
            continue
        if blocked_for_tree(px, pz):
            continue
        scale = round(0.85 + rng.random() * 0.65, 2)
        trees_out.append([round(px, 1), round(pz, 1), scale, 0])
        tree_pts_set.append((px, pz))

    real_tree_count = len(trees_out)

    # Fill BGT forest polygons (`loofbos`, `gemengd bos`, `naaldbos`, `houtwal`) with natural groves
    # (never touching `groenvoorziening` / park lawns so open park meadows stay authentically open!)
    for ft in veg_feats:
        pr = ft["properties"]
        f = (pr.get("fysiek_voorkomen") or "").lower()
        if not any(k in f for k in ("bos", "houtwal", "struiken")):
            continue
        is_pine_wood = "naaldbos" in f
        is_mixed = "gemengd" in f
        spacing = 13.0 if "struiken" not in f else 18.0
        for poly in project_poly(ft.get("geometry") or {}, project):
            if poly.area < 80.0:
                continue
            minx, minz, maxx, maxz = poly.bounds
            x = minx + spacing * 0.5
            while x < maxx:
                z = minz + spacing * 0.5
                while z < maxz:
                    jx = x + (rng.random() - 0.5) * spacing * 0.7
                    jz = z + (rng.random() - 0.5) * spacing * 0.7
                    if in_corridor(jx, jz) and poly.contains(Point(jx, jz)) and not blocked_for_tree(jx, jz):
                        # Avoid duplicating near an exact BGT tree point
                        if not any((jx - tx) ** 2 + (jz - tz) ** 2 < 25.0 for tx, tz in tree_pts_set[-80:]):
                            kind = 1 if (is_pine_wood or (is_mixed and rng.random() < 0.35)) else 0
                            scale = round(0.8 + rng.random() * 0.75, 2)
                            trees_out.append([round(jx, 1), round(jz, 1), scale, kind])
                    z += spacing
                x += spacing

    print(f"Baked warmup BGT (s=0..{WARMUP_MAX_S:.0f}m):", flush=True)
    print(f"  wegdeel polygons: {len(roads_out)}", flush=True)
    print(f"  traffic islands:  {len(islands_out)}", flush=True)
    print(f"  pand buildings:   {len(buildings_out)}", flush=True)
    print(f"  trees:            {len(trees_out)} ({real_tree_count} exact BGT boom + {len(trees_out) - real_tree_count} forest-polygon)", flush=True)

    out = {
        "maxS": WARMUP_MAX_S,
        "roads": roads_out,
        "islands": islands_out,
        "buildings": buildings_out,
        "trees": trees_out,
    }
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(out, f, separators=(",", ":"))
    size_kb = os.path.getsize(OUT_PATH) / 1024.0
    print(f"Wrote {OUT_PATH} ({size_kb:.1f} KB)", flush=True)


if __name__ == "__main__":
    main()
