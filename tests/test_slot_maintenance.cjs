// メンテナンス中の試験（tester）と、手動のメンテナンス（maintenance.php）のテスト。使い捨てのデータベースで起動して確かめる。
// 実行: node tests/test_slot_maintenance.cjs（php と、データベースの確認に使う python が必要）
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-maintenance-')), db = path.join(dir, 'slot.db'), test = db + '.test';
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const delay = ms => new Promise(r => setTimeout(r, ms));
const sql = (file, q, ...args) => JSON.parse(execFileSync('python', ['-c', 'import sqlite3,sys,json\nc=sqlite3.connect(sys.argv[1],timeout=10)\nr=c.execute(sys.argv[2],json.loads(sys.argv[3])).fetchall()\nc.commit()\nprint(json.dumps(r))', file, q, JSON.stringify(args)]).toString());
const TABLES = ['machines', 'players', 'wins', 'sits', 'item_uses', 'monitors', 'set_items', 'medals'];
const all = file => JSON.stringify(TABLES.map(t => sql(file, `SELECT * FROM ${t}`)));
const error = (r, status, name, what) => assert.deepEqual([r.status, r.json.error], [status, name], what ?? name);
const hour = Math.floor((Date.now() / 3600000 + 9) % 24), now = () => Math.floor(Date.now() / 1000);
const env = window => ({ ...process.env, SLOT_DB: db, SLOT_MAINTENANCE: window, SLOT_PACE: '0' });
const OPEN = hour < 21 ? `${hour + 2}-${hour + 3}` : '12-13', CLOSED = `${hour}-${hour + 2}`; // いま営業中の設定と、いまメンテナンス中の設定
const command = (window, ...args) => { const r = spawnSync('php', ['php/maintenance.php', ...args], { cwd: root, env: env(window) }); return { code: r.status, out: r.stdout.toString(), err: r.stderr.toString() }; };

async function open(window, fn) {
  const port = await freePort(), child = spawn('php', ['-S', `127.0.0.1:${port}`, 'tests/router.php'], { cwd: root, env: env(window), stdio: ['ignore', 'ignore', 'pipe'] });
  let log = ''; child.stderr.on('data', d => { log += d; });
  const call = tester => async (user, method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}/${p}`, { method, headers: { 'X-Test-User': String(user), ...(tester === undefined ? {} : { 'X-Test-Tester': tester }) }, body: body && JSON.stringify(body) }), text = await r.text();
    try { return { status: r.status, json: JSON.parse(text), text }; } catch { throw Error(p + ': ' + text.slice(0, 500)); }
  };
  try { for (let i = 0; ; i++) { try { await fetch(`http://127.0.0.1:${port}/none`); break; } catch (e) { if (i > 80) throw e; await delay(100); } } await fn(call(), call('true'), call); }
  catch (e) { console.error(log.split('\n').filter(l => /PHP|Error/.test(l)).join('\n')); throw e; } finally { child.kill(); }
}
const ok = r => { assert.equal(r.status, 200, r.text); return r.json; };
const seat = async (api, user, no, add = 20) => { const { lease } = ok(await api(user, 'POST', 'start', { no, v: 3 })); if (add) ok(await api(user, 'POST', 'medals', { no, lease, add, bought: 0 })); return lease; };
const cash = async (api, user, no, lease) => ok(await api(user, 'POST', 'release', { no, lease, n: 0, landed: null }));
// 一般の利用者は遊べない
const refused = async (api, user, no, lease, what) => {
  const hall = ok(await api(user, 'GET', 'hall')); assert.deepEqual([hall.maintenance, hall.closeIn], [true, 0], what);
  const m = ok(await api(user, 'GET', `machine?no=${no}&since=0&lease=`)); assert.deepEqual([m.maintenance, m.closeIn], [true, 0], what);
  for (const [route, body] of [['start', { v: 3 }], ['spin', { n: 1, bet: 1 }], ['medals', { add: 10, bought: 20 }], ['item', { item: 'look', key: 'newkey0001', n: 0 }]]) error(await api(user, 'POST', route, { no, lease, tester: true, ...body }), 503, 'maintenance', `${what}: ${route}`);
};

