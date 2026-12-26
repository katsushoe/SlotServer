# SlotServer

パチスロ台（100台）を全ユーザーで共有するためのサーバーです。台の設定・モード・カウンター・当選履歴と、ユーザーごとの累計を、専用の SQLite ファイルに保存します。抽選もサーバーで行い、画面には決まった結果だけを返します。
ゲーム本体（WonderDungeon）とは、コードもデータベースも分かれています。利用者がログイン中かどうかは呼び出し側（ゲームのサーバー）が確かめ、ユーザーIDと名前を渡します。

## 構成

| ファイル | 内容 |
| --- | --- |
| `php/SlotServer.php` | 本体（公開版と、手元で遊ぶ時の `tools/serve.py` の両方で使う）。`(new SlotServer($db))->handle($method, $route, $body, ['id' => …, 'name' => …])` が `[状態コード, 返す内容]` を返す。2つ目の引数を `true` にするとデバッグモード（手元用。公開版では渡さない） |
| `php/SlotEngine.php` | 確率表と、1ゲームの抽選の計算。**確率と規則の正本**。`SlotServer.php` が読み込むので、同じフォルダーに置く |
| `php/cron.php` | Cron で1分ごとに動かす定期処理（全体リセットと、台の解放） |
| `tests/test_slot_server.cjs` | API・定期処理・メンテナンスを確かめるテスト（古い版のゲームの `save` を含む） |
| `tests/test_slot_spin.cjs` | `spin`・`rules` と、新しい版（`v=2`）の API を確かめるテスト |
| `tests/test_slot_engine.cjs` | 抽選が、照合用データと1ゲームずつ一致することを確かめるテスト |
| `tools/measure.php` | 設定ごとのボーナス確率・機械割・当選のきっかけの内訳を、何億回も回して測る |
| `tools/measure.rs` | `measure.php` から呼ぶ計算の部分。`SlotEngine.php` の写しで、確率表は `SlotEngine.php` から受け取る |
| `tools/make_vectors.php` | 照合用データを、今の `SlotEngine.php` から作り直す |
| `backup_tray/` | サーバーの日次バックアップを Windows のPCへ取得する常駐アプリ。使い方・設定・自動起動・テスト：[docs/backup-tray.md](docs/backup-tray.md) |

直接の公開用の入口はありません。WonderDungeon の `server/slot.php`（公開版）と `tools/slot_worker.php`（手元用）が `api/slot/…` を受けて呼びます。

## API

WonderDungeon では `api/slot/` の下に置かれ、すべてログイン（`X-WD-Token`）が必要です。`no` は台番号（1〜100）、`lease` は「プレイ開始」で受け取る合言葉です。

| API | 渡すもの | 返すもの・働き |
| --- | --- | --- |
| `GET hall` | なし | `maintenance`・`closeIn` と、100台の一覧 `machines`（`no`・ゲーム数・BIG・REG・遊んでいる人の名前 `user`・自分の台か `me`） |
| `GET machine` | `no`・`since`・`lease` | `maintenance`・`closeIn`、台の様子 `machine`、自分の累計 `player`、`since` より後の全ユーザーの大当たり `wins` と最後の番号 `last`。5秒ごとの更新に使う。古い版には、設定とモードを、遊んでいる本人にだけ返す |
| `POST start` | `no`・`name` | プレイ開始。台を占有し `lease` と `closeIn` を返す。使用中は 409 `busy` |
| `POST spin` | `no`・`lease`・`n`・`bet`・`landed` | 1ゲームの抽選と保存（下の「抽選」） |
| `GET rules` | なし | 確率・払い出し・機械割の表 |
| `POST save` | `no`・`lease`・`state`・`stat`・`player`・`win` | 古い版（0.1.17.0 まで）の、1ゲームごとの保存。無プレイ時間を0に戻す。`win`（`big`・`reg`）は全員に知らせる。解放済みは 409 `lost`、おかしな値は 422 |
| `POST release` | `no`・`lease`・`n`・`landed` | プレイ終了。最後のゲームを確定して、台を空ける。`n` か `landed` が合わない時は、仮に確定した内容のまま空ける |

