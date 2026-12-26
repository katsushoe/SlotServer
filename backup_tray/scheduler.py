"""設定した間隔での自動取得と、手動の「今すぐ取得」"""
import logging
import threading
import time

import config

log = logging.getLogger('Scheduler')
RETRY = 15 * 60  # 失敗した時に、次に試すまでの秒数（間隔の方が短ければ、間隔のまま）


class Scheduler:
    """notify(row, manual)：取得が終わるたびに呼ぶ。別スレッドから呼ばれる"""

    def __init__(self, store, notify, clock=time.time, tick: float = 5):
        self.store, self.notify, self.clock, self.tick = store, notify, clock, tick
        self._stop, self._wake, self._manual = threading.Event(), threading.Event(), threading.Event()
        self._thread = threading.Thread(target=self._loop, name='scheduler', daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._wake.set()

    def fetch_now(self) -> None:
        self._manual.set()
        self._wake.set()

    def next_at(self) -> float:
        """次の自動取得の時刻。PC の停止中に過ぎていれば、過去の時刻になる"""
        rows = self.store.rows(1)
        if not rows:
            return 0
        try:
            interval = config.load(self.store.config_path).interval_minutes * 60
        except config.ConfigError:
            interval = RETRY
        return rows[0]['finished_at'] + (min(interval, RETRY) if rows[0]['status'] == 'failed' else interval)

    def run_pending(self) -> bool:
        manual = self._manual.is_set()
        if not manual and self.clock() < self.next_at():
            return False
        self._manual.clear()
        row = self.store.fetch('manual' if manual else 'auto')
        if row is not None:
            self.notify(row, manual)
        return row is not None

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.run_pending()
            except Exception:  # 履歴を書けない時など。止めずに、間を空けて続ける
                log.exception('定期処理のエラー')
                self._stop.wait(60)
            # スリープからの復帰でも時刻を見直せるように、短い間隔で確かめる
            self._wake.wait(self.tick)
            self._wake.clear()
