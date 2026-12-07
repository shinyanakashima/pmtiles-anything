import * as maplibregl from "maplibre-gl";
import { FetchSource } from "pmtiles";
import uPlot from "uplot";
import { TimeSeriesArchive, lonLatToTile } from "./tsarchive.js";

const PMTILES_URL = new URL("./hokkaido_t2m.pmtiles", location.href).href;

const PRESETS = [
  ["帯広", 143.20, 42.92], ["札幌", 141.35, 43.06], ["旭川", 142.37, 43.77],
  ["稚内", 141.68, 45.42], ["釧路", 144.38, 42.98], ["函館", 140.73, 41.77],
];

const LEVEL_STYLE = {
  8: { label: "日別", stroke: "rgba(120,130,140,0.55)", width: 1 },
  6: { label: "旬平均", stroke: "#2b7bb9", width: 1.5 },
  4: { label: "月平均", stroke: "#d95f02", width: 2.5 },
};

const fmtKB = (b) => (b / 1024).toFixed(1) + " KB";
const $ = (s) => document.querySelector(s);

const archive = await new TimeSeriesArchive(new FetchSource(PMTILES_URL)).init();
const firstIO = archive.source.since(0);
$("#level").textContent = "タイルの目次を読みました";

// 地点ボタンは地図より先に置く（地図が描けない環境でもグラフは見られるように）
for (const [name, lon, lat] of PRESETS) {
  const b = document.createElement("button");
  b.textContent = name;
  b.onclick = () => showPoint(lon, lat, name).catch(showError);
  $("#presets").append(b);
}

function showError(err) {
  console.error(err);
  $("#level").textContent = "エラー: " + (err && err.message ? err.message : err);
}

let map = null;
try {
  map = createMap();
} catch (err) {
  $("#level").textContent = "このブラウザでは地図を描けませんでした（WebGLが使えない可能性があります）。地点ボタンからグラフは見られます。";
  console.error(err);
}

function createMap() {
  const m = new maplibregl.Map({
    container: "map",
    style: {
      version: 8,
      sources: {
        pale: {
          type: "raster",
          tiles: ["https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png"],
          tileSize: 256,
          attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html">地理院タイル</a>',
        },
        cells: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
        pick: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
      },
      layers: [
        { id: "pale", type: "raster", source: "pale" },
        {
          id: "cells", type: "fill", source: "cells",
          paint: {
            "fill-color": ["interpolate", ["linear"], ["get", "mean"],
              0, "#3b4cc0", 4, "#8db0fe", 7, "#f2e6c4", 9, "#f49a7b", 11, "#b40426"],
            "fill-opacity": 0.55,
            "fill-outline-color": "rgba(255,255,255,0.6)",
          },
        },
        { id: "pick", type: "line", source: "pick", paint: { "line-color": "#111", "line-width": 2 } },
      ],
    },
    center: [143.0, 43.4],
    zoom: 6,
    attributionControl: { customAttribution: "Contains modified Copernicus Climate Change Service information (ERA5)" },
  });
  m.addControl(new maplibregl.NavigationControl(), "top-right");
  return m;
}

function cellPolygon(c, deg) {
  const h = deg / 2;
  return [[[c.lon - h, c.lat - h], [c.lon + h, c.lat - h], [c.lon + h, c.lat + h], [c.lon - h, c.lat + h], [c.lon - h, c.lat - h]]];
}

const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

// 表示範囲のタイルを読み、セルを期間平均気温で塗る
async function refreshCells() {
  const z = archive.levelFor(map.getZoom());
  const deg = archive.meta.levels[z].cell_deg;
  const b = map.getBounds();
  const h = archive.header;
  const w = Math.max(b.getWest(), h.minLon), e = Math.min(b.getEast(), h.maxLon);
  const s = Math.max(b.getSouth(), h.minLat), n = Math.min(b.getNorth(), h.maxLat);
  $("#level").textContent = `地図ズーム ${map.getZoom().toFixed(1)} → タイル z${z}（${archive.meta.levels[z].label}）`;
  if (w >= e || s >= n) return;
  const a = lonLatToTile(w, n, z), c = lonLatToTile(e, s, z);
  const jobs = [];
  for (let x = a.x; x <= c.x; x++) for (let y = a.y; y <= c.y; y++) jobs.push(archive.readTile(z, x, y));
  const tiles = await Promise.all(jobs);
  if (archive.levelFor(map.getZoom()) !== z) return; // 読んでいる間にズームが変わった
  const features = [];
  for (const t of tiles) for (const cell of t.cells) {
    features.push({ type: "Feature", properties: { mean: mean(cell.tmean) }, geometry: { type: "Polygon", coordinates: cellPolygon(cell, deg) } });
  }
  map.getSource("cells").setData({ type: "FeatureCollection", features });
}

