"""取得したバックアップの検査・保存・世代の整理と、取得の履歴（history.db）"""
import hashlib
import logging
import os
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path

import config
import sources

log = logging.getLogger('Backup')
SYNC = 'FULL'     # 履歴の書き込みの確実さ（テストでは、速くするために OFF にする）
KEEP_ROWS = 1000  # ファイルの無い履歴（失敗・変化なし・整理済み）を残す件数


class CheckError(Exception):
    """取得したファイルが、正常なデータベースでない"""


def open_readonly(path: Path) -> sqlite3.Connection:
    """バックアップを読み取り専用で開く。immutable：WAL の印が残るファイルでも、-wal・-shm を作らない"""
    db = sqlite3.connect(path.resolve().as_uri() + '?mode=ro&immutable=1', uri=True)
    db.row_factory = sqlite3.Row
    db.execute('PRAGMA query_only = ON')
    db.execute('PRAGMA trusted_schema = OFF')
    return db


def check(path: Path, size: int) -> None:
    actual = path.stat().st_size if path.exists() else 0
    if actual != size:
        raise CheckError(f'大きさが取得元と違います（{actual} / {size} バイト）。')
    with path.open('rb') as f:  # 空のファイルも SQLite では正常なデータベースになるので、先頭の印も見る
        if f.read(16) != b'SQLite format 3\0':
            raise CheckError('SQLite のファイルではありません。')
    try:
        with closing(open_readonly(path)) as db:
            result = db.execute('PRAGMA integrity_check').fetchone()[0]
            tables = db.execute("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'").fetchone()[0]
    except sqlite3.DatabaseError as e:
        raise CheckError('データベースが壊れています（integrity_check を実行できません）。') from e
    if result != 'ok':
        raise CheckError('データベースが壊れています（integrity_check が ok になりません）。')
    if tables == 0:
        raise CheckError('データベースに表がありません。')


