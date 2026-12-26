"""確認画面のローカル HTTP サーバー。127.0.0.1 だけで待ち受け、読み取りだけを受け付ける"""
import logging
import re
import secrets
import sqlite3
import threading
import time
from contextlib import closing
from html import escape
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, unquote, urlsplit

import config
import store as backup

log = logging.getLogger('Viewer')
PAGE = 100      # 表の1ページの行数
SHORT = 80      # これより長い値は、折りたたんで表示する
HIDDEN = '（非表示）'
SECRET_COLUMN = re.compile(r'lease|token|passw|secret|hash|salt|credential|api_?key', re.I)
SECRET_JSON = re.compile(r'("(?:[^"\\]*(?:lease|token|passw|secret)[^"\\]*)"\s*:\s*)"(?:[^"\\]|\\.)*"', re.I)
STATUS = {'ok': '成功', 'unchanged': '変化なし', 'failed': '失敗'}
TRIGGER = {'auto': '自動', 'manual': '手動'}
TABLES = {'machines': '台', 'wins': '大当たり', 'players': 'プレイヤー', 'sits': '着席', 'play_times': 'プレイ時間', 'meta': '管理情報'}
COLUMNS = {
    'no': '台番号', 'setting': '設定', 'mode': 'モード', 'state': '内部の状態', 'games': 'ゲーム数', 'big': 'BIG', 'reg': 'REG', 'graph': 'グラフ', 'log': '当選履歴',
    'user_id': 'ユーザーID', 'user_name': '遊んでいる人', 'lease': '合言葉', 'played_at': '最後に遊んだ時刻', 'name': '名前', 'stat': '累計', 'updated_at': '更新時刻',
    'type': '種類', 'created_at': '揃えた時刻', 'pay': '獲得枚数', 'ended_at': '終わった時刻', 'cause': 'きっかけ', 'start_at': '座った時刻', 'end_at': '空いた時刻',
    'levers': 'レバーの回数', 'sits': 'プレイ回数', 'sits_today': 'プレイ回数（当日）', 'play_seconds': 'プレイ時間（秒）', 'stay_seconds': '滞在時間（秒）',
    'last_start_at': '最後に座った時刻', 'seated': '着席中', 'key': '項目', 'value': '値',
}
# 詳細の画面に出す抜粋（見出し、表、問い合わせ）。表が無いデータベースや、列の無い古い版では出さない
EXCERPTS = (
    ('遊ばれている台・遊ばれた台', 'machines', 'SELECT no, setting, mode, games, big, reg, user_name, played_at FROM machines WHERE games > 0 OR big > 0 OR reg > 0 OR user_id IS NOT NULL ORDER BY no'),
    ('最近の大当たり（20件）', 'wins', 'SELECT * FROM wins ORDER BY id DESC LIMIT 20'),
    ('最近のプレイヤー（20人）', 'players', 'SELECT user_id, name, updated_at FROM players ORDER BY updated_at DESC LIMIT 20'),
)
STYLE = '''
:root { color-scheme: light dark; --line: #8884; --soft: #8881; --ok: #1a7f37; --ng: #cf222e; --link: #0969da; }
@media (prefers-color-scheme: dark) { :root { --ok: #3fb950; --ng: #ff7b72; --link: #58a6ff; } }
body { font: 15px/1.6 "Yu Gothic UI", "Meiryo", sans-serif; margin: 0 auto; max-width: 1200px; padding: 16px 24px 48px; }
h1 { font-size: 22px; margin: 8px 0 16px; } h2 { font-size: 17px; margin: 32px 0 8px; } a { color: var(--link); }
.scroll { overflow-x: auto; } table { border-collapse: collapse; min-width: 50%; } caption { text-align: left; }
th, td { border-bottom: 1px solid var(--line); padding: 5px 12px 5px 0; text-align: left; vertical-align: top; white-space: nowrap; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; } td.text { white-space: normal; min-width: 16em; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 24px; margin: 0; } dt { opacity: .75; } dd { margin: 0; overflow-wrap: anywhere; }
details pre { white-space: pre-wrap; overflow-wrap: anywhere; max-width: 60em; margin: 4px 0; } summary { cursor: pointer; }
.ok { color: var(--ok); } .failed { color: var(--ng); font-weight: 600; } .unchanged, .empty { opacity: .75; }
.alert { border-left: 4px solid var(--ng); background: var(--soft); padding: 8px 14px; margin: 16px 0; } nav { margin: 12px 0; }
'''


