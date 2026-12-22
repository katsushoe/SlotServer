"""スロットじじいの台を全員で共有するサーバーの、手元用の Python 版（WonderDungeon の tools/serve.py から使う）。

php/SlotServer.php と同じ API・同じ動き。片方を変えたら、もう片方も直す
（tests/test_slot_server.cjs が、両方を同じ手順で確かめる）。
手持ちのメダル（コイン）の枚数は保存しない。
手元のサーバーにはユーザーの登録が無いので、user を渡さなければ ID 1 の1人として扱う。名前はゲームから受け取る。
Cron の代わりに、start_sweeper が1分ごとに解放処理（release_idle）を動かし、メンテナンスの時間に全体リセットも行う。
"""
import contextlib
import json
import os
import secrets
import sqlite3
import threading
import time

MACHINES = 100
MAINTENANCE = '0-9'  # メンテナンスの時間（日本時間の何時から何時まで。テストでは環境変数 SLOT_MAINTENANCE で変えられ、'0-0' で無し）
IDLE = 2400      # この秒数（40分）プレイしていない台は解放する（テストでは環境変数 SLOT_IDLE で変えられる）
NEWS = 600
WIN_GAP = 10
MAX_BODY = 256 * 1024
SWEEP = 60       # 解放処理の間隔（秒）
BIG = 1000000000
FREE = 'user_id = NULL, user_name = NULL, lease = NULL, played_at = NULL'
SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS machines(no INTEGER PRIMARY KEY, setting INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'A', state TEXT NOT NULL DEFAULT '{}',
  games INTEGER NOT NULL DEFAULT 0, big INTEGER NOT NULL DEFAULT 0, reg INTEGER NOT NULL DEFAULT 0, graph TEXT NOT NULL DEFAULT '{}', log TEXT NOT NULL DEFAULT '[]',
  user_id INTEGER, user_name TEXT, lease TEXT, played_at INTEGER);
