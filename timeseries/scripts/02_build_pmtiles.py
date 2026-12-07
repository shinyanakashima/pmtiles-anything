"""日別の気温表から、タイルごとに時系列を丸ごと入れた PMTiles を作る。

- タイルの中身は Parquet（1タイル = 1つの小さな Parquet ファイル）
- PMTiles のタイル種別は 0（不明）、タイル圧縮は none（Parquet が中で圧縮している）
- ズームごとに空間と時間の粒度を変える

    z4: 1.0度メッシュ × 月平均
    z6: 0.5度メッシュ × 旬平均（上旬・中旬・下旬）
    z8: 0.25度（ERA5の格子そのまま） × 日別

使い方:
    python 02_build_pmtiles.py ../data/era5_hokkaido_daily.parquet ../web/hokkaido_t2m.pmtiles
"""
import io
import json
import math
import sys

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer

LAND_MIN = 0.3  # 陸の割合がこれ未満の格子（海）は入れない

LEVELS = {
    4: {"cell_deg": 1.0, "period": "month", "label": "1度メッシュ・月平均"},
    6: {"cell_deg": 0.5, "period": "dekad", "label": "0.5度メッシュ・旬平均"},
    8: {"cell_deg": 0.25, "period": "day", "label": "0.25度格子・日別"},
}


def lonlat_to_tile(lon, lat, z):
    n = 2 ** z
    x = np.floor((lon + 180.0) / 360.0 * n).astype(int)
    lat_r = np.radians(lat)
    y = np.floor((1.0 - np.log(np.tan(lat_r) + 1.0 / np.cos(lat_r)) / math.pi) / 2.0 * n).astype(int)
    return x, y


def period_start(dates, period):
    d = pd.DatetimeIndex(pd.to_datetime(dates))
    if period == "day":
        return d
    if period == "month":
        return d.to_period("M").to_timestamp()
    if period == "dekad":  # 1日・11日・21日を旬の始まりとする
        day = np.where(d.day <= 10, 1, np.where(d.day <= 20, 11, 21))
        return pd.to_datetime({"year": d.year, "month": d.month, "day": day})
    raise ValueError(period)


def aggregate(df, cell_deg, period):
    """格子点をセルにまとめ、期間ごとに平均する。最高・最低は期間内の平均値。"""
    g = df.copy()
    if cell_deg > 0.25:
        # ERA5 の格子点（0.25度刻み）をセル中心へ寄せる
        g["lon"] = (np.floor(g["lon"] / cell_deg) + 0.5) * cell_deg
        g["lat"] = (np.floor(g["lat"] / cell_deg) + 0.5) * cell_deg
    g["date"] = np.asarray(pd.DatetimeIndex(period_start(g["date"], period)))
    out = (g.groupby(["lon", "lat", "date"], as_index=False)[["tmean", "tmax", "tmin"]].mean())
    return out


def to_parquet_bytes(t, delta=True):
    table = pa.table({
        "lon": pa.array(t["lon"].to_numpy(np.float32)),
        "lat": pa.array(t["lat"].to_numpy(np.float32)),
        "date": pa.array(pd.to_datetime(t["date"]).dt.date, type=pa.date32()),
        # 0.1℃単位の整数にしてサイズを抑える（読むときに10で割る）
        "tmean": pa.array(np.round(t["tmean"].to_numpy() * 10).astype(np.int16)),
        "tmax": pa.array(np.round(t["tmax"].to_numpy() * 10).astype(np.int16)),
        "tmin": pa.array(np.round(t["tmin"].to_numpy() * 10).astype(np.int16)),
    })
    buf = io.BytesIO()
    # 経度・緯度は辞書、日付と気温は差分（DELTA_BINARY_PACKED）で符号化する。
    # 1地点の値が日付順に並ぶので、前日との差は小さく、ビット数を詰められる。
    enc = {c: "DELTA_BINARY_PACKED" for c in ("date", "tmean", "tmax", "tmin")} if delta else None
    pq.write_table(table, buf, compression="snappy", use_dictionary=["lon", "lat"] if delta else True,
                   column_encoding=enc, write_statistics=False, row_group_size=len(t) or 1)
    return buf.getvalue()


def main(src, dst):
    df = pd.read_parquet(src)
    df = df[df["land"] >= LAND_MIN].drop(columns="land")
    print(f"input: {df[['lon','lat']].drop_duplicates().shape[0]} land points, "
          f"{df['date'].nunique()} days, {df['date'].min()} .. {df['date'].max()}")

    tiles = {}
    stats = {}
    for z, lv in LEVELS.items():
        a = aggregate(df, lv["cell_deg"], lv["period"])
        x, y = lonlat_to_tile(a["lon"].to_numpy(), a["lat"].to_numpy(), z)
        a["x"], a["y"] = x, y
        sizes, plain_sizes = [], []
        for (tx, ty), t in a.groupby(["x", "y"]):
            t = t.sort_values(["lon", "lat", "date"])
            data = to_parquet_bytes(t)
            tiles[zxy_to_tileid(z, int(tx), int(ty))] = data
            sizes.append(len(data))
            plain_sizes.append(len(to_parquet_bytes(t, delta=False)))
        stats[z] = {"tiles": len(sizes), "cells": int(a[["lon", "lat"]].drop_duplicates().shape[0]),
                    "steps": int(a["date"].nunique()),
                    "tile_bytes_min": min(sizes), "tile_bytes_max": max(sizes),
                    "tile_bytes_mean": int(np.mean(sizes)),
                    "total_bytes": int(sum(sizes)),
                    "total_bytes_if_dictionary_only": int(sum(plain_sizes))}
        print(f"z{z}: {stats[z]}")

    lon0, lon1 = float(df["lon"].min()), float(df["lon"].max())
    lat0, lat1 = float(df["lat"].min()), float(df["lat"].max())
    metadata = {
        "name": "ERA5 2m気温 北海道 日別時系列（タイル内Parquet）",
        "description": "各タイルに、そのタイル内のセルの気温時系列をParquetで丸ごと格納。",
        "attribution": "Contains modified Copernicus Climate Change Service information (ERA5). Distributed via NSF NCAR RDA ds633.0.",
        "tile_format": "parquet",
        "columns": {
            "lon": "セル中心の経度", "lat": "セル中心の緯度",
            "date": "期間の初日（日本時間）",
            "tmean": "日平均気温の期間平均 [0.1℃]",
            "tmax": "日最高気温の期間平均 [0.1℃]",
            "tmin": "日最低気温の期間平均 [0.1℃]",
        },
        "value_scale": 0.1,
        "levels": {str(z): lv for z, lv in LEVELS.items()},
        "period": [str(df["date"].min()), str(df["date"].max())],
    }

    with open(dst, "wb") as f:
        w = Writer(f)
        for tid in sorted(tiles):
            w.write_tile(tid, tiles[tid])
        w.finalize({
            "tile_type": TileType.UNKNOWN,
            "tile_compression": Compression.NONE,
            "min_lon_e7": int((lon0 - 0.5) * 1e7), "min_lat_e7": int((lat0 - 0.5) * 1e7),
            "max_lon_e7": int((lon1 + 0.5) * 1e7), "max_lat_e7": int((lat1 + 0.5) * 1e7),
            "center_zoom": 6,
            "center_lon_e7": int(143.2 * 1e7), "center_lat_e7": int(43.3 * 1e7),
        }, metadata)
    with open(dst.replace(".pmtiles", ".stats.json"), "w") as f:
        json.dump(stats, f, ensure_ascii=False, indent=2)
    print("wrote", dst)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