(async () => {
  // コマンドの引数の誤りと、場所の間違い
  for (const args of [[], [db], [db, 'start'], [db, 'on', 'x']]) assert.equal(command(OPEN, ...args).code, 2, args.join(' '));
  assert(command(OPEN, db, 'on').code === 1 && !fs.existsSync(db), 'a wrong path creates nothing');

  let mine, his, inTest; const key = 'realkey0001';
  await open(OPEN, async (api, tester, call) => {
    // 営業中：tester も一般の利用者と同じく、本物の台で遊ぶ
    mine = await seat(tester, 1, 10); his = await seat(api, 2, 11);
    const used = ok(await tester(1, 'POST', 'item', { no: 10, lease: mine, item: 'look', key, n: 0, landed: null }));
    assert(!fs.existsSync(test) && sql(db, 'SELECT user_id FROM machines WHERE no = 10')[0][0] === 1, 'testers use the real machines while open');
    assert.deepEqual(await cash(tester, 3, 12, 'f'.repeat(32)), null); assert(!fs.existsSync(test), 'an unknown lease creates nothing');

    // 手動で始める：台は空けず、リセットもしない。もう一度始めても、時刻は変わらない
    let s = command(OPEN, db, 'status'); assert(s.code === 0 && /手動のメンテナンス: なし/.test(s.out) && /遊べます/.test(s.out) && /使用中の台: 2\n/.test(s.out), s.out + s.err);
    const before = all(db), reset = sql(db, "SELECT value FROM meta WHERE key = 'reset_at'");
    s = command(OPEN, db, 'on'); assert(s.code === 0 && /実行中/.test(s.out) && /遊べません/.test(s.out), s.out + s.err);
    sql(db, "UPDATE meta SET value = value - 60 WHERE key = 'manual'"); const since = sql(db, "SELECT value FROM meta WHERE key = 'manual'"); command(OPEN, db, 'on'); assert.deepEqual(sql(db, "SELECT value FROM meta WHERE key = 'manual'"), since);
    await refused(api, 2, 11, his, 'manual');
    for (const bad of ['1', 'false', '']) await refused(call(bad), 1, 10, mine, 'tester must be true, not ' + JSON.stringify(bad));
    assert(!fs.existsSync(test), 'other players never reach the test database');

    // 試験用の利用者：営業中と同じ形の返事で、試験用の台で遊ぶ
    const hall = ok(await tester(1, 'GET', 'hall')); assert(hall.maintenance === false && hall.closeIn > 0 && hall.closeIn <= 86400 && hall.machines.length === 100 && hall.machines.every(m => !m.user), 'the hall for testers');
    error(await tester(1, 'POST', 'spin', { no: 10, lease: mine, n: 1, bet: 3 }), 409, 'lost', 'a real seat cannot be played');
    inTest = await seat(tester, 1, 20, 50); let medals = 50;
    for (let n = 1, landed = null; n <= 10; n++) { const r = ok(await tester(1, 'POST', 'spin', { no: 20, lease: inTest, n, bet: 3, landed })); medals = r.after.medals; }
    const m = ok(await tester(1, 'GET', `machine?no=20&since=-1&lease=${inTest}`)); assert(m.maintenance === false && m.closeIn > 0 && m.machine.mine && m.machine.medals === medals, 'the machine for testers');
    ok(await tester(1, 'POST', 'item', { no: 20, lease: inTest, item: 'look', key: 'testkey0001', n: 10, landed: null }));
    assert.equal(sql(test, 'SELECT SUM(levers) FROM sits')[0][0], 10);
    // 営業中に使った券の送り直しは、本物の返事のまま（働いた券を戻さない）
    assert.deepEqual(ok(await tester(1, 'POST', 'item', { no: 10, lease: mine, item: 'look', key, n: 0, landed: null })), used);
    assert.equal(all(db), before, 'the test leaves the real machines and records alone'); assert.deepEqual(sql(db, "SELECT value FROM meta WHERE key = 'reset_at'"), reset, 'no reset');
    // 本物の台の清算は、メンテナンス中もできる
    for (let i = 0; i < 2; i++) assert.deepEqual(await cash(tester, 1, 10, mine), { medals: 20, bought: 20 });
    assert.equal(sql(db, 'SELECT lease FROM machines WHERE no = 10')[0][0], null);

    // 終える：一般の利用者は続きを遊べる。試験の席では遊べないが、清算はできる
    s = command(OPEN, db, 'off'); assert(s.code === 0 && /手動のメンテナンス: なし/.test(s.out) && /遊べます/.test(s.out), s.out); assert.equal(command(OPEN, db, 'off').code, 0);
    ok(await api(2, 'POST', 'spin', { no: 11, lease: his, n: 1, bet: 1 }));
    error(await tester(1, 'POST', 'spin', { no: 20, lease: inTest, n: 11, bet: 3 }), 409, 'lost');
    const got = ok(await tester(1, 'POST', 'release', { no: 20, lease: inTest, n: 10, landed: null })); assert.equal(got.bought, 50); assert(Number.isInteger(got.medals));
    assert.deepEqual(ok(await tester(1, 'POST', 'release', { no: 20, lease: inTest, n: 10, landed: null })), got, 'the same medals again'); assert.equal(sql(test, 'SELECT lease FROM machines WHERE no = 20')[0][0], null);
    assert.equal(ok(await api(1, 'POST', 'release', { no: 20, lease: inTest, n: 10, landed: null }) ), null, 'only testers reach the test database');
  });

  // 決まった時間のメンテナンス：本物も試験用も、1日1回リセットする。試験は、営業を始める時刻まで
  for (const f of [db, test]) sql(f, "UPDATE meta SET value = 1 WHERE key = 'reset_at'"); sql(test, "UPDATE machines SET games = 7");
  await open(CLOSED, async (api, tester) => {
    const end = now() + 7200 - now() % 3600, near = (r, what) => assert(Math.abs(now() + r.closeIn - end) <= 3, `${what}: ${r.closeIn}`);
    let hall = ok(await tester(1, 'GET', 'hall')); assert.equal(hall.maintenance, false); near(hall, 'hall'); assert(hall.machines.every(m => m.games === 0), 'the test machines are reset too');
    assert.deepEqual(sql(db, 'SELECT COUNT(*) FROM machines WHERE lease IS NOT NULL OR games > 0'), [[0]], 'the real machines are reset');
    const before = all(db), r = ok(await tester(1, 'POST', 'start', { no: 30, v: 3 })); near(r, 'start'); near(ok(await tester(1, 'GET', `machine?no=30&since=-1&lease=${r.lease}`)), 'machine');
    ok(await tester(1, 'POST', 'medals', { no: 30, lease: r.lease, add: 10, bought: 0 })); ok(await tester(1, 'POST', 'spin', { no: 30, lease: r.lease, n: 1, bet: 1 }));
    // 券は、営業を始める時刻で終わる
    ok(await tester(1, 'POST', 'item', { no: 30, lease: r.lease, item: 'mode60', key: 'testkey0002', n: 1, landed: null })); ok(await tester(1, 'POST', 'item', { no: 30, lease: r.lease, item: 'mode60', key: 'testkey0003', n: 1, landed: null })); ok(await tester(1, 'POST', 'item', { no: 30, lease: r.lease, item: 'mode60', key: 'testkey0004', n: 1, landed: null }));
    assert(Math.abs(sql(test, 'SELECT mode FROM monitors')[0][0] - end) <= 3, 'items end when the hall opens');
    await refused(api, 2, 11, his, 'by the clock'); assert.deepEqual(await cash(api, 2, 11, his), { medals: sql(db, 'SELECT medals FROM medals WHERE lease = ?', his)[0][0], bought: 20 });
    assert.equal(all(db), before, 'the test leaves the real machines alone');
    // 手動も重ねると、試験は次の閉店まで。手動だけを終えても、決まった時間の間は遊べない
    command(CLOSED, db, 'on'); hall = ok(await tester(1, 'GET', 'hall')); assert(hall.closeIn > 7200 && hall.closeIn <= 86400, 'both: ' + hall.closeIn);
    const s = command(CLOSED, db, 'off'); assert(/時間中/.test(s.out) && /遊べません/.test(s.out), s.out); await refused(api, 2, 11, his, 'still closed');
  });

  // 利用者1人分の記録の削除は、試験用のデータベースも対象にする
  const remove = (...a) => execFileSync('php', ['php/user_delete.php', db, '1', ...a], { cwd: root, env: env(OPEN) }).toString();
  const kept = all(test); assert.match(remove(), /試験用 medals: 2\n/); assert.equal(all(test), kept, 'only counts');
  assert.match(remove('--yes'), /試験用 machines: 1\n/);
  for (const f of [db, test]) for (const t of TABLES) assert.deepEqual(sql(f, `SELECT COUNT(*) FROM ${t} WHERE user_id = 1`), [[0]], t);
  assert.equal(sql(db, 'SELECT COUNT(*) FROM medals WHERE user_id = 2')[0][0], 1, 'others stay'); assert.deepEqual(sql(db, 'PRAGMA user_version'), [[8]]);
  await delay(300); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log('PASS maintenance');
})().catch(e => { console.error(e); process.exit(1); });
