<?php
// メンテナンスを手動で開始・終了する管理用のコマンド（コマンドラインからだけ動く）。急な不具合や、昼間の更新で使う。仕様：README.md
//   php /（設置場所）/SlotServer/php/maintenance.php /（保存先）/slot.db status   今の状態を表示する
//   php /（設置場所）/SlotServer/php/maintenance.php /（保存先）/slot.db on       始める（off にするまで続く。全体リセットは行わない）
//   php /（設置場所）/SlotServer/php/maintenance.php /（保存先）/slot.db off      終える
// ゲームの API と同じユーザーで動かす（SQLite のファイルに書き込むため）
declare(strict_types=1);
if (PHP_SAPI !== 'cli') { http_response_code(404); exit; }
require __DIR__ . '/SlotServer.php';
[$path, $do] = [$argv[1] ?? '', $argv[2] ?? ''];
if ($argc !== 3 || !in_array($do, ['on', 'off', 'status'], true)) { fwrite(STDERR, "使い方: php maintenance.php slot.dbの場所 on|off|status\n"); exit(2); }
if (!is_file($path)) { fwrite(STDERR, "データベースがありません: $path\n"); exit(1); } // 場所の間違いで、空のファイルを作らない
try {
    $slot = new SlotServer($path);
    if ($do !== 'status') $slot->setManual($do === 'on');
    [$manual, $clock, $seated] = $slot->status();
    echo '手動のメンテナンス: ', $manual === null ? 'なし' : '実行中（' . gmdate('Y-m-d H:i:s', $manual + 32400) . ' から）', "\n";
    echo '決まった時間のメンテナンス: ', $clock ? '時間中' : '時間外', "\n";
    echo '一般の利用者: ', $manual !== null || $clock ? '遊べません' : '遊べます', "\n";
    echo "使用中の台: $seated\n";
} catch (Throwable $e) {
    fwrite(STDERR, 'メンテナンスの操作に失敗しました: ' . $e->getMessage() . "\n");
    exit(1);
}
