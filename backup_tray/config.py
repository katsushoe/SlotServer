"""設定ファイル（config.json）の読み込みと検査。書き方：docs/backup-tray.md"""
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path

APP_NAME = 'SlotServerBackup'
SAMPLE = {
    'source': {'type': 'sftp', 'host': '', 'port': 22, 'user': '', 'identity_file': '', 'known_hosts_file': '', 'remote_dir': ''},
    'file_prefix': 'slot',
    'interval_minutes': 360,
    'keep': 30,
    'timeout_seconds': 300,
}


class ConfigError(Exception):
    """利用者に見せてよい文だけを入れる（ホスト名などの値は入れない）"""


@dataclass(frozen=True)
class Config:
    source: dict
    file_prefix: str
    interval_minutes: int
    keep: int
    timeout_seconds: int


def default_data_dir() -> Path:
    return Path(os.environ['LOCALAPPDATA']) / APP_NAME


def _integer(raw: dict, key: str, low: int, high: int, default: int) -> int:
    value = raw.get(key, default)
    if type(value) is not int or not low <= value <= high:
        raise ConfigError(f'設定の {key} は {low}〜{high} の整数にしてください。')
    return value


def _text(raw: dict, key: str, pattern: str) -> str:
    value = raw.get(key)
    if not isinstance(value, str) or value == '':
        raise ConfigError(f'設定の source.{key} が入力されていません。')
    if not re.fullmatch(pattern, value):
        raise ConfigError(f'設定の source.{key} の形式が正しくありません。')
    return value


def _file(raw: dict, key: str) -> str:
    path = Path(os.path.expandvars(_text(raw, key, r'[^"\r\n]+')))
    if not path.is_absolute() or not path.is_file():
        raise ConfigError(f'設定の source.{key} のファイルが見つかりません（絶対パスで書きます）。')
    return str(path)


def load(path: Path) -> Config:
    """設定を読む。ファイルが無い時は、空欄の見本を作る"""
    if not path.exists():
        path.write_text(json.dumps(SAMPLE, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    try:
        raw = json.loads(path.read_text(encoding='utf-8-sig'))
    except (OSError, ValueError) as e:
        raise ConfigError('設定ファイル config.json を読めません（JSON の書き方を確かめてください）。') from e
    if not isinstance(raw, dict) or not isinstance(raw.get('source'), dict):
        raise ConfigError('設定ファイル config.json に source がありません。')
    given = raw['source']
    if given.get('type') == 'sftp':
        source = {
            'type': 'sftp',
            # 先頭の「-」を許さない（sftp のオプションとして読まれるのを防ぐ）
            'host': _text(given, 'host', r'[A-Za-z0-9][A-Za-z0-9.:-]*'),
            'port': _integer(given, 'port', 1, 65535, 22),
            'user': _text(given, 'user', r'[A-Za-z0-9_][A-Za-z0-9_.-]*'),
            'remote_dir': _text(given, 'remote_dir', r'/[A-Za-z0-9_./-]*'),
            'identity_file': _file(given, 'identity_file'),
            'known_hosts_file': _file(given, 'known_hosts_file'),
        }
    elif given.get('type') == 'folder':
        source = {'type': 'folder', 'path': os.path.expandvars(_text(given, 'path', r'[^"\r\n]+'))}
    else:
        raise ConfigError('設定の source.type は sftp か folder にしてください。')
    prefix = raw.get('file_prefix', SAMPLE['file_prefix'])
    if not isinstance(prefix, str) or not re.fullmatch(r'[A-Za-z0-9_-]+', prefix):
        raise ConfigError('設定の file_prefix は半角の英数字にしてください。')
    return Config(source, prefix, _integer(raw, 'interval_minutes', 1, 43200, SAMPLE['interval_minutes']),
                  _integer(raw, 'keep', 1, 10000, SAMPLE['keep']), _integer(raw, 'timeout_seconds', 10, 3600, SAMPLE['timeout_seconds']))
