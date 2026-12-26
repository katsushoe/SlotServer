"""バックアップの常駐アプリのテスト。使い捨てのフォルダーとデータベースを使い、サーバーには接続しない。

実行: python backup_tray/tests/test_backup_tray.py（SlotServer.php で見本のデータベースを作るため、php も必要）
"""
import http.client
import json
import logging
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import winreg
from contextlib import closing
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.dont_write_bytecode = True
import app
import config
import sources
import store as backup
from scheduler import RETRY, Scheduler
from viewer import Viewer

logging.disable(logging.CRITICAL)
backup.SYNC = 'OFF'  # 使い捨てなので、ディスクへの同期を待たない
BASE = Path(tempfile.mkdtemp(prefix='backup-tray-'))
LEASE = 'a1b2c3d4' * 4
EVIL = '<script>alert("x")</script>'


def make_sample() -> Path:
    """本物の SlotServer.php で作る（版が変わって構造が変わった時に気付けるように）"""
    path = BASE / 'sample.db'
    php = 'require $argv[1]; new SlotServer($argv[2]);'
    subprocess.run(['php', '-r', php, str(HERE.parents[1] / 'php' / 'SlotServer.php'), str(path)], check=True, capture_output=True, timeout=60)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('PRAGMA synchronous = OFF')
        now = int(time.time())
        db.execute('UPDATE machines SET user_id = 1, user_name = ?, lease = ?, played_at = ?, games = 7, state = ? WHERE no = 10', (EVIL, LEASE, now, json.dumps({'last': {'lease': LEASE}, 'n': 3, 'pad': 'x' * 100})))
        db.execute('INSERT INTO players VALUES(1, ?, ?, ?)', (EVIL, '{}', now))
        db.executemany('INSERT INTO wins(no, user_id, name, type, games, created_at) VALUES(10, 1, ?, ?, 5, ?)', [(EVIL, 'big', now)] * 150)
    with closing(sqlite3.connect(path)) as db:
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    return path


SAMPLE = make_sample()


class Case(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(dir=BASE))
        self.remote, self.data = self.dir / 'remote', self.dir / 'data'
        self.remote.mkdir()
        self.data.mkdir()
        self.configure()
        self.store = backup.Store(self.data)

    def configure(self, **values):
        (self.data / 'config.json').write_text(json.dumps({'source': {'type': 'folder', 'path': str(self.remote)}, 'interval_minutes': 60, 'keep': 3, **values}), encoding='utf-8')

    def put(self, day: int, source: Path = SAMPLE) -> Path:
        return Path(shutil.copyfile(source, self.remote / f'slot-202612{day:02}.db'))

    def files(self) -> list:
        return sorted(p.name for p in self.store.backups.iterdir())

    def assertFailed(self, row, word: str):
        self.assertEqual(row['status'], 'failed')
        self.assertIn(word, row['message'])
        self.assertEqual(list(self.store.partial.iterdir()), [])


