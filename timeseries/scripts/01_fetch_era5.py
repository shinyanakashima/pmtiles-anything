"""ERA5の2m気温（毎時）から、北海道周辺の日別値（平均・最高・最低）を作る。

データ: ERA5 (ECMWF / Copernicus Climate Change Service)
配布元: NSF NCAR RDA ds633.0 の AWS S3 公開ミラー (s3://nsf-ncar-era5, 認証不要)
ライセンス: CC-BY（出典表示で商用利用可）。DOI 10.24381/cds.adbb2d47 / ds633.0 DOI 10.5065/BH6N-5N20

月ごとの NetCDF は 1ファイル 1GB 前後あるが、中身は (27時刻, 139緯度, 277経度) の
チャンクに分かれている。北海道を含むチャンクの位置を h5py で調べ、そのバイト範囲だけを
HTTP Range で取りに行く（1か月あたり約42MB）。

使い方:
    python 01_fetch_era5.py 2015 2024 ../data/era5_hokkaido_daily.parquet
"""
import sys
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import fsspec
import h5py
import numpy as np
import pandas as pd
import requests

BASE = "https://nsf-ncar-era5.s3.amazonaws.com"
VAR = "e5.oper.an.sfc.128_167_2t.ll025sc"
LSM = f"{BASE}/e5.oper.invariant/197901/e5.oper.invariant.128_172_lsm.ll025sc.1979010100_1979010100.nc"

# 北海道を囲む範囲（ERA5の0.25度格子）
LAT_N, LAT_S = 45.75, 41.25
LON_W, LON_E = 139.25, 146.0

session = requests.Session()


def month_url(y, m):
    last = pd.Period(f"{y}-{m:02d}").days_in_month
    return f"{BASE}/e5.oper.an.sfc/{y}{m:02d}/{VAR}.{y}{m:02d}0100_{y}{m:02d}{last}23.nc"


def open_h5(url):
    fs = fsspec.filesystem("https", client_kwargs={"trust_env": True})
    return h5py.File(fs.open(url, block_size=2**20), "r")


def read_range(url, offset, size):
    for i in range(5):
        try:
            r = session.get(url, headers={"Range": f"bytes={offset}-{offset + size - 1}"}, timeout=120)
            r.raise_for_status()
            return r.content
        except Exception:
            time.sleep(2 * (i + 1))
    raise RuntimeError(f"range read failed: {url}")


def decode_chunk(buf, shape):
    """gzip を解いて HDF5 の shuffle フィルタを戻す。"""
    raw = np.frombuffer(zlib.decompress(buf), dtype=np.uint8)
    n = raw.size // 4
    return raw.reshape(4, n).T.copy().view("<f4").reshape(shape)


def fetch_month(y, m, i0, i1, j0, j1):
    url = month_url(y, m)
    h = open_h5(url)
    d = h["VAR_2T"]
    times = pd.to_datetime(h["time"][:], unit="h", origin="1900-01-01")
    ct, cy, cx = d.chunks
    nt = d.shape[0]
    out = np.empty((nt, i1 - i0, j1 - j0), dtype=np.float32)
    infos = [d.id.get_chunk_info(k) for k in range(d.id.get_num_chunks())]
    # 北海道の範囲と重なるチャンクだけを選ぶ（ファイルによってチャンクの切れ目が違う）
    want = [c for c in infos
            if c.chunk_offset[1] < i1 and c.chunk_offset[1] + cy > i0
            and c.chunk_offset[2] < j1 and c.chunk_offset[2] + cx > j0]
    with ThreadPoolExecutor(8) as ex:
        bufs = list(ex.map(lambda c: read_range(url, c.byte_offset, c.size), want))
    nbytes = 0
    for c, buf in zip(want, bufs):
        t0, y0, x0 = c.chunk_offset
        a = decode_chunk(buf, (ct, cy, cx))
        tn = min(ct, nt - t0)
        ya, yb = max(i0, y0), min(i1, y0 + cy)
        xa, xb = max(j0, x0), min(j1, x0 + cx)
        out[t0:t0 + tn, ya - i0:yb - i0, xa - j0:xb - j0] = a[:tn, ya - y0:yb - y0, xa - x0:xb - x0]
        nbytes += len(buf)
    return times, out, nbytes


def main(y0, y1, dst):
    cache = Path(dst).parent / "_era5_cache"
    cache.mkdir(exist_ok=True)

    h = open_h5(month_url(y0, 1))
    lat = h["latitude"][:]
    lon = h["longitude"][:]
    i0 = int(np.where(np.isclose(lat, LAT_N))[0][0]); i1 = int(np.where(np.isclose(lat, LAT_S))[0][0]) + 1
    j0 = int(np.where(np.isclose(lon, LON_W))[0][0]); j1 = int(np.where(np.isclose(lon, LON_E))[0][0]) + 1
    glat, glon = lat[i0:i1], lon[j0:j1]

    # 陸海マスク（陸の割合）
    hl = open_h5(LSM)
    lsm = hl["LSM"][0, i0:i1, j0:j1]

    total = 0
    # 日本時間で日を切るため、前年12月も取る
    months = [(y0 - 1, 12)] + [(y, m) for y in range(y0, y1 + 1) for m in range(1, 13)]
    for y, m in months:
        f = cache / f"{y}{m:02d}.npz"
        if f.exists():
            continue
        t = time.time()
        times, arr, nb = fetch_month(y, m, i0, i1, j0, j1)
        np.savez(f, times=times.values.astype("datetime64[h]").astype(np.int64), t2m=arr)
        total += nb
        print(f"{y}-{m:02d} {nb/1e6:.1f}MB {time.time()-t:.1f}s", flush=True)

    times, arrs = [], []
    for y, m in months:
        z = np.load(cache / f"{y}{m:02d}.npz")
        times.append(z["times"]); arrs.append(z["t2m"])
    t = pd.to_datetime(np.concatenate(times), unit="h") + pd.Timedelta(hours=9)  # JST
    a = np.concatenate(arrs) - 273.15
    day = t.normalize()
    # 24時間そろった日だけ使う
    s = pd.Series(1, index=day).groupby(level=0).size()
    days = s[s == 24].index
    days = days[(days >= f"{y0}-01-01") & (days <= f"{y1}-12-31")]

    rows = []
    ny, nx = a.shape[1:]
    df_t = pd.DataFrame(a.reshape(len(t), -1), index=day)
    g = df_t.groupby(level=0)
    mean, mx, mn = g.mean().loc[days], g.max().loc[days], g.min().loc[days]
    for k in range(ny * nx):
        yi, xi = divmod(k, nx)
        rows.append(pd.DataFrame({
            "lon": np.float32(glon[xi]), "lat": np.float32(glat[yi]),
            "land": np.float32(lsm[yi, xi]),
            "date": days.date,
            "tmean": mean[k].values.astype(np.float32),
            "tmax": mx[k].values.astype(np.float32),
            "tmin": mn[k].values.astype(np.float32),
        }))
    df = pd.concat(rows, ignore_index=True)
    df.to_parquet(dst, index=False)
    print(f"wrote {dst}: {len(df):,} rows, {ny*nx} grid points, {len(days)} days")


if __name__ == "__main__":
    main(int(sys.argv[1]), int(sys.argv[2]), sys.argv[3])
