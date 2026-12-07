"""PMTiles から1タイルを取り出し、中の Parquet を pandas で読む。

    python 04_read_tile.py ../web/hokkaido_t2m.pmtiles 143.20 42.92 8
"""
import io
import math
import sys

import pandas as pd
from pmtiles.reader import MmapSource, Reader


def lonlat_to_tile(lon, lat, z):
    n = 2 ** z
    x = int((lon + 180.0) / 360.0 * n)
    r = math.radians(lat)
    y = int((1.0 - math.log(math.tan(r) + 1.0 / math.cos(r)) / math.pi) / 2.0 * n)
    return x, y


path, lon, lat, z = sys.argv[1], float(sys.argv[2]), float(sys.argv[3]), int(sys.argv[4])
with open(path, "rb") as f:
    reader = Reader(MmapSource(f))
    meta = reader.metadata()
    x, y = lonlat_to_tile(lon, lat, z)
    data = reader.get(z, x, y)
    print(f"tile {z}/{x}/{y}: {len(data):,} bytes, {meta['levels'][str(z)]['label']}")
    df = pd.read_parquet(io.BytesIO(data))
    for c in ("tmean", "tmax", "tmin"):
        df[c] = df[c] * meta["value_scale"]
    df["d"] = (df["lon"] - lon) ** 2 + (df["lat"] - lat) ** 2
    near = df[df["d"] == df["d"].min()].drop(columns="d")
    print(f"cells in tile: {df[['lon', 'lat']].drop_duplicates().shape[0]}, rows: {len(df):,}")
    print(near.head())
    s = near.set_index(pd.to_datetime(near["date"]))["tmean"]
    print("年平均気温:")
    print(s.groupby(s.index.year).mean().round(2).to_string())
