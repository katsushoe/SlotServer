<?php
// 設定ごとのボーナス確率と機械割を、抽選を何億回も回して測る。確率を変えたら、この値で RULES の odds・payback を直す。
// 実行: php tools/measure.php [1設定あたりのゲーム数。省くと5億] [乱数の種。省くと1]（rustc が必要）
// 計算は tools/measure.rs（php/SlotEngine.php の写し）で行う。毎回、始めに同じ乱数で SlotEngine.php と結果が一致することを確かめ、違えば止まる
// 数え方：3枚掛けで、役を取りこぼさない。じじいマークが光った後の純ハズレで、ボーナスを1回目に揃える。
//   確率：まだ当たっていない通常のゲームの数 ÷ 当選の数（ボーナス中と、当たってから揃えるまでのゲームは数えない。貯まった分の当選は数える）
//   機械割：戻ったコイン ÷ 使ったコイン。リプレイは3枚使って3枚戻る。ボーナス中も3枚使う（v=3 の台）
declare(strict_types=1);
require __DIR__ . '/../php/SlotEngine.php';
const CAUSES = ['direct', 'after', 'ceiling', 'stock']; // 小役以外の、当選のきっかけ
const CHECK = 100000; // 照合するゲーム数（1設定あたり）

// 照合用：SlotEngine.php をそのまま回す
function engine(int $set, int $games, int $seed): array {
    $e = new SlotEngine($set, [], null, static function () use (&$seed): float { $seed = $seed * 48271 % 2147483647; return $seed / 2147483647; });
    $e->sit();
    $wait = $in = $out = 0; $wins = ['big' => 0, 'reg' => 0]; $by = $modes = []; $landed = null;
    for ($i = 0; $i < $games; $i++) {
        $e->commit($landed);
        $e->m['stat'] = $e->m['player'] = SlotEngine::STAT; // 記録は抽選に使わないので、速くするために毎回消す
        $bonus = $e->m['bonus'] !== null; $flag = $e->m['flag'] !== null; $lit = $flag && !$e->m['quiet'];
        $r = $e->spin(3, 0);
        $out += $r['pay'];
        $in += 3; if (!$bonus) { if ($r['role'] === 'replay' || $r['role'] === 'sreplay') $out += 3; if (!$flag) $wait++; }
        if (!$flag && $e->m['flag'] !== null) {
            $wins[$e->m['flag']]++; ['by' => $c, 'mode' => $mode] = $e->m['lit']; $by[$c] = ($by[$c] ?? 0) + 1;
            if (!in_array($c, CAUSES, true)) $modes[$mode] = ($modes[$mode] ?? 0) + 1;
        }
        $landed = $lit && ($r['aim'] === 'big' || $r['aim'] === 'reg') ? $r['aim'] : null;
    }
    return ['set' => $set, 'wait' => $wait, 'wins' => $wins, 'by' => $by, 'modes' => $modes, 'in' => $in, 'out' => $out];
}
function fail(string $why) { fwrite(STDERR, "$why\n"); exit(1); }
// 確率表を「項目.項目 値」の行にする。文字の値は「項目.値 1」、null は書かない
function flat(array $v, string $at = ''): string {
    $s = '';
    foreach ($v as $k => $x) $s .= is_array($x) ? flat($x, "$at$k.") : ($x === null ? '' : (is_string($x) ? "$at$k.$x 1\n" : "$at$k " . json_encode($x) . "\n"));
    return $s;
}
// measure.rs を動かし、設定 => 結果 を返す
function rust(string $exe, string $rules, array $args): array {
    $p = proc_open([$exe, ...array_map('strval', $args)], [['pipe', 'r'], ['pipe', 'w']], $pipes) ?: fail('計算のプログラムを起動できません');
    fwrite($pipes[0], $rules); fclose($pipes[0]); $text = stream_get_contents($pipes[1]);
    if (proc_close($p) !== 0) fail('計算に失敗しました');
    return array_column(array_map(static fn($l) => json_decode($l, true, 8, JSON_THROW_ON_ERROR), explode("\n", trim($text))), null, 'set');
}

$games = filter_var($argv[1] ?? 500000000, FILTER_VALIDATE_INT, ['options' => ['min_range' => 10000]]);
$seed = filter_var($argv[2] ?? 1, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1, 'max_range' => 1000000]]);
if ($games === false || $seed === false) { fwrite(STDERR, "使い方: php tools/measure.php [ゲーム数（10000以上）] [乱数の種（1〜1000000）]\n"); exit(2); }

