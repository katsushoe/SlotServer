<?php
// 今の php/SlotEngine.php から、照合用の slot_vectors.jsonl.gz と slot_rules.json を作り直す。確率や規則を変えて、tools/measure.php で値を確かめた後に使う。
// 実行: php tools/make_vectors.php [書き出すフォルダー。省くと tests]
declare(strict_types=1);
require __DIR__ . '/../php/SlotEngine.php';

$dir = $argv[1] ?? __DIR__ . '/../tests';
if (!is_dir($dir)) { fwrite(STDERR, "フォルダーがありません: $dir\n"); exit(2); }
// tests/engine_vectors.php と同じ乱数
function lcg(int $seed): Closure { return static function () use (&$seed): float { $seed = $seed * 48271 % 2147483647; return $seed / 2147483647; }; }

// 場面：set 設定、seed 乱数の種、n ゲーム数、bet 賭ける枚数の候補、init 始めの台、boost 確率UPの項目
$cases = [];
for ($set = 1; $set <= 6; $set++) $cases[] = ['set' => $set, 'seed' => 1000 + $set, 'n' => 2500, 'bet' => [3], 'init' => ['mode' => 'A']];
$cases[] = ['set' => 3, 'seed' => 2001, 'n' => 1500, 'bet' => [1, 2, 3], 'init' => ['mode' => 'A']];
$cases[] = ['set' => 1, 'seed' => 2002, 'n' => 40, 'bet' => [3], 'init' => ['mode' => 'A', 'since' => 990, 'stay' => 990]]; // 天井
$cases[] = ['set' => 4, 'seed' => 2003, 'n' => 40, 'bet' => [3], 'init' => ['mode' => 'B', 'since' => 995, 'stay' => 3]];
for ($k = 0; $k < 12; $k++) $cases[] = ['set' => 1 + $k % 6, 'seed' => 2100 + $k, 'n' => 15, 'bet' => [3], 'init' => ['mode' => 'A', 'since' => 998, 'stay' => 998, 'stockLoop' => [0, 60, 70, 80][$k % 4]]];
foreach (['H' => 3001, 'I' => 3002] as $mode => $seed) $cases[] = ['set' => 2, 'seed' => $seed, 'n' => 1200, 'bet' => [3], 'init' => ['mode' => $mode, 'loop' => $mode, 'jiji' => $mode === 'I']];
foreach (SlotEngine::BOOSTS as $k => $boost) $cases[] = ['set' => 5, 'seed' => 4000 + $k, 'n' => 400, 'bet' => [3], 'boost' => [$boost], 'init' => ['mode' => 'A']];
$cases[] = ['set' => 6, 'seed' => 4999, 'n' => 1500, 'bet' => [1, 3], 'boost' => ['mcherry', 'loop80'], 'init' => ['mode' => 'A']];

// グラフと履歴（days・log）は40ゲームごとに入れ、ほかの行では除く
function slim(array $v): array {
    foreach ($v as $k => $x) if (is_array($x)) $v[$k] = slim($k === 'stat' || $k === 'player' ? array_diff_key($x, ['days' => 1, 'log' => 1]) : $x);
    return $v;
}
$json = static fn($v, int $more = 0): string => json_encode($v, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | $more);
$landings = [...SlotEngine::RULES['wins'], 'big', 'reg', 'stock'];
$out = ''; $games = 0;
foreach ($cases as $c) {
    $out .= $json(['case' => $c]) . "\n";
    $e = new SlotEngine($c['set'], $c['init'], null, lcg($c['seed'])); $e->sit();
    $hand = lcg($c['seed'] + 7); $landed = null; // hand：遊ぶ人が決めること（賭ける枚数と止め方）
    for ($i = 0; $i < $c['n']; $i++) {
        $q = ['bet' => $c['bet'][(int)($hand() * count($c['bet']))], 'landed' => $landed, 'today' => 20812 + intdiv($i, 400)] + (isset($c['boost']) ? ['boost' => $c['boost']] : []);
        $news = $e->commit($landed)['start']; $reply = $e->spin($q['bet'], $q['today'], $q['boost'] ?? []);
        $row = ['full' => $i % 40 === 39, 'q' => $q, 'news' => $news, 'reply' => $reply, 'state' => array_diff_key($e->m, ['lit' => 1, 'cherry' => 1])];
        $out .= $json($row['full'] ? $row : slim($row)) . "\n"; $games++;
        // 止め方：6割は狙いどおり、残りは受け付けられる役のどれか
        $can = array_values(array_filter($landings, [$e, 'accepts']));
        $landed = $hand() < 0.6 ? ($reply['aim'] !== null && in_array($reply['aim'], $can, true) ? $reply['aim'] : $reply['role']) : $can[(int)($hand() * count($can))];
    }
}
$rules = preg_replace_callback('/^ +/m', static fn($m) => str_repeat(' ', intdiv(strlen($m[0]), 4)), $json(SlotEngine::RULES, JSON_PRETTY_PRINT));
foreach (['slot_vectors.jsonl.gz' => gzencode($out, 9), 'slot_rules.json' => $rules . "\n"] as $name => $data)
    if (file_put_contents("$dir/$name", $data) !== strlen($data)) { fwrite(STDERR, "書き出せません: $dir/$name\n"); exit(1); }
echo "$games ゲーム、", count($cases), " 場面を書き出しました\n";
