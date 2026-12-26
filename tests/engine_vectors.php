<?php
// test_slot_engine.cjs から呼ぶ。標準入力の照合用データ（1行に1つの JSON）を順に計算し、最初に違った所で止まる。終わったら、ゲーム数と確率表を JSON で出す
declare(strict_types=1);
require __DIR__ . '/../php/SlotEngine.php';
// 項目の順番は比べない。回数と差枚数だけの行（full が false）では、グラフと履歴を除く
function norm($v, bool $full) {
    if (!is_array($v)) return $v;
    foreach ($v as $k => $x) $v[$k] = ($k === 'stat' || $k === 'player') && is_array($x) ? norm($full ? $x + ['log' => []] : array_diff_key($x, ['days' => 1, 'log' => 1]), $full) : norm($x, $full);
    if (is_string(key($v))) ksort($v);
    return $v;
}
$games = 0; $e = null; $case = '';
while (($line = fgets(STDIN)) !== false) {
    $row = json_decode($line, true, 64, JSON_THROW_ON_ERROR);
    if (isset($row['case'])) {
        $c = $row['case']; $case = json_encode($c); $seed = $c['seed']; $i = 0;
        $e = new SlotEngine($c['set'], $c['init'], null, function () use (&$seed): float { $seed = $seed * 48271 % 2147483647; return $seed / 2147483647; });
        $e->sit(); continue;
    }
    $q = $row['q'];
    if (!$e->accepts($q['landed'])) { fwrite(STDERR, "landed $case game $i\n"); exit(1); }
    $news = $e->commit($q['landed'])['start']; $reply = $e->spin($q['bet'], $q['today'], $q['boost'] ?? []);
    foreach (['news' => $news, 'reply' => $reply, 'state' => array_diff_key($e->m, ['lit' => 1, 'cherry' => 1])] as $k => $got) {
        $got = norm($got, $row['full']); $want = norm($row[$k], $row['full']);
        if ($got !== $want) { fwrite(STDERR, "$k $case game $i\n got  " . json_encode($got) . "\n want " . json_encode($want) . "\n"); exit(1); }
    }
    $e->prev = json_decode(json_encode($e->prev), true); // 保存して読み直しても、同じに動く
    $i++; $games++;
}
echo json_encode(['games' => $games, 'rules' => SlotEngine::RULES]);