class Store:
    def __init__(self, data_dir: Path, make_source=sources.create):
        self.data_dir, self.backups, self.partial = data_dir, data_dir / 'backups', data_dir / 'partial'
        self.make_source, self.config_path = make_source, data_dir / 'config.json'
        self._busy = threading.Lock()
        for d in (self.backups, self.partial):
            d.mkdir(parents=True, exist_ok=True)
        for f in self.partial.iterdir():  # 前回の途中で終わったもの
            try:
                f.unlink()
            except OSError:  # 終了の直後で、sftp がまだ書いている時。次の起動で消す
                log.warning('途中のファイルを消せませんでした: %s', f.name)
        with closing(self._history()) as db, db:
            db.execute('''CREATE TABLE IF NOT EXISTS fetches(id INTEGER PRIMARY KEY AUTOINCREMENT, started_at REAL NOT NULL, finished_at REAL NOT NULL,
                trigger TEXT NOT NULL, status TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', remote_name TEXT, remote_stamp TEXT,
                file TEXT, size INTEGER, sha256 TEXT, integrity TEXT, removed_at REAL)''')

    def _history(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.data_dir / 'history.db', timeout=10)
        db.row_factory = sqlite3.Row
        db.execute(f'PRAGMA synchronous = {SYNC}')
        return db

    def rows(self, limit: int = 200) -> list:
        with closing(self._history()) as db:
            return db.execute('SELECT * FROM fetches ORDER BY id DESC LIMIT ?', (limit,)).fetchall()

    def row(self, id: int):
        with closing(self._history()) as db:
            return db.execute('SELECT * FROM fetches WHERE id = ?', (id,)).fetchone()

    def latest_ok(self):
        with closing(self._history()) as db:
            return db.execute("SELECT * FROM fetches WHERE status = 'ok' ORDER BY id DESC LIMIT 1").fetchone()

    def path(self, row):
        """その回のバックアップのファイル。整理済みや、外から消された時は None"""
        if row is None or row['status'] != 'ok' or row['removed_at'] is not None:
            return None
        path = self.backups / row['file']
        return path if path.is_file() else None

    def fetch(self, trigger: str):
        """1回取得して、履歴の行を返す。ほかの取得の途中なら、何もせず None"""
        if not self._busy.acquire(blocking=False):
            return None
        try:
            return self._fetch(trigger)
        finally:
            self._busy.release()

    def _fetch(self, trigger: str):
        r = {'started_at': time.time(), 'trigger': trigger, 'status': 'failed', 'message': '', 'remote_name': None, 'remote_stamp': None,
             'file': None, 'size': None, 'sha256': None, 'integrity': None}
        partial = self.partial / f'{time.time_ns()}.tmp'
        final = keep = None
        try:
            cfg = config.load(self.config_path)
            keep = cfg.keep
            source = self.make_source(cfg.source, cfg.timeout_seconds)
            remote = sources.newest(source.list(), cfg.file_prefix)
            r.update(remote_name=remote.name, remote_stamp=remote.stamp)
            last = self.latest_ok()
            if self.path(last) and (last['remote_name'], last['remote_stamp']) == (remote.name, remote.stamp):
                r.update(status='unchanged', message='取得元に新しいバックアップはありません。')
            else:
                source.download(remote, partial)
                r['size'] = partial.stat().st_size if partial.exists() else 0
                try:
                    check(partial, remote.size)
                except CheckError:
                    r['integrity'] = 'ng'
                    raise
                r['integrity'] = 'ok'
                with partial.open('rb') as f:
                    r['sha256'] = hashlib.file_digest(f, 'sha256').hexdigest()
                final = self._new_path(cfg.file_prefix, r['started_at'])
                os.replace(partial, final)
                r.update(status='ok', file=final.name)
        except (config.ConfigError, sources.SourceError, CheckError) as e:
            r['message'] = str(e)
            log.warning('取得に失敗しました: %s', e)
        except Exception as e:  # ディスクの不足など。履歴に残し、常駐は続ける
            r['message'] = f'予期しないエラーで取得できませんでした（{type(e).__name__}）。ログを確かめてください。'
            log.exception('取得中の予期しないエラー')
        finally:
            partial.unlink(missing_ok=True)
        try:
            id = self._record(r)
        except Exception:
            if final:
                final.unlink(missing_ok=True)  # 履歴に無いバックアップを残さない
            raise
        if r['status'] == 'ok':
            log.info('取得しました: %s（%d バイト、integrity_check ok）', r['file'], r['size'])
            self._prune(keep)
        return self.row(id)

    def _new_path(self, prefix: str, now: float) -> Path:
        stem = f'{prefix}-{time.strftime("%Y%m%d-%H%M%S", time.localtime(now))}'
        path, n = self.backups / f'{stem}.db', 1
        while path.exists():
            n += 1
            path = self.backups / f'{stem}-{n}.db'
        return path

    def _record(self, r: dict) -> int:
        r = {**r, 'finished_at': time.time()}
        with closing(self._history()) as db, db:
            id = db.execute(f'INSERT INTO fetches({", ".join(r)}) VALUES({", ".join("?" * len(r))})', list(r.values())).lastrowid
            db.execute("""DELETE FROM fetches WHERE (status <> 'ok' OR removed_at IS NOT NULL) AND id NOT IN
                (SELECT id FROM fetches WHERE status <> 'ok' OR removed_at IS NOT NULL ORDER BY id DESC LIMIT ?)""", (KEEP_ROWS,))
        return id

    def _prune(self, keep: int) -> None:
        """新しい順に keep 個を残す。履歴の行は残し、整理した時刻を付ける"""
        with closing(self._history()) as db:
            old = db.execute("SELECT id, file FROM fetches WHERE status = 'ok' AND removed_at IS NULL ORDER BY id DESC LIMIT -1 OFFSET ?", (keep,)).fetchall()
            for r in old:
                try:
                    (self.backups / r['file']).unlink(missing_ok=True)
                except OSError:  # 開かれている時など。次の取得の後に、もう一度消す
                    log.warning('古いバックアップを消せませんでした: %s', r['file'])
                    continue
                with db:
                    db.execute('UPDATE fetches SET removed_at = ? WHERE id = ?', (time.time(), r['id']))
                log.info('古いバックアップを整理しました: %s', r['file'])
