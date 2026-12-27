<?php
// テスト用の入口（php -S で使う。設置しない）。本物では WonderDungeon がユーザーを確かめて渡す所を、ヘッダー X-Test-User の番号で代わりにする
require dirname(__DIR__) . '/php/SlotServer.php';
$id = (int)($_SERVER['HTTP_X_TEST_USER'] ?? 1);
$url = parse_url($_SERVER['REQUEST_URI']);
$body = $_SERVER['REQUEST_METHOD'] === 'POST' ? json_decode(file_get_contents('php://input'), true) : $_GET;
[$code, $out] = (new SlotServer(getenv('SLOT_DB'), (bool)getenv('SLOT_DEBUG')))->handle($_SERVER['REQUEST_METHOD'], ltrim($url['path'], '/'), $body, ['id' => $id, 'name' => ['', 'アキ', 'ボブ', '<b>', 'ケシテネ4'][$id]]);
http_response_code($code);
header('Content-Type: application/json');
echo json_encode($out);