$source = __DIR__ . '/measure.rs'; $dir = sys_get_temp_dir() . '/slotserver-measure'; $exe = $dir . '/measure' . (PHP_OS_FAMILY === 'Windows' ? '.exe' : '');
if (!is_file($exe) || filemtime($exe) < filemtime($source)) {
    if (!is_dir($dir) && !mkdir($dir, 0777, true)) fail("フォルダーを作れません: $dir");
    $p = proc_open(['rustc', '-C', 'opt-level=3', '-C', 'target-cpu=native', '--edition', '2021', '-o', $exe, $source], [], $pipes) ?: fail('rustc を起動できません');
    if (proc_close($p) !== 0) fail('measure.rs をコンパイルできません');
}
$text = flat(SlotEngine::RULES);
for ($set = 1; $set <= 6; $set++) {
    $want = engine($set, CHECK, $seed + $set); $got = rust($exe, $text, ['check', $set, CHECK, $seed + $set])[$set];
    foreach ($want as $k => $v) { $g = $got[$k]; if (is_array($v)) { ksort($v); ksort($g); } if ($v !== $g) fail("設定{$set}の $k が SlotEngine.php と違います\n PHP  " . json_encode($v) . "\n Rust " . json_encode($g) . "\nmeasure.rs を SlotEngine.php に合わせてください"); }
}
echo 'SlotEngine.php との照合: 一致（', number_format(CHECK * 6), " ゲーム）\n";
$began = microtime(true); $rows = rust($exe, $text, ['run', $games, $seed]);
foreach ($rows as &$r) $r['payback'] = $r['out'] / $r['in'] * 100;
unset($r);
printf("測定: %.1f 秒\n\n", microtime(true) - $began);
$rules = SlotEngine::RULES;
echo '各設定 ', number_format($games), " ゲーム（ボーナス中を含む）。（ ）は RULES の odds・payback\n\n";
echo "| 設定 | BIG | REG | 合成 | 機械割 | 機械割の誤差 |\n| ---: | ---: | ---: | ---: | ---: | ---: |\n";
foreach ($rows as $set => $r) {
    $odds = $rules['odds'][$set]; $per = static fn(int $n): string => $n ? sprintf('1/%.1f', $r['wait'] / $n) : '-';
    printf("| %d | %s (1/%d) | %s (1/%d) | %s (1/%.1f) | %.1f%% (%.1f%%) | ±%.2f |\n", $set, $per($r['wins']['big']), $odds['big'], $per($r['wins']['reg']), $odds['reg'],
        $per(array_sum($r['wins'])), 1 / (1 / $odds['big'] + 1 / $odds['reg']), $r['payback'], $rules['payback'][$set], $r['error']);
}
echo "\n当選のきっかけの内訳（direct セブン・BAR を直接、role 小役、after ボーナス終了後の32ゲーム、ceiling 天井、stock 貯まった分）\n\n";
echo "| 設定 | direct | role | after | ceiling | stock |\n| ---: | ---: | ---: | ---: | ---: | ---: |\n";
foreach ($rows as $set => $r) {
    $all = max(1, array_sum($r['by'])); $known = array_map(static fn($k) => $r['by'][$k] ?? 0, CAUSES);
    vprintf("| %d | %.1f%% | %.1f%% | %.1f%% | %.1f%% | %.1f%% |\n", [$set, ...array_map(static fn($n) => $n / $all * 100, [$known[0], $all - array_sum($known), $known[1], $known[2], $known[3]])]);
}
echo "\n小役から当選した時のモードの内訳（F・G はボーナス終了後の32ゲームで、天国・超天国が続いている間を含む）\n\n| 設定 | A | B | F・G | H | I |\n| ---: | ---: | ---: | ---: | ---: | ---: |\n";
foreach ($rows as $set => $r) {
    $m = $r['modes'] + ['A' => 0, 'B' => 0, 'F' => 0, 'G' => 0, 'H' => 0, 'I' => 0]; $all = max(1, array_sum($m));
    vprintf("| %d | %.1f%% | %.1f%% | %.1f%% | %.1f%% | %.1f%% |\n", [$set, ...array_map(static fn($n) => $n / $all * 100, [$m['A'], $m['B'], $m['F'] + $m['G'], $m['H'], $m['I']])]);
}
