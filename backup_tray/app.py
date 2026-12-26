"""サーバーの SQLite のバックアップを定期的に取得する、タスクトレイの常駐アプリ。使い方：docs/backup-tray.md

起動: pythonw backup_tray/app.py [--data-dir フォルダー]
"""
import argparse
import hashlib
import logging
import logging.handlers
import os
import subprocess
import sys
import threading
import time
import winreg
from datetime import datetime
from pathlib import Path

import config
import tray
from scheduler import Scheduler
from store import Store
from viewer import Viewer, when

log = logging.getLogger('App')
TITLE = 'SlotServer バックアップ'
RUN_KEY = r'Software\Microsoft\Windows\CurrentVersion\Run'


class Formatter(logging.Formatter):
    def format(self, r):
        at = datetime.fromtimestamp(r.created).astimezone().isoformat(timespec='milliseconds')
        level = {'WARNING': 'W', 'INFO': 'I', 'DEBUG': 'D'}.get(r.levelname, 'E')
        text = r.getMessage() + (' | ' + self.formatException(r.exc_info) if r.exc_info else '')
        return f'{at} [{level}] [{r.name}] ' + ' / '.join(text.splitlines()) + f' {r.filename}（{r.lineno}）'


def setup_log(data_dir: Path) -> Path:
    path = data_dir / 'app.log'
    handler = logging.handlers.RotatingFileHandler(path, maxBytes=1024 * 1024, backupCount=3, encoding='utf-8')
    handler.setFormatter(Formatter())
    logging.basicConfig(level=logging.INFO, handlers=[handler])
    sys.excepthook = lambda *e: log.critical('予期しないエラー', exc_info=e)
    threading.excepthook = lambda a: log.critical('スレッドの予期しないエラー', exc_info=(a.exc_type, a.exc_value, a.exc_traceback))
    return path


class Autostart:
    """サインインの時の自動起動（利用者ごとの Run キー）"""

    def __init__(self, data_dir: Path, key: str = RUN_KEY):
        self.key = key
        command = [str(Path(sys.executable).with_name('pythonw.exe')), str(Path(__file__).resolve())]
        if data_dir != config.default_data_dir():
            command += ['--data-dir', str(data_dir)]
        self.command = subprocess.list2cmdline(command)

    def enabled(self) -> bool:
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.key) as k:
                return winreg.QueryValueEx(k, config.APP_NAME)[0] == self.command
        except FileNotFoundError:
            return False

    def toggle(self) -> None:
        on = self.enabled()
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, self.key) as k:
            if on:
                winreg.DeleteValue(k, config.APP_NAME)
            else:
                winreg.SetValueEx(k, config.APP_NAME, 0, winreg.REG_SZ, self.command)
        log.info('自動起動を%sにしました', 'オフ' if on else 'オン')


class App:
    def __init__(self, data_dir: Path, name: str):
        self.data_dir, self.store, self.autostart = data_dir, Store(data_dir), Autostart(data_dir)
        self.scheduler = Scheduler(self.store, self.fetched)
        self.viewer = Viewer(self.store, self.scheduler.next_at)
        self.tray = tray.Tray(name, TITLE, self.menu)
        rows = self.store.rows(1)
        self.failing = bool(rows) and rows[0]['status'] == 'failed'
        self.show_state()

    def menu(self) -> list:
        return [('バックアップの確認画面を開く(&O)', self.open, False), ('今すぐ取得(&F)', self.scheduler.fetch_now, False), None,
                ('設定のフォルダーを開く(&S)', lambda: os.startfile(self.data_dir), False),
                ('サインイン時に自動で起動(&A)', self.autostart.toggle, self.autostart.enabled()), None, ('終了(&X)', self.tray.close, False)]

    def open(self) -> None:
        os.startfile(self.viewer.url())

    def show_state(self) -> None:
        ok = self.store.latest_ok()
        self.tray.update(self.failing, ('取得に失敗しています。' if self.failing else '') + f'最後の成功: {when(ok["finished_at"]) if ok else "まだありません"}')

    def fetched(self, row, manual: bool) -> None:
        """自動の失敗は、続いている間に何度も知らせない（アイコンは赤いまま）"""
        before, self.failing = self.failing, row['status'] == 'failed'
        self.show_state()
        if self.failing:
            if manual or not before:
                self.tray.notify('バックアップを取得できませんでした', row['message'], error=True)
        elif manual or before:
            self.tray.notify('バックアップを取得しました' if row['status'] == 'ok' else 'バックアップは最新です', row['file'] or row['message'])

    def run(self) -> None:
        self.viewer.start()
        self.scheduler.start()
        log.info('起動しました')
        try:
            self.tray.run()
        finally:
            self.scheduler.stop()
            self.viewer.stop()
            log.info('終了しました')


def main() -> int:
    parser = argparse.ArgumentParser(description=TITLE)
    parser.add_argument('--data-dir', type=Path, help='設定・バックアップ・履歴・ログを置くフォルダー')
    data_dir = (parser.parse_args().data_dir or config.default_data_dir()).resolve()
    log_path = None
    try:
        data_dir.mkdir(parents=True, exist_ok=True)
        name = f'{config.APP_NAME}-{hashlib.sha256(os.path.normcase(data_dir).encode()).hexdigest()[:16]}'
        if not tray.single_instance(name):
            # 先に起動した方が準備中のことがあるので、少し待つ
            for _ in range(20):
                if tray.ask_open(name):
                    return 0
                time.sleep(0.25)
            tray.error_box('すでに起動していますが、応答がありません。')
            return 1
        log_path = setup_log(data_dir)
        App(data_dir, name).run()
        return 0
    except Exception:
        log.exception('続けられないエラー')
        tray.error_box('予期しないエラーで終了しました。' + (f'\nログ: {log_path}' if log_path else ''))
        return 1


if __name__ == '__main__':
    sys.exit(main())
