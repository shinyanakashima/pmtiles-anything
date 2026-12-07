// PMTiles の中の「Parquet タイル」を読むための小さな部品。
// ブラウザでも Node でも同じコードで動く（どちらも ESM）。
import { PMTiles } from "pmtiles";
import { parquetReadObjects } from "hyparquet";

// Range リクエストの回数とバイト数を数えるための包み
export class CountingSource {
  constructor(inner) {
    this.inner = inner;
    this.log = [];
  }
  getKey() {
    return this.inner.getKey();
  }
  async getBytes(offset, length, signal, etag) {
    const res = await this.inner.getBytes(offset, length, signal, etag);
    this.log.push({ offset, length, bytes: res.data.byteLength });
    return res;
  }
  mark() {
    return this.log.length;
  }
  since(mark) {
    const part = this.log.slice(mark);
    return { requests: part.length, bytes: part.reduce((s, r) => s + r.bytes, 0) };
  }
}

export function lonLatToTile(lon, lat, z) {
  const n = 2 ** z;
  const x = Math.floor(((lon + 180) / 360) * n);
  const r = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n);
  return { x, y };
}

export class TimeSeriesArchive {
  constructor(source) {
    this.source = new CountingSource(source);
    this.pm = new PMTiles(this.source);
    this.cache = new Map();
  }

  async init() {
    this.header = await this.pm.getHeader();
    this.meta = await this.pm.getMetadata();
    this.levels = Object.keys(this.meta.levels).map(Number).sort((a, b) => a - b);
    return this;
  }

  // 地図のズームから、使うタイルのズーム（4/6/8）を選ぶ
  levelFor(mapZoom) {
    let z = this.levels[0];
    for (const l of this.levels) if (mapZoom + 0.5 >= l) z = l;
    return z;
  }

  // 1タイルを読み、セルごとの時系列にまとめて返す
  async readTile(z, x, y) {
    const key = `${z}/${x}/${y}`;
    if (this.cache.has(key)) return { ...this.cache.get(key), cached: true };
    const m = this.source.mark();
    const t0 = performance.now();
    const res = await this.pm.getZxy(z, x, y);
    const t1 = performance.now();
    if (!res) {
      const empty = { key, cells: [], tileBytes: 0, rows: 0, io: this.source.since(m), fetchMs: t1 - t0, decodeMs: 0 };
      this.cache.set(key, empty);
      return empty;
    }
    const rows = await parquetReadObjects({ file: res.data });
    const t2 = performance.now();
    const scale = this.meta.value_scale ?? 1;
    const byCell = new Map();
    for (const r of rows) {
      const ck = `${r.lon},${r.lat}`;
      let c = byCell.get(ck);
      if (!c) {
        c = { lon: r.lon, lat: r.lat, t: [], tmean: [], tmax: [], tmin: [] };
        byCell.set(ck, c);
      }
      // DATE 型は hyparquet が Date に変換して返す
      c.t.push(r.date.getTime() / 1000);
      c.tmean.push(r.tmean * scale);
      c.tmax.push(r.tmax * scale);
      c.tmin.push(r.tmin * scale);
    }
    const out = {
      key, z, x, y,
      cells: [...byCell.values()],
      tileBytes: res.data.byteLength,
      rows: rows.length,
      io: this.source.since(m),
      fetchMs: t1 - t0,
      decodeMs: t2 - t1,
    };
    this.cache.set(key, out);
    return out;
  }

  // ある地点を含むセルの時系列を、指定ズームのタイルから探す
  async seriesAt(lon, lat, z) {
    const { x, y } = lonLatToTile(lon, lat, z);
    const tile = await this.readTile(z, x, y);
    const half = this.meta.levels[z].cell_deg / 2;
    let best = null;
    let bestD = Infinity;
    for (const c of tile.cells) {
      const d = Math.hypot(c.lon - lon, c.lat - lat);
      if (d < bestD) { bestD = d; best = c; }
    }
    // セルの外側（海など）をクリックした場合は、近くにあっても採らない
    if (best && (Math.abs(best.lon - lon) > half * 1.5 || Math.abs(best.lat - lat) > half * 1.5)) best = null;
    return { tile, cell: best };
  }
}