CREATE TABLE IF NOT EXISTS players(user_id INTEGER PRIMARY KEY, name TEXT NOT NULL, stat TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wins(id INTEGER PRIMARY KEY AUTOINCREMENT, no INTEGER NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, games INTEGER NOT NULL, created_at INTEGER NOT NULL);
"""


def is_int(v, low, high):
    return type(v) is int and low <= v <= high


def clean_state(s):
    """台の内部の状態。決まった項目だけを、範囲を確かめて取り出す。おかしければ None"""
    if not isinstance(s, dict) or s.get('mode') not in tuple('ABCDEFGHI'):
        return None
    out = {'mode': s['mode'], 'loop': s.get('loop'), 'flag': s.get('flag'), 'bonus': None, 'jiji': bool(s.get('jiji'))}
    if out['loop'] not in (None, 'H', 'I') or out['flag'] not in (None, 'big', 'reg'):
        return None
    for key, high in (('stock', 5), ('d', 32), ('hit', 32), ('through', 7), ('since', 1000000), ('stay', 1000000)):
        out[key] = s.get(key) or 0
        if not is_int(out[key], 0, high):
            return None
    b = s.get('bonus')
    if b is not None:
        if not isinstance(b, dict) or b.get('type') not in ('big', 'reg') or not is_int(b.get('left'), 0, 60) or not is_int(b.get('pay'), 0, 10000):
            return None
        out['bonus'] = {k: b[k] for k in ('type', 'left', 'pay')}
    return out


def clean_stat(s):
    """ゲーム数・回数・差枚数のグラフ・当選履歴"""
    if not isinstance(s, dict) or not is_int(s.get('diff'), -BIG, BIG) or any(not is_int(s.get(k), 0, BIG) for k in ('games', 'big', 'reg')):
        return None
    out = {k: s[k] for k in ('games', 'big', 'reg', 'diff')}
    days, log = s.get('days') or [], s.get('log') or []
    if not isinstance(days, list) or len(days) > 7 or not isinstance(log, list) or len(log) > 10:
        return None
    for d in days:
        if (not isinstance(d, dict) or not is_int(d.get('d'), 0, BIG) or not is_int(d.get('start'), -BIG, BIG) or not is_int(d.get('n'), 0, BIG)
                or not is_int(d.get('step'), 1, BIG) or not isinstance(d.get('pts'), list) or len(d['pts']) > 130 or any(not is_int(p, -BIG, BIG) for p in d['pts'])):
            return None
    for e in log:
        if not isinstance(e, dict) or not is_int(e.get('d'), 0, BIG) or not is_int(e.get('g'), 0, BIG) or e.get('t') not in ('big', 'reg'):
            return None
    out['days'] = [{k: d[k] for k in ('d', 'start', 'n', 'step', 'pts')} for d in days]
    out['log'] = [{k: e[k] for k in ('d', 'g', 't')} for e in log]
    return out


def clean_name(name):
    name = ''.join(c for c in name if c.isprintable()).strip()[:12] if isinstance(name, str) else ''
    return name or 'プレイヤー'


class SlotStore:
    def __init__(self, path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        self.path = path
        self.idle = int(os.environ.get('SLOT_IDLE') or IDLE)
        self.lock = threading.Lock()
        with self.connect() as db:
            db.executescript(SCHEMA)
            db.executemany('INSERT OR IGNORE INTO machines(no, setting) VALUES(?, ?)', [(n, secrets.randbelow(6) + 1) for n in range(1, MACHINES + 1)])
            db.execute('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)', ('reset_at', int(time.time())))

    @contextlib.contextmanager
    def connect(self):
        with self.lock:
            db = sqlite3.connect(self.path, timeout=10)
            db.row_factory = sqlite3.Row
            try:
                db.execute('PRAGMA journal_mode=WAL')
                with db:
                    yield db
            finally:
                db.close()

    def release_idle(self, db=None):
        """解放処理：40分を超えてプレイしていない台を空ける。空けた台の数を返す"""
        if db is None:
            with self.connect() as opened:
                return self.release_idle(opened)
        return db.execute(f'UPDATE machines SET {FREE} WHERE lease IS NOT NULL AND played_at < ?', (int(time.time()) - self.idle,)).rowcount

    def maintenance(self):
        """(いまがメンテナンスの時間か, いちばん近い過去の開始時刻)。時間が無い設定なら (False, 0)"""
        begin, end = map(int, (os.environ.get('SLOT_MAINTENANCE') or MAINTENANCE).split('-'))
        if begin >= end:
            return False, 0
        now = int(time.time())
        day = now - (now + 32400) % 86400  # 日本時間の今日の0時
        start = day + begin * 3600
        return (False, start - 86400) if now < start else (now < day + end * 3600, start)

    def reset_if_due(self, db=None):
        """全体リセット：メンテナンスの時間に入ったら1日1回、全部の台を空けて、設定を引き直し、内部の状態・回数・グラフ・当選履歴を消す。
        ユーザーごとの累計（players）と大当たりの記録（wins）は残す。止まっていた間の分は、次に呼ばれた時に行う。行ったら True"""
        if db is None:
            with self.connect() as opened:
                return self.reset_if_due(opened)
        if db.execute("SELECT value FROM meta WHERE key = 'reset_at'").fetchone()[0] >= self.maintenance()[1]:
            return False
        db.executemany(f"UPDATE machines SET setting = ?, mode = 'A', state = '{{}}', games = 0, big = 0, reg = 0, graph = '{{}}', log = '[]', {FREE} WHERE no = ?",
                       [(secrets.randbelow(6) + 1, n) for n in range(1, MACHINES + 1)])
        db.execute("UPDATE meta SET value = ? WHERE key = 'reset_at'", (int(time.time()),))
        return True

    def start_sweeper(self):
        def sweep():
            while True:
                time.sleep(SWEEP)
                try:
                    self.reset_if_due()
                    self.release_idle()
                except sqlite3.Error as error:
                    print(f'スロット台の定期処理に失敗しました: {error}')
        threading.Thread(target=sweep, daemon=True).start()

    @staticmethod
    def view(db, no, lease, uid):
        m = db.execute('SELECT * FROM machines WHERE no = ?', (no,)).fetchone()
        graph, me = json.loads(m['graph']), m['lease'] is not None and m['user_id'] == uid
        mine = me and m['lease'] == lease
        out = {'no': no, 'user': m['user_name'], 'me': me, 'mine': mine,
               'stat': {'games': m['games'], 'big': m['big'], 'reg': m['reg'], 'diff': graph.get('diff', 0), 'days': graph.get('days', []), 'log': json.loads(m['log'])}}
        if mine:  # 設定・モードなどの中身は、いま座っている画面にだけ返す
            out.update(set=m['setting'], state={'mode': m['mode'], **json.loads(m['state'])})
        return out

    @staticmethod
    def player(db, uid):
        row = db.execute('SELECT stat FROM players WHERE user_id = ?', (uid,)).fetchone()
        return json.loads(row[0]) if row else None

    def handle(self, method, route, b, user=None):
        """(状態コード, 返す内容) を返す。b は GET なら問い合わせの引数、POST なら本文、user は {'id', 'name'}"""
        uid = user['id'] if user else 1
        name = clean_name(user['name'] if user else b.get('name') if isinstance(b, dict) else None)
        with self.connect() as db:
            self.reset_if_due(db)
            closed = self.maintenance()[0]
            if (method, route) == ('GET', 'hall'):
                rows = db.execute('SELECT no, games, big, reg, user_name AS user, user_id, lease FROM machines ORDER BY no')
                return 200, {'maintenance': closed, 'machines': [{**{k: m[k] for k in ('no', 'games', 'big', 'reg', 'user')}, 'me': m['lease'] is not None and m['user_id'] == uid} for m in rows]}
            try:
                no = int(b.get('no') or 0)
            except (AttributeError, TypeError, ValueError):
                no = 0
            if not 1 <= no <= MACHINES:
                return 400, {'error': 'no'}
            lease, now = b.get('lease') or '', int(time.time())
            if closed and route in ('start', 'save'):
                return 503, {'error': 'maintenance'}
            if (method, route) == ('GET', 'machine'):
                since = int(b['since']) if str(b.get('since', '')).isdigit() else -1
                rows = (db.execute('SELECT * FROM (SELECT * FROM wins WHERE created_at >= ? ORDER BY id DESC LIMIT 5) ORDER BY id', (now - NEWS,)) if since < 0
                        else db.execute('SELECT * FROM wins WHERE id > ? ORDER BY id LIMIT 20', (since,)))
                wins = [{k: w[k] for k in ('id', 'no', 'name', 'type')} for w in rows]
                last = wins[-1]['id'] if wins else since if since >= 0 else db.execute('SELECT COALESCE(MAX(id), 0) FROM wins').fetchone()[0]
                return 200, {'maintenance': closed, 'machine': self.view(db, no, lease, uid), 'player': self.player(db, uid), 'wins': wins, 'last': last}
            if (method, route) == ('POST', 'start'):
                self.release_idle(db)
                held = db.execute('SELECT user_id, lease FROM machines WHERE no = ?', (no,)).fetchone()
                if held['lease'] is not None and held['user_id'] != uid:
                    return 409, {'error': 'busy', 'machine': self.view(db, no, '', uid)}
                lease = secrets.token_hex(16)
                db.execute(f'UPDATE machines SET {FREE} WHERE user_id = ?', (uid,))
                db.execute('UPDATE machines SET user_id = ?, user_name = ?, lease = ?, played_at = ? WHERE no = ?', (uid, name, lease, now, no))
                return 200, {'lease': lease, 'machine': self.view(db, no, lease, uid), 'player': self.player(db, uid)}
            if (method, route) == ('POST', 'save'):
                s, stat, player, win = clean_state(b.get('state')), clean_stat(b.get('stat')), clean_stat(b.get('player')), b.get('win')
                if not s or not stat or not player or win not in (None, 'big', 'reg'):
                    return 422, {'error': 'invalid'}
                mode = s.pop('mode')
                if not db.execute('UPDATE machines SET mode = ?, state = ?, games = ?, big = ?, reg = ?, graph = ?, log = ?, played_at = ? WHERE no = ? AND user_id = ? AND lease = ?',
                                  (mode, json.dumps(s), stat['games'], stat['big'], stat['reg'], json.dumps({'diff': stat['diff'], 'days': stat['days']}), json.dumps(stat['log']), now, no, uid, lease)).rowcount:
                    return 409, {'error': 'lost'}
                name = db.execute('SELECT user_name FROM machines WHERE no = ?', (no,)).fetchone()[0]
                db.execute('INSERT INTO players(user_id, name, stat, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, stat = excluded.stat, updated_at = excluded.updated_at',
                           (uid, name, json.dumps(player), now))
                if win and not db.execute('SELECT id FROM wins WHERE user_id = ? AND created_at > ?', (uid, now - WIN_GAP)).fetchone():
                    db.execute('INSERT INTO wins(no, user_id, name, type, games, created_at) VALUES(?, ?, ?, ?, ?, ?)', (no, uid, name, win, stat['log'][0]['g'] if stat['log'] else 0, now))
                return 200, None
            if (method, route) == ('POST', 'release'):
                db.execute(f'UPDATE machines SET {FREE} WHERE no = ? AND user_id = ? AND lease = ?', (no, uid, lease))
                return 200, None
            return 404, {'error': 'not found'}