- `closeIn` は、サーバーの時計で数えた閉店（メンテナンスの開始）までの残り秒数です。閉店中は 0、メンテナンスの時間が無い設定では `null` です。閉店のアナウンスは、端末の時計ではなくこの値を基準にします。
- メンテナンス中の `start`・`spin`・`save` は 503 `maintenance` です。
- 番号や形式の誤りは 400、無い API は 404 です。
- 1人が占有できるのは1台です。別の台で `start` すると、前の台は空きます。
- 同じユーザーの大当たりは、台が違っても、10秒以内の2つ目を知らせません。知らせは10分で消えます。

### 抽選（`spin`）

通信の取り決めの正本は、WonderDungeon の `docs/slot-server-design.md` です。確率・モード・天井・ストック・払い出しは SlotServer で決め、`php/SlotEngine.php` を正本とします。リール・演出・音・説明画面は WonderDungeon の担当です。

- 新しい版は、`start` と `machine` に `v=2` を付けます。返事に設定・モード・ストックなどの中身は入らず、画面に出す様子 `after` と通し番号 `n` が入ります。
- `v=2` で座った台は `spin` だけ、`v` 無しで座った台は `save` だけを受け付けます（逆は 422）。`v` 無しで座った台を `v=2` の `machine` で見ると、`n` は `null` です。
- `n` は、プレイ開始で0、1ゲームごとに1つ増えます。同じ `n` の送り直しには、抽選せずに同じ返事を返します。
- `landed` は、前のゲームで実際に止まった役です。違う役で止まった時は、前のゲームを確定し直します。揃ったボーナスは、この時に全員へ知らせます。
- `v=2` の `start` に、ゲームのセーブに残る累計 `player` を付けると、サーバーに累計が無い人の分だけ引き継ぎます。

| 断り方 | 意味 |
| --- | --- |
| 409 `lost` | 台が解放済み |
| 409 `order` | 通し番号が合わない |
| 422 `invalid` | おかしな値 |
| 429 `fast` | 平均で4秒に1回より速い（1ゲームの余裕あり）。`wait` は、受け付けるまでのミリ秒 |
| 503 `maintenance` | メンテナンス中 |

デバッグモードでは、`spin`・`start`・`machine` の返事に台の中身 `debug` が入り、`spin` の `boost`（DEBUGメニューで ON にした項目）が効きます。

### 確率を変える時

1. `php/SlotEngine.php` の `RULES` を直します。
2. `php tools/measure.php` で、設定ごとのボーナス確率と機械割を測ります（各設定5億ゲーム、手元のPCで1分ほど。Rust の `rustc` が必要）。測った値で、説明画面に出る `odds` と `payback` を直します。
3. `php tools/make_vectors.php` で照合用データを作り直し、下の「テスト」を実行します。
4. WonderDungeon に、変えた値を知らせます。説明画面は `GET rules` の項目を直接使うので、`RULES` の項目の名前や形を変える時は、変える前に知らせます。`docs/slot-spec.md` の数値と、画面の説明文に直接書かれた数値は、WonderDungeon で直します。

`measure.php` は、測る前に毎回、同じ乱数で `SlotEngine.php` と `measure.rs` の結果が一致することを確かめ、違えば止まります。確率の値だけでなく規則（計算の処理）を変えた時は、`measure.rs` も同じように直します。測るのは、3枚掛けで役を取りこぼさず、光った後の純ハズレでボーナスを1回目に揃える人の値です。どの道具も、サーバーへの設置は不要です。

## データベース

| 表 | 内容 |
| --- | --- |
| `machines` | 台ごとの設定・モード・内部の状態・ゲーム数・BIG・REG・グラフ・当選履歴・遊んでいる人・最後に遊んだ時刻 |
| `players` | ユーザーIDごとの名前と累計 |
| `wins` | 大当たりの記録。画面の知らせにも使う（下の「大当たりの記録」） |
| `sits` | 着席の記録。1行が、座ってから空くまで（下の「プレイ時間と滞在時間」） |
| `play_times` | ユーザーごとのプレイ時間と滞在時間（`sits` から計算するビュー） |
| `meta` | 最後に全体リセットした時刻 |

メダルの枚数は保存しません（送られてきても捨てます）。

### 大当たりの記録（`wins`）

全体リセットでも消えず、自動では削除しません。画面の知らせに使うのは、番号・台番号・名前・種類だけで、ほかの列は返しません。

