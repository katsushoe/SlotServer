// spin・item・rules と、start・machine・release のテスト。使い捨てのデータベースで起動して確かめる。抽選の中身は test_slot_engine.cjs で確かめる。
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
const ITEMS = ['bonus', 'mcherry', 'set1', 'set3', 'high4', 'high5', 'high6', 'look', 'flag30', 'flag60', 'mode30', 'mode60', 'stock30', 'stock60'];
const wins = () => sql('SELECT no, user_id, name, type, games FROM wins ORDER BY id');
// 返事のどこにも、台の中身の項目が無いこと
const SECRET = ['set', 'setting', 'mode', 'state', 'stock', 'stockLoop', 'loop', 'quiet', 'since', 'stay', 'through', 'debug', 'prev', 'next', 'lit', 'win', 'cause', 'full'];
const secret = v => v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [...(SECRET.includes(k) ? [k] : []), ...secret(x)]) : [];
const hidden = (r, what) => { assert.equal(r.status, 200, what + ': ' + JSON.stringify(r.json)); assert.deepEqual(secret(r.json), [], what + ' hides the inside'); return r.json; };

async function open(extra, fn) {
  const port = await freePort(), child = spawn('php', ['-S', `127.0.0.1:${port}`, 'tests/router.php'], { cwd: root, env: { ...process.env, SLOT_DB: db, SLOT_MAINTENANCE: '0-0', SLOT_PACE: '0', ...extra }, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = ''; child.stderr.on('data', d => { log += d; });
  const api = async (user, method, p, body) => { const r = await fetch(`http://127.0.0.1:${port}/${p}`, { method, headers: { 'X-Test-User': String(user) }, body: body && JSON.stringify(body) }), text = await r.text(); try { return { status: r.status, json: JSON.parse(text), text }; } catch { throw Error(p + ': ' + text.slice(0, 500)); } };
  try { for (let i = 0; ; i++) { try { await fetch(`http://127.0.0.1:${port}/none`); break; } catch (e) { if (i > 80) throw e; await delay(100); } } await fn(api); }
  catch (e) { console.error(log.split('\n').filter(l => /PHP|Error/.test(l)).join('\n')); throw e; } finally { child.kill(); }
}
const error = (r, status, name, what) => assert.deepEqual([r.status, r.json.error], [status, name], what ?? name);

(async () => {
  await open({}, async api => {
    const sit = async (user, no, o) => (await api(user, 'POST', 'start', { no, v: 2, ...o })).json;
    const look = (user, no, lease) => api(user, 'GET', `machine?no=${no}&since=0&lease=${lease}&v=2`);
    // 確率表
    const { items, ...rules } = (await api(1, 'GET', 'rules?v=3')).json; assert.deepEqual(items, ITEMS); assert.deepEqual(rules, JSON.parse(fs.readFileSync(path.join(__dirname, 'slot_rules.json'), 'utf8')));
    // v=3 が無ければ、ボーナス中に賭けない台の値。項目の順番と、ほかの値は同じ
    for (const q of ['', '?v=2']) { const old = (await api(1, 'GET', 'rules' + q)).json; assert.deepEqual([old.bonusPay, old.bonusTarget, old.payback[1]], [{ bell: 8, sbell: 12, melon: 12, smelon: 12 }, { reg: 80, big: 180 }, 125.3]); assert.deepEqual(old, { ...rules, items, bonusPay: old.bonusPay, bonusTarget: old.bonusTarget, payback: old.payback }); assert.deepEqual(Object.keys(old), [...Object.keys(rules), 'items']); }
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
    // デバッグモードでなければ、DEBUGメニューは効かない
    const x = hidden(await spin({ n: 2, boost: ['mcherry'] }, 2), 'boost'); assert(!('debug' in x));
    // 当選のきっかけ：天井と、貯まった分
    const cause = async (o, by, mode) => { put(10, { flag: null, bonus: null, quiet: false, free: 0, d: 0, hit: 0, loop: null, lit: null, ...o }); const no = inside(10).n + 1, r = await spin({ n: no }, 2); assert.equal(r.status, 200); const m = inside(10); assert(m.flag); return m.lit; };
    assert.equal((await cause({ mode: 'H', stay: 98 })).mode, 'H'); assert.deepEqual(await cause({ mode: 'D', stock: 1, bonus: { type: 'big', left: 1, pay: 5 } }), { by: 'stock', mode: 'D' });
  });
  // 券（item）
  const uses = () => sql('SELECT user_id, key, item FROM item_uses').length, monitors = () => sql('SELECT * FROM monitors ORDER BY user_id').concat(sql('SELECT * FROM set_items'));
  let serial = 0; const newKey = () => 'key' + String(++serial).padStart(8, '0');
  await open({}, async api => {
    const no = 40, normal = { mode: 'A', loop: null, flag: null, bonus: null, stock: 0, stockLoop: 0, quiet: false, free: 0, d: 0, hit: 0, since: 5, stay: 5, jiji: false, prev: null };
    const all = () => JSON.stringify([sql('SELECT * FROM machines WHERE no = ?', no), sql('SELECT * FROM players'), sql('SELECT * FROM wins'), sql('SELECT * FROM item_uses'), monitors()]);
    let s = (await api(1, 'POST', 'start', { no, v: 2 })).json, n = 0; const setTo = v => sql('UPDATE machines SET setting = ? WHERE no = ?', v, no);
    const spin = async o => { const r = await api(1, 'POST', 'spin', { no, lease: s.lease, n: n + 1, bet: 3, ...o }); if (r.status === 200) n++; return r; };
    const use = (item, o, user = 1) => api(user, 'POST', 'item', { no, lease: s.lease, n, item, key: newKey(), ...o });
    const after = r => r.json.machine.after;
    // 断る時は、何も変えない
    await spin(); put(no, { ...normal, prev: inside(no).prev }); const before = all();
    error(await use('bonus', { lease: 'f'.repeat(32) }), 409, 'lost'); error(await use('bonus', {}, 2), 409, 'lost');
    for (const o of [{ n: n + 1 }, { n: n - 1 }]) error(await use('set1', o), 409, 'order');
    for (const o of [{ n: '1' }, { n: null }, { landed: 'big' }, { landed: 5 }, { key: 'short' }, { key: null }, { key: 'A'.repeat(10) }, { key: 'a'.repeat(41) }]) error(await use('set1', o), 422, 'invalid', JSON.stringify(o));
    for (const item of ['auto30', 'x', null, ['bonus']]) error(await use(item), 422, 'invalid', 'item ' + item);
    assert.equal(all(), before, 'refused items change nothing');
    // bonus：告知済みのフラグが立つ。同じ key では、もう働かず、同じ返事
    put(no, normal); const key = newKey(), b1 = await use('bonus', { key }); hidden(b1, 'bonus'); assert.deepEqual(Object.keys(b1.json), ['item', 'machine']); assert(after(b1).lamp && b1.json.machine.n === n);
    let m = inside(no); assert(['big', 'reg'].includes(m.flag) && m.mode === 'C' && m.stock === 0 && m.since === 0); assert.deepEqual(m.lit, { by: 'item', mode: 'A' });
    const kept = all(); assert.equal((await use('bonus', { key })).text, b1.text); assert.equal(all(), kept, 'the same key works once'); error(await use('look', { key }), 422, 'invalid', 'the key of another item');
    const twin = newKey(), t = await Promise.all([1, 2, 3, 4].map(() => use('bonus', { key: twin }))); assert(t.every(r => r.status === 200 && r.text === t[0].text)); assert.equal(inside(no).stock, 1, 'a lit flag: one more in stock, once');
    // 未告知の当選：新しく当たった時と、返事で見分けられない。ストックは増える
    put(no, { ...normal, mode: 'C', flag: 'reg', quiet: true, stock: 2 }); const q = await use('bonus'); hidden(q, 'quiet'); assert.deepEqual({ ...after(q), stat: 0 }, { ...after(b1), stat: 0 }); m = inside(no); assert(m.flag === 'reg' && m.stock === 3 && !m.quiet);
    put(no, { ...normal, mode: 'D', bonus: { type: 'big', left: 9, pay: 3 } }); const d = await use('bonus'); assert(!after(d).lamp && after(d).bonus.left === 9); assert.equal(inside(no).stock, 1, 'in a bonus');
    put(no, { ...normal, mode: 'H', loop: 'H', stockLoop: 80 }); await use('bonus'); m = inside(no); assert(m.loop === 'H' && m.stockLoop === 80, 'heaven stays');
    // mcherry：次の通常のゲームで必ず引く。取りこぼしても1回だけ。2枚なら2ゲーム。1枚掛けでも、当たっている間でも引く
    const roles = async (k, o) => { const out = []; for (let i = 0; i < k; i++) { put(no, { ...normal, cherry: inside(no).cherry, ...o }); out.push((await spin(o && o.bet1 ? { bet: 1 } : {})).json.role); } return out; };
    put(no, normal); hidden(await use('mcherry'), 'mcherry'); await use('mcherry'); assert.equal(inside(no).cherry, 2); assert.deepEqual(await roles(2), ['mcherry', 'mcherry']); m = inside(no); assert(m.cherry === 0 && m.mode === 'I' && m.stock >= 3);
    put(no, normal); await use('mcherry'); assert.equal((await spin()).json.role, 'mcherry'); await spin({ landed: 'miss' }); assert.equal(inside(no).cherry, 0, 'missing it does not give it again');
    put(no, normal); await use('mcherry'); put(no, { mode: 'C', flag: 'big' }); assert.equal((await spin({ bet: 1 })).json.role, 'mcherry');
    put(no, normal); await use('mcherry'); put(no, { mode: 'E', bonus: { type: 'reg', left: 2, pay: 0 } }); for (const left of [1, 0]) { assert.notEqual((await spin()).json.role, 'mcherry'); assert.equal(inside(no).cherry, 1, 'kept in a bonus ' + left); } assert.equal((await spin()).json.role, 'mcherry', 'the first game after the bonus');
    // 画面の開き直しでは消えない
    put(no, normal); await use('mcherry'); s = (await api(1, 'POST', 'start', { no, v: 2 })).json; n = 0; assert.equal((await spin()).json.role, 'mcherry');
    // 設定を変える券：60分。値はいつも元の設定から決め、最後に使った券だけが効く。元の設定は変えず、返事には券の id だけを入れる
    const up = () => sql('SELECT user_id, item, setting, until, total FROM set_items WHERE no = ?', no)[0], now = async () => (await use('look')).json.set, expire = () => sql('UPDATE set_items SET until = 1');
    put(no, normal); for (const [item, from, to] of [['set1', 1, 2], ['set1', 6, 6], ['set3', 1, 4], ['set3', 4, 6], ['high6', 2, 6], ['set1', 2, 3], ['set1', 2, 3]]) {
      setTo(from); const r = (await use(item)).json, { monitor, ...rest } = r.machine.after; assert.deepEqual(Object.keys(r), ['item', 'machine']); assert.deepEqual(secret(rest), []);
      assert(monitor.set.left > 3595 && monitor.set.left <= 3600); assert.deepEqual(monitor, { set: { left: monitor.set.left, total: 3600, value: item } }); assert.equal(await now(), to, item); assert.equal(settingOf(no), from, 'the own setting stays');
    }
    for (const [item, want] of [['high4', [4, 5, 6]], ['high5', [5, 6]]]) { const got = new Set(); for (let i = 0; i < 60; i++) { await use(item); got.add(up()[2]); } assert.deepEqual([...got].sort(), want, item); }
    // 残り時間は足さない。期限が切れると、元の設定に戻る
    setTo(2); sql('UPDATE set_items SET until = until - 3000'); assert((await use('set3')).json.machine.after.monitor.set.left > 3595); assert.equal(await now(), 5);
    const sp0 = (await spin()).json; assert.equal(sp0.after.monitor.set.value, 'set3'); assert.equal(inside(no).set, 5, 'the games use it');
    expire(); const sp1 = (await spin()).json; assert(!('monitor' in sp1.after)); assert.equal(inside(no).set, 2, 'back to its own'); assert.equal(await now(), 2);
    // wins には、当たったゲームの時に効いていた設定を残す（次のレバーまでに期限が切れても）
    await use('high6'); for (let i = 0; ; i++) { assert(i < 200); put(no, { ...normal, mode: 'C', flag: 'reg' }); if ((await spin()).json.aim === 'reg') break; }
    expire(); await spin({ landed: 'reg' }); assert.equal(logs().pop()[1], 6); sql('DELETE FROM wins');
    // 効果は台に付く：次に座った人にも効くが、券は見せない。使った人が別の台へ移っても付いて行かず、戻ると続きが見える
    put(no, normal); await use('set3'); const other = (await api(1, 'POST', 'start', { no: 43, v: 2 })).json; assert(!('monitor' in other.machine.after)); const g2 = (await api(2, 'POST', 'start', { no, v: 2 })).json; assert(!('monitor' in g2.machine.after));
    assert.equal((await api(2, 'POST', 'item', { no, lease: g2.lease, n: 0, item: 'look', key: newKey() })).json.set, 5); assert(!('monitor' in (await api(2, 'POST', 'spin', { no, lease: g2.lease, n: 1, bet: 3 })).json.after)); await api(2, 'POST', 'release', { no, lease: g2.lease, n: 1 });
    s = (await api(1, 'POST', 'start', { no, v: 2 })).json; n = 0; assert.equal(s.machine.after.monitor.set.value, 'set3'); expire();
    setTo(3); const look = await use('look'); assert.equal(look.json.set, 3); assert.deepEqual(Object.keys(look.json), ['item', 'set', 'machine']);
    // モニター：使った人の返事にだけ、効いている方だけを入れる。使い足すと延びる
    put(no, { ...normal, mode: 'C', flag: 'big', quiet: true }); const f = after(await use('flag30')); assert.deepEqual(Object.keys(f.monitor), ['flag']); assert(f.monitor.flag.value === 'big' && f.monitor.flag.total === 1800 && f.monitor.flag.left > 1795 && f.monitor.flag.left <= 1800 && !f.lamp);
    const g = after(await use('flag60')).monitor; assert(g.flag.left > 5390 && g.flag.left <= 5400 && g.flag.total > 5390 && g.flag.total <= 5400); put(no, normal); const h = after(await use('mode60')).monitor; assert(h.mode.value === 'A' && h.mode.left > 3590 && h.flag.value === null);
    const see = async () => (await api(1, 'GET', `machine?no=${no}&since=0&lease=${s.lease}&v=2`)).json.machine.after; assert.deepEqual(Object.keys((await see()).monitor), ['flag', 'mode']);
    put(no, { ...normal, cherry: 1 }); const sp = (await spin()).json; assert.equal(sp.after.monitor.mode.value, inside(no).mode, 'after the game');
    for (let i = 0; ; i++) { assert(i < 200); put(no, { ...normal, mode: 'C', flag: 'big' }); const x = (await spin()).json; if (x.aim !== 'big') continue; assert(x.after.monitor.flag.value === 'big' && x.hit.after.monitor.flag.value === null && x.hit.after.monitor.mode.value === 'D'); break; }
    // フラグモニターには、天国・超天国のフラグとループストックの継続率も入れる
    for (const [loop, stockLoop] of [['H', 0], ['I', 60], [null, 70], [null, 80], [null, 0]]) { put(no, { ...normal, loop, stockLoop }); const v = (await see()).monitor.flag; assert.deepEqual(v, { left: v.left, total: v.total, value: null, loop, stockLoop }); }
    // ボーナスストックのモニター：貯まっている数だけを入れる。使い足すと延び、ほかのモニターの残り時間は変えない
    const others = () => sql('SELECT flag, flag_total, mode, mode_total FROM monitors WHERE user_id = 1'), kept1 = others(); put(no, { ...normal, stock: 3 }); assert(!('stock' in (await see()).monitor));
    const st = after(await use('stock30')).monitor.stock; assert.deepEqual(st, { left: st.left, total: 1800, value: 3 }); assert(st.left > 1795 && st.left <= 1800); assert.deepEqual(others(), kept1);
    const st2 = after(await use('stock60')).monitor.stock; assert(st2.left > 5390 && st2.left <= 5400 && st2.total > 5390 && st2.total <= 5400);
    put(no, { ...normal, mode: 'C', flag: 'big' }); assert.equal((await see()).monitor.stock.value, 0, 'the lit bonus is not counted'); assert.equal(after(await use('bonus')).monitor.stock.value, 1);
    // どの値も、そのゲームが終わった後の値。目押しが成功した場合（hit）も同じ
    for (let i = 0; ; i++) { assert(i < 200); put(no, { ...normal, mode: 'C', flag: 'big', loop: 'H', stock: 2, stockLoop: 80 }); const x = (await spin()).json, v = x.after.monitor, z = inside(no); assert.deepEqual([v.flag.loop, v.flag.stockLoop, v.stock.value], [z.loop, z.stockLoop, z.stock]); if (x.aim !== 'big') continue; const y = x.hit.after.monitor; assert(y.stock.value >= 2 && y.flag.value === null && 'loop' in y.flag && 'stockLoop' in y.flag); break; }
    put(no, { ...normal, cherry: 1 }); const mc = (await spin()).json.after.monitor, z1 = inside(no); assert(z1.stock >= 3); assert.deepEqual([mc.stock.value, mc.flag.loop, mc.flag.stockLoop], [z1.stock, z1.loop, z1.stockLoop], 'the game that stocks');
    // ストックの券だけなら、フラグ・モードの中身は入れない
    sql('UPDATE monitors SET flag = 1, mode = 1'); assert.deepEqual(Object.keys((await see()).monitor), ['stock']); sql('UPDATE monitors SET stock = 1, flag = ?, mode = ?', kept1[0][0], kept1[0][2]); assert.deepEqual(Object.keys((await see()).monitor), ['flag', 'mode']);
    for (let i = 0; ; i++) { assert(i < 200); put(no, { ...normal, mode: 'C', flag: 'big' }); if ((await spin()).json.aim === 'big') break; }
    // 前のゲームは、券を使う時に、実際に止まった役で確定する。次の spin の同じ landed は無視する
    const w = wins().length, c = await use('look', { landed: 'big' }); assert.equal(after(c).bonus.type, 'big'); assert.equal(wins().length, w + 1); assert.equal((await api(1, 'POST', 'spin', { no, lease: s.lease, n, bet: 3 })).status, 200, 'resending the last game'); assert.equal((await spin({ landed: 'big' })).status, 200); assert.equal(wins().length, w + 1); assert.equal(inside(no).bonus.left, 49);
    // 台を移っても続き、ほかの人には見せない。終わると消える
    await api(1, 'POST', 'release', { no, lease: s.lease, n }); assert('monitor' in (await api(1, 'POST', 'start', { no: 41, v: 2 })).json.machine.after); hidden(await api(2, 'POST', 'start', { no, v: 2 }), 'another player');
    assert.equal((await use('bonus', { key })).text, b1.text, 'the same reply after leaving');
    sql('UPDATE monitors SET flag = 1, mode = 1'); s = (await api(1, 'POST', 'start', { no: 41, v: 2 })).json; assert(!('monitor' in s.machine.after));
    // 途中で失敗したら、券の働きも残らない
    sql("CREATE TRIGGER fail BEFORE INSERT ON item_uses BEGIN SELECT RAISE(ABORT, 'test'); END"); const row = () => JSON.stringify([sql('SELECT * FROM machines WHERE no = 41'), monitors()]), r0 = row();
    for (const item of ['bonus', 'set3', 'flag30', 'stock30']) { await api(1, 'POST', 'item', { no: 41, lease: s.lease, n: 0, item, key: newKey() }).catch(() => 0); assert.equal(row(), r0, item + ' rolls back'); } sql('DROP TRIGGER fail');
  });
  // 閉店：モニターは閉店まで。閉店中は断るが、働いた券の送り直しには同じ返事をする。全体リセットで消える
  const hourNow = Math.floor((Date.now() / 3600000 + 9) % 24), keyC = newKey(); let first;
  if (hourNow < 23) await open({ SLOT_MAINTENANCE: `${hourNow + 1}-${hourNow + 2}` }, async api => {
    const s = (await api(1, 'POST', 'start', { no: 50, v: 2 })).json, q = { no: 50, lease: s.lease, n: 0 };
    first = await api(1, 'POST', 'item', { ...q, item: 'flag60', key: keyC }); const left = first.json.machine.after.monitor.flag.left; assert(left <= 3600 && Math.abs(left - s.closeIn) <= 3, 'until closing: ' + left); assert.equal(first.json.machine.after.monitor.flag.total, left);
    const stock = (await api(1, 'POST', 'item', { ...q, item: 'stock60', key: newKey() })).json.machine.after.monitor.stock; assert(Math.abs(stock.left - s.closeIn) <= 5 && stock.total === stock.left, 'the stock monitor until closing');
    const { set } = (await api(1, 'POST', 'item', { ...q, item: 'set1', key: newKey() })).json.machine.after.monitor; assert(Math.abs(set.left - s.closeIn) <= 5 && set.total === set.left, 'the setting until closing');
  });
  if (hourNow < 23) await open({ SLOT_MAINTENANCE: `${hourNow}-${hourNow + 1}` }, async api => {
    sql("UPDATE meta SET value = 1 WHERE key = 'reset_at'"); const q = { no: 50, lease: 'x', n: 0 }; error(await api(1, 'POST', 'item', { ...q, item: 'bonus', key: newKey() }), 503, 'maintenance');
    assert.deepEqual(monitors(), []); assert.equal((await api(1, 'POST', 'item', { ...q, item: 'flag60', key: keyC })).text, first.text); assert(uses() > 0);
  });
  // 4秒ルール：1ゲームの余裕を持たせ、平均で決まった秒数に1回まで。送り直しは数えない。PCが重くても結果が変わらないように、600秒にして、待つ代わりに基準の時刻を戻す
  await open({ SLOT_PACE: '600' }, async api => {
    const { lease } = (await api(1, 'POST', 'start', { no: 20, v: 2 })).json, spin = n => api(1, 'POST', 'spin', { no: 20, lease, n, bet: 3 });
    assert.equal((await spin(1)).status, 200); assert.equal((await spin(2)).status, 200, 'one game ahead'); assert.equal((await spin(2)).status, 200, 'resending');
    const r = await spin(3); error(r, 429, 'fast'); assert(r.json.wait > 300000 && r.json.wait <= 600000, 'wait ' + r.json.wait); assert.equal(inside(20).n, 2);
    sql("UPDATE machines SET state = json_set(state, '$.next', json_extract(state, '$.next') - ?) WHERE no = 20", r.json.wait / 1000); assert.equal((await spin(3)).status, 200); error(await spin(4), 429, 'fast');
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
