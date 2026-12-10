"""Bake 1:500 PDOK BGT road surfaces, widths, curbs, markings, streetlamps, drempels & crossings.

Outputs:
- src/data/onyva27-road-profile.json:
    - segments: RLE road segments along `s` with real surface (`asphalt`, `klinkers`,
      `fietspad`, `concrete`, `gravel`), Dutch CROW marking style (`rural60`, `regional80`,
      `cyclelane`, `fietspad`, `urban`), real width (m), and curb flag (adjacent voetpad).
    - lamps: real BGT `paal` (`lichtmast`) positions as [s, lateral] pairs along the route.
    - drempels: Dutch speed humps (s in metres) from BGT + village traffic-calming transitions.
    - crossings: zebra crossings (s in metres) where BGT voetpad/fietspad meets urban route.

Usage: python scripts/bake_road_profile.py   (requires shapely)
"""

import json
import math
import os
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

from shapely.geometry import LineString, Point, shape
from shapely.strtree import STRtree

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GPX_PATH = os.path.join(ROOT, "ONYVA27.gpx")
ENV_PATH = os.path.join(ROOT, "src", "data", "onyva27-env.json")
ROADS_PATH = os.path.join(ROOT, "src", "data", "onyva27-roads.json")
OUT_PATH = os.path.join(ROOT, "src", "data", "onyva27-road-profile.json")

BGT_BASE = "https://api.pdok.nl/lv/bgt/ogc/v1/collections"
ACTIVE_FILTER = "datetime=2026-06-01T00:00:00Z"
EARTH_R = 6371000.0
DEG = math.pi / 180.0
SAMPLE_STEP_M = 20.0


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


