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
console.log('PASS engine', out.games, 'games');
