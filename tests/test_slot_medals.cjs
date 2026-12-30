// メダルの枚数（v=3 の start・spin・item・medals・release）のテスト。使い捨てのデータベースで起動して確かめる。
// 実行: node tests/test_slot_medals.cjs（php と、データベースの確認に使う python が必要）
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), net = require('node:net'), assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slot-medals-')), db = path.join(dir, 'slot.db');
const freePort = () => new Promise(r => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const delay = ms => new Promise(r => setTimeout(r, ms));
const sql = (q, ...args) => JSON.parse(execFileSync('python', ['-c', 'import sqlite3,sys,json\nc=sqlite3.connect(sys.argv[1],timeout=10)\nr=c.execute(sys.argv[2],json.loads(sys.argv[3])).fetchall()\nc.commit()\nprint(json.dumps(r))', db, q, JSON.stringify(args)]).toString());
const put = (no, o) => { const [mode, state] = sql('SELECT mode, state FROM machines WHERE no = ?', no)[0], { mode: to, ...next } = { mode, ...JSON.parse(state), ...o }; sql('UPDATE machines SET mode = ?, state = ? WHERE no = ?', to, JSON.stringify(next), no); };
const all = () => JSON.stringify(['machines', 'players', 'wins', 'sits', 'item_uses', 'medals'].map(t => sql(`SELECT * FROM ${t}`)));
const row = lease => sql('SELECT medals, bought FROM medals WHERE lease = ?', lease)[0];
const error = (r, status, name, what) => assert.deepEqual([r.status, r.json.error], [status, name], what ?? name);

async function open(extra, fn) {
  const port = await freePort(), child = spawn('php', ['-S', `127.0.0.1:${port}`, 'tests/router.php'], { cwd: root, env: { ...process.env, SLOT_DB: db, SLOT_MAINTENANCE: '0-0', SLOT_PACE: '0', ...extra }, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = ''; child.stderr.on('data', d => { log += d; });
  const api = async (user, method, p, body) => { const r = await fetch(`http://127.0.0.1:${port}/${p}`, { method, headers: { 'X-Test-User': String(user) }, body: body && JSON.stringify(body) }), text = await r.text(); try { return { status: r.status, json: JSON.parse(text), text }; } catch { throw Error(p + ': ' + text.slice(0, 500)); } };
  try { for (let i = 0; ; i++) { try { await fetch(`http://127.0.0.1:${port}/none`); break; } catch (e) { if (i > 80) throw e; await delay(100); } } await fn(api); }
  catch (e) { console.error(log.split('\n').filter(l => /PHP|Error/.test(l)).join('\n')); throw e; } finally { child.kill(); }
}

(async () => {
  let kept; // 閉店の後に清算する分
  await open({}, async api => {
    const no = 10, start = async (user, no, v = 3) => { const r = await api(user, 'POST', 'start', { no, v }); assert.equal(r.status, 200, r.text); return r.json; };
    const look = async (user, no, lease) => (await api(user, 'GET', `machine?no=${no}&since=0&lease=${lease}`)).json.machine;
    // 今のゲーム（v=2）：枚数を見ず、返事にも入れない
    const old = await start(2, 20, 2), o1 = await api(2, 'POST', 'spin', { no: 20, lease: old.lease, n: 1, bet: 3 }); assert.equal(o1.status, 200);
    assert(![old, o1.json, await look(2, 20, old.lease)].some(r => /"medals"|"bought"/.test(JSON.stringify(r))), 'v 2 has no medals');
    error(await api(2, 'POST', 'medals', { no: 20, lease: old.lease, add: 10, bought: 0 }), 422, 'invalid', 'buying on v 2');
    assert.equal((await api(2, 'POST', 'release', { no: 20, lease: old.lease, n: 1 })).json, null); assert.deepEqual(sql('SELECT * FROM medals'), []);
    // 7 の版のデータベース：座っている人はそのまま、表だけを加える
    const s7 = await start(2, 20, 2); sql('DROP TABLE medals'); sql('PRAGMA user_version = 7'); await Promise.all([1, 2, 3].map(u => api(u, 'GET', 'hall')));
    assert.deepEqual(sql('SELECT user_version, (SELECT COUNT(*) FROM medals) FROM pragma_user_version'), [[8, 0]]); assert.equal((await api(2, 'POST', 'spin', { no: 20, lease: s7.lease, n: 1, bet: 3 })).status, 200, 'the player goes on');
    // 座った時は0枚。足りなければ断り、何も変えない
    const s = await start(1, no), lease = s.lease; assert.deepEqual([s.machine.medals, s.machine.bought], [0, 0]);
    let n = 0, r = null, bought = 0; const spin = (o = {}) => api(1, 'POST', 'spin', { no, lease, n: n + 1, bet: 3, ...o });
    const before = all(); for (const bet of [1, 2, 3]) error(await spin({ bet }), 422, 'medals'); assert.equal(all(), before, 'refused');
    // 購入：断る時は何も変えない。送り直しと、同時に届いた同じ購入は、1回だけ足す
    const buy = (add, b = bought, o = {}, user = 1) => api(user, 'POST', 'medals', { no, lease, add, bought: b, ...o });
    for (const [add, b] of [[0, 0], [30, 0], ['10', 0], [-10, 0], [null, 0], [10, -1], [10, '0'], [10, null], [10, 1.5]]) error(await buy(add, b), 422, 'invalid', `buy ${add} ${b}`);
    error(await buy(10, 0, { lease: 'f'.repeat(32) }), 409, 'lost'); error(await buy(10, 0, { no: 11 }), 409, 'lost'); error(await buy(10, 0, {}, 2), 409, 'lost'); assert.equal(all(), before, 'refused purchases');
    sql('UPDATE machines SET played_at = played_at - 60 WHERE no = ?', no); const played = () => sql('SELECT played_at FROM machines WHERE no = ?', no)[0][0], at = played();
    const twin = await Promise.all([1, 2, 3, 4].map(() => buy(10, 0))); assert(twin.every(r => r.status === 200 && r.text === '{"medals":10,"bought":10}'), twin.map(r => r.text).join()); bought = 10;
    assert.equal((await buy(10, 0)).text, '{"medals":10,"bought":10}', 'resent'); assert.equal(played(), at, 'buying is not playing');
    for (const [add, b] of [[20, 0], [10, 20], [50, 5]]) { const x = await buy(add, b); error(x, 409, 'order'); assert.deepEqual([x.json.medals, x.json.bought], [10, 10]); }
    for (const add of [20, 50]) { assert.equal((await buy(add)).json.bought, bought + add); bought += add; } assert.deepEqual(row(lease), [80, 80]);
    // 1ゲームずつ：いつも「買った枚数＋差枚」になる。取りこぼし・リプレイ・目押しと、賭けた枚数に比例して払い出すボーナス中を含む
    const BONUS = { bell: 5, sbell: 7, melon: 6, smelon: 6 }; // 1枚掛けの枚数
    const FIX = { bell: 'miss', sbell: 'miss', melon: 'miss', smelon: 'miss', scherry: 'miss', tcherry: 'scherry' }, seen = { miss: 0, replay: 0, bonus: 0, hit: 0, bet1: 0, bet2: 0 };
    let have = 80, pays = 0; // have：最後のゲームを、実際に止まった役で確定した枚数
    const go = async (landed, bet = 3) => {
      const free = r && r.after.free, inBonus = r && (landed === 'big' || landed === 'reg' || r.after.bonus !== null), x = await spin({ landed, bet }); assert.equal(x.status, 200, x.text); n++; const was = r; r = x.json;
      const fixed = r.after.stat.diff + bought; assert.equal(r.after.medals, fixed, `game ${n}: medals follow the difference`);
      if (landed === undefined || landed === was.role) assert.equal(r.after.medals, have - (free ? 0 : bet) + r.pay, `game ${n}: bet and pay`);
      if (r.hit) { assert.equal(r.hit.after.medals, r.hit.after.stat.diff + bought); seen.hit++; }
      if (free) seen.replay++; if (inBonus) { seen.bonus++; if (BONUS[r.role]) assert.equal(r.pay, BONUS[r.role] * bet, `${r.role} for ${bet}`); }
      have = r.after.medals; pays += r.pay; return x;
    };
    for (let i = 0; i < 260; i++) {
      if (i === 60) put(no, { mode: 'C', flag: 'big', quiet: false, bonus: null, free: 0, prev: null });
      if (r && r.after.medals < 30) { assert.equal((await buy(50)).status, 200); bought += 50; have += 50; }
      const miss = i % 4 === 3 && r && FIX[r.role], land = r?.aim === 'big' ? 'big' : miss ? FIX[r.role] : r?.role, bet = i % 9 === 8 ? 1 : i % 9 === 4 ? 2 : 3; if (miss) seen.miss++; if (bet < 3) seen['bet' + bet]++;
      await go(land, bet); if (i % 40 === 0) assert.deepEqual(row(lease), [r.after.medals, bought], 'saved');
    }
    assert(Object.values(seen).every(x => x > 0) && pays > 0, JSON.stringify(seen)); console.log('  games', n, JSON.stringify(seen));
    const m = await look(1, no, lease); assert.deepEqual([m.medals, m.bought], [r.after.medals, bought], 'after a reload'); assert(!('medals' in m.after)); assert(!('medals' in await look(2, no, lease)) && !('medals' in await look(1, no, '')), 'only for the player');
    // ボーナス中も、賭ける枚数が無ければ断り、足りなければ断る。揃えた次のゲームから引く。full が無い版で始まったボーナスも続けられる
    const big = { mode: 'D', flag: null, free: 0, stock: 0, prev: null, full: null, bonus: { type: 'big', left: 5, pay: 30 } }; put(no, big); const inBig = all();
    for (const bet of [undefined, null, 0, 4]) error(await spin({ bet }), 422, 'invalid', 'bonus bet ' + bet); assert.equal(all(), inBig);
    const m0 = row(lease)[0]; sql('UPDATE medals SET medals = 1 WHERE lease = ?', lease); error(await spin({ bet: 2 }), 422, 'medals', 'short in a bonus'); const low = (await spin({ bet: 1 })).json; n++; assert.deepEqual([low.after.medals, low.after.bonus.left, low.after.bonus.pay], [low.pay, 4, 30 + low.pay]);
    sql('UPDATE medals SET medals = ? WHERE lease = ?', m0 - 1 + low.pay, lease);
    // 今のゲーム（v=2）のボーナス中：賭けずに、今までの枚数を払い出す。途中で、版の違う人に替わっても続く
    const o2 = { mode: 'D', flag: null, free: 0, stock: 0, bonus: { type: 'big', left: 50, pay: 0 }, full: 0 }, OLD = { bell: 8, sbell: 12, melon: 12, smelon: 12 }; put(20, o2); let paidOld = 0;
    for (let i = 2; i <= 21; i++) { const x = (await api(2, 'POST', 'spin', { no: 20, lease: s7.lease, n: i })).json, was = paidOld; if (OLD[x.role]) assert.equal(x.pay, OLD[x.role]); paidOld += x.pay; assert.equal(x.after.bonus.pay, was + x.pay); } assert(paidOld > 0);
    await api(2, 'POST', 'release', { no: 20, lease: s7.lease, n: 21 }); const s8 = await start(2, 20); error(await api(2, 'POST', 'spin', { no: 20, lease: s8.lease, n: 1, bet: 3 }), 422, 'medals', 'the next player bets'); await api(2, 'POST', 'release', { no: 20, lease: s8.lease }); sql('DELETE FROM medals WHERE lease = ?', s8.lease);
    // 送り直しと、同時に届いた同じ番号：1回だけ引いて足す
    const calm = { mode: 'A', flag: null, bonus: null, quiet: false, free: 0, d: 0, hit: 0, since: 0, stay: 0, stock: 0, stockLoop: 0, loop: null };
    await buy(50); bought += 50; put(no, { ...calm, prev: null }); const same = await Promise.all([1, 2, 3, 4].map(() => spin())); assert(same.every(x => x.status === 200 && x.text === same[0].text)); n++; r = same[0].json; have = r.after.medals;
    assert.deepEqual(row(lease), [r.after.stat.diff + bought, bought]); const one = all(); assert.equal((await api(1, 'POST', 'spin', { no, lease, n, bet: 3 })).text, same[0].text); assert.equal(all(), one, 'resending changes nothing');
    // 取りこぼしの直しで足りなくなる時は、断って何も変えない。買えば続けられる
    const drawn = async () => { for (let i = 0; ; i++) { assert(i < 300); if (row(lease)[0] < 10) { await buy(50); bought += 50; } put(no, { ...calm, prev: null }); r = (await spin()).json; n++; if (FIX[r.role] === 'miss' && r.pay >= 1) return; } };
    await drawn(); sql('UPDATE medals SET medals = ? WHERE lease = ?', r.pay + 2, lease); const few = all(); error(await spin({ landed: 'miss' }), 422, 'medals', 'short after the correction'); assert.equal(all(), few);
    await buy(10); bought += 10; const paid = r.pay, y = (await spin({ landed: 'miss' })).json; n++; assert.equal(y.after.medals, 12 - 3 + y.pay, 'the pay is taken back: ' + paid);
    // 券：前のゲームの払い出しを直した枚数を返す。同じ key の送り直しでは変わらない
    sql('UPDATE medals SET medals = 100 WHERE lease = ?', lease); await drawn(); const mid = row(lease)[0], use = { no, lease, n, landed: 'miss', item: 'look', key: 'medals0001' }, i1 = await api(1, 'POST', 'item', use);
    assert.deepEqual([i1.json.machine.medals, i1.json.machine.bought], [mid - r.pay, bought]); assert.equal((await api(1, 'POST', 'item', use)).text, i1.text); assert.equal(row(lease)[0], mid - r.pay);
    // 清算：最後のゲームを直してから返す。何度呼んでも同じ。ほかの人と、知らない lease には null
    await drawn(); const end = { medals: row(lease)[0] - r.pay, bought }, release = (user, o) => api(user, 'POST', 'release', { no, lease, n, landed: 'miss', ...o });
    assert.equal((await release(2)).json, null); assert.equal((await release(1, { lease: 'f'.repeat(32) })).json, null); assert.equal((await look(1, no, lease)).mine, true, 'still seated');
    for (let i = 0; i < 3; i++) assert.deepEqual((await release(1)).json, end, 'release ' + i); assert.equal((await release(2)).json, null); error(await buy(10), 409, 'lost');
    // 先に台が空いた時：40分の解放、別の台への着席、同じ台への座り直し
    const seat = async (user, no) => { const s = await start(user, no); await api(user, 'POST', 'medals', { no, lease: s.lease, add: 20, bought: 0 }); return s.lease; };
    const cash = async (user, no, lease) => (await api(user, 'POST', 'release', { no, lease, n: 0, landed: null })).json, twenty = { medals: 20, bought: 20 };
    const l1 = await seat(1, 31); sql('UPDATE machines SET played_at = 1 WHERE no = 31'); const l2 = await seat(2, 31); assert.deepEqual(await cash(1, 31, l1), twenty); assert.equal((await look(2, 31, l2)).mine, true, 'the next player stays');
    const l3 = await seat(1, 32), l4 = await seat(1, 33); assert.deepEqual(await cash(1, 32, l3), twenty); assert.equal((await look(1, 33, l4)).mine, true);
    const again = await start(1, 33); assert.deepEqual([again.machine.medals, again.machine.bought], [0, 0], 'a new lease'); assert.deepEqual(await cash(1, 33, l4), twenty); assert.equal((await look(1, 33, again.lease)).mine, true);
    kept = l2;
  });
  // 閉店：全体リセットで台が空いた後も、清算できる。購入は断る
  const hour = Math.floor((Date.now() / 3600000 + 9) % 24); sql("UPDATE meta SET value = 1 WHERE key = 'reset_at'"); const rows = sql('SELECT * FROM medals ORDER BY lease');
  await open({ SLOT_MAINTENANCE: `${hour}-${(hour + 2) % 24}` }, async api => {
    error(await api(2, 'POST', 'medals', { no: 31, lease: kept, add: 10, bought: 20 }), 503, 'maintenance'); assert.deepEqual(sql('SELECT COUNT(*) FROM machines WHERE lease IS NOT NULL'), [[0]], 'reset');
    for (let i = 0; i < 2; i++) assert.deepEqual((await api(2, 'POST', 'release', { no: 31, lease: kept, n: 0, landed: null })).json, { medals: 20, bought: 20 }); assert.deepEqual(sql('SELECT * FROM medals ORDER BY lease'), rows, 'the reset keeps the medals');
  });
  await delay(300); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  console.log('PASS medals');
})().catch(e => { console.error(e); process.exit(1); });
