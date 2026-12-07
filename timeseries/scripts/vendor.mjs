// node_modules からブラウザ用のファイルを web/vendor にコピーする
import { cpSync, mkdirSync, rmSync } from "node:fs";
const nm = process.env.NODE_MODULES ?? "node_modules";
const v = "web/vendor";
rmSync(v, { recursive: true, force: true });
mkdirSync(v, { recursive: true });
cpSync(`${nm}/maplibre-gl/dist`, v, { recursive: true, filter: (p) => !p.endsWith(".map") && !p.includes("-dev") && !p.endsWith(".d.ts") });
cpSync(`${nm}/pmtiles/dist/esm`, `${v}/pmtiles`, { recursive: true, filter: (p) => !p.endsWith(".map") });
cpSync(`${nm}/hyparquet/src`, `${v}/hyparquet/src`, { recursive: true });
cpSync(`${nm}/uplot/dist/uPlot.esm.js`, `${v}/uPlot.esm.js`);
// pmtiles が内部で import している fflate（gzip展開）もブラウザ用に置く
cpSync(`${nm}/fflate/esm/browser.js`, `${v}/fflate.js`);
cpSync(`${nm}/uplot/dist/uPlot.min.css`, `${v}/uPlot.min.css`);
console.log("copied to", v);
