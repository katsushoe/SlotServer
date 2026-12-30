// 抽選（php/SlotEngine.php）のテスト。照合用データと、同じ乱数で1ゲームずつ同じ結果になることを確かめる。
// 実行: node tests/test_slot_engine.cjs [照合用データのフォルダー。省くと tests]（php が必要）
// 確率や規則を変えたら、tools/make_vectors.php で slot_vectors.jsonl.gz と slot_rules.json を作り直す
const fs = require('node:fs'), path = require('node:path'), zlib = require('node:zlib'), assert = require('node:assert/strict'), { spawnSync } = require('node:child_process');
const dir = process.argv[2] || __dirname;
const input = zlib.gunzipSync(fs.readFileSync(path.join(dir, 'slot_vectors.jsonl.gz')));
const run = text => spawnSync('php', [path.join(__dirname, 'engine_vectors.php')], { input: text, maxBuffer: 1 << 26 });
const r = run(input);
assert.equal(r.status, 0, String(r.stderr) + r.stdout);
const out = JSON.parse(r.stdout);
assert.equal(out.games, 25060);
assert.deepEqual(out.rules, JSON.parse(fs.readFileSync(path.join(dir, 'slot_rules.json'), 'utf8')), 'the table is the same as rules.json');
// 照合が働いていること：1か所だけ変えたデータは、違いとして見つかる
const lines = input.toString().split('\n').slice(0, 60), row = JSON.parse(lines[50]); row.state.since++; lines[50] = JSON.stringify(row);
assert.equal(run(lines.join('\n')).status, 1, 'a changed row is found');
// ループストック：A・B の天井だけで手に入り（なし10%、60・70・80%が30%ずつ）、持っているものより低くはならない。ほかの当選（ここではモードH の天井）では手に入らない。中段チェリーの分だけ、少しずれる
const loops = init => {
  const code = `require $argv[1]; $seed = 5; $rand = function () use (&$seed) { $seed = $seed * 48271 % 2147483647; return $seed / 2147483647; }; $n = [0, 0, 0, 0];
    for ($i = 0; $i < 10000; $i++) { $e = new SlotEngine(1, json_decode(base64_decode($argv[2]), true), null, $rand); $e->spin(3, 0); if ($e->m['flag'] === null) exit(1); $n[[0 => 0, 60 => 1, 70 => 2, 80 => 3][$e->m['stockLoop']]]++; } echo json_encode($n);`;
  const r = spawnSync('php', ['-r', code, '--', path.join(__dirname, '../php/SlotEngine.php'), Buffer.from(JSON.stringify(init)).toString('base64')]); assert.equal(r.status, 0, String(r.stderr) + r.stdout); return JSON.parse(r.stdout);
};
const near = (got, want) => got.forEach((n, i) => assert(Math.abs(n / 10000 - want[i]) < 0.02, `loop stock ${got} / ${want}`));
for (const mode of ['A', 'B']) near(loops({ mode, since: 998 }), [0.1, 0.3, 0.3, 0.3]);
near(loops({ mode: 'A', since: 998, stockLoop: 80 }), [0.02, 0.06, 0.06, 0.86]);
near(loops({ mode: 'H', loop: 'H', stay: 98 }), [1, 0, 0, 0]);
// ボーナス中も賭ける：払い出しの合計は賭けた枚数に比例し、賭けた分を引くと、3枚掛けで BIG 180枚・REG 80枚くらい増える。賭けない台（v=2）では、賭けずに BIG 180枚・REG 80枚くらい
const bonus = `require $argv[1]; $seed = 9; $rand = function () use (&$seed) { $seed = $seed * 48271 % 2147483647; return $seed / 2147483647; }; $out = [];
  foreach (['big' => 50, 'reg' => 20] as $type => $games) foreach ([1, 2, 3, 0] as $bet) { $pay = $diff = 0; for ($i = 0; $i < 1500; $i++) { $e = new SlotEngine(1, ['mode' => $type === 'big' ? 'D' : 'E', 'bonus' => ['type' => $type, 'left' => $games, 'pay' => 0], 'full' => 0], null, $rand); $e->bonusBet = $bet > 0;
    for ($n = 0; $n < $games; $n++) { $r = $e->spin($bet ?: 3, 0); $pay += $r['pay']; } if ($r['after']['end'] === null) exit(1); $diff += $r['after']['stat']['diff']; } $out[] = [$pay / 1500, $diff / 1500]; } echo json_encode($out);`;
const b = spawnSync('php', ['-r', bonus, '--', path.join(__dirname, '../php/SlotEngine.php')]); assert.equal(b.status, 0, String(b.stderr) + b.stdout);
JSON.parse(b.stdout).forEach(([pay, diff], i) => { const [games, full, free] = i < 4 ? [50, 330, 180] : [20, 140, 80], bet = [1, 2, 3, 0][i % 4], want = bet ? full * bet / 3 : free; assert(Math.abs(pay / want - 1) < 0.07 && Math.abs(diff - (pay - games * bet)) < 0.01, `bonus ${i}: ${pay} / ${want}, ${diff}`); });
console.log('PASS engine', out.games, 'games');
