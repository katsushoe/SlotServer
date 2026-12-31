<?php
// 利用者1人分の記録を消す管理用のコマンド（コマンドラインからだけ動く）。本人から個人情報の削除を求められた時に使う。仕様：README.md
//   php /（設置場所）/SlotServer/php/user_delete.php /（保存先）/slot.db （利用者の番号）         消さずに、件数だけを表示する
//   php /（設置場所）/SlotServer/php/user_delete.php /（保存先）/slot.db （利用者の番号） --yes   消す（元に戻せない）
// 先に、ゲームの側で利用者を消す（ログインできる間は、遊ぶとまた記録ができるため）。ゲームの API と同じユーザーで動かす（SQLite のファイルに書き込むため）
declare(strict_types=1);
if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
require __DIR__ . '/SlotServer.php';
[$path, $id, $yes] = [$argv[1] ?? '', $argv[2] ?? '', $argv[3] ?? null];
if ($argc < 3 || $argc > 4 || preg_match('/\A[1-9][0-9]{0,17}\z/', $id) !== 1 || !in_array($yes, [null, '--yes'], true)) {
    fwrite(STDERR, "使い方: php user_delete.php slot.dbの場所 利用者の番号 [--yes]\n"); exit(2);
}
if (!is_file($path)) { fwrite(STDERR, "データベースがありません: $path\n"); exit(1); } // 場所の間違いで、空のファイルを作らない
try {
    $slot = new SlotServer($path);
    $n = $slot->deleteUser((int)$id, $yes !== null);
    foreach ($n as $table => $count) echo "$table: $count\n";
    $done = $yes !== null; // ここから失敗しても、本物の記録は消してある
    if ($test = $slot->testServer()) foreach ($test->deleteUser((int)$id, $yes !== null) as $table => $count) echo "試験用 $table: $count\n";
    echo $yes !== null ? "利用者 $id の記録を消しました\n" : "まだ消していません。消すには、最後に --yes を付けます\n";
} catch (Throwable $e) {
    fwrite(STDERR, (empty($done) ? '記録を消せませんでした。何も変えていません: ' : '本物の記録は消しましたが、試験用の記録を消せませんでした。もう一度、同じコマンドを実行してください: ') . $e->getMessage() . "\n");
    exit(1);
}
if ($yes !== null) try { $slot->compact(); if ($test) $test->compact(); } catch (Throwable $e) {
    fwrite(STDERR, '記録は消しましたが、ファイルの空いた場所に前の内容が残っているかもしれません。もう一度、同じコマンドを実行してください: ' . $e->getMessage() . "\n");
    exit(1);
}
