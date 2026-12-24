# SlotServer

パチスロ台（100台）を全ユーザーで共有するためのサーバーです。台の設定・モード・カウンター・当選履歴と、ユーザーごとの累計を、専用の SQLite ファイルに保存します。
ゲーム本体（WonderDungeon）とは、コードもデータベースも分かれています。利用者がログイン中かどうかは呼び出し側（ゲームのサーバー）が確かめ、ユーザーIDと名前を渡します。

## 構成

| ファイル | 内容 |
| --- | --- |
| `php/SlotServer.php` | 本体（公開版と、手元で遊ぶ時の `tools/serve.py` の両方で使う）。`(new SlotServer($db))->handle($method, $route, $body, ['id' => …, 'name' => …])` が `[状態コード, 返す内容]` を返す |
| `php/cron.php` | Cron で1分ごとに動かす定期処理（全体リセットと、台の解放） |
| `tests/test_slot_server.cjs` | API・定期処理・メンテナンスを確かめるテスト |

直接の公開用の入口はありません。WonderDungeon の `server/slot.php`（公開版）と `tools/slot_worker.php`（手元用）が `api/slot/…` を受けて呼びます。

## API

WonderDungeon では `api/slot/` の下に置かれ、すべてログイン（`X-WD-Token`）が必要です。`no` は台番号（1〜100）、`lease` は「プレイ開始」で受け取る合言葉です。

| API | 渡すもの | 返すもの・働き |
| --- | --- | --- |
| `GET hall` | なし | `maintenance`・`closeIn` と、100台の一覧 `machines`（`no`・ゲーム数・BIG・REG・遊んでいる人の名前 `user`・自分の台か `me`） |
| `GET machine` | `no`・`since`・`lease` | `maintenance`・`closeIn`、台の様子 `machine`、自分の累計 `player`、`since` より後の全ユーザーの大当たり `wins` と最後の番号 `last`。5秒ごとの更新に使う。設定とモードは、遊んでいる本人にだけ返す |
| `POST start` | `no`・`name` | プレイ開始。台を占有し `lease` と `closeIn` を返す。使用中は 409 `busy` |
| `POST save` | `no`・`lease`・`state`・`stat`・`player`・`win` | 1ゲームごとの保存。無プレイ時間を0に戻す。`win`（`big`・`reg`）は全員に知らせる。解放済みは 409 `lost`、おかしな値は 422 |
| `POST release` | `no`・`lease` | プレイ終了。台を空ける |

- `closeIn` は、サーバーの時計で数えた閉店（メンテナンスの開始）までの残り秒数です。閉店中は 0、メンテナンスの時間が無い設定では `null` です。閉店のアナウンスは、端末の時計ではなくこの値を基準にします。
- メンテナンス中の `start` と `save` は 503 `maintenance` です。
- 番号や形式の誤りは 400、無い API は 404 です。
- 1人が占有できるのは1台です。別の台で `start` すると、前の台は空きます。
- 同じユーザーの大当たりは、台が違っても、10秒以内の2つ目を知らせません。知らせは10分で消えます。

## データベース

| 表 | 内容 |
| --- | --- |
| `machines` | 台ごとの設定・モード・内部の状態・ゲーム数・BIG・REG・グラフ・当選履歴・遊んでいる人・最後に遊んだ時刻 |
| `players` | ユーザーIDごとの名前と累計 |
| `wins` | 大当たりの知らせ |
| `meta` | 最後に全体リセットした時刻 |

メダルの枚数は保存しません（送られてきても捨てます）。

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
node tests/test_slot_server.cjs
```

PHP と、データベースの確認に使う Python が必要です。使い捨てのデータベースを使います。`SLOT_IDLE`（解放までの秒数）と `SLOT_MAINTENANCE`（例 `0-9`、`0-0` で無し）は、テスト用の環境変数です。

## ブランチ

| ブランチ | 用途 |
| --- | --- |
| `main` | 主要ブランチ |
| `develop` | 日常の開発ブランチ |