def when(value) -> str:
    try:
        return time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(value))
    except (TypeError, ValueError, OverflowError, OSError):
        return '—' if value is None else str(value)


def size(value) -> str:
    if value is None:
        return '—'
    return f'{value:,} バイト' if value < 1024 * 1024 else f'{value / 1024 / 1024:,.1f} MB'


def cell(name: str, value, meta: bool = False) -> str:
    """表の1マス。値は必ずエスケープする"""
    if value is None:
        return '<td class="empty">—</td>'
    if SECRET_COLUMN.search(name):
        return f'<td class="empty">{HIDDEN}</td>'
    if isinstance(value, (int, float)):
        if name.endswith('_at') or meta:
            return f'<td>{escape(when(value))}</td>'
        return f'<td class="num">{escape(str(value))}</td>'
    if isinstance(value, bytes):
        return f'<td class="empty">（バイナリ {len(value):,} バイト）</td>'
    text = SECRET_JSON.sub(rf'\1"{HIDDEN}"', str(value))
    if len(text) > SHORT:
        return f'<td><details><summary>{escape(text[:40])}…</summary><pre>{escape(text)}</pre></details></td>'
    return f'<td>{escape(text)}</td>'


def grid(names: list, rows: list) -> str:
    if not rows:
        return '<p class="empty">記録はありません。</p>'
    numeric = {n for i, n in enumerate(names) if not n.endswith('_at') and all(isinstance(r[i], (int, float)) or r[i] is None for r in rows)}
    head = ''.join(f'<th scope="col"{" class=num" if n in numeric else ""}>{escape(COLUMNS.get(n, n))}</th>' for n in names)
    body = ''.join('<tr>' + ''.join(cell(n, r[i], n == 'value' and str(r[0]).endswith('_at')) for i, n in enumerate(names)) + '</tr>' for r in rows)
    return f'<div class="scroll"><table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table></div>'


def label(table: str) -> str:
    return f'{TABLES[table]}（{table}）' if table in TABLES else table


def quoted(table: str) -> str:
    return '"' + table.replace('"', '""') + '"'  # 表の名前は、必ずデータベースの一覧にあるものだけを渡す


class NotFound(Exception):
    pass


