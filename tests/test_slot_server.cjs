// SlotServer のテスト。使い捨てのデータベースで起動して確かめる。
// 実行: node tests/test_slot_server.cjs（php と、データベースの確認に使う python が必要）
const { spawn, execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-server-'));
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const delay = ms => new Promise(r => setTimeout(r, ms));
// データベースを直接読み書きする（Python の sqlite3 を使う）
const sql = (db, q, ...args) => JSON.parse(execFileSync('python', ['-c', 'import sqlite3,sys,json\nc=sqlite3.connect(sys.argv[1],timeout=10)\nr=c.execute(sys.argv[2],json.loads(sys.argv[3])).fetchall()\nc.commit()\nprint(json.dumps(r))', db, q, JSON.stringify(args)]).toString());
// 設定1〜6の台数。どの台になるかだけが、引くたびに変わる
const SPREAD = [30, 20, 15, 15, 10, 10], spread = sets => [1, 2, 3, 4, 5, 6].map(s => sets.filter(x => x === s).length);
const stat = o => ({ games: 12, big: 1, reg: 0, diff: -30, days: [{ d: 20810, start: 0, n: 3, step: 1, pts: [-3, 2, -30] }], log: [{ d: 20810, g: 99, t: 'big' }], ...o });

async function check(name, start, release) {
  const db = path.join(dir, name + '.db'), port = await freePort(), env = { ...process.env, SLOT_DB: db, SLOT_MAINTENANCE: '0-0', SLOT_PACE: '0' };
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
    assert.deepEqual(spread(sets), SPREAD, 'the number of machines of each setting'); assert.notDeepEqual(sets, [...sets].sort(), 'settings are shuffled');
    // 座っていない人には、台の数字だけを見せる
    const look = (await api(2, 'GET', 'machine?no=10&since=-1&lease=')).json;
    assert(look.machine.user === null && !look.machine.mine && !('after' in look.machine) && !('n' in look.machine) && look.player === null && look.last === 0, 'public view: ' + JSON.stringify(look));
    // プレイ開始：占有。ほかの人は座れない
    const a = (await api(1, 'POST', 'start', { v: 2, no: 10, name: 'アキ' })).json;
    assert(/^[0-9a-f]{32}$/.test(a.lease) && a.machine.mine && a.machine.user === 'アキ' && a.n === 0, 'start: ' + JSON.stringify(a));
    const busy = await api(2, 'POST', 'start', { v: 2, no: 10, name: 'ボブ' });
    assert(busy.status === 409 && busy.json.error === 'busy' && busy.json.machine.user === 'アキ' && !('after' in busy.json.machine), 'busy');
    // 1ゲームずつ進める。seat：{ user, no, lease, n }。aim：ボーナスを狙える所まで進める、land：それを揃える（全員に知らせる）
    const seat = (user, no, r) => ({ user, no, lease: r.lease, n: 0 });
    const play = async (q, o) => { const r = await api(q.user, 'POST', 'spin', { no: q.no, lease: q.lease, n: q.n + 1, bet: 3, ...o }); if (r.status === 200) q.n++; return r; };
    const aim = async (q, type) => { for (let i = 0; ; i++) { assert(i < 200); sql(db, "UPDATE machines SET mode = 'C', state = json_set(state, '$.flag', ?, '$.quiet', json('false'), '$.bonus', NULL, '$.free', 0) WHERE no = ?", type, q.no); if ((await play(q)).json.aim === type) return; } };
    const land = async (q, type) => assert.equal((await play(q, { landed: type })).status, 200);
    // 遊べるのは、合言葉が合う本人だけ
    const s1 = seat(1, 10, a); assert.equal((await play({ ...s1, user: 2 })).status, 409, 'another user'); assert.equal((await play({ ...s1, lease: 'f'.repeat(32) })).status, 409, 'wrong lease');
    await aim(s1, 'big'); await land(s1, 'big');
    const mine = (await api(1, 'GET', `machine?no=10&since=0&lease=${a.lease}`)).json; assert(mine.machine.mine && mine.machine.n === s1.n && mine.machine.after.bonus.type === 'big' && mine.player.big === 1);
    // 古い版（0.1.17.0 まで）では遊べない：v 無しでは座れず、save は台が解放された時と同じ返事をする。本人の台でなければ、何も変えない
    const every = () => JSON.stringify(['machines', 'players', 'wins', 'sits'].map(t => sql(db, `SELECT * FROM ${t}`))), was = every();
    for (const v of [undefined, 1, '2', '3', 4]) { const r = await api(3, 'POST', 'start', { v, no: 11 }); assert.deepEqual([r.status, r.json.error], [422, 'invalid'], 'v ' + v); }
    const save = async (user, no, lease) => { const r = await api(user, 'POST', 'save', { no, lease, state: { mode: 'I', stock: 99 }, stat: stat(), player: stat({ games: 500 }), win: 'big' }); assert.deepEqual([r.status, r.json.error], [409, 'lost']); };
    await save(2, 10, a.lease); await save(1, 10, 'f'.repeat(32)); await save(1, 10); await save(1, 12, a.lease); assert.equal(every(), was, 'nothing is saved');
    // 古い版で座ったままの本人の台（通し番号 n が無い）は、送られた内容を保存せずに空ける。ほかの台は変わらない
    const old = (await api(3, 'POST', 'start', { v: 2, no: 90 })).json; sql(db, "UPDATE machines SET state = json_remove(json_set(state, '$.stock', 2), '$.n') WHERE no = 90");
    const content = () => JSON.stringify([sql(db, 'SELECT mode, setting, state, games, big, reg, graph, log FROM machines WHERE no = 90'), sql(db, 'SELECT * FROM machines WHERE no <> 90'), sql(db, 'SELECT * FROM players'), sql(db, 'SELECT * FROM wins')]), before = content();
    await save(3, 90, old.lease); assert.equal(content(), before, 'only the seat is freed');
    assert.deepEqual(sql(db, 'SELECT user_id, user_name, lease, played_at FROM machines WHERE no = 90'), [[null, null, null, null]]); assert.equal(sql(db, 'SELECT COUNT(*) FROM sits WHERE no = 90 AND end_at IS NULL')[0][0], 0, 'sit is closed');
    const freed = every(); await save(3, 90, old.lease); assert.equal(every(), freed, 'saving again changes nothing');
    const next = await api(2, 'POST', 'start', { v: 2, no: 90 }); assert.equal(next.status, 200, 'others can sit'); await api(2, 'POST', 'release', { no: 90, lease: next.json.lease }); sql(db, 'DELETE FROM sits WHERE no = 90'); // 後で数えるプレイ回数に入れない
    // 大当たりは全員に届く
    const news = (await api(2, 'GET', 'machine?no=1&since=0&lease=')).json;
    assert.deepEqual(news.wins, [{ id: 1, no: 10, name: 'アキ', type: 'big' }]); assert.equal(news.last, 1);
    assert.deepEqual((await api(2, 'GET', 'machine?no=1&since=1&lease=')).json.wins, []);
    assert.equal((await api(3, 'GET', 'machine?no=1&since=-1&lease=')).json.wins.length, 1, 'recent news on opening');
    // おかしな値は受け付けない
    for (const [what, bad] of Object.entries({ games: { games: -1 }, text: { diff: '1' }, days: { days: Array(8).fill(stat().days[0]) }, pts: { days: [{ ...stat().days[0], pts: ['x'] }] }, log: { log: [{ d: 1, g: 1, t: '<b>' }] } }))
      assert.equal((await api(3, 'POST', 'start', { v: 2, no: 11, player: stat(bad) })).status, 422, 'rejects ' + what);
    for (const no of [0, 101, 'x', null]) assert.equal((await api(1, 'POST', 'start', { v: 2, no })).status, 400, 'no ' + no);
    assert.equal((await api(1, 'POST', 'start', 'not json')).status, 400); assert.equal((await api(1, 'POST', 'start', '[]')).status, 400);
    assert.equal((await api(1, 'GET', 'nothing?no=1')).status, 404);
    // 1人1台：同じ台に座り直しても続きになり、別の台に座ると前の台は空く。台の続きは残り、次の人が引き継ぐ
    s1.lease = (await api(1, 'POST', 'start', { v: 2, no: 10 })).json.lease; const played = s1.n;
    const s2 = seat(1, 20, (await api(1, 'POST', 'start', { v: 2, no: 20, name: 'アキ' })).json);
    const b = (await api(2, 'POST', 'start', { v: 2, no: 10, name: 'ボブ' })).json, s3 = seat(2, 10, b);
    assert(b.machine.mine && b.machine.after.bonus.type === 'big' && b.machine.stat.big === 1 && b.player === null, 'next player continues the machine: ' + JSON.stringify(b));
    assert.equal((await play(s1)).status, 409, 'old lease is gone');
    assert.deepEqual((await api(1, 'GET', 'hall')).json.machines.filter(m => m.user).map(m => [m.no, m.user, m.me]), [[10, 'ボブ', false], [20, 'アキ', true]]);
    // 大当たりの知らせの間隔は、ユーザーごとに数える。台を移っても10秒以内の2つ目は知らせず、ほかの人の分と、10秒を過ぎた分は知らせる
    const won = s => sql(db, "UPDATE wins SET created_at = CAST(strftime('%s','now') AS INTEGER) - ?", s), list = () => sql(db, 'SELECT no, user_id, type FROM wins ORDER BY id');
    await aim(s2, 'reg'); won(0); await land(s2, 'reg'); assert.deepEqual(list(), [[10, 1, 'big']], 'same user on another machine within 10 seconds');
    await aim(s3, 'reg'); won(0); await land(s3, 'reg'); assert.deepEqual(list(), [[10, 1, 'big'], [10, 2, 'reg']], 'another user on the same machine');
    await aim(s2, 'reg'); won(11); await land(s2, 'reg'); assert.deepEqual(list(), [[10, 1, 'big'], [10, 2, 'reg'], [20, 1, 'reg']], 'same user after 10 seconds');
    // 解放：本人だけ
    await api(1, 'POST', 'release', { no: 10, lease: b.lease });
    assert.equal((await api(1, 'GET', 'machine?no=10&since=1&lease=')).json.machine.user, 'ボブ', 'others cannot release');
    await api(2, 'POST', 'release', { no: 10, lease: b.lease });
    assert.equal((await api(1, 'GET', 'machine?no=10&since=1&lease=')).json.machine.user, null);
    // 着席の記録：座ってから空くまで。台を移る・本人が空ける・管理画面が DB を直接書き換えて空ける、のどれでも閉じる
    const sits = () => sql(db, 'SELECT no, user_id, end_at IS NULL, levers FROM sits ORDER BY id').filter(r => r[0] === 10 || r[0] === 20);
    assert.deepEqual(sits().map(r => r.slice(0, 3)), [[10, 1, 0], [20, 1, 1], [10, 2, 0]], 'sitting again on the same machine is the same play'); assert.equal(sits()[0][3], played, 'every lever is counted');
    // 解放処理：40分ちょうどまでは残り、超えると空く。遊ぶと数え直す
    const age = s => sql(db, 'UPDATE machines SET played_at = CAST(strftime(\'%s\',\'now\') AS INTEGER) - ? WHERE no = 20', s), user = async () => (await api(1, 'GET', 'machine?no=20&since=1&lease=')).json.machine.user;
    age(2390); assert.equal(release(env), 0); assert.equal(await user(), 'アキ', 'kept until 40 minutes');
    age(2390); assert.equal((await play(s2)).status, 200); assert(sql(db, 'SELECT strftime(\'%s\',\'now\') - played_at FROM machines WHERE no = 20')[0][0] < 60, 'playing resets the clock');
    age(2405); assert.equal(release(env), 1); assert.equal(await user(), null, 'released after 40 minutes');
    assert.equal((await play(s2)).status, 409);
    const began = Date.now(), c = (await api(3, 'POST', 'start', { v: 2, no: 30 })).json, s4 = seat(3, 30, c);
    for (let i = 0; i < 12; i++) assert.equal((await play(s4)).status, 200);
    sql(db, 'UPDATE sits SET start_at = start_at - 100 WHERE no = 30'); sql(db, 'UPDATE machines SET user_id = NULL, user_name = NULL, lease = NULL, played_at = NULL WHERE no = 30');
    const d = (await api(3, 'POST', 'start', { v: 2, no: 30 })).json; sql(db, 'UPDATE sits SET start_at = start_at - 50 WHERE no = 30 AND end_at IS NULL');
    const [t] = sql(db, 'SELECT name, sits, levers, play_seconds, stay_seconds, seated FROM play_times WHERE user_id = 3'); assert.deepEqual([...t.slice(0, 4), t[5]], ['<b>', 2, 12, 48, 1]); const took = Math.ceil((Date.now() - began) / 1000) + 1; assert(t[4] >= 150 && t[4] <= 150 + took, `stay ${t[4]}, took ${took}`); // 実際にかかった秒数までは延びる
    // プレイ回数（台を占有した回数）：昨日の分は、総回数にだけ入る。ユーザーID で1人分を引ける
    const count = () => sql(db, 'SELECT sits, sits_today FROM play_times WHERE user_id = 3'); assert.deepEqual(count(), [[2, 2]]);
    assert.equal((await play(seat(3, 30, d))).status, 200); assert.deepEqual(count(), [[2, 2]], 'a lever is not a play');
    sql(db, 'UPDATE sits SET start_at = start_at - 86400, end_at = end_at - 86400 WHERE no = 30 AND end_at IS NOT NULL'); assert.deepEqual(count(), [[2, 1]]);
    // 当日は、日本時間の3時から数える。グラフと当選履歴の日付も同じ
    const today = Math.floor((Date.now() / 1000 + 6 * 3600) / 86400), from = today * 86400 - 6 * 3600, was30 = sql(db, 'SELECT id, start_at FROM sits WHERE no = 30');
    for (const [at, n] of [[from, 2], [from - 1, 0]]) { sql(db, 'UPDATE sits SET start_at = ? WHERE no = 30', at); assert.deepEqual(count(), [[2, n]], 'the day starts at 3:00'); }
    for (const [i, at] of was30) sql(db, 'UPDATE sits SET start_at = ? WHERE id = ?', at, i);
    assert.equal((await api(3, 'GET', 'machine?no=30&since=0&lease=')).json.machine.stat.days.at(-1).d, today, 'day of the graph');
    assert.match(JSON.stringify(sql(db, 'EXPLAIN QUERY PLAN SELECT * FROM play_times WHERE user_id = 3')), /SEARCH sits USING INDEX sits_user/);
    await api(3, 'POST', 'release', { no: 30, lease: d.lease });
    // 350bb45 の版で作ったデータベース：記録を残したまま、集計だけを作り直す
    const kept = sql(db, 'SELECT * FROM sits'); sql(db, 'DROP INDEX sits_user'); sql(db, 'DROP VIEW play_times'); sql(db, 'CREATE VIEW play_times AS SELECT user_id FROM sits'); sql(db, 'PRAGMA user_version = 2');
    await api(3, 'GET', 'hall'); assert.deepEqual(count(), [[2, 1]]); assert.deepEqual(sql(db, 'SELECT * FROM sits'), kept);
    // 営業時間を変える前（5 まで）のデータベース：0時に済ませた全体リセットを、3時に済ませたことにする。先の時刻にはしない
    for (const [ago, left] of [[20000, 9200], [100, 0]]) {
      sql(db, "UPDATE meta SET value = CAST(strftime('%s','now') AS INTEGER) - ?", ago); sql(db, 'PRAGMA user_version = 5'); await api(3, 'GET', 'hall');
      const [[now, at, v]] = sql(db, "SELECT CAST(strftime('%s','now') AS INTEGER), value, (SELECT user_version FROM pragma_user_version) FROM meta WHERE key = 'reset_at'"); assert(v === 8 && now - at >= left && now - at < left + 60, `reset_at ${now - at}`);
    }
    // ストックのモニターが無い版（6）のデータベース：効いているモニターを残したまま、列だけを加える
    sql(db, 'DROP TABLE monitors'); sql(db, 'CREATE TABLE monitors(user_id INTEGER PRIMARY KEY, flag INTEGER NOT NULL DEFAULT 0, flag_total INTEGER NOT NULL DEFAULT 0, mode INTEGER NOT NULL DEFAULT 0, mode_total INTEGER NOT NULL DEFAULT 0)');
    sql(db, 'INSERT INTO monitors VALUES(9, 4000000000, 1800, 5, 3600)'); sql(db, 'PRAGMA user_version = 6'); const at6 = sql(db, "SELECT value FROM meta WHERE key = 'reset_at'");
    await Promise.all([1, 2, 3].map(u => api(u, 'GET', 'hall'))); assert.deepEqual(sql(db, 'SELECT user_id, flag, flag_total, mode, mode_total, stock, stock_total FROM monitors'), [[9, 4000000000, 1800, 5, 3600, 0, 0]]);
    assert.deepEqual(sql(db, "SELECT value, (SELECT user_version FROM pragma_user_version) FROM meta WHERE key = 'reset_at'"), [[at6[0][0], 8]], 'no reset'); sql(db, 'DELETE FROM monitors');
    // 解放処理が止まっていても、40分を過ぎた台には座れる
    await api(1, 'POST', 'start', { v: 2, no: 20 }); age(2405); assert.equal((await api(2, 'POST', 'start', { v: 2, no: 20 })).status, 200);
    // 同時に押しても、座れるのは1人だけ
    const race = await Promise.all([1, 2, 3, 1, 2, 3].map(u => api(u, 'POST', 'start', { v: 2, no: 55 })));
    assert(race.some(r => r.status === 200) && race.every(r => [200, 409].includes(r.status)) && new Set(race.map((r, i) => r.status === 200 && i % 3).filter(x => x !== false)).size === 1, 'race: ' + race.map(r => r.status));
    assert.deepEqual(sql(db, 'SELECT setting FROM machines ORDER BY no').map(r => r[0]), sets, 'settings never change');
    // 利用者1人分の記録の削除：件数を見るだけでは何も変わらず、--yes で、その人の分だけを消す
    const tables = ['players', 'wins', 'sits', 'item_uses', 'monitors', 'set_items', 'medals'], secret = 'ケシテネ4';
    const s5 = seat(4, 60, (await api(4, 'POST', 'start', { v: 2, no: 60, name: secret })).json);
    await aim(s5, 'big'); await land(s5, 'big');
    for (const item of ['set1', 'flag30']) { const r = await api(4, 'POST', 'item', { no: 60, lease: s5.lease, n: s5.n, item, key: 'delete' + item, landed: null }); assert.equal(r.status, 200, item + JSON.stringify(r.json)); }
    for (const [id, lease] of [[4, 'a'], [4, 'b'], [5, 'c']]) sql(db, 'INSERT INTO medals VALUES(?, ?, 60, 10, 20, 0)', lease, id);
    const del = (...args) => spawnSync('php', ['php/user_delete.php', ...args], { cwd: root, env, encoding: 'utf8' });
    const owned = id => tables.map(t => sql(db, `SELECT COUNT(*) FROM ${t} WHERE user_id = ?`, id)[0][0]), others = () => JSON.stringify([...tables.map(t => sql(db, `SELECT * FROM ${t} WHERE user_id <> 4`)), sql(db, 'SELECT * FROM machines WHERE no <> 60')]);
    const totals = () => sql(db, 'SELECT setting, mode, games, big, reg, graph, log FROM machines WHERE no = 60'), full = () => JSON.stringify([...tables, 'machines'].map(t => sql(db, `SELECT * FROM ${t}`)));
    assert.deepEqual(owned(4), [1, 1, 1, 2, 1, 1, 2]); const all = full(), rest = others(), total = totals();
    let r = del(db, '4'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /^machines: 1\nplayers: 1\nwins: 1\nsits: 1\nitem_uses: 2\nmonitors: 1\nset_items: 1\nmedals: 2\nまだ消していません/); assert.equal(full(), all, 'counting changes nothing');
    for (const args of [[], [db], [db, 'x'], [db, '0'], [db, '4', '--no'], [db, '4', '--yes', '5']]) assert.equal(del(...args).status, 2, 'usage: ' + args); assert.equal(full(), all, 'wrong arguments change nothing');
    r = del(db, '4', '--yes'); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /machines: 1\n.*利用者 4 の記録を消しました/s);
    assert.deepEqual(owned(4), [0, 0, 0, 0, 0, 0, 0]); assert.equal(others(), rest, 'other users stay'); assert.deepEqual(totals(), total, 'the machine keeps its totals');
    assert.deepEqual(sql(db, "SELECT user_id, user_name, lease, played_at, json_extract(state, '$.n'), json_extract(state, '$.last') FROM machines WHERE no = 60"), [[null, null, null, null, null, null]], 'the seat is freed');
    for (const f of [db, db + '-wal']) assert(!fs.existsSync(f) || !fs.readFileSync(f).includes(secret), 'the name is not left in ' + path.basename(f));
    assert.equal((await play(s5)).status, 409, 'cannot go on'); assert.deepEqual(owned(4), [0, 0, 0, 0, 0, 0, 0]);
    r = del(db, '4', '--yes'); assert.equal(r.status, 0); assert.match(r.stdout, /machines: 0\nplayers: 0\n/); assert.equal(others(), rest, 'deleting again changes nothing');
    const n60 = await api(2, 'POST', 'start', { v: 2, no: 60 }); assert(n60.status === 200 && n60.json.machine.after.bonus.type === 'big', 'the next player continues the machine'); await api(2, 'POST', 'release', { no: 60, lease: n60.json.lease });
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
    assert(clean(), 'the cron job resets every machine'); const drawn = rows('machines').map(m => m[1]); assert.notDeepEqual(drawn, sets, 'settings are drawn again'); assert.deepEqual(spread(drawn), SPREAD); assert.notDeepEqual(drawn, [...drawn].sort());
    assert.deepEqual([rows('players'), rows('wins')], keep, 'totals and wins of the players stay');
    const after = rows('machines'); release(env); assert.deepEqual(rows('machines'), after, 'only once a day');
    // その間は座れず、保存もできない。様子は見られる
    assert.equal((await api('GET', 'hall')).json.maintenance, true); assert.equal((await api('GET', 'machine?no=1&since=0&lease=')).json.maintenance, true);
    assert.equal((await api('GET', 'hall')).json.closeIn, 0); assert.equal((await api('GET', 'machine?no=1&since=0&lease=')).json.closeIn, 0);
    const no = await api('POST', 'start', { v: 2, no: 1 }); assert(no.status === 503 && no.json.error === 'maintenance'); assert.equal((await api('POST', 'save', { no: 1 })).status, 503);
  });
  // Cron が止まっていた日は、時間が過ぎた後の最初の要求でリセットし、すぐ座れる
  sql(db, "UPDATE machines SET games = 5, mode = 'H'"); lastReset(90000);
  const past = hour >= 1 ? `${hour - 1}-${hour}` : '23-24'; // 1時間前に終わった時間帯（0時台は、前の日の23時）
  await open(past, async api => { const r = await api('POST', 'start', { v: 2, no: 7 }); assert(r.status === 200 && sql(db, 'SELECT mode FROM machines WHERE no = 7')[0][0] === 'A' && r.json.machine.stat.games === 0, 'catch-up reset'); });
  // 閉店までの残り秒数：次の正時に閉店する設定と、1時間前に閉店が終わった設定（次は翌日）
  const next = (Math.floor(Date.now() / 3600000 + 9) + 1) % 24, left = () => 3600 - Math.floor(Date.now() / 1000) % 3600;
  const closeIn = (window, extra) => open(window, async api => {
    for (const [method, p, body] of [['GET', 'hall'], ['GET', 'machine?no=1&since=0&lease='], ['POST', 'start', { v: 2, no: 8 }]]) {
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
  assert.equal(execFileSync('php', ['-r', 'require "php/SlotServer.php"; echo SlotServer::MAINTENANCE;'], { cwd: root }).toString(), '3-6', 'open from 6:00 to 3:00');
  const wrong = path.join(dir, 'nothing.db'), r = spawnSync('php', ['php/cron.php', wrong], { cwd: root });
  assert(r.status === 1 && !fs.existsSync(wrong), 'a wrong path is an error and creates nothing');
  const wrongDelete = spawnSync('php', ['php/user_delete.php', wrong, '1', '--yes'], { cwd: root }); assert(wrongDelete.status === 1 && !fs.existsSync(wrong), 'user_delete creates nothing');
  // 前からのデータベース：記録を残したまま列を加える。加えるのは1回だけ
  const oldDb = path.join(dir, 'old.db'); // 座っている人がいる
  execFileSync('python', ['-c', 'import sqlite3,sys\nc=sqlite3.connect(sys.argv[1])\nc.execute("CREATE TABLE wins(id INTEGER PRIMARY KEY AUTOINCREMENT, no INTEGER NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, games INTEGER NOT NULL, created_at INTEGER NOT NULL)")\nc.execute("INSERT INTO wins VALUES(7, 3, 1, \'x\', \'big\', 55, 1)")\nc.execute("CREATE TABLE machines(no INTEGER PRIMARY KEY, setting INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT \'A\', state TEXT NOT NULL DEFAULT \'{}\', games INTEGER NOT NULL DEFAULT 0, big INTEGER NOT NULL DEFAULT 0, reg INTEGER NOT NULL DEFAULT 0, graph TEXT NOT NULL DEFAULT \'{}\', log TEXT NOT NULL DEFAULT \'[]\', user_id INTEGER, user_name TEXT, lease TEXT, played_at INTEGER)")\nc.execute("INSERT INTO machines(no, setting, user_id, user_name, lease, played_at) VALUES(3, 1, 1, \'x\', \'l\', 4000000000)")\nc.commit()', oldDb]);
  await Promise.all([1, 2, 3, 4].map(() => new Promise((ok, ng) => spawn('php', ['php/cron.php', oldDb], { cwd: root, stdio: 'ignore' }).on('exit', c => c === 0 ? ok() : ng(Error('cron ' + c))))));
  assert.deepEqual(sql(oldDb, 'SELECT * FROM wins'), [[7, 3, 1, 'x', 'big', 55, 1, null, null, null, null, null]]);
  assert.deepEqual(sql(oldDb, 'SELECT no, user_id, name, start_at, end_at, levers FROM sits'), [[3, 1, 'x', 4000000000, null, 0]]);
  // 新しいデータベースの書き込みの方式（WAL）を切り替える時に、ほかの書き込みと重なっても、終わるまで待つ
  const newDb = path.join(dir, 'new.db');
  const writer = spawn('python', ['-c', 'import sqlite3,sys,time\nc=sqlite3.connect(sys.argv[1],isolation_level=None)\nc.execute("CREATE TABLE other(x)")\nc.execute("BEGIN IMMEDIATE")\nprint("ready",flush=True)\ntime.sleep(1.5)\nc.execute("COMMIT")', newDb], { stdio: ['ignore', 'pipe', 'inherit'] });
  const written = new Promise(r => writer.on('exit', r)); await new Promise((ok, ng) => { writer.stdout.once('data', ok); writer.once('exit', c => ng(Error('writer ' + c))); });
  const opened = spawnSync('php', ['php/cron.php', newDb], { cwd: root }); assert.equal(opened.status, 0, 'waits for the other writer: ' + opened.stderr); assert.equal(await written, 0);
  assert.deepEqual([sql(newDb, 'PRAGMA journal_mode'), sql(newDb, 'SELECT COUNT(*) FROM machines')], [[['wal']], [[100]]]);
  await delay(300); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log('PASS all');
})().catch(e => { console.error(e); process.exit(1); });