let plot = null;

async function showPoint(lon, lat, name) {
  const results = [];
  for (const z of archive.levels) results.push({ z, ...(await archive.seriesAt(lon, lat, z)) });
  const hit = results.filter((r) => r.cell);
  if (!hit.length) {
    $("#point").textContent = `${lon.toFixed(2)}, ${lat.toFixed(2)} にはデータがありません（海か範囲外です）`;
    return;
  }
  const fine = hit[hit.length - 1];
  $("#point").textContent = `${name ? name + "　" : ""}${lon.toFixed(2)}, ${lat.toFixed(2)}（最寄りの格子 ${fine.cell.lon.toFixed(2)}, ${fine.cell.lat.toFixed(2)}）`;
  map?.getSource("pick")?.setData({
    type: "FeatureCollection",
    features: hit.map((r) => ({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: cellPolygon(r.cell, archive.meta.levels[r.z].cell_deg) } })),
  });

  // 3つのズームの時系列を1枚のグラフに重ねる（粗いほうは線をつなぐ）
  const order = [8, 6, 4].filter((z) => hit.some((r) => r.z === z));
  const data = uPlot.join(order.map((z) => {
    const c = hit.find((r) => r.z === z).cell;
    return [c.t, c.tmean];
  }));
  const series = [{}].concat(order.map((z) => ({
    label: `z${z} ${LEVEL_STYLE[z].label}`, stroke: LEVEL_STYLE[z].stroke, width: LEVEL_STYLE[z].width,
    spanGaps: true, points: { show: false }, value: (u, v) => (v == null ? "-" : v.toFixed(1) + "℃"),
  })));
  if (plot) plot.destroy();
  plot = new uPlot({
    width: $("#chart").clientWidth || 420, height: 260, series,
    axes: [{}, { label: "気温（℃）" }],
    scales: { x: { time: true } },
    cursor: { drag: { x: true, y: false } },
  }, data, $("#chart"));

  const tb = $("#io tbody");
  tb.innerHTML = "";
  for (const r of results) {
    const t = r.tile;
    const io = t.cached ? "キャッシュ" : `${t.io.requests}回 ${fmtKB(t.io.bytes)}`;
    tb.insertAdjacentHTML("beforeend",
      `<tr><td>${t.key}</td><td>${archive.meta.levels[r.z].label}</td><td>${t.cells.length}</td><td>${t.rows.toLocaleString()}</td>` +
      `<td>${fmtKB(t.tileBytes)}</td><td>${io}</td><td>${t.cached ? "-" : t.decodeMs.toFixed(0) + " ms"}</td></tr>`);
  }
}

if (map) {
  map.on("click", (e) => showPoint(e.lngLat.lng, e.lngLat.lat).catch(showError));
  map.on("moveend", () => refreshCells().catch(showError));
  map.on("load", () => refreshCells().catch(showError));
  map.on("error", (e) => console.error(e.error));
}

const [p0, p1] = archive.meta.period;
$("#note").innerHTML =
  `期間 ${p0}〜${p1}。最初にヘッダとディレクトリ・メタデータを ${firstIO.requests} 回、${fmtKB(firstIO.bytes)} 読みました。以降は1タイルにつき1回のRangeリクエストです。<br>` +
  `データ: ERA5 2m気温（ECMWF / Copernicus Climate Change Service、NSF NCAR RDA ds633.0 経由）。塗り色は期間平均気温。`;
