// spin・rules と、新しい版（v=2）の start・machine・release のテスト。使い捨てのデータベースで起動して確かめる。抽選の中身は test_slot_engine.cjs で確かめる。
// 実行: node tests/test_slot_spin.cjs（php と、データベースの確認に使う python が必要）
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-spin-')), db = path.join(dir, 'slot.db');
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const delay = ms => new Promise(r => setTimeout(r, ms));
const sql = (q, ...args) => JSON.parse(execFileSync('python', ['-c', 'import sqlite3,sys,json\nc=sqlite3.connect(sys.argv[1],timeout=10)\nr=c.execute(sys.argv[2],json.loads(sys.argv[3])).fetchall()\nc.commit()\nprint(json.dumps(r))', db, q, JSON.stringify(args)]).toString());
const inside = no => { const [mode, state] = sql('SELECT mode, state FROM machines WHERE no = ?', no)[0]; return { mode, ...JSON.parse(state) }; };
const put = (no, o) => { const { mode, ...state } = { ...inside(no), ...o }; sql('UPDATE machines SET mode = ?, state = ? WHERE no = ?', mode, JSON.stringify(state), no); };
const logs = () => sql('SELECT type, setting, pay, ended_at IS NOT NULL, cause, mode FROM wins ORDER BY id'), settingOf = no => sql('SELECT setting FROM machines WHERE no = ?', no)[0][0];
const wins = () => sql('SELECT no, user_id, name, type, games FROM wins ORDER BY id');
// 返事のどこにも、台の中身の項目が無いこと
const SECRET = ['set', 'setting', 'mode', 'state', 'stock', 'stockLoop', 'loop', 'quiet', 'since', 'stay', 'through', 'debug', 'prev', 'next', 'lit', 'win', 'cause'];
const secret = v => v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [...(SECRET.includes(k) ? [k] : []), ...secret(x)]) : [];
const hidden = (r, what) => { assert.equal(r.status, 200, what + ': ' + JSON.stringify(r.json)); assert.deepEqual(secret(r.json), [], what + ' hides the inside'); return r.json; };

