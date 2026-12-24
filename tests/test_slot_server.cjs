// SlotServer のテスト。使い捨てのデータベースで起動して確かめる。
// 実行: node tests/test_slot_server.cjs（php と、データベースの確認に使う python が必要）
const { spawn, execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-server-'));
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const delay = ms => new Promise(r => setTimeout(r, ms));
// データベースを直接読み書きする（Python の sqlite3 を使う）
const sql = (db, q, ...args) => JSON.parse(execFileSync('python', ['-c', 'import sqlite3,sys,json\nc=sqlite3.connect(sys.argv[1],timeout=10)\nr=c.execute(sys.argv[2],json.loads(sys.argv[3])).fetchall()\nc.commit()\nprint(json.dumps(r))', db, q, JSON.stringify(args)]).toString());
const state = o => ({ mode: 'B', loop: null, flag: null, stock: 1, stockLoop: 0, bonus: null, d: 0, hit: 0, through: 2, jiji: false, since: 40, stay: 3, ...o });
const stat = o => ({ games: 12, big: 1, reg: 0, diff: -30, days: [{ d: 20810, start: 0, n: 3, step: 1, pts: [-3, 2, -30] }], log: [{ d: 20810, g: 99, t: 'big' }], ...o });

async function check(name, start, release) {
  const db = path.join(dir, name + '.db'), port = await freePort(), env = { ...process.env, SLOT_DB: db, SLOT_MAINTENANCE: '0-0' };
  const child = start(port, env); let log = '';
  child.stderr.on('data', d => { log += d; });
  try {
    const api = async (user, method, p, body) => {
      const r = await fetch(`http://127.0.0.1:${port}/${p}`, { method, headers: { 'X-Test-User': String(user) }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
      const text = await r.text(); let json; try { json = JSON.parse(text); } catch { throw Error(name + ' ' + p + ': ' + text.slice(0, 500)); }
      return { status: r.status, json };
    };
    for (let i = 0; ; i++) { try { await api(1, 'GET', 'hall'); break; } catch (e) { if (i > 80) throw Error(name + ' did not start: ' + log + e); await delay(100); } }
    // 台は100台、設定は1〜6で、起動し直しても変わらない
    const hall = (await api(1, 'GET', 'hall')).json.machines;
    assert.equal((await api(1, 'GET', 'hall')).json.closeIn, null, 'no closing time');
    assert.equal(hall.length, 100); assert.deepEqual(hall[99], { no: 100, games: 0, big: 0, reg: 0, user: null, me: false });
    const sets = sql(db, 'SELECT setting FROM machines ORDER BY no').map(r => r[0]);
    assert(sets.every(s => s >= 1 && s <= 6) && new Set(sets).size > 1, 'settings 1-6');
    // 座っていない人には、設定とモードを見せない
    const look = (await api(2, 'GET', 'machine?no=10&since=-1&lease=')).json;
    assert(look.machine.user === null && !look.machine.mine && !('set' in look.machine) && !('state' in look.machine) && look.player === null && look.last === 0, 'public view: ' + JSON.stringify(look));
    // プレイ開始：占有。ほかの人は座れない
    const a = (await api(1, 'POST', 'start', { no: 10, name: 'アキ' })).json;
    assert(/^[0-9a-f]{32}$/.test(a.lease) && a.machine.mine && a.machine.user === 'アキ' && a.machine.set === sets[9] && a.machine.state.mode === 'A', 'start: ' + JSON.stringify(a));
    const busy = await api(2, 'POST', 'start', { no: 10, name: 'ボブ' });
    assert(busy.status === 409 && busy.json.error === 'busy' && busy.json.machine.user === 'アキ' && !('set' in busy.json.machine), 'busy');
    // 保存：合言葉が合う本人だけ。設定は変えられず、メダルの枚数は残らない
    const body = o => ({ no: 10, lease: a.lease, state: state({ set: 6, credit: 777 }), stat: stat({ credit: 777 }), player: stat({ games: 500, log: undefined }), win: null, credit: 777, ...o });
    assert.equal((await api(2, 'POST', 'save', body())).status, 409, 'another user cannot save');
    assert.equal((await api(1, 'POST', 'save', body({ lease: 'f'.repeat(32) }))).status, 409, 'wrong lease');
    assert.equal((await api(1, 'POST', 'save', body({ win: 'big' }))).status, 200);
    assert.equal((await api(1, 'POST', 'save', body({ win: 'reg' }))).status, 200);
    const mine = (await api(1, 'GET', `machine?no=10&since=0&lease=${a.lease}`)).json;
    assert(mine.machine.mine && mine.machine.set === sets[9], 'setting is the server\'s');
    // 大当たりの記録：設定・獲得枚数・終わった時刻。古い版では、きっかけとモードは空欄
    const logs = () => sql(db, 'SELECT type, setting, pay, ended_at IS NOT NULL, cause, mode FROM wins ORDER BY id'); assert.deepEqual(logs(), [['big', sets[9], null, 0, null, null]]);
    assert.equal((await api(1, 'POST', 'save', body({ state: state({ bonus: { type: 'big', left: 1, pay: 190 } }) }))).status, 200); assert.equal((await api(1, 'POST', 'save', body({ stat: stat({ diff: -18 }) }))).status, 200);
    assert.deepEqual(logs(), [['big', sets[9], 202, 1, null, null]]); assert.equal((await api(1, 'POST', 'save', body())).status, 200); assert.equal(logs()[0][2], 202);
    assert.deepEqual(mine.machine.state, { ...state() }); assert.deepEqual(mine.machine.stat, stat()); assert.equal(mine.player.games, 500);
    assert(!JSON.stringify(['machines', 'players', 'wins'].map(t => sql(db, `SELECT * FROM ${t}`))).includes('777'), 'medals are never stored');
    // 大当たりは全員に届く。続けざまの2つ目は知らせない
    const news = (await api(2, 'GET', 'machine?no=1&since=0&lease=')).json;
    assert.deepEqual(news.wins, [{ id: 1, no: 10, name: 'アキ', type: 'big' }]); assert.equal(news.last, 1);
    assert.deepEqual((await api(2, 'GET', 'machine?no=1&since=1&lease=')).json.wins, []);
    assert.equal((await api(3, 'GET', 'machine?no=1&since=-1&lease=')).json.wins.length, 1, 'recent news on opening');
    // 貯まったボーナスの数（stock）には上限が無い
    for (const stock of [0, 5, 6, 7, 100]) {
      assert.equal((await api(1, 'POST', 'save', body({ state: state({ stock }) }))).status, 200, 'stock ' + stock);
      assert.equal((await api(1, 'GET', `machine?no=10&since=1&lease=${a.lease}`)).json.machine.state.stock, stock);
    }
    // ループストックの継続率（stockLoop）は 0・60・70・80 だけ。項目が無い保存と、項目が無い前からのデータは 0 とする
    const loopOf = async () => (await api(1, 'GET', `machine?no=10&since=1&lease=${a.lease}`)).json.machine.state.stockLoop;
    for (const stockLoop of [0, 60, 70, 80]) {
      assert.equal((await api(1, 'POST', 'save', body({ state: state({ stockLoop }) }))).status, 200, 'stockLoop ' + stockLoop);
      assert.equal(await loopOf(), stockLoop);
    }
    const again = (await api(1, 'POST', 'start', { no: 10, name: 'アキ' })).json; a.lease = again.lease;
    assert.equal(again.machine.state.stockLoop, 80, 'start returns stockLoop');
    assert(!('state' in (await api(2, 'GET', 'machine?no=10&since=1&lease=')).json.machine), 'stockLoop is hidden from others');
    assert.equal((await api(1, 'POST', 'save', body({ lease: a.lease, state: state({ stockLoop: undefined }) }))).status, 200, 'without stockLoop'); assert.equal(await loopOf(), 0);
    sql(db, "UPDATE machines SET state = json_remove(state, '$.stockLoop') WHERE no = 10"); assert.equal(await loopOf(), 0, 'old data');
    // おかしな値は受け付けない
    for (const [what, bad] of Object.entries({ mode: { state: state({ mode: 'Z' }) }, stock: { state: state({ stock: -1 }) }, 'fractional stock': { state: state({ stock: 1.5 }) }, stockLoop: { state: state({ stockLoop: 50 }) }, 'text stockLoop': { state: state({ stockLoop: '60' }) }, 'text stock': { state: state({ stock: '7' }) }, bonus: { state: state({ bonus: { type: 'big', left: 61, pay: 0 } }) }, games: { stat: stat({ games: -1 }) }, text: { stat: stat({ diff: '1' }) },
      days: { stat: stat({ days: Array(8).fill(stat().days[0]) }) }, pts: { stat: stat({ days: [{ ...stat().days[0], pts: ['x'] }] }) }, log: { stat: stat({ log: [{ d: 1, g: 1, t: '<b>' }] }) }, player: { player: null }, win: { win: 'jackpot' } }))
      assert.equal((await api(1, 'POST', 'save', body(bad))).status, 422, 'rejects ' + what);
    for (const no of [0, 101, 'x', null]) assert.equal((await api(1, 'POST', 'start', { no })).status, 400, 'no ' + no);
    assert.equal((await api(1, 'POST', 'start', 'not json')).status, 400); assert.equal((await api(1, 'POST', 'start', '[]')).status, 400);
    assert.equal((await api(1, 'GET', 'nothing?no=1')).status, 404);
    // 1人1台：別の台に座ると、前の台は空く。台の続きは残り、次の人が引き継ぐ
    const a2 = (await api(1, 'POST', 'start', { no: 20, name: 'アキ' })).json;
    const b = (await api(2, 'POST', 'start', { no: 10, name: 'ボブ' })).json;
    assert(b.machine.mine && b.machine.state.mode === 'B' && b.machine.stat.games === 12 && b.player === null, 'next player continues the machine: ' + JSON.stringify(b));
    assert.equal((await api(1, 'POST', 'save', body())).status, 409, 'old lease is gone');
    assert.deepEqual((await api(1, 'GET', 'hall')).json.machines.filter(m => m.user).map(m => [m.no, m.user, m.me]), [[10, 'ボブ', false], [20, 'アキ', true]]);
    // 大当たりの知らせの間隔は、ユーザーごとに数える。台を移っても10秒以内の2つ目は知らせず、ほかの人の分と、10秒を過ぎた分は知らせる
    const won = s => sql(db, "UPDATE wins SET created_at = CAST(strftime('%s','now') AS INTEGER) - ?", s), list = () => sql(db, 'SELECT no, user_id, type FROM wins ORDER BY id');
    const hit = async (id, no, lease) => assert.equal((await api(id, 'POST', 'save', body({ no, lease, win: 'reg' }))).status, 200);
    won(0); await hit(1, 20, a2.lease); assert.deepEqual(list(), [[10, 1, 'big']], 'same user on another machine within 10 seconds');
    won(0); await hit(2, 10, b.lease); assert.deepEqual(list(), [[10, 1, 'big'], [10, 2, 'reg']], 'another user on the same machine');
    won(11); await hit(1, 20, a2.lease); assert.deepEqual(list(), [[10, 1, 'big'], [10, 2, 'reg'], [20, 1, 'reg']], 'same user after 10 seconds');
    // 解放：本人だけ
    await api(1, 'POST', 'release', { no: 10, lease: b.lease });
    assert.equal((await api(1, 'GET', 'machine?no=10&since=1&lease=')).json.machine.user, 'ボブ', 'others cannot release');
    await api(2, 'POST', 'release', { no: 10, lease: b.lease });
    assert.equal((await api(1, 'GET', 'machine?no=10&since=1&lease=')).json.machine.user, null);
    // 着席の記録：座ってから空くまで。台を移る・本人が空ける・管理画面が DB を直接書き換えて空ける、のどれでも閉じる
    const sits = () => sql(db, 'SELECT no, user_id, end_at IS NULL, levers FROM sits ORDER BY id').filter(r => r[0] === 10 || r[0] === 20);
    assert.deepEqual(sits().map(r => r.slice(0, 3)), [[10, 1, 0], [20, 1, 1], [10, 2, 0]], 'sitting again on the same machine is the same play'); assert.equal(sits()[0][3], 3, 'levers come from the total games of the day, not the number of saves');
    // 解放処理：40分ちょうどまでは残り、超えると空く。遊ぶと数え直す
    const age = s => sql(db, 'UPDATE machines SET played_at = CAST(strftime(\'%s\',\'now\') AS INTEGER) - ? WHERE no = 20', s), user = async () => (await api(1, 'GET', 'machine?no=20&since=1&lease=')).json.machine.user;
    age(2390); assert.equal(release(env), 0); assert.equal(await user(), 'アキ', 'kept until 40 minutes');
    age(2390); assert.equal((await api(1, 'POST', 'save', { ...body(), no: 20, lease: a2.lease })).status, 200); assert(sql(db, 'SELECT strftime(\'%s\',\'now\') - played_at FROM machines WHERE no = 20')[0][0] < 60, 'playing resets the clock');
    age(2405); assert.equal(release(env), 1); assert.equal(await user(), null, 'released after 40 minutes');
    assert.equal((await api(1, 'POST', 'save', { ...body(), no: 20, lease: a2.lease })).status, 409);
    const c = (await api(3, 'POST', 'start', { no: 30 })).json, days = n => stat({ days: [{ d: 20810, start: 0, n, step: 1, pts: [] }] }), put = n => api(3, 'POST', 'save', { ...body(), no: 30, lease: c.lease, stat: days(n) });
    for (const n of [5, 5, 12]) assert.equal((await put(n)).status, 200); // 送り直しは数えず、まとめて届いた分は全部数える
    sql(db, 'UPDATE sits SET start_at = start_at - 100 WHERE no = 30'); sql(db, 'UPDATE machines SET user_id = NULL, user_name = NULL, lease = NULL, played_at = NULL WHERE no = 30');
    const d = (await api(3, 'POST', 'start', { no: 30 })).json; sql(db, 'UPDATE sits SET start_at = start_at - 50 WHERE no = 30 AND end_at IS NULL');
    const [t] = sql(db, 'SELECT name, sits, levers, play_seconds, stay_seconds, seated FROM play_times WHERE user_id = 3'); assert.deepEqual([...t.slice(0, 4), t[5]], ['<b>', 2, 12, 48, 1]); assert(t[4] >= 150 && t[4] < 165, 'stay ' + t[4]);
    // プレイ回数（台を占有した回数）：昨日の分は、総回数にだけ入る。ユーザーID で1人分を引ける
    const count = () => sql(db, 'SELECT sits, sits_today FROM play_times WHERE user_id = 3'); assert.deepEqual(count(), [[2, 2]]);
    assert.equal((await api(3, 'POST', 'save', { ...body(), no: 30, lease: d.lease, stat: days(16) })).status, 200); assert.deepEqual(count(), [[2, 2]], 'a lever is not a play');
    sql(db, 'UPDATE sits SET start_at = start_at - 86400, end_at = end_at - 86400 WHERE no = 30 AND end_at IS NOT NULL'); assert.deepEqual(count(), [[2, 1]]);
    assert.match(JSON.stringify(sql(db, 'EXPLAIN QUERY PLAN SELECT * FROM play_times WHERE user_id = 3')), /SEARCH sits USING INDEX sits_user/);
    await api(3, 'POST', 'release', { no: 30, lease: d.lease });
    // 350bb45 の版で作ったデータベース：記録を残したまま、集計だけを作り直す
    const kept = sql(db, 'SELECT * FROM sits'); sql(db, 'DROP INDEX sits_user'); sql(db, 'DROP VIEW play_times'); sql(db, 'CREATE VIEW play_times AS SELECT user_id FROM sits'); sql(db, 'PRAGMA user_version = 2');
    await api(3, 'GET', 'hall'); assert.deepEqual(count(), [[2, 1]]); assert.deepEqual(sql(db, 'SELECT * FROM sits'), kept);
    // 解放処理が止まっていても、40分を過ぎた台には座れる
    await api(1, 'POST', 'start', { no: 20 }); age(2405); assert.equal((await api(2, 'POST', 'start', { no: 20 })).status, 200);
    // 同時に押しても、座れるのは1人だけ
    const race = await Promise.all([1, 2, 3, 1, 2, 3].map(u => api(u, 'POST', 'start', { no: 55 })));
    assert(race.some(r => r.status === 200) && race.every(r => [200, 409].includes(r.status)) && new Set(race.map((r, i) => r.status === 200 && i % 3).filter(x => x !== false)).size === 1, 'race: ' + race.map(r => r.status));
    assert.deepEqual(sql(db, 'SELECT setting FROM machines ORDER BY no').map(r => r[0]), sets, 'settings never change');
    await maintenance(name, db, start, release, sets);
    console.log('PASS', name);
  } catch (e) { console.error(name, log); throw e; } finally { child.kill(); }
}
// メンテナンス：いまの時刻を含む時間帯にして起動し直す
async function maintenance(name, db, start, release, sets) {
  const hour = Math.floor((Date.now() / 3600000 + 9) % 24), rows = t => sql(db, `SELECT * FROM ${t}`);
  const open = async (SLOT_MAINTENANCE, fn) => {
    const port = await freePort(), env = { ...process.env, SLOT_DB: db, SLOT_MAINTENANCE }, child = start(port, env);
    const api = async (method, p, body) => { const r = await fetch(`http://127.0.0.1:${port}/${p}`, { method, headers: { 'X-Test-User': '1' }, body: body && JSON.stringify(body) }); return { status: r.status, json: await r.json() }; };
    try { for (let i = 0; ; i++) { try { await fetch(`http://127.0.0.1:${port}/none`); break; } catch (e) { if (i > 80) throw e; await delay(100); } } await fn(api, env); } finally { child.kill(); }
  };
  const lastReset = s => sql(db, "UPDATE meta SET value = CAST(strftime('%s','now') AS INTEGER) - ?", s);
  const keep = [rows('players'), rows('wins')], clean = () => rows('machines').every(m => m.slice(2).join() === 'A,{},0,0,0,{},[],,,,');
  assert(!clean() && rows('machines').some(m => m[11]), 'machines in use before the reset');
  await open(`${hour}-${hour + 1}`, async (api, env) => {
    // 時間に入って最初の要求か Cron で、1日1回だけリセットする
    lastReset(3700); release(env);
    assert(clean(), 'the cron job resets every machine'); assert.notDeepEqual(rows('machines').map(m => m[1]), sets, 'settings are drawn again'); assert(rows('machines').every(m => m[1] >= 1 && m[1] <= 6));
    assert.deepEqual([rows('players'), rows('wins')], keep, 'totals and wins of the players stay');
    const after = rows('machines'); release(env); assert.deepEqual(rows('machines'), after, 'only once a day');
    // その間は座れず、保存もできない。様子は見られる
    assert.equal((await api('GET', 'hall')).json.maintenance, true); assert.equal((await api('GET', 'machine?no=1&since=0&lease=')).json.maintenance, true);
    assert.equal((await api('GET', 'hall')).json.closeIn, 0); assert.equal((await api('GET', 'machine?no=1&since=0&lease=')).json.closeIn, 0);
    const no = await api('POST', 'start', { no: 1 }); assert(no.status === 503 && no.json.error === 'maintenance'); assert.equal((await api('POST', 'save', { no: 1 })).status, 503);
  });
  // Cron が止まっていた日は、時間が過ぎた後の最初の要求でリセットし、すぐ座れる
  sql(db, "UPDATE machines SET games = 5, mode = 'H'"); lastReset(90000);
  const past = hour >= 1 ? `${hour - 1}-${hour}` : '23-24'; // 1時間前に終わった時間帯（0時台は、前の日の23時）
  await open(past, async api => { const r = await api('POST', 'start', { no: 7 }); assert(r.status === 200 && r.json.machine.state.mode === 'A' && r.json.machine.stat.games === 0, 'catch-up reset'); });
  // 閉店までの残り秒数：次の正時に閉店する設定と、1時間前に閉店が終わった設定（次は翌日）
  const next = (Math.floor(Date.now() / 3600000 + 9) + 1) % 24, left = () => 3600 - Math.floor(Date.now() / 1000) % 3600;
  const closeIn = (window, extra) => open(window, async api => {
    for (const [method, p, body] of [['GET', 'hall'], ['GET', 'machine?no=1&since=0&lease='], ['POST', 'start', { no: 8 }]]) {
      const before = left() + extra, r = await api(method, p, body), after = left() + extra;
      assert(r.status === 200 && r.json.closeIn <= before && r.json.closeIn >= after, `closeIn ${window} ${p}: ${r.json.closeIn} (${after}-${before})`);
    }
  });
  await closeIn(`${next}-${next + 1}`, 0);
  if (hour >= 1) await closeIn(past, (24 - 2) * 3600);
}
(async () => {
  const opt = env => ({ cwd: root, env, stdio: ['ignore', 'ignore', 'pipe'] });
  const count = s => +(/(\d+)台/.exec(s) || [0, 0])[1];
  await check('php', (port, env) => spawn('php', ['-S', `127.0.0.1:${port}`, 'tests/router.php'], opt(env)), env => count(execFileSync('php', ['php/cron.php', env.SLOT_DB], { cwd: root, env }).toString()));
  const wrong = path.join(dir, 'nothing.db'), r = spawnSync('php', ['php/cron.php', wrong], { cwd: root });
  assert(r.status === 1 && !fs.existsSync(wrong), 'a wrong path is an error and creates nothing');
  // 前からのデータベース：記録を残したまま列を加える。加えるのは1回だけ
  const oldDb = path.join(dir, 'old.db'); // 座っている人がいる
  execFileSync('python', ['-c', 'import sqlite3,sys\nc=sqlite3.connect(sys.argv[1])\nc.execute("CREATE TABLE wins(id INTEGER PRIMARY KEY AUTOINCREMENT, no INTEGER NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, games INTEGER NOT NULL, created_at INTEGER NOT NULL)")\nc.execute("INSERT INTO wins VALUES(7, 3, 1, \'x\', \'big\', 55, 1)")\nc.execute("CREATE TABLE machines(no INTEGER PRIMARY KEY, setting INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT \'A\', state TEXT NOT NULL DEFAULT \'{}\', games INTEGER NOT NULL DEFAULT 0, big INTEGER NOT NULL DEFAULT 0, reg INTEGER NOT NULL DEFAULT 0, graph TEXT NOT NULL DEFAULT \'{}\', log TEXT NOT NULL DEFAULT \'[]\', user_id INTEGER, user_name TEXT, lease TEXT, played_at INTEGER)")\nc.execute("INSERT INTO machines(no, setting, user_id, user_name, lease, played_at) VALUES(3, 1, 1, \'x\', \'l\', 4000000000)")\nc.commit()', oldDb]);
  await Promise.all([1, 2, 3, 4].map(() => new Promise((ok, ng) => spawn('php', ['php/cron.php', oldDb], { cwd: root, stdio: 'ignore' }).on('exit', c => c === 0 ? ok() : ng(Error('cron ' + c))))));
  assert.deepEqual(sql(oldDb, 'SELECT * FROM wins'), [[7, 3, 1, 'x', 'big', 55, 1, null, null, null, null, null]]);
  assert.deepEqual(sql(oldDb, 'SELECT no, user_id, name, start_at, end_at, levers FROM sits'), [[3, 1, 'x', 4000000000, null, 0]]);
  await delay(300); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log('PASS all');
})().catch(e => { console.error(e); process.exit(1); });