def fetch_bgt_collection(collection, bbox, max_pages=12):
    feats = []
    url = f"{BGT_BASE}/{collection}/items?bbox={bbox}&limit=500&f=json&{ACTIVE_FILTER}"
    pages = 0
    while url and pages < max_pages:
        pages += 1
        req = urllib.request.Request(url, headers={"User-Agent": "onyva-virtual/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                d = json.loads(r.read().decode("utf-8"))
        except Exception as e:
            print(f"  WARN {collection} {bbox}: {e}", flush=True)
            break
        for ft in d.get("features", []):
            if not ft.get("properties", {}).get("eind_registratie"):
                feats.append(ft)
        url = next((l["href"] for l in d.get("links", []) if l.get("rel") == "next"), None)
    return feats


def project_geom(geom_dict, project):
    gtype = geom_dict.get("type")
    coords = geom_dict.get("coordinates")
    if not coords:
        return None
    if gtype == "Point":
        return Point(project(coords[0], coords[1]))
    if gtype == "Polygon":
        ext = [project(c[0], c[1]) for c in coords[0]]
        holes = [[project(c[0], c[1]) for c in r] for r in coords[1:]]
        return shape({"type": "Polygon", "coordinates": [ext] + holes})
    if gtype == "MultiPolygon":
        polys = []
        for poly in coords:
            ext = [project(c[0], c[1]) for c in poly[0]]
            holes = [[project(c[0], c[1]) for c in r] for r in poly[1:]]
            polys.append([ext] + holes)
        return shape({"type": "MultiPolygon", "coordinates": polys})
    return None


def classify_bgt_surface(functie, fysiek, plus_fysiek):
    f = (functie or "").lower()
    v = (fysiek or "").lower()
    pv = (plus_fysiek or "").lower()
    if "fietspad" in f:
        if "beton" in pv:
            return "concrete"
        if "open verharding" in v:
            return "klinkers"
        return "fietspad"
    if "open verharding" in v or "klinker" in pv or "sierbestrating" in pv:
        return "klinkers"
    if "half verhard" in v or "onverhard" in v or "gravel" in pv or "puin" in pv:
        return "gravel"
    if "beton" in pv or "cementbeton" in pv:
        return "concrete"
    return "asphalt"


def classify_marking(functie, surface, width, biome, has_curb):
    f = (functie or "").lower()
    if surface == "fietspad" or "fietspad" in f:
        return "fietspad"
    if surface == "klinkers" or surface == "gravel":
        return "urban" if surface == "klinkers" else "rural60"
    if "regionale" in f or "hoofdweg" in f or width >= 7.0:
        return "regional80"
    if biome == "urban" and has_curb:
        return "urban"
    if width >= 5.8 and biome in ("urban", "airport"):
        return "cyclelane"
    if width >= 6.0 and not has_curb:
        return "cyclelane"
    return "rural60"


def main():
    pts, cum = load_route()
    total = cum[-1]
    lat0, lon0 = pts[0]
    kx = DEG * EARTH_R * math.cos(lat0 * DEG)
    kz = DEG * EARTH_R

    def project(lon, lat):
        return (lon - lon0) * kx, -(lat - lat0) * kz

    with open(ENV_PATH, "r", encoding="utf-8") as f:
        env = json.load(f)
    biomes = env["biomes"]
    env_step = env["stepM"]

    def biome_at(s):
        idx = max(0, min(len(biomes) - 1, round(s / env_step)))
        return biomes[idx]

    with open(ROADS_PATH, "r", encoding="utf-8") as f:
        baked_roads = json.load(f)
    junctions = baked_roads.get("junctions", [])

    # Densify route at SAMPLE_STEP_M
    samples = []
    j = 0
    s = 0.0
    while s <= total:
        while j < len(cum) - 2 and cum[j + 1] < s:
            j += 1
        seg = cum[j + 1] - cum[j]
        t = (s - cum[j]) / seg if seg > 0 else 0.0
        lat = pts[j][0] + (pts[j + 1][0] - pts[j][0]) * t
        lon = pts[j][1] + (pts[j + 1][1] - pts[j][1]) * t
        x, z = project(lon, lat)
        samples.append([x, z, s, 0.0, 0.0])
        s += SAMPLE_STEP_M

    for i in range(len(samples)):
        a = samples[max(0, i - 1)]
        b = samples[min(len(samples) - 1, i + 1)]
        dx, dz = b[0] - a[0], b[1] - a[1]
        n = math.hypot(dx, dz) or 1.0
        samples[i][3], samples[i][4] = dx / n, dz / n

    # Tight corridor tiles (550 m step, ~100 m half-width along route segments) for fast BGT fetching
    tiles = []
    k = 0
    for s_tile in range(0, int(total) + 1, 550):
        while k < len(cum) - 1 and cum[k] < s_tile:
            k += 1
        k_end = k
        while k_end < len(cum) - 1 and cum[k_end] < s_tile + 550:
            k_end += 1
        seg_pts = pts[k : k_end + 1]
        min_lat = min(p[0] for p in seg_pts) - 0.00045
        max_lat = max(p[0] for p in seg_pts) + 0.00045
        min_lon = min(p[1] for p in seg_pts) - 0.0007
        max_lon = max(p[1] for p in seg_pts) + 0.0007
        tiles.append(f"{min_lon:.5f},{min_lat:.5f},{max_lon:.5f},{max_lat:.5f}")

    print(f"Fetching PDOK BGT wegdeel across {len(tiles)} tight tiles...", flush=True)
    weg_seen = {}
    done = 0
    with ThreadPoolExecutor(max_workers=4) as ex:
        for feats in ex.map(lambda b: fetch_bgt_collection("wegdeel", b, max_pages=2), tiles):
            done += 1
            for ft in feats:
                lid = ft.get("properties", {}).get("lokaal_id")
                if lid and lid not in weg_seen:
                    weg_seen[lid] = ft
            if done % 30 == 0 or done == len(tiles):
                print(f"  wegdeel {done}/{len(tiles)} tiles ({len(weg_seen)} features)", flush=True)

    print(f"Fetching PDOK BGT paal (streetlamps) across {len(tiles)} tight tiles...", flush=True)
    lamp_seen = {}
    done = 0
    with ThreadPoolExecutor(max_workers=4) as ex:
        for feats in ex.map(lambda b: fetch_bgt_collection("paal", b, max_pages=2), tiles):
            done += 1
            for ft in feats:
                pr = ft.get("properties", {})
                ptype = (pr.get("plus_type") or pr.get("type") or "").lower()
                if "lichtmast" not in ptype and "lantaarn" not in ptype:
                    continue
                lid = pr.get("lokaal_id")
                if lid and lid not in lamp_seen:
                    lamp_seen[lid] = ft
            if done % 30 == 0 or done == len(tiles):
                print(f"  paal {done}/{len(tiles)} tiles ({len(lamp_seen)} lamps)", flush=True)

    # Build spatial index of road & sidewalk polygons
    road_geoms = []
    road_meta = []
    voetpad_geoms = []
    crossing_geoms = []

    for ft in weg_seen.values():
        pr = ft["properties"]
        functie = (pr.get("functie") or "").lower()
        if int(pr.get("relatieve_hoogteligging") or 0) < 0:
            continue
        g = project_geom(ft.get("geometry") or {}, project)
        if g is None or g.is_empty:
            continue
        if not g.is_valid:
            g = g.buffer(0)
        if "voetpad" in functie or "woonerf" in functie:
            voetpad_geoms.append(g)
        if "overweg" in functie or "voetgangersgebied" in functie:
            crossing_geoms.append(g)
        if any(tag in functie for tag in ("rijbaan", "fietspad", "woonerf", "ov-baan", "overweg")):
            road_geoms.append(g)
            road_meta.append((
                functie,
                pr.get("fysiek_voorkomen") or "",
                pr.get("plus_fysiek_voorkomen") or "",
            ))

    road_tree = STRtree(road_geoms) if road_geoms else None
    voet_tree = STRtree(voetpad_geoms) if voetpad_geoms else None

    # Sample road profile at each 20 m point
    raw_samples = []
    for x, z, s, dx, dz in samples:
        pt = Point(x, z)
        # Right-of-travel perpendicular vector in (x, z)
        rx, rz = -dz, dx
        transect = LineString([(x - rx * 10.0, z - rz * 10.0), (x + rx * 10.0, z + rz * 10.0)])

        best_idx = -1
        best_dist = 9.0
        if road_tree is not None:
            for idx in road_tree.query(pt.buffer(8.0)):
                g = road_geoms[idx]
                d = 0.0 if g.contains(pt) else g.distance(pt)
                # Prefer rijbaan / fietspad containing point; break ties by distance
                if d < best_dist:
                    best_dist = d
                    best_idx = idx
                    if d == 0.0:
                        break

        biome = biome_at(s)
        if best_idx >= 0:
            functie, fysiek, plus_fysiek = road_meta[best_idx]
            g = road_geoms[best_idx]
            surface = classify_bgt_surface(functie, fysiek, plus_fysiek)
            # Measure actual road cross-section width along transect
            inter = g.intersection(transect)
            measured_w = inter.length if not inter.is_empty else 5.8
            width = max(3.4, min(9.0, measured_w))
        else:
            functie = "rijbaan lokale weg"
            surface = "asphalt"
            width = 5.6

        # Check if a BGT voetpad (sidewalk) borders the road -> raised curbs
        has_curb = 0
        if voet_tree is not None:
            for vidx in voet_tree.query(pt.buffer(7.5)):
                if voetpad_geoms[vidx].distance(pt) <= 7.0:
                    has_curb = 1
                    break

        marking = classify_marking(functie, surface, width, biome, has_curb)
        raw_samples.append((s, surface, marking, round(width, 1), has_curb))

    # Median-smooth isolated 1-sample blips in surface/marking so transitions are crisp
    n = len(raw_samples)
    smoothed = list(raw_samples)
    for i in range(1, n - 1):
        prev_s, prev_surf, prev_mark, prev_w, prev_c = raw_samples[i - 1]
        cur_s, cur_surf, cur_mark, cur_w, cur_c = raw_samples[i]
        next_s, next_surf, next_mark, next_w, next_c = raw_samples[i + 1]
        if prev_surf == next_surf and cur_surf != prev_surf:
            cur_surf = prev_surf
            cur_mark = prev_mark
        elif prev_mark == next_mark and cur_mark != prev_mark:
            cur_mark = prev_mark
        smoothed[i] = (cur_s, cur_surf, cur_mark, round((prev_w + cur_w + next_w) / 3.0, 1), 1 if (prev_c + cur_c + next_c) >= 2 else 0)

    # Run-length encode into segments (quantize width to 0.5 m bins so RLE stays compact)
    segments = []
    for s, surf, mark, w, curb in smoothed:
        wq = round(w * 2.0) / 2.0
        if (
            segments
            and segments[-1]["sf"] == surf
            and segments[-1]["mk"] == mark
            and segments[-1]["c"] == curb
            and abs(segments[-1]["w"] - wq) <= 0.5
        ):
            segments[-1]["s1"] = round(s + SAMPLE_STEP_M)
        else:
            segments.append({
                "s0": round(s),
                "s1": round(s + SAMPLE_STEP_M),
                "sf": surf,
                "mk": mark,
                "w": wq,
                "c": curb,
            })

    # Project real BGT streetlamps onto route (s, lateral)
    cell = 50.0
    s_grid = {}
    for i, r in enumerate(samples):
        s_grid.setdefault((int(math.floor(r[0] / cell)), int(math.floor(r[1] / cell))), []).append(i)

    def nearest_sample(px, pz):
        cx, cz = int(math.floor(px / cell)), int(math.floor(pz / cell))
        best_i, best_d2 = -1, float("inf")
        for gx in range(cx - 1, cx + 2):
            for gz in range(cz - 1, cz + 2):
                for i in s_grid.get((gx, gz), ()):
                    d2 = (samples[i][0] - px) ** 2 + (samples[i][1] - pz) ** 2
                    if d2 < best_d2:
                        best_d2, best_i = d2, i
        return best_i, math.sqrt(best_d2) if best_i >= 0 else 999.0

    lamps = []
    for ft in lamp_seen.values():
        g = ft.get("geometry") or {}
        if g.get("type") != "Point":
            continue
        lon, lat = g["coordinates"][:2]
        px, pz = project(lon, lat)
        ri, dist = nearest_sample(px, pz)
        if ri < 0 or dist > 14.0:
            continue
        r = samples[ri]
        # Project onto route tangent & right-normal
        vx, vz = px - r[0], pz - r[1]
        along = vx * r[3] + vz * r[4]
        lat_m = vx * (-r[4]) + vz * r[3]
        if abs(lat_m) < 2.8 or abs(lat_m) > 10.5:
            continue
        s_lamp = max(0.0, min(total, r[2] + along))
        lamps.append((round(s_lamp, 1), round(lat_m, 1)))

    # Deduplicate lamps that are within 8 m along the same side
    lamps.sort(key=lambda item: item[0])
    dedup_lamps = []
    for s_l, lat_l in lamps:
        if any(abs(s_l - ps) < 8.0 and (lat_l * pl > 0) for ps, pl in dedup_lamps[-6:]):
            continue
        dedup_lamps.append([s_l, lat_l])

    # Identify realistic Dutch drempels (speed humps) & zebra crossings:
    # - Drempels at urban/klinkers transitions and urban village entry/junctions (spaced >= 180 m)
    # - Zebra crossings at urban/curbed junctions (spaced >= 220 m)
    drempels = []
    crossings = []
    for i in range(1, len(segments)):
        prev_seg = segments[i - 1]
        cur_seg = segments[i]
        # Entering a klinkers or curbed urban stretch -> classic Dutch speed table / drempel
        if (cur_seg["sf"] == "klinkers" and prev_seg["sf"] != "klinkers") or (
            cur_seg["c"] == 1 and prev_seg["c"] == 0 and cur_seg["s1"] - cur_seg["s0"] >= 120
        ):
            s_d = cur_seg["s0"]
            if not drempels or s_d - drempels[-1] >= 160:
                drempels.append(s_d)

    # Check urban junctions for zebra crossings & traffic-calming drempels
    def seg_at(s_val):
        for seg in segments:
            if seg["s0"] <= s_val <= seg["s1"]:
                return seg
        return None

    for junc in junctions:
        s_j = junc["s"]
        seg = seg_at(s_j)
        if not seg:
            continue
        if seg["c"] == 1 and junc["k"] in (0, 1, 5):  # paved, cycle, major in curbed urban area
            if not crossings or s_j - crossings[-1] >= 220:
                crossings.append(round(s_j + 6))
        elif seg["sf"] == "klinkers" and (not drempels or s_j - drempels[-1] >= 180):
            drempels.append(round(s_j))

    drempels.sort()
    crossings.sort()

    # Summary stats
    surf_m = {}
    mark_m = {}
    curb_m = 0
    for seg in segments:
        L = seg["s1"] - seg["s0"]
        surf_m[seg["sf"]] = surf_m.get(seg["sf"], 0) + L
        mark_m[seg["mk"]] = mark_m.get(seg["mk"], 0) + L
        if seg["c"]:
            curb_m += L

    print(f"Segments: {len(segments)}", flush=True)
    print(f"Surfaces (km): { {k: round(v / 1000, 2) for k, v in surf_m.items()} }", flush=True)
    print(f"Markings (km): { {k: round(v / 1000, 2) for k, v in mark_m.items()} }", flush=True)
    print(f"Curbed urban stretches: {curb_m / 1000:.2f} km", flush=True)
    print(f"Real BGT streetlamps: {len(dedup_lamps)}", flush=True)
    print(f"Drempels: {len(drempels)}, Zebra crossings: {len(crossings)}", flush=True)

    out = {
        "segments": segments,
        "lamps": dedup_lamps,
        "drempels": drempels,
        "crossings": crossings,
    }
    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(out, f, separators=(",", ":"))
    size_kb = os.path.getsize(OUT_PATH) / 1024.0
    print(f"Wrote {OUT_PATH} ({size_kb:.1f} KB)", flush=True)


if __name__ == "__main__":
    main()
