// 抽選（php/SlotEngine.php）のテスト。WonderDungeon の見本（fad8e603 の engine.cjs）で作った照合用データと、同じ乱数で1ゲームずつ同じ結果になることを確かめる。
// 実行: node tests/test_slot_engine.cjs（php が必要）
// slot_vectors.jsonl.gz・slot_rules.json は、WonderDungeon の .local/handoff/slot-spin/ の vectors.jsonl（gzip で圧縮）と rules.json。規則が変わったら、両方を差し替える
const fs = require('node:fs'), path = require('node:path'), zlib = require('node:zlib'), assert = require('node:assert/strict'), { spawnSync } = require('node:child_process');
const input = zlib.gunzipSync(fs.readFileSync(path.join(__dirname, 'slot_vectors.jsonl.gz')));
const run = text => spawnSync('php', [path.join(__dirname, 'engine_vectors.php')], { input: text, maxBuffer: 1 << 26 });
const r = run(input);
assert.equal(r.status, 0, String(r.stderr) + r.stdout);
const out = JSON.parse(r.stdout);
assert.equal(out.games, 25060);
assert.deepEqual(out.rules, JSON.parse(fs.readFileSync(path.join(__dirname, 'slot_rules.json'), 'utf8')), 'the table is the same as rules.json');
// 照合が働いていること：1か所だけ変えたデータは、違いとして見つかる
const lines = input.toString().split('\n').slice(0, 60), row = JSON.parse(lines[50]); row.state.since++; lines[50] = JSON.stringify(row);
assert.equal(run(lines.join('\n')).status, 1, 'a changed row is found');
console.log('PASS engine', out.games, 'games');