class StoreTest(Case):
    def test_fetch_newest_ok(self):
        self.put(24)
        self.put(25)
        (self.remote / 'slot-20261226.db.tmp').write_bytes(b'x')
        (self.remote / 'online-20261227.db').write_bytes(b'x')
        row = self.store.fetch('manual')
        self.assertEqual((row['status'], row['remote_name'], row['integrity'], row['trigger']), ('ok', 'slot-20261225.db', 'ok', 'manual'))
        self.assertEqual(self.files(), [row['file']])
        self.assertEqual(self.store.path(row).read_bytes(), SAMPLE.read_bytes())

    def test_unchanged_then_updated(self):
        path = self.put(25)
        self.store.fetch('auto')
        self.assertEqual(self.store.fetch('auto')['status'], 'unchanged')
        self.assertEqual(len(self.files()), 1)
        os.utime(path, (1, 1))
        self.assertEqual(self.store.fetch('auto')['status'], 'ok')

    def test_fetch_again_when_local_file_is_lost(self):
        self.put(25)
        self.store.path(self.store.fetch('auto')).unlink()
        self.assertEqual(self.store.fetch('auto')['status'], 'ok')

    def test_corrupt_files_are_rejected(self):
        good = SAMPLE.read_bytes()
        page = 4096
        broken = {
            'empty': b'', 'not sqlite': b'<html>' * 2000, 'truncated': good[:len(good) // 2],
            'zeroed pages': good[:page] + bytes(len(good) - page), 'garbage': good[:page] + os.urandom(len(good) - page),
        }
        for name, data in broken.items():
            with self.subTest(name):
                path = self.remote / 'slot-20261225.db'
                path.write_bytes(data)
                row = self.store.fetch('auto')
                self.assertFailed(row, '')
                self.assertEqual(row['integrity'], 'ng')
                self.assertEqual(self.files(), [])

    def test_partial_download_is_rejected(self):
        self.put(25)

        class Cut(sources.FolderSource):
            def download(self, file, target):
                target.write_bytes(SAMPLE.read_bytes()[:-4096])
        store = backup.Store(self.data, lambda s, t: Cut(s['path']))
        self.assertFailed(store.fetch('auto'), '大きさが')
        self.assertEqual(self.files(), [])

    def test_failure_keeps_previous_backup(self):
        self.put(25)
        first = self.store.fetch('auto')
        (self.remote / 'slot-20261226.db').write_bytes(b'broken')
        self.assertFailed(self.store.fetch('auto'), '')
        self.assertEqual(self.files(), [first['file']])
        self.assertEqual(self.store.latest_ok()['id'], first['id'])

    def test_missing_source_and_unexpected_error(self):
        self.assertFailed(self.store.fetch('auto'), '日次バックアップ')
        shutil.rmtree(self.remote)
        self.assertFailed(self.store.fetch('auto'), 'フォルダーを読めません')

        def explode(*_):
            raise RuntimeError('secret-host')
        row = backup.Store(self.data, explode).fetch('auto')
        self.assertFailed(row, 'RuntimeError')
        self.assertNotIn('secret-host', row['message'])

    def test_generations(self):
        rows = []
        for day in range(1, 6):
            self.put(day)
            rows.append(self.store.fetch('auto'))
        self.assertEqual(self.files(), sorted(r['file'] for r in rows[2:]))
        self.assertIsNotNone(self.store.row(rows[0]['id'])['removed_at'])
        self.assertIsNone(self.store.path(self.store.row(rows[0]['id'])))
        self.configure(keep=1)  # 設定の変更は、再起動しなくても次の取得から効く
        self.put(6)
        last = self.store.fetch('auto')
        self.assertEqual(self.files(), [last['file']])

    def test_no_two_fetches_at_once(self):
        self.put(25)
        entered, leave = threading.Event(), threading.Event()

        class Slow(sources.FolderSource):
            def list(self):
                entered.set()
                leave.wait(10)
                return super().list()
        store = backup.Store(self.data, lambda s, t: Slow(s['path']))
        t = threading.Thread(target=store.fetch, args=('auto',))
        t.start()
        self.assertTrue(entered.wait(10))
        self.assertIsNone(store.fetch('manual'))
        leave.set()
        t.join(10)
        self.assertEqual(len(store.rows()), 1)

    def test_leftover_is_removed_at_start(self):
        (self.store.partial / 'old.tmp').write_bytes(b'x')
        backup.Store(self.data)
        self.assertEqual(list(self.store.partial.iterdir()), [])


class SchedulerTest(Case):
    def setUp(self):
        super().setUp()
        self.now, self.seen = time.time(), []
        self.scheduler = Scheduler(self.store, lambda r, m: self.seen.append((r['status'], m)), lambda: self.now, tick=0.05)

    def test_interval(self):
        self.put(25)
        self.assertTrue(self.scheduler.run_pending(), 'first run is immediate')
        self.assertFalse(self.scheduler.run_pending())
        self.now += 59 * 60
        self.assertFalse(self.scheduler.run_pending())
        self.now += 2 * 60
        self.assertTrue(self.scheduler.run_pending())
        self.assertEqual(self.seen, [('ok', False), ('unchanged', False)])

    def test_retry_after_failure(self):
        self.assertTrue(self.scheduler.run_pending())
        self.now += RETRY - 5
        self.assertFalse(self.scheduler.run_pending())
        self.now += 10
        self.put(25)
        self.assertTrue(self.scheduler.run_pending())
        self.assertEqual(self.seen, [('failed', False), ('ok', False)])

    def test_thread_runs_auto_and_manual(self):
        self.put(25)
        self.scheduler.start()
        self.addCleanup(self.scheduler.stop)
        self.wait(1)
        self.scheduler.fetch_now()
        self.wait(2)
        self.assertEqual(self.seen, [('ok', False), ('unchanged', True)])

    def wait(self, n):
        end = time.monotonic() + 10
        while len(self.seen) < n and time.monotonic() < end:
            time.sleep(0.02)


class ConfigTest(Case):
    def test_sample_is_created_and_reported(self):
        (self.data / 'config.json').unlink()
        self.assertFailed(self.store.fetch('auto'), 'source.host が入力されていません')
        self.assertEqual(json.loads((self.data / 'config.json').read_text(encoding='utf-8')), config.SAMPLE)

    def test_bad_values(self):
        key = self.dir / 'key'
        key.write_text('dummy')
        sftp = {'type': 'sftp', 'host': 'example.com', 'user': 'reader', 'identity_file': str(key), 'known_hosts_file': str(key), 'remote_dir': '/backups'}
        self.configure(source=sftp)
        self.assertEqual(config.load(self.data / 'config.json').source['port'], 22)
        bad = [{'interval_minutes': 0}, {'keep': 0}, {'keep': True}, {'keep': '3'}, {'file_prefix': '../x'}, {'source': {'type': 'ftp'}}, {'source': None}]
        bad += [{'source': {**sftp, **v}} for v in ({'host': '-oProxyCommand=x'}, {'user': '-x'}, {'user': ''}, {'remote_dir': '/a"\nrm x'}, {'remote_dir': 'relative'}, {'port': 0}, {'identity_file': 'missing'})]
        for values in bad:
            with self.subTest(values), self.assertRaises(config.ConfigError):
                self.configure(**values)
                config.load(self.data / 'config.json')
        (self.data / 'config.json').write_text('{', encoding='utf-8')
        with self.assertRaises(config.ConfigError):
            config.load(self.data / 'config.json')


def local_sftp():
    """通信をせずに、本物の sftp のクライアントとサーバーをつなぐ（サーバーは Git for Windows のもの）"""
    client = Path(os.environ['SystemRoot']) / 'System32' / 'OpenSSH' / 'sftp.exe'
    git = shutil.which('git')
    server = next((s for p in (Path(git).parents if git else ()) if (s := p / 'usr' / 'lib' / 'ssh' / 'sftp-server.exe').is_file()), None)
    return (client, server) if client.is_file() and server else None


class SftpTest(Case):
    def source(self, command, folder='/x'):
        return sources.SftpSource({'remote_dir': folder}, 20, command)

    def test_real_sftp_client(self):
        found = local_sftp()
        if not found:
            self.skipTest('sftp-server.exe が無い')
        self.put(24)
        self.put(25)
        drive, rest = os.path.splitdrive(self.remote.resolve())
        folder = f'/{drive[0].lower()}{rest}'.replace('\\', '/')
        server = str(found[1]).replace('\\', '/')
        if ' ' in server:  # -D は空白で区切られるので、短い名前を使う
            import ctypes
            short = ctypes.create_unicode_buffer(260)
            ctypes.windll.kernel32.GetShortPathNameW(str(found[1]), short, 260)
            server = short.value.replace('\\', '/')
        command = [str(found[0]), '-q', '-b', '-', '-D', server]
        store = backup.Store(self.data, lambda s, t: self.source(command, folder))
        row = store.fetch('manual')
        self.assertEqual((row['status'], row['remote_name']), ('ok', 'slot-20261225.db'), row['message'])
        self.assertEqual(store.path(row).read_bytes(), SAMPLE.read_bytes())
        self.assertEqual(store.fetch('manual')['status'], 'unchanged')
        gone = backup.Store(self.data, lambda s, t: self.source(command, folder + '/none'))
        self.assertFailed(gone.fetch('manual'), 'フォルダーかファイルがありません')

    def test_errors_do_not_leak_the_server(self):
        for text, word in (('reader@secret.example.com: Permission denied (publickey).', '認証'), ('Host key verification failed. secret.example.com', '鍵が known_hosts'), ('secret.example.com ???', '取得できません')):
            command = [sys.executable, '-c', f'import sys; sys.stderr.write({text!r}); sys.exit(255)']
            with self.subTest(text), self.assertRaises(sources.SourceError) as e:
                self.source(command).list()
            self.assertIn(word, str(e.exception))
            self.assertNotIn('secret', str(e.exception))

    def test_timeout(self):
        s = sources.SftpSource({'remote_dir': '/x'}, 1, [sys.executable, '-c', 'import time; time.sleep(30)'])
        with self.assertRaisesRegex(sources.SourceError, '時間切れ'):
            s.list()

    def test_command_is_strict(self):
        c = sources.SftpSource._command({'host': 'example.com', 'port': 2222, 'user': 'reader', 'identity_file': 'k', 'known_hosts_file': 'h'})
        for option in ('BatchMode=yes', 'StrictHostKeyChecking=yes', 'IdentitiesOnly=yes', 'UserKnownHostsFile="h"'):
            self.assertIn(option, c)
        self.assertEqual(c[-2:], ['--', 'reader@example.com'])


class ViewerTest(Case):
    def setUp(self):
        super().setUp()
        self.put(25)
        self.row = self.store.fetch('manual')
        self.viewer = Viewer(self.store, lambda: 0)
        self.viewer.start()
        self.addCleanup(self.viewer.stop)
        self.cookie = None

    def get(self, path, method='GET', **headers):
        c = http.client.HTTPConnection('127.0.0.1', self.viewer.port, timeout=10)
        try:
            c.request(method, path, headers={**({'Cookie': self.cookie} if self.cookie else {}), **headers})
            r = c.getresponse()
            return r.status, r.read().decode(), r.headers
        finally:
            c.close()

    def login(self):
        status, _, headers = self.get(self.viewer.url().split(self.viewer.host)[1])
        self.assertEqual((status, headers['Location']), (303, '/'))
        self.assertIn('HttpOnly; SameSite=Strict', headers['Set-Cookie'])
        self.cookie = headers['Set-Cookie'].split(';')[0]

    def test_access_control(self):
        self.assertEqual(self.viewer.server.server_address[0], '127.0.0.1')
        for path in ('/', f'/backup/{self.row["id"]}', '/open?ticket=wrong'):
            self.assertEqual(self.get(path)[0], 403, path)
        path = self.viewer.url().split(self.viewer.host)[1]
        self.assertEqual(self.get(path)[0], 303)
        self.assertEqual(self.get(path)[0], 403, 'a ticket works only once')
        self.login()
        self.assertEqual(self.get('/')[0], 200)
        self.assertEqual(self.get('/', Host='evil.example.com')[0], 403)
        self.assertEqual(self.get('/', method='POST')[0], 501)

    def test_history(self):
        self.put(26).write_bytes(b'broken')
        self.store.fetch('auto')
        self.login()
        _, html, headers = self.get('/')
        for word in (self.row['file'], '最後の取得は失敗しました', 'slot-20261226.db', '成功', '失敗', '手動', '自動', '異常'):
            self.assertIn(word, html)
        self.assertIn("default-src 'none'", headers['Content-Security-Policy'])

    def test_detail_and_tables(self):
        self.login()
        before = self.store.path(self.row).read_bytes()
        base = f'/backup/{self.row["id"]}'
        status, html, _ = self.get(base)
        self.assertEqual(status, 200)
        for word in ('machines', 'wins', 'players', 'sits', 'play_times', self.row['sha256'], '最近の大当たり', '遊ばれている台', '最近のプレイヤー', '&lt;script&gt;'):
            self.assertIn(word, html)
        pages = [html]
        for table in re.findall(r'/table/(\w+)"', html):
            status, body, _ = self.get(f'{base}/table/{table}')
            self.assertEqual(status, 200, table)
            pages.append(body)
        self.assertEqual(len(pages), 7)
        for page in pages:
            self.assertNotIn('<script', page)
            self.assertNotIn(LEASE, page, 'the lease must stay hidden')
        self.assertIn('150 件（2 / 2 ページ）', self.get(f'{base}/table/wins?page=2')[1])
        self.assertIn('150 件（2 / 2 ページ）', self.get(f'{base}/table/wins?page=99')[1])
        self.assertEqual(self.store.path(self.row).read_bytes(), before)
        self.assertEqual(self.files(), [self.row['file']], 'no -wal or -shm')

    def test_not_found(self):
        self.login()
        for path in ('/x', '/backup/999', '/backup/1/table/sqlite_master', '/backup/1/table/x%22%3B--', '/backup/../config.json', '/backup/9999999999999999999'):
            self.assertEqual(self.get(path)[0], 404, path)

    def test_backup_is_opened_readonly(self):
        with closing(backup.open_readonly(self.store.path(self.row))) as db, self.assertRaises(sqlite3.OperationalError):
            db.execute('DELETE FROM wins')


class AutostartTest(unittest.TestCase):
    def test_toggle(self):
        key = r'Software\SlotServerBackupTest'
        self.addCleanup(winreg.DeleteKey, winreg.HKEY_CURRENT_USER, key)
        a = app.Autostart(BASE / 'a b', key)
        self.assertFalse(a.enabled())
        a.toggle()
        self.assertTrue(a.enabled())
        self.assertIn('pythonw.exe', a.command)
        self.assertIn(f'"{BASE / "a b"}"', a.command)
        a.toggle()
        self.assertFalse(a.enabled())


if __name__ == '__main__':
    try:
        unittest.main(verbosity=2)
    finally:
        shutil.rmtree(BASE, ignore_errors=True)
