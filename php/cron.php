<?php
// スロットの定期処理。Cron で1分ごとに動かす（コマンドラインからだけ動く）。
//   1. 全体リセット：メンテナンス（日本時間の0時〜9時）に入ったら1日1回、全部の台を空けて設定・内部の状態・回数を戻す
//   2. 解放処理：40分を超えてプレイしていない台を空ける
//   * * * * * php /（設置場所）/SlotServer/php/cron.php /（保存先）/slot.db
// データベースの場所は、引数か環境変数 SLOT_DB で渡す。ゲームの API と同じユーザーで動かす（SQLite のファイルに書き込むため）。
// 何かした時だけ、その内容を出力する
declare(strict_types=1);
if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
require __DIR__ . '/SlotServer.php';
$path = $argv[1] ?? (getenv('SLOT_DB') ?: '');
$stamp = gmdate('Y-m-d\TH:i:s\Z');
if (!is_file($path)) { fwrite(STDERR, "$stamp データベースがありません: $path\n"); exit(1); } // 場所の間違いで、空のファイルを作らない
try {
    $slot = new SlotServer($path);
    if ($slot->resetIfDue()) echo "$stamp 全台をリセットしました\n";
    $n = $slot->releaseIdle();
    if ($n) echo "$stamp {$n}台を解放しました\n";
} catch (Throwable $e) {
    fwrite(STDERR, "$stamp スロットの定期処理に失敗しました: " . $e->getMessage() . "\n");
    exit(1);
}
