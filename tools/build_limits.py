"""Tạo data/limits/*.json: giới hạn tốc độ cho xe máy ở Việt Nam.

Nguồn: Overture Maps (transportation/segment), gốc OpenStreetMap, giấy phép ODbL.
Chạy:  pip install pyarrow shapely && python3 tools/build_limits.py 2026-12-16.0

Mỗi ô 0,25 độ là một file: [[tốc độ chiều xuôi, chiều ngược, [lat, lng, dlat, dlng, ...]], ...]
Toạ độ nhân 1e5, từ điểm thứ hai trở đi là hiệu số. 0 = không có dữ liệu cho chiều đó.
"""
import json, math, os, pathlib, sys
import pyarrow.dataset as ds, pyarrow.fs as fs
import shapely
from shapely.ops import substring

CELL = 0.25
OUT = pathlib.Path(__file__).parent.parent / "data" / "limits"
# Biển/tag chung thường ghi cho ô tô. Trần của xe mô tô ngoài khu đông dân cư
# (Thông tư 38/2024/TT-BGTVT): 70 trên đường đôi / một chiều, 60 trên đường hai chiều.
CAP_ONEWAY, CAP_TWOWAY = 70, 60
SKIP_CLASS = {"motorway", "footway", "path", "pedestrian", "cycleway", "steps", "track"}


def load(release):
    s3 = fs.S3FileSystem(anonymous=True, region="us-west-2",
                         proxy_options=os.environ.get("HTTPS_PROXY", "").rstrip("/") or None)
    root = f"overturemaps-us-west-2/release/{release}/"
    b = lambda k: ds.field("bbox", k)
    box = (b("xmin") < 109.6) & (b("xmax") > 102.1) & (b("ymin") < 23.5) & (b("ymax") > 8.1)
    area = ds.dataset(root + "theme=divisions/type=division_area/", filesystem=s3).to_table(
        columns=["geometry", "class"],
        filter=box & (ds.field("country") == "VN") & (ds.field("subtype") == "country") & (ds.field("class") == "land"))
    roads = ds.dataset(root + "theme=transportation/type=segment/", filesystem=s3).to_table(
        columns=["class", "speed_limits", "access_restrictions", "geometry"],
        filter=box & ds.field("speed_limits").is_valid())
    vn = shapely.union_all(shapely.from_wkb(area["geometry"].to_pylist()))
    return vn, roads


def denied(rules, heading=None):
    """Xe máy có bị cấm (cả đường, hoặc theo một chiều) không."""
    result = False
    for r in rules or []:
        when = r["when"] or {}
        if when.get("during") or when.get("vehicle") or r.get("between"):
            continue
        if when.get("heading") != heading:
            continue
        modes = when.get("mode")
        if modes and not {"motorcycle", "motor_vehicle"} & set(modes):
            continue
        result = r["access_type"] == "denied"
    return result


def limit_at(rules, frac, heading, cap):
    """Quy định riêng cho xe máy được ưu tiên; quy định chung bị chặn theo trần xe máy."""
    general = None
    for r in rules:
        lo, hi = r["between"] or (0, 1)
        when, top = r["when"] or {}, r["max_speed"]
        if not (lo <= frac <= hi) or not top or top["unit"] != "km/h":
            continue
        if when.get("during") or when.get("vehicle") or when.get("heading") not in (None, heading):
            continue
        v, modes = top["value"], when.get("mode")
        if v % 5 or not 10 <= v <= 120:   # số lẻ gần như chắc là gõ nhầm
            continue
        if modes and "motorcycle" in modes:
            return min(v, CAP_ONEWAY)
        if not modes or "motor_vehicle" in modes:
            general = v if general is None else min(general, v)
    return min(general, cap) if general else 0


def main(release):
    vn, roads = load(release)
    geoms = shapely.from_wkb(roads["geometry"].to_pylist())
    shapely.prepare(vn)
    inside = shapely.intersects(vn, geoms)
    tiles, km = {}, 0
    for ok, geom, row in zip(inside, geoms, roads.drop(["geometry"]).to_pylist()):
        access = row["access_restrictions"]
        if not ok or row["class"] in SKIP_CLASS or denied(access):
            continue
        rules, oneway = row["speed_limits"], denied(access, "backward")
        cap = CAP_ONEWAY if oneway else CAP_TWOWAY
        cuts = sorted({0, 1, *(x for r in rules for x in (r["between"] or ()))})
        for lo, hi in zip(cuts, cuts[1:]):
            mid = (lo + hi) / 2
            f = limit_at(rules, mid, "forward", cap)
            b = 0 if oneway else limit_at(rules, mid, "backward", cap)
            if not f and not b:
                continue
            part = geom if (lo, hi) == (0, 1) else substring(geom, lo, hi, normalized=True)
            part = part.simplify(0.00001)
            pts = [(round(y * 1e5), round(x * 1e5)) for x, y in part.coords]
            if len(pts) < 2:
                continue
            flat = [*pts[0]]
            for p, q in zip(pts, pts[1:]):
                flat += [q[0] - p[0], q[1] - p[1]]
            x0, y0, x1, y1 = part.bounds
            for i in range(math.floor(y0 / CELL), math.floor(y1 / CELL) + 1):
                for j in range(math.floor(x0 / CELL), math.floor(x1 / CELL) + 1):
                    tiles.setdefault((i, j), []).append([f, b, flat])
            km += part.length * 108
    OUT.mkdir(parents=True, exist_ok=True)
    for old in OUT.glob("*.json"):
        old.unlink()
    for (i, j), ways in tiles.items():
        (OUT / f"{i}_{j}.json").write_text(json.dumps(ways, separators=(",", ":")))
    index = {"release": release, "cell": CELL, "tiles": sorted(f"{i}_{j}" for i, j in tiles)}
    (OUT / "index.json").write_text(json.dumps(index, separators=(",", ":")))
    print(f"{len(tiles)} ô, khoảng {km:,.0f} km đường có giới hạn tốc độ")


if __name__ == "__main__":
    main(sys.argv[1])
