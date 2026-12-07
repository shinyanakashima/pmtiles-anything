# pmtiles-anything

PMTilesに地図タイル以外のものを詰めてみる実験の置き場です。

PMTilesはヘッダでタイル種別を「不明（0）」にできるので、z/x/yで引ける入れ物として、中身は何でも入れられます。HTTPのRangeリクエストで1タイルずつ取れる性質はそのまま使えます。

## フォルダ

| フォルダ | 中身 | 状態 |
|---|---|---|
| [timeseries/](timeseries/) | 各タイルに、その範囲の気温の時系列（10年分）をParquetで丸ごと入れる | 試作あり |
| pointcloud/ | 点群を詰める | 予定 |
| search-index/ | 検索用の索引を詰める | 予定 |

それぞれのフォルダに、データの取得からPMTilesの作成、ブラウザでの表示までの手順を置きます。

## timeseries の試し方

```bash
cd timeseries
npm install
npm run vendor
npx http-server web -p 8080 -c-1
```

`http://localhost:8080/` を開くと、北海道の地図をクリックした地点の気温の推移がグラフになります。PMTilesファイル（約1.9MB）はリポジトリに入っているので、データの取得からやり直さなくても動きます。作り方は [timeseries/HANDSON.md](timeseries/HANDSON.md) を見てください。

## データの出典

- timeseries: ERA5（ECMWF / Copernicus Climate Change Service）。NSF NCAR RDA ds633.0 のAWS上のミラーから取得し、加工しています。ライセンスはCC-BY。Contains modified Copernicus Climate Change Service information (ERA5). DOI: [10.24381/cds.adbb2d47](https://doi.org/10.24381/cds.adbb2d47)
- 背景地図: [地理院タイル](https://maps.gsi.go.jp/development/ichiran.html)（淡色地図）

## ライセンス

コードはMIT License（[LICENSE](LICENSE)）。データは上記それぞれのライセンスに従います。
