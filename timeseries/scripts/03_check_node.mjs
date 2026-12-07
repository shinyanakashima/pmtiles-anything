// ブラウザと同じ読み取りコード（web/tsarchive.js）を Node で動かし、
// 記事に載せる数字（Range回数・読み出しバイト数・解析時間）を測る。
//   node scripts/03_check_node.mjs web/hokkaido_t2m.pmtiles
import { open, stat } from "node:fs/promises";
import { TimeSeriesArchive } from "../web/tsarchive.js";

const path = process.argv[2];

// HTTP の Range リクエストの代わりに、ファイルの一部を読む Source
class FileRangeSource {
  constructor(p) { this.p = p; }
  getKey() { return this.p; }
  async getBytes(offset, length) {
    const fh = await open(this.p, "r");
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, offset);
    await fh.close();
    const data = buf.buffer.slice(buf.byteOffset, buf.byteOffset + bytesRead);
    return { data };
  }
}

const size = (await stat(path)).size;
const a = await new TimeSeriesArchive(new FileRangeSource(path)).init();
const first = a.source.since(0);
console.log(`file: ${(size / 1024 / 1024).toFixed(2)} MB, tile_type=${a.header.tileType}, tile_compression=${a.header.tileCompression}`);
console.log(`zoom ${a.header.minZoom}-${a.header.maxZoom}, tiles=${a.header.numAddressedTiles}`);
console.log(`open: ${first.requests} reads, ${first.bytes} bytes (header + root directory + metadata)`);

const points = [["帯広", 143.20, 42.92], ["釧路", 144.38, 42.98]];
const result = [];
for (const [name, lon, lat] of points) {
  for (const z of a.levels) {
    const { tile, cell } = await a.seriesAt(lon, lat, z);
    const row = {
      point: name, tile: tile.key, level: a.meta.levels[z].label,
      cells: tile.cells.length, rows: tile.rows, tileKB: +(tile.tileBytes / 1024).toFixed(1),
      reads: tile.cached ? 0 : tile.io.requests, decodeMs: tile.cached ? 0 : +tile.decodeMs.toFixed(1),
      cell: cell ? `${cell.lon},${cell.lat}` : null, steps: cell ? cell.t.length : 0,
      meanC: cell ? +(cell.tmean.reduce((s, v) => s + v, 0) / cell.tmean.length).toFixed(2) : null,
    };
    result.push(row);
  }
}
console.table(result);
const c = (await a.seriesAt(143.20, 42.92, 8)).cell;
console.log("帯広 z8 先頭3日:", c.t.slice(0, 3).map((t, i) => `${new Date(t * 1000).toISOString().slice(0, 10)} 平均${c.tmean[i].toFixed(1)} 最高${c.tmax[i].toFixed(1)} 最低${c.tmin[i].toFixed(1)}`).join(" / "));