| 列 | 内容 |
| --- | --- |
| `no`・`user_id`・`name`・`type`・`games`・`created_at` | 台番号、揃えた人、BIG・REG、当たるまでのゲーム数、揃えた時刻 |
| `setting` | その時の台の設定（1〜6） |
| `pay`・`ended_at` | 獲得枚数と、ボーナスが終わった時刻。途中で人が替わっても、同じ記録に書く。終わる前に全体リセットになった分は空欄 |
| `cause` | 当選のきっかけ：`direct` 表で直接、役の名前（`strong` など）、`after` ボーナス終了後の32ゲーム、`ceiling` 天井、`stock` 貯まった分 |
| `mode` | 当選した時のモード（A〜I） |

- `cause` と `mode` は、`save` を使う古い版では空欄です。列を加える前の記録では、`setting` から後ろがすべて空欄です。
- `spin` の台で、揃えた後に次のレバーを引かず、席も立たないまま40分で解放された分は残りません。
- 列は、新しい版の `SlotServer.php` が最初に動いた時に、自動で加わります。
- 1件は索引を含めて約80バイトです。100台を毎日15時間、休まず遊び続けた場合で、1日に約1.2MB、1年で約420MBです。

### プレイ時間と滞在時間（`sits`・`play_times`）

管理画面は、`SELECT * FROM play_times` でユーザーごとの合計を読めます。1人分は `WHERE user_id = ?`、プレイ回数の順位は `ORDER BY sits DESC` です。

| `play_times` の列 | 内容 |
| --- | --- |
| `user_id`・`name` | ユーザーIDと、最後に座った時の名前 |
| `sits`・`sits_today` | プレイ回数（台を占有した回数）の、総回数と当日分（日本時間の0時から）。占有したまま同じ台に座り直しても、増えない |
| `levers` | レバーを引いた回数（ボーナス中とリプレイも含む） |
| `play_seconds` | プレイ時間（秒）。レバーの回数×4 |
| `stay_seconds` | 滞在時間（秒）。台に座ってから空くまでの合計。座っている間は、今までの時間を含む |
| `last_start_at`・`seated` | 最後に座った時刻と、今座っているか（1・0） |

- 遊ばないまま40分で解放された時は、その待ち時間も滞在時間に入ります。
- 台ごとの内訳は `sits`（`no`・`start_at`・`end_at`・`levers`）で分かります。全体リセットで必ず席が空くので、`start_at` の日付で日別にも集計できます。
- 席を立った時刻は、`machines.lease` が変わった時にトリガーで付けます。管理画面が DB を直接書き換えて台を空けた時も記録されます。
- 記録は、新しい版の `SlotServer.php` が最初に動いた時に始まります。それより前の分はありません。
- `save` を使う古い版のレバーの回数は、画面から届いたゲーム数で数えます。

## 定期処理（Cron）

```cron
* * * * * php /srv/wonderdungeon/SlotServer/php/cron.php /var/lib/wonderdungeon/prod/slot.db
```

データベースを読み書きできるユーザー（PHP-FPM と同じユーザー）で動かします。場所は環境変数 `SLOT_DB` でも渡せます。ファイルが無い時はエラーで終わり、新しくは作りません。

1. **全体リセット**：毎日 0時〜9時（日本時間）はメンテナンスです。0時を過ぎて最初の実行で、全台を空け、設定を1〜6から引き直し、モードなどの内部の状態・カウンター・グラフ・当選履歴を消します。`players` の累計は残します。9時までは座れません。
2. **解放**：最後のゲームから40分を超えた台を空けます。

Cron が止まっていても、次に API が呼ばれた時に全体リセットを行い、40分を超えた台には別の人が座れます。

## テスト

```powershell
node tests/test_slot_engine.cjs
node tests/test_slot_spin.cjs
node tests/test_slot_server.cjs
```

PHP と、データベースの確認に使う Python が必要です。使い捨てのデータベースを使います。`SLOT_IDLE`（解放までの秒数）と `SLOT_MAINTENANCE`（例 `0-9`、`0-0` で無し）、`SLOT_PACE`（1ゲームの最短の秒数）は、テスト用の環境変数です。

`tests/slot_vectors.jsonl.gz` と `tests/slot_rules.json` は照合用のデータです。`tools/make_vectors.php` で作った時点の `SlotEngine.php` の結果なので、意図しない変化は見つかりますが、規則そのものの誤りは見つかりません。計算の処理が、抽選がブラウザにあった時の WonderDungeon（`fad8e603`）と同じことは、`ce1d7d4` までの照合用データで確かめてあります。

## ブランチ

| ブランチ | 用途 |
| --- | --- |
| `main` | 主要ブランチ |
| `develop` | 日常の開発ブランチ |
