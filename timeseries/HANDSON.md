# PMTilesのタイルに時系列を丸ごと入れる（ハンズオン用メモ）

## 何を作るか

PMTilesの「タイル種別」を不明（0）にして、各タイルの中に小さなParquetファイルを1つずつ入れる。Parquetの中身は、そのタイルの範囲にある格子点の気温の時系列（10年分）。

ブラウザでは地図をクリックした地点のタイルを1枚だけRangeリクエストで取り、Parquetを解いてグラフにする。

```
hokkaido_t2m.pmtiles
├─ z4 タイル … 1度メッシュ × 月平均   (Parquet)
├─ z6 タイル … 0.5度メッシュ × 旬平均 (Parquet)
└─ z8 タイル … 0.25度格子 × 日別      (Parquet)
```

## 入れ子の向き（GeoParquet + PMTiles との違い）

- GeoParquetにPMTilesを埋め込む: 表のファイルが主で、その中に表示用のタイル群を持たせる。属性で表を引いてから地図に出す向き。
- 今回: タイルのアーカイブが主で、1枚1枚のタイルが表（Parquet）になっている。場所でタイルを引いてから、その場所の時系列を丸ごと読む向き。

どちらもParquetとPMTilesを組み合わせるが、外側の索引が「行（属性）」か「場所（z/x/y）」かが逆になる。

## 先行の形式との違い

気象向けのタイル形式（wmtiles、Vaneなど）は「時刻ごとにタイルを分ける」。ある時刻の分布を地図に塗るには向くが、1地点の10年分を見るには時刻の数だけタイルを読むことになる。今回の形は逆で、1地点の推移は1回の読み出しで済み、ある日の分布を塗るには全タイルを読む必要がある。

## ファイル

| パス | 内容 |
|---|---|
| scripts/01_fetch_era5.py | ERA5の2m気温（毎時）を取り、北海道の日別値（平均・最高・最低）の表を作る |
| scripts/02_build_pmtiles.py | 表をズームごとに集計し、タイルごとのParquetにしてPMTilesに書く |
| scripts/03_check_node.mjs | ブラウザと同じ読み取りコードをNodeで動かし、Range回数や読み出しバイト数を測る |
| scripts/04_read_tile.py | 1タイルを取り出してpandasで読む |
| scripts/vendor.mjs | npmで入れたライブラリを web/vendor にコピーする |
| web/index.html, web/app.js | 地図とグラフの画面 |
| web/tsarchive.js | PMTilesからParquetタイルを読む部品（ブラウザとNodeで共通） |
| web/hokkaido_t2m.pmtiles | できあがったファイル |
| data/era5_hokkaido_daily.parquet | 01の出力（北海道の日別気温の表） |

## 手順

### 1. Pythonの準備

```bash
python3 -m pip install numpy pandas pyarrow h5py fsspec aiohttp requests pmtiles
```

### 2. データを取る

```bash
cd scripts
python3 01_fetch_era5.py 2015 2024 ../data/era5_hokkaido_daily.parquet
```

ERA5の月ごとのNetCDFは1ファイル1GB前後あるが、中は (27時刻 × 139緯度 × 277経度) のチャンクに分かれている。北海道を含むチャンクだけをRangeリクエストで取るので、1か月あたり約42MBで済む。ここでもクラウドネイティブな読み方をしている。

### 3. PMTilesを作る

```bash
python3 02_build_pmtiles.py ../data/era5_hokkaido_daily.parquet ../web/hokkaido_t2m.pmtiles
```

ポイントは3つ。

- ヘッダの `tile_type` は 0（Unknown / Other）、`tile_compression` は 1（なし）。圧縮はParquetの中でかける。
  - PMTiles v3の仕様では `tile_type` は 0x00 Unknown / Other、0x01 MVT、0x02 PNG、0x03 JPEG、0x04 WebP、0x05 AVIF、0x06 MapLibre Vector Tile。ヘッダに1つしかないので、1ファイルに入るタイルの種類は1つ。
  - 0 のタイルはMapLibreでは描けない（描けるのはベクタタイルか画像）。pmtilesライブラリでバイト列を取り、自分で読む。
- Parquetの列は `lon, lat, date, tmean, tmax, tmin`。気温は0.1℃単位のint16にして、日付と気温は差分符号化（DELTA_BINARY_PACKED）にする。1地点の値が日付順に並ぶので差が小さく、よく縮む。
- メタデータ（JSON）に、ズームごとの粒度・列の意味・単位・出典を書いておく。読む側はここを見て解釈する。

### 4. Nodeで読んでみる

```bash
npm install
node scripts/03_check_node.mjs web/hokkaido_t2m.pmtiles
python3 scripts/04_read_tile.py web/hokkaido_t2m.pmtiles 143.20 42.92 8
```

### 5. ブラウザで見る

```bash
npm run vendor
npx http-server web -p 8080 -c-1
```