async function open(extra, fn) {
  const port = await freePort(), child = spawn('php', ['-S', `127.0.0.1:${port}`, 'tests/router.php'], { cwd: root, env: { ...process.env, SLOT_DB: db, SLOT_MAINTENANCE: '0-0', SLOT_PACE: '0', ...extra }, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = ''; child.stderr.on('data', d => { log += d; });
  const api = async (user, method, p, body) => { const r = await fetch(`http://127.0.0.1:${port}/${p}`, { method, headers: { 'X-Test-User': String(user) }, body: body && JSON.stringify(body) }), text = await r.text(); try { return { status: r.status, json: JSON.parse(text), text }; } catch { throw Error(p + ': ' + text.slice(0, 500)); } };
  try { for (let i = 0; ; i++) { try { await fetch(`http://127.0.0.1:${port}/none`); break; } catch (e) { if (i > 80) throw e; await delay(100); } } await fn(api); }
  catch (e) { console.error(log.split('\n').filter(l => /PHP|Error/.test(l)).join('\n')); throw e; } finally { child.kill(); }
}
const error = (r, status, name, what) => assert.deepEqual([r.status, r.json.error], [status, name], what);

(async () => {
  await open({}, async api => {
    const sit = async (user, no, o) => (await api(user, 'POST', 'start', { no, v: 2, ...o })).json;
    const look = (user, no, lease) => api(user, 'GET', `machine?no=${no}&since=0&lease=${lease}&v=2`);
    // 確率表
    assert.deepEqual((await api(1, 'GET', 'rules')).json, JSON.parse(fs.readFileSync(path.join(__dirname, 'slot_rules.json'), 'utf8')));
    // 座る：中身を返さず、続きの様子を返す。古い累計は、サーバーに無い人の分だけ引き継ぐ
    const total = { games: 500, big: 3, reg: 2, diff: -40, days: [] };
    error(await api(1, 'POST', 'start', { no: 10, v: 2, player: { games: -1 } }), 422, 'invalid', 'bad old total');
    const r0 = await api(1, 'POST', 'start', { no: 10, v: 2, player: total }), a = hidden(r0, 'start');
    assert(a.n === 0 && a.machine.n === 0 && a.machine.mine && a.closeIn === null); assert.equal(a.player.games, 500);
    assert.deepEqual(a.machine.after, { lamp: false, jiji: false, heaven: false, bonus: null, free: 0, end: null, stat: { games: 0, big: 0, reg: 0, diff: 0, days: [], log: [] } });
    a.lease = (await sit(1, 10, { player: { ...total, games: 9 } })).lease; assert.equal((await look(1, 10, a.lease)).json.player.games, 500, 'the server total wins');
    const spin = (o, user = 1) => api(user, 'POST', 'spin', { no: 10, lease: a.lease, bet: 3, ...o });
    // 1ゲーム：同じ番号の送り直しは、同じ返事で、何も変わらない
    const all = () => JSON.stringify(sql('SELECT * FROM machines WHERE no = 10').concat(sql('SELECT user_id, stat FROM players'), wins()).map(r => r.filter((_, i) => i !== 12)));
    const g1 = await spin({ n: 1 }), one = hidden(g1, 'spin');
    assert.deepEqual(Object.keys(one), ['n', 'role', 'pay', 'flag', 'aim', 'cue', 'rev', 'fake', 'nav', 'tell', 'after', 'player']); assert.equal(one.n, 1); assert.equal(one.after.stat.games, 1); assert.equal(one.player.games, 501);
    const kept = all(); assert.equal((await spin({ n: 1, landed: 'x' })).text, g1.text, 'same reply'); assert.equal(all(), kept, 'nothing is drawn again');
    assert.equal(hidden(await look(1, 10, a.lease), 'machine').machine.n, 1);
    const levers = () => sql('SELECT levers FROM sits WHERE no = 10 AND end_at IS NULL')[0][0]; assert.equal(levers(), 1, 'resending is not a lever');
    // 断り方。断った時は、何も変わらない
    for (const n of [0, 3, -1]) error(await spin({ n }), 409, 'order', 'n ' + n);
    for (const n of ['2', null, 2.5]) error(await spin({ n }), 422, 'invalid', 'n ' + n);
    error(await spin({ n: 2, lease: 'f'.repeat(32) }), 409, 'lost'); error(await spin({ n: 2 }, 2), 409, 'lost');
    for (const landed of ['big', 'reg', 'stock', 'x', 5]) error(await spin({ n: 2, landed }), 422, 'invalid', 'landed ' + landed);
    put(10, { free: 0, prev: null }); const before = all(); for (const bet of [0, 4, '3', null, undefined]) error(await spin({ n: 2, bet }), 422, 'invalid', 'bet ' + bet);
    assert.equal(all(), before, 'refused requests change nothing');
    // 同時に届いた同じ番号は、1回だけ抽選する
    const twin = await Promise.all([1, 2, 3, 4].map(() => spin({ n: 2 }))); assert(twin.every(r => r.status === 200 && r.text === twin[0].text)); assert.equal(inside(10).n, 2); assert.equal(levers(), 2);
    // 取りこぼし：払い出しを、止まった役の枚数に直す。リプレイの次は、賭ける枚数を台が決める
    let n = 2, r = twin[0].json; const go = async (landed, bet = 3) => { const x = await spin({ n: n + 1, landed, bet }); if (x.status === 200) { n++; r = hidden(x, 'spin'); } return x; };
    for (let i = 0; r.role !== 'replay'; i++) { assert(i < 200); put(10, { mode: 'A', flag: null, bonus: null, d: 0, stay: 0, since: 0 }); await go(); }
    assert.equal(r.after.free, 3); const diff = r.after.stat.diff; assert.equal((await go(undefined, null)).status, 200, 'no bet after a replay'); assert.equal(r.after.stat.diff, diff + r.pay, 'a replay is free');
    // 目押し：揃った場合の様子（hit）を一緒に返し、次のレバーで確定して、全員に知らせる
    const aim = async type => { for (let i = 0; ; i++) { assert(i < 200); put(10, { mode: 'C', flag: type, bonus: null, quiet: false, free: 0, d: 0, lit: { by: 'strong', mode: 'B' } }); await go(); if (r.aim === type) return; } };
    await aim('big'); assert(r.after.lamp && r.after.bonus === null && r.flag === 'big'); assert.deepEqual(r.hit.after.bonus, { type: 'big', left: 50, pay: 0 }); assert.equal(r.hit.after.stat.log[0].t, 'big');
    const hit = r.hit; error(await spin({ n: n + 1, landed: 'reg' }), 422, 'invalid', 'another bonus'); assert.deepEqual(wins(), []);
    assert.equal((await go('big', undefined)).status, 200, 'no bet in a bonus'); assert.equal(r.after.bonus.left, 49); assert.equal(r.after.stat.big, hit.after.stat.big); assert.equal(r.player.big, 4);
    assert.deepEqual(wins(), [[10, 1, 'アキ', 'big', hit.after.stat.log[0].g]]); assert.equal(r.after.stat.games, hit.after.stat.games, 'bonus games are not counted');
    assert.deepEqual(logs(), [['big', settingOf(10), null, 0, 'strong', 'B']], 'the log of the win');
    // ボーナスを最後まで。古い版が残りゲーム数 0 を保存した台でも終わる
    let pay = r.after.bonus.pay; while (r.after.bonus) { await go(); pay += r.pay; } assert.deepEqual(r.after.end, { type: 'big', left: 0, pay }); assert.equal(r.after.stat.games, 0);
    assert.deepEqual(logs(), [['big', settingOf(10), pay, 1, 'strong', 'B']], 'the log of the end');
    // 最後のゲームで取りこぼしたら、次のレバーで獲得枚数を直す
    const fixPay = async () => { for (let i = 0; ; i++) { assert(i < 200); put(10, { mode: 'D', flag: null, stock: 0, bonus: { type: 'big', left: 1, pay: 100 } }); await go(); if (r.pay > 0 && r.after.end) return; } };
    await fixPay(); assert.equal(logs()[0][2], 100 + r.pay); await go('miss'); assert.equal(logs()[0][2], 100, 'the last game is corrected'); assert.equal(wins().length, 1);
    put(10, { mode: 'D', flag: null, bonus: { type: 'big', left: 0, pay: 5 }, stock: 0 }); await go(); assert(r.after.bonus === null && r.after.end.type === 'big');
    // 未告知の間は、様子から当選が分からない
    for (let i = 0, quiet = 0; quiet < 3; i++) { assert(i < 300); put(10, { mode: 'C', flag: 'reg', bonus: null, quiet: true, free: 0 }); await go(); assert.equal(r.after.lamp, r.tell !== null); if (r.tell === null) { quiet++; assert(!hidden(await look(1, 10, a.lease), 'machine').machine.after.lamp); } }
    // 席を立つ：最後のゲームを確定してから空ける。ゲームの途中は次の人に引き継がず、当選とボーナスは引き継ぐ
    sql('DELETE FROM wins'); await aim('reg'); assert.equal((await api(1, 'POST', 'release', { no: 10, lease: a.lease, n, landed: 'reg' })).status, 200);
    assert.equal(wins()[0][3], 'reg'); let m = inside(10); assert(m.mode === 'E' && m.bonus.left === 20 && !m.free && !['n', 'last', 'prev', 'next'].some(k => k in m)); assert.equal((await api(1, 'POST', 'release', { no: 10, lease: a.lease, n, landed: 'reg' })).status, 200); assert.equal(wins().length, 1);
    const b = await sit(2, 10); assert(b.machine.after.bonus.left === 20 && b.player === null && b.n === 0);
    // ボーナスの途中で人が替わっても、同じ記録に続きを書く
    put(10, { bonus: { type: 'reg', left: 1, pay: 70 } }); a.lease = b.lease; const last = (await spin({ n: 1 }, 2)).json; assert.deepEqual(logs().map(x => [x[0], x[2], x[3], x[4]]), [['reg', 70 + last.pay, 1, 'strong']]);
    // 番号や役が合わなくても空ける
    await api(2, 'POST', 'release', { no: 10, lease: b.lease, n: 1, landed: 'big' }); assert.equal((await look(1, 10, '')).json.machine.user, null); assert.equal(wins().length, 1);
    // 座り直しと、40分で空いた台：未告知の当選は、最初から光って見える
    a.lease = (await sit(1, 10)).lease; put(10, { mode: 'C', flag: 'big', bonus: null, quiet: true, free: 3, heaven: true }); sql('UPDATE machines SET played_at = 1 WHERE no = 10');
    const c = await sit(2, 10); assert(c.machine.after.lamp && c.machine.after.free === 0 && !c.machine.after.heaven); error(await spin({ n: 1 }), 409, 'lost');
    // 遊ぶと、40分を数え直す
    sql('UPDATE machines SET played_at = 1 WHERE no = 10'); a.lease = c.lease; await spin({ n: 1 }, 2); assert(sql('SELECT played_at FROM machines WHERE no = 10')[0][0] > 1);
    // 古い版との両立：v=2 の台は save を、v 無しの台は spin を断る。古い版には、今までの項目だけを返す
    const st = { mode: 'B', loop: null, flag: null, stock: 1, stockLoop: 60, bonus: null, d: 0, hit: 0, through: 2, jiji: false, since: 40, stay: 3 }, stat = { games: 12, big: 1, reg: 0, diff: -30, days: [], log: [] };
    const save = (lease, no) => api(2, 'POST', 'save', { no, lease, state: st, stat, player: stat, win: null });
    error(await save(c.lease, 10), 422, 'invalid', 'save on a v2 seat');
    const old = (await api(2, 'POST', 'start', { no: 10 })).json; assert.deepEqual(Object.keys(old), ['lease', 'closeIn', 'machine', 'player']); assert.deepEqual(Object.keys(old.machine.state).sort(), Object.keys(st).sort()); assert(old.machine.set >= 1);
    error(await api(2, 'POST', 'spin', { no: 10, lease: old.lease, n: 1, bet: 3 }), 422, 'invalid', 'spin on an old seat'); assert.equal((await look(2, 10, old.lease)).json.machine.n, null, 'the new game sees that it must sit again');
    assert.equal((await save(old.lease, 10)).status, 200); const back = await sit(2, 10); assert.equal(back.machine.after.stat.games, 12); m = inside(10); assert(m.mode === 'B' && m.stock === 1 && m.stockLoop === 60 && m.since === 40, 'the machine goes on');
    // デバッグモードでなければ、DEBUGメニューは効かない
    a.lease = back.lease; const x = hidden(await spin({ n: 1, boost: ['mcherry'] }, 2), 'boost'); assert(!('debug' in x));
    // 当選のきっかけ：天井と、貯まった分
    const cause = async (o, by, mode) => { put(10, { flag: null, bonus: null, quiet: false, free: 0, d: 0, hit: 0, loop: null, lit: null, ...o }); const no = inside(10).n + 1, r = await spin({ n: no }, 2); assert.equal(r.status, 200); const m = inside(10); assert(m.flag); return m.lit; };
    assert.equal((await cause({ mode: 'H', stay: 98 })).mode, 'H'); assert.deepEqual(await cause({ mode: 'D', stock: 1, bonus: { type: 'big', left: 1, pay: 5 } }), { by: 'stock', mode: 'D' });
  });
  // 4秒ルール：1ゲームの余裕を持たせ、平均で4秒に1回まで。送り直しは数えない
  await open({ SLOT_PACE: '4' }, async api => {
    const { lease } = (await api(1, 'POST', 'start', { no: 20, v: 2 })).json, spin = n => api(1, 'POST', 'spin', { no: 20, lease, n, bet: 3 });
    assert.equal((await spin(1)).status, 200); assert.equal((await spin(2)).status, 200, 'one game ahead'); assert.equal((await spin(2)).status, 200, 'resending');
    const r = await spin(3); error(r, 429, 'fast'); assert(r.json.wait > 2000 && r.json.wait <= 4000, 'wait ' + r.json.wait); assert.equal(inside(20).n, 2);
    await delay(r.json.wait); assert.equal((await spin(3)).status, 200); error(await spin(4), 429, 'fast');
  });
  // デバッグモード：台の中身を返し、DEBUGメニューが効く
  await open({ SLOT_DEBUG: '1' }, async api => {
    const s = (await api(1, 'POST', 'start', { no: 30, v: 2 })).json; assert(s.machine.debug.set >= 1 && s.machine.debug.mode === 'A');
    let up = 0; for (let n = 1; n <= 300; n++) { put30(n); const r = (await api(1, 'POST', 'spin', { no: 30, lease: s.lease, n, bet: 3, boost: ['mcherry', 'x', 1] })).json; assert(r.debug.value >= r.debug.from && r.debug.value <= r.debug.to); up += r.role === 'mcherry'; }
    assert(up >= 3, 'mcherry ' + up); // 1/20 で300ゲーム（平均15回）
    function put30(n) { if (n % 50 === 0) put(30, { mode: 'A', flag: null, bonus: null, loop: null, stock: 0 }); }
  });
  const hour = Math.floor((Date.now() / 3600000 + 9) % 24);
  await open({ SLOT_MAINTENANCE: `${hour}-${hour + 1}` }, async api => { error(await api(1, 'POST', 'spin', { no: 1, lease: 'x', n: 1, bet: 3 }), 503, 'maintenance'); assert.equal((await api(1, 'GET', 'rules')).status, 200); });
  await delay(300); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log('PASS spin');
})().catch(e => { console.error(e); process.exit(1); });