class Pages:
    def __init__(self, store, next_at):
        self.store, self.next_at = store, next_at

    def history(self) -> tuple:
        rows, ok = self.store.rows(), self.store.latest_ok()
        out = []
        if rows and rows[0]['status'] == 'failed':
            out.append(f'<p class="alert" role="alert"><strong class="failed">最後の取得は失敗しました。</strong><br>{escape(rows[0]["message"])}</p>')
        soon = self.next_at()
        out.append('<dl>' + ''.join(f'<dt>{k}</dt><dd>{escape(v)}</dd>' for k, v in (
            ('最後に成功した取得', f'{when(ok["finished_at"])}（{ok["remote_name"]}）' if ok else 'まだありません'),
            ('次の自動取得', when(soon) if soon > time.time() else 'まもなく'),
            ('保存先', str(self.store.backups)),
        )) + '</dl><h2>取得の履歴</h2>')
        if not rows:
            return 'バックアップの履歴', ''.join(out) + '<p class="empty">まだ取得していません。</p>'
        body = []
        for r in rows:
            alive = self.store.path(r) is not None
            if alive:
                file = f'<a href="/backup/{r["id"]}">{escape(r["file"])}</a>'
            elif r['status'] == 'ok':
                file = f'<span class="empty">{escape(r["file"])}（{"整理済み" if r["removed_at"] else "ファイルなし"}）</span>'
            else:
                file = '<span class="empty">—</span>'
            integrity = {'ok': '<span class="ok">ok</span>', 'ng': '<span class="failed">異常</span>'}.get(r['integrity'], '<span class="empty">—</span>')
            body.append(f'<tr><td>{escape(when(r["started_at"]))}</td><td>{TRIGGER.get(r["trigger"], "—")}</td><td class="{escape(r["status"])}">{STATUS.get(r["status"], "—")}</td>'
                        f'<td>{file}</td><td class="num">{size(r["size"])}</td><td>{integrity}</td><td>{escape(r["remote_name"] or "—")}</td><td class="text">{escape(r["message"])}</td></tr>')
        head = ''.join(f'<th scope="col"{c}>{n}</th>' for n, c in (('日時', ''), ('種類', ''), ('結果', ''), ('バックアップ', ''), ('大きさ', ' class="num"'), ('検査', ''), ('取得元のファイル', ''), ('説明', '')))
        return 'バックアップの履歴', ''.join(out) + f'<div class="scroll"><table><thead><tr>{head}</tr></thead><tbody>{"".join(body)}</tbody></table></div><p class="empty">新しい順に200件まで表示します。</p>'

    def _open(self, id: int) -> tuple:
        row = self.store.row(id)
        path = self.store.path(row)
        if path is None:
            raise NotFound('このバックアップのファイルはありません（古いものは自動で整理されます）。')
        return row, closing(backup.open_readonly(path))

    @staticmethod
    def _tables(db) -> list:
        return db.execute("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY type, name").fetchall()

    def detail(self, id: int) -> tuple:
        row, opened = self._open(id)
        with opened as db:
            version = db.execute('PRAGMA user_version').fetchone()[0]
            tables = self._tables(db)
            listed = ''.join(f'<tr><td><a href="/backup/{id}/table/{quote(t["name"], safe="")}">{escape(label(t["name"]))}</a></td><td>{"集計" if t["type"] == "view" else "表"}</td><td class="num">{self._count(db, t["name"])}</td></tr>' for t in tables)
            out = ['<nav><a href="/">← 履歴に戻る</a></nav><dl>' + ''.join(f'<dt>{k}</dt><dd>{escape(str(v))}</dd>' for k, v in (
                ('取得した日時', when(row['started_at'])), ('取得元のファイル', row['remote_name']), ('大きさ', size(row['size'])), ('integrity_check', row['integrity']),
                ('SHA-256', row['sha256']), ('構造の版（user_version）', version))) + '</dl>',
                f'<h2>テーブルの一覧</h2><div class="scroll"><table><thead><tr><th scope="col">名前</th><th scope="col">種類</th><th scope="col" class="num">件数</th></tr></thead><tbody>{listed}</tbody></table></div>']
            names = {t['name'] for t in tables}
            for title, table, query in EXCERPTS:
                if table not in names:
                    continue
                try:
                    found = db.execute(query)
                    out.append(f'<h2>{title}</h2>' + grid([c[0] for c in found.description], found.fetchall()))
                except sqlite3.OperationalError:
                    log.warning('抜粋を表示できない構造です: %s', table)
        return row['file'], ''.join(out)

    @staticmethod
    def _count(db, table: str) -> str:
        try:
            return f'{db.execute(f"SELECT COUNT(*) FROM {quoted(table)}").fetchone()[0]:,}'
        except sqlite3.OperationalError:
            return '—'

    def table(self, id: int, name: str, page: int) -> tuple:
        row, opened = self._open(id)
        with opened as db:
            kind = {t['name']: t['type'] for t in self._tables(db)}.get(name)
            if kind is None:
                raise NotFound('この表はありません。')
            total = db.execute(f'SELECT COUNT(*) FROM {quoted(name)}').fetchone()[0]
            pages = max(1, -(-total // PAGE))
            page = min(max(1, page), pages)
            found = db.execute(f'SELECT * FROM {quoted(name)} LIMIT ? OFFSET ?', (PAGE, (page - 1) * PAGE))
            body = grid([c[0] for c in found.description], found.fetchall())
        here = f'/backup/{id}/table/{quote(name, safe="")}'
        links = [f'<a href="{here}?page={p}">{t}</a>' for t, p in (('← 前', page - 1), ('次 →', page + 1)) if 1 <= p <= pages]
        note = '<p class="empty">当日の回数や着席中の時間は、この画面を開いた時刻を基準に計算されます。</p>' if name == 'play_times' else ''
        return f'{label(name)}', (f'<nav><a href="/">履歴</a> ／ <a href="/backup/{id}">{escape(row["file"])}</a></nav>{note}<p>{total:,} 件（{page} / {pages} ページ）</p>{body}<nav>{" ".join(links)}</nav>')


class Viewer:
    """アクセス用の合言葉は起動のたびに作る。画面は、トレイから開いた時の1回だけ使える番号で Cookie を受け取る"""

    def __init__(self, store, next_at):
        self.pages, self._session, self._tickets, self._lock = Pages(store, next_at), secrets.token_urlsafe(32), {}, threading.Lock()
        viewer = self

        class Handler(BaseHTTPRequestHandler):
            timeout = 30

            def do_GET(self):
                viewer.handle(self)

            def version_string(self):
                return config.APP_NAME

            def log_message(self, *args):  # 既定では標準エラーに、1回用の番号を含む URL を書く
                pass

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        self.host = f'127.0.0.1:{self.port}'
        self.cookie = f'backup_{self.port}'  # Cookie はポートを区別しないので、名前で分ける

    def start(self) -> None:
        threading.Thread(target=self.server.serve_forever, name='viewer', daemon=True).start()

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def url(self) -> str:
        ticket, now = secrets.token_urlsafe(32), time.monotonic()
        with self._lock:
            self._tickets = {t: end for t, end in self._tickets.items() if end > now}
            self._tickets[ticket] = now + 60
        return f'http://{self.host}/open?ticket={ticket}'

    def _use(self, ticket: str) -> bool:
        with self._lock:
            return self._tickets.pop(ticket, 0) > time.monotonic()

    def _allowed(self, h) -> bool:
        try:
            jar = SimpleCookie(h.headers.get('Cookie', ''))
        except CookieError:
            return False
        return self.cookie in jar and secrets.compare_digest(jar[self.cookie].value.encode(), self._session.encode())

    def handle(self, h) -> None:
        try:
            self._route(h)
        except NotFound as e:
            self._send(h, 404, '見つかりません', f'<p>{escape(str(e))}</p><nav><a href="/">← 履歴に戻る</a></nav>')
        except OSError:  # ブラウザが途中で閉じた時など
            log.debug('接続が切れました')
        except Exception:
            log.exception('画面の表示のエラー')
            self._send(h, 500, '表示できませんでした', '<p>ログを確かめてください。</p><nav><a href="/">← 履歴に戻る</a></nav>')

    def _route(self, h) -> None:
        if h.headers.get('Host') != self.host:  # DNS リバインディングへの対策
            return self._send(h, 403, '開けません', '<p>接続先が正しくありません。</p>')
        url = urlsplit(h.path)
        query = parse_qs(url.query)
        if url.path == '/open' and self._use(query.get('ticket', [''])[0]):
            h.send_response(303)
            h.send_header('Location', '/')
            h.send_header('Set-Cookie', f'{self.cookie}={self._session}; Path=/; HttpOnly; SameSite=Strict')
            h.send_header('Cache-Control', 'no-store')
            h.send_header('Content-Length', '0')
            return h.end_headers()
        if url.path == '/style.css':
            return self._write(h, 200, 'text/css; charset=utf-8', STYLE)
        if not self._allowed(h):
            return self._send(h, 403, '開けません', '<p>タスクトレイのアイコンをクリックして、開き直してください。</p>')
        if url.path == '/':
            return self._send(h, 200, *self.pages.history())
        m = re.fullmatch(r'/backup/(\d{1,15})(?:/table/([^/]+))?', url.path)
        if not m:
            raise NotFound('このページはありません。')
        if m[2] is None:
            return self._send(h, 200, *self.pages.detail(int(m[1])))
        page = query.get('page', ['1'])[0]
        return self._send(h, 200, *self.pages.table(int(m[1]), unquote(m[2]), int(page) if re.fullmatch(r'\d{1,9}', page) else 1))

    def _send(self, h, status: int, title: str, body: str) -> None:
        self._write(h, status, 'text/html; charset=utf-8', f'<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
                    f'<title>{escape(title)} - SlotServer バックアップ</title><link rel="stylesheet" href="/style.css"></head><body><h1>{escape(title)}</h1>{body}</body></html>')

    @staticmethod
    def _write(h, status: int, kind: str, text: str) -> None:
        data = text.encode('utf-8', 'replace')
        h.send_response(status)
        for k, v in (('Content-Type', kind), ('Content-Length', str(len(data))), ('Cache-Control', 'no-store'), ('X-Content-Type-Options', 'nosniff'), ('Referrer-Policy', 'no-referrer'),
                     ('Content-Security-Policy', "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")):
            h.send_header(k, v)
        h.end_headers()
        h.wfile.write(data)
