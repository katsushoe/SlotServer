"""サーバーが作った日次バックアップ（例: slot-20261225.db）の取得元。読むだけで、取得元には何も書かない"""
import os
import re
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path


class SourceError(Exception):
    """利用者に見せてよい文だけを入れる（ホスト名などの値は入れない）"""


@dataclass(frozen=True)
class RemoteFile:
    name: str
    size: int
    stamp: str  # 大きさと更新時刻。同じ名前のファイルが作り直されたことを見分ける


def newest(files: list, prefix: str) -> RemoteFile:
    """作りかけ（.tmp）やほかのファイルを除き、日付が最も新しいもの"""
    daily = [f for f in files if re.fullmatch(re.escape(prefix) + r'-\d{8}\.db', f.name)]
    if not daily:
        raise SourceError('取得元に、日次バックアップのファイルがありません。')
    return max(daily, key=lambda f: f.name)


class FolderSource:
    """この PC から見えるフォルダー"""

    def __init__(self, path: str):
        self.path = Path(path)

    def list(self) -> list:
        try:
            return [RemoteFile(e.name, e.stat().st_size, f'{e.stat().st_size} {e.stat().st_mtime_ns}') for e in os.scandir(self.path) if e.is_file()]
        except OSError as e:
            raise SourceError('取得元のフォルダーを読めません。') from e

    def download(self, file: RemoteFile, target: Path) -> None:
        try:
            shutil.copyfile(self.path / file.name, target)
        except OSError as e:
            raise SourceError('取得元のファイルをコピーできません。') from e


class SftpSource:
    """Windows 標準の sftp.exe で取得する。鍵だけで接続し、known_hosts に無いサーバーには接続しない"""

    REASONS = (
        ('host key verification failed', 'サーバーの鍵が known_hosts と一致しないため、接続を中止しました。'),
        ('permission denied (', 'サーバーの認証に失敗しました（ユーザー名か鍵が正しくありません）。'),
        ('permission denied', 'サーバーのバックアップを読む許可がありません。'),
        ('not found', 'サーバーにバックアップのフォルダーかファイルがありません。'),
        ('no such file', 'サーバーにバックアップのフォルダーかファイルがありません。'),
        ('could not resolve', 'サーバーの名前を解決できません（ネットワークを確かめてください）。'),
        ('timed out', 'サーバーへの接続が時間切れになりました。'),
        ('connection refused', 'サーバーが接続を断りました。'),
    )

    def __init__(self, source: dict, timeout: int, command: list = None):
        self.remote_dir, self.timeout = source['remote_dir'], timeout
        self.command = command or self._command(source)

    @staticmethod
    def _command(s: dict) -> list:
        exe = Path(os.environ.get('SystemRoot', '')) / 'System32' / 'OpenSSH' / 'sftp.exe'
        found = str(exe) if exe.is_file() else shutil.which('sftp')
        if not found:
            raise SourceError('sftp が見つかりません（Windows の「OpenSSH クライアント」を入れてください）。')
        # -F none：利用者の ssh の設定に左右されないようにする
        return [found, '-q', '-F', 'none', '-b', '-', '-P', str(s['port']), '-i', s['identity_file'],
                '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes',
                '-o', f'UserKnownHostsFile="{s["known_hosts_file"]}"', '-o', 'ConnectTimeout=20',
                '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '--', f'{s["user"]}@{_bracket(s["host"])}']

    def _run(self, lines: list, cwd: Path = None) -> str:
        try:
            r = subprocess.run(self.command, input='\n'.join(lines) + '\n', capture_output=True, encoding='utf-8', errors='replace',
                               timeout=self.timeout, cwd=cwd, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        except subprocess.TimeoutExpired as e:
            raise SourceError('サーバーとの通信が時間切れになりました。') from e
        except OSError as e:
            raise SourceError('sftp を起動できません。') from e
        if r.returncode != 0:
            # sftp の出力には接続先が入ることがあるので、決まった文に置き換える
            text = r.stderr.lower()
            raise SourceError(next((m for key, m in self.REASONS if key in text), 'サーバーから取得できませんでした。') + f'（sftp 終了コード {r.returncode}）')
        return r.stdout

    def list(self) -> list:
        files = []
        for line in self._run([f'cd "{self.remote_dir}"', 'ls -ln']).splitlines():
            part = line.split(None, 8)  # 権限 リンク数 所有者 グループ 大きさ 月 日 時刻 名前
            if len(part) == 9 and part[0].startswith('-') and part[4].isdigit():
                files.append(RemoteFile(part[8], int(part[4]), ' '.join(part[4:8])))
        return files

    def download(self, file: RemoteFile, target: Path) -> None:
        self._run([f'cd "{self.remote_dir}"', f'get "{file.name}" "{target.name}"'], cwd=target.parent)


def _bracket(host: str) -> str:
    return f'[{host}]' if ':' in host else host  # IPv6


def create(source: dict, timeout: int):
    return SftpSource(source, timeout) if source['type'] == 'sftp' else FolderSource(source['path'])