`http://localhost:8080/` を開く。`python3 -m http.server` はRangeリクエストに対応していないので、PMTilesが読めない。

### 画面の中でやっていること

MapLibreの `addProtocol` は「描画できるもの」（ベクタタイルや画像）を返す仕組みなので、Parquetのタイルはそのままでは描けない。そこで `pmtiles` ライブラリでタイルのバイト列を直接取り、`hyparquet` で解いて、自分で GeoJSON（セルの塗り）とグラフ（uPlot）にしている。

1. 地図のズームから使うタイルのズーム（4/6/8）を決める
2. 表示範囲のタイルを読み、各セルの期間平均気温で塗る
3. クリックした地点について、z4・z6・z8の3枚のタイルを読み、月平均・旬平均・日別を1枚のグラフに重ねる
4. 各タイルのサイズ、Rangeリクエストの回数とバイト数、Parquetの解析時間を表に出す

## 記事で使える数字

測定は Node（`scripts/03_check_node.mjs`、ローカルの http-server 経由でも同じ値）。解析時間は手元の環境の目安。

| 項目 | 値 |
|---|---|
| 元データ | ERA5の月別ファイルは1本約1.1GB。北海道のチャンクだけ読むと1か月42MB（月によって84MB） |
| 日別の表（data/） | 532格子点（海を含む）× 3,653日、194万行、Parquetで28.5MB |
| PMTiles全体 | 1.87MB、タイル24枚（z4: 1枚、z6: 4枚、z8: 19枚）、陸の格子172点 |
| 開くときの読み出し | 2回・16.9KB（ヘッダとルートディレクトリで16KB、メタデータ559バイト） |
| 帯広の地点を読む | z4: 9.5KB / z6: 47.4KB / z8: 204.7KB。どれもRange 1回 |
| Parquetの解析時間 | z4: 約9ms / z6: 約16ms / z8: 約70ms |
| z8タイルの大きさ | 11〜262KB、平均97KB（中の格子点の数で変わる） |
| 差分符号化の効果 | z8全体で 3.25MB → 1.89MB（辞書符号化だけの場合との比較、約42%減） |

比べるとわかりやすい数字:

- 帯広の10年分の日別値（3,653日）を、時刻ごとにタイルを分ける形式で読むと、3,653枚のタイルを読むことになる。今回の形では1回・約205KB。
- 帯広を含むz8セルの年平均気温は 2015年 7.30℃ → 2023年 8.35℃（10年で最も高い）。グラフで2023年の夏の高さが見える。

## つまずいたところ

- `pmtiles` のESM版は `fflate` を名前で読み込む。ビルドせずにimport mapで読むときは、`fflate` もimport mapに書く（`scripts/vendor.mjs` で web/vendor にコピーしている）。
- MapLibreはWebGL2が使えないブラウザでは地図を作れない。この画面は地図が作れなくても、地点ボタンからグラフと表は出るようにしてある。
- GitHub Pagesに置き直した直後に開くと、あるタイルだけRangeが2回（+16KB）になることがある。ブラウザに残っていた古い応答と新しい応答でETagが食い違い、pmtilesがヘッダとルートディレクトリ（16KB）を読み直してからタイルを取り直すため。表の回数には、ETag不一致で捨てられた1回目のリクエストは入っていない。時間を置いて開き直すと各タイル1回に戻る。
- 公開版（GitHub Pages）でも、帯広の z4: 9.5KB / z6: 47.4KB / z8: 204.7KB がそれぞれRange 1回で読めることを確かめた。

## 気づいたこと・限界

- 1地点を見たいだけでも、同じタイルに入っている周りのセルの分まで読む。z8では1タイルに最大20点ほど入る。点を減らしたければズームを上げてタイルを小さくする。
- ある1日の分布を塗る用途には向かない（全タイルを読むことになる）。時刻ごとのタイルと使い分ける。
- 毎日データを足すような更新には向かない。追記のたびに全タイルを作り直すことになる。
- ERA5は観測値ではなく再解析値（0.25度、約20〜30km）。アメダスなど観測点のデータに差し替えても、同じ作り方で詰められる。

## データとライセンス

- ERA5（ECMWF / Copernicus Climate Change Service）。NSF NCAR RDA ds633.0 がAWS上に公開しているミラー（`nsf-ncar-era5`、認証不要）から取得。
- ライセンスはCC-BY（Copernicus Climate Data Store のERA5のページの表記）。出典を示せば商用を含めて使える。画面では "Contains modified Copernicus Climate Change Service information (ERA5)" と表示している。
- 引用: ERA5 DOI 10.24381/cds.adbb2d47、NCARのミラー ds633.0 DOI 10.5065/BH6N-5N20、論文 Hersbach, H. et al. (2020) The ERA5 global reanalysis. Q J R Meteorol Soc. 146: 1999–2049.
- 背景地図: 地理院タイル（淡色地図）
