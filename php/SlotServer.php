<?php
// スロットじじいの台を全ユーザーで共有するサーバーの本体（PHP 8.0 以上）。
// 台ごとの設定・モード・カウンタ・履歴と、ユーザーごとのプレイデータを、ゲームとは別の SQLite ファイルに保存する。
// 手持ちのメダル（コイン）の枚数は保存しない。仕様：README.md
// ユーザーの確認（ログイン）は呼び出し側（WonderDungeon の server/slot.php と、手元用の tools/slot_worker.php）が行い、確かめたユーザーの ID と名前を渡す。
declare(strict_types=1);

final class SlotServer {
    public const MACHINES = 100;       // 台の数（001〜100）
    public const IDLE = 2400;          // この秒数（40分）を超えてプレイしていない台は解放する（テストでは環境変数 SLOT_IDLE で変えられる）
    public const MAX_BODY = 256 * 1024; // 受け取る本文の上限（呼び出し側で確かめる）
    public const MAINTENANCE = '0-9';  // メンテナンスの時間（日本時間の何時から何時まで。テストでは環境変数 SLOT_MAINTENANCE で変えられ、'0-0' で無し）
    private const NEWS = 600;          // 画面を開いた時にテロップへ流す、過去の大当たりの範囲（秒）
    private const WIN_GAP = 10;        // 同じユーザーの大当たりの知らせは、この秒数に1回まで（本物のボーナスは、必ずこれより長く間が空く）
    private const FREE = 'user_id = NULL, user_name = NULL, lease = NULL, played_at = NULL';
    private PDO $db;

    public function __construct(string $path) {
        if (!is_dir(dirname($path))) mkdir(dirname($path), 0770, true);
        $this->db = new PDO('sqlite:' . $path, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
        $this->db->exec('PRAGMA busy_timeout=10000');
        $this->db->exec('PRAGMA journal_mode=WAL');
        $this->db->exec(<<<SQL
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS machines(no INTEGER PRIMARY KEY, setting INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'A', state TEXT NOT NULL DEFAULT '{}',
  games INTEGER NOT NULL DEFAULT 0, big INTEGER NOT NULL DEFAULT 0, reg INTEGER NOT NULL DEFAULT 0, graph TEXT NOT NULL DEFAULT '{}', log TEXT NOT NULL DEFAULT '[]',
  user_id INTEGER, user_name TEXT, lease TEXT, played_at INTEGER);
CREATE TABLE IF NOT EXISTS players(user_id INTEGER PRIMARY KEY, name TEXT NOT NULL, stat TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wins(id INTEGER PRIMARY KEY AUTOINCREMENT, no INTEGER NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, games INTEGER NOT NULL, created_at INTEGER NOT NULL);
SQL);
        if ((int)$this->row('SELECT COUNT(*) AS n FROM machines')['n'] < self::MACHINES) {
            $this->tx(function (): void { // 設定（1〜6）は、台を初めて作る時に決める
                for ($no = 1; $no <= self::MACHINES; $no++) $this->run('INSERT OR IGNORE INTO machines(no, setting) VALUES(?, ?)', [$no, random_int(1, 6)]);
                $this->run('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)', ['reset_at', time()]);
            });
        }
    }

    private function run(string $sql, array $args = []): PDOStatement { $st = $this->db->prepare($sql); $st->execute($args); return $st; }
    private function rows(string $sql, array $args = []): array { return $this->run($sql, $args)->fetchAll(); }
    private function row(string $sql, array $args = []): ?array { return $this->rows($sql, $args)[0] ?? null; }
    // 読んでから書く処理は、最初から書き込みのロックを取る（途中で切り替えると、ほかの要求と重なった時に待たずに失敗するため）
    private function tx(callable $fn) {
        $this->db->exec('BEGIN IMMEDIATE');
        try { $r = $fn(); $this->db->exec('COMMIT'); return $r; } catch (Throwable $e) { $this->db->exec('ROLLBACK'); throw $e; }
    }

    // メンテナンス：[いまがその時間か、いちばん近い過去の開始時刻]。時間が無い設定なら [false, 0]
    private static function maintenance(): array {
        [$from, $to] = array_map('intval', explode('-', getenv('SLOT_MAINTENANCE') ?: self::MAINTENANCE));
        if ($from >= $to) return [false, 0];
        $now = time(); $day = $now - ($now + 32400) % 86400; // 日本時間の今日の0時
        $start = $day + $from * 3600;
        return $now < $start ? [false, $start - 86400] : [$now < $day + $to * 3600, $start];
    }
    // 閉店（メンテナンスの開始）までの残り秒数。閉店中は 0、メンテナンスの時間が無い設定なら null。端末の時計は変えられるので、画面はこの値を基準にする
    private static function closeIn(): ?int {
        [$closed, $start] = self::maintenance();
        return $closed ? 0 : ($start ? max(1, $start + 86400 - time()) : null);
    }
    // 全体リセット：メンテナンスの時間に入ったら1日1回、全部の台を空けて、設定を引き直し、モードなどの内部の状態・回数・グラフ・当選履歴を消す。
    // ユーザーごとの累計（players）と大当たりの記録（wins）は残す。Cron が止まっていた時は、次に呼ばれた時に行う。行ったら true
    public function resetIfDue(): bool {
        $start = self::maintenance()[1];
        $due = fn() => (int)$this->row('SELECT value FROM meta WHERE key = ?', ['reset_at'])['value'] < $start;
        if (!$due()) return false;
        return $this->tx(function () use ($due): bool {
            if (!$due()) return false; // 同時に来た別の要求が済ませていた
            for ($no = 1; $no <= self::MACHINES; $no++) $this->run("UPDATE machines SET setting = ?, mode = 'A', state = '{}', games = 0, big = 0, reg = 0, graph = '{}', log = '[]', " . self::FREE . ' WHERE no = ?', [random_int(1, 6), $no]);
            $this->run('UPDATE meta SET value = ? WHERE key = ?', [time(), 'reset_at']);
            return true;
        });
    }

    // 解放処理：40分を超えてプレイしていない台を空ける。空けた台の数を返す。Cron が cron.php から定期的に呼ぶ
    public function releaseIdle(): int {
        $idle = getenv('SLOT_IDLE');
        return $this->run('UPDATE machines SET ' . self::FREE . ' WHERE lease IS NOT NULL AND played_at < ?', [time() - ($idle !== false && $idle !== '' ? (int)$idle : self::IDLE)])->rowCount();
    }

    // ---------- 受け取った値の確認：決まった項目だけを、範囲を確かめて取り出す。おかしければ null ----------
    private static function int($v, int $min, int $max): bool { return is_int($v) && $v >= $min && $v <= $max; }
    private static function state($s): ?array {
        if (!is_array($s) || !in_array($s['mode'] ?? null, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I'], true)) return null;
        $out = ['mode' => $s['mode'], 'loop' => $s['loop'] ?? null, 'flag' => $s['flag'] ?? null, 'bonus' => null, 'jiji' => !empty($s['jiji'])];
        if (!in_array($out['loop'], [null, 'H', 'I'], true) || !in_array($out['flag'], [null, 'big', 'reg'], true)) return null;
        // stock（貯まったボーナスの数）には上限が無い
        foreach (['stock' => PHP_INT_MAX, 'd' => 32, 'hit' => 32, 'through' => 7, 'since' => 1000000, 'stay' => 1000000] as $k => $max) {
            $out[$k] = $s[$k] ?? 0;
            if (!self::int($out[$k], 0, $max)) return null;
        }
        $out['stockLoop'] = $s['stockLoop'] ?? 0; // ループストックの継続率（%）。0 は無し。古い版のゲームは送ってこない
        if (!in_array($out['stockLoop'], [0, 60, 70, 80], true)) return null;
        $b = $s['bonus'] ?? null;
        if ($b !== null) {
            if (!is_array($b) || !in_array($b['type'] ?? null, ['big', 'reg'], true) || !self::int($b['left'] ?? null, 0, 60) || !self::int($b['pay'] ?? null, 0, 10000)) return null;
            $out['bonus'] = ['type' => $b['type'], 'left' => $b['left'], 'pay' => $b['pay']];
        }
        return $out;
    }
    private static function stat($s): ?array {
        $big = 1000000000;
        if (!is_array($s) || !self::int($s['diff'] ?? null, -$big, $big)) return null;
        $out = ['diff' => $s['diff'], 'days' => [], 'log' => []];
        foreach (['games', 'big', 'reg'] as $k) { if (!self::int($s[$k] ?? null, 0, $big)) return null; $out[$k] = $s[$k]; }
        $days = $s['days'] ?? []; $log = $s['log'] ?? [];
        if (!is_array($days) || count($days) > 7 || !is_array($log) || count($log) > 10) return null;
        foreach ($days as $d) {
            if (!is_array($d) || !self::int($d['d'] ?? null, 0, $big) || !self::int($d['start'] ?? null, -$big, $big) || !self::int($d['n'] ?? null, 0, $big) || !self::int($d['step'] ?? null, 1, $big)) return null;
            $pts = $d['pts'] ?? null;
            if (!is_array($pts) || count($pts) > 130) return null;
            foreach ($pts as $p) if (!self::int($p, -$big, $big)) return null;
            $out['days'][] = ['d' => $d['d'], 'start' => $d['start'], 'n' => $d['n'], 'step' => $d['step'], 'pts' => array_values($pts)];
        }
        foreach ($log as $e) {
            if (!is_array($e) || !self::int($e['d'] ?? null, 0, $big) || !self::int($e['g'] ?? null, 0, $big) || !in_array($e['t'] ?? null, ['big', 'reg'], true)) return null;
            $out['log'][] = ['d' => $e['d'], 'g' => $e['g'], 't' => $e['t']];
        }
        return $out;
    }

    // ---------- 返す内容 ----------
    // 台の様子。設定・モードなどの中身は、いま座っている本人（lease が合う）にだけ返す
    private function view(int $no, string $lease, int $userId): array {
        $m = $this->row('SELECT * FROM machines WHERE no = ?', [$no]);
        $graph = json_decode($m['graph'], true) ?: [];
        $me = $m['lease'] !== null && (int)$m['user_id'] === $userId;
        $out = ['no' => $no, 'user' => $m['user_name'], 'me' => $me, 'mine' => $me && $lease !== '' && hash_equals($m['lease'], $lease),
            'stat' => ['games' => (int)$m['games'], 'big' => (int)$m['big'], 'reg' => (int)$m['reg'], 'diff' => $graph['diff'] ?? 0, 'days' => $graph['days'] ?? [], 'log' => json_decode($m['log'], true) ?: []]];
        if ($out['mine']) $out += ['set' => (int)$m['setting'], 'state' => ['mode' => $m['mode']] + (json_decode($m['state'], true) ?: []) + ['stockLoop' => 0]];
        return $out;
    }
    private function player(int $userId): ?array {
        $p = $this->row('SELECT stat FROM players WHERE user_id = ?', [$userId]);
        return $p ? json_decode($p['stat'], true) : null;
    }

    // API。$b は GET なら問い合わせの引数、POST なら本文の JSON、$u は確かめ済みのユーザー ['id' => 番号, 'name' => 名前]。[状態コード, 返す内容] を返す
    // hall 全部の台の回数と使っている人、machine 1台の様子と新しい大当たり、start プレイ開始、save 1ゲームごとの保存、release 解放
    public function handle(string $method, string $route, $b, array $u): array {
        $id = (int)$u['id'];
        $this->resetIfDue();
        $closed = self::maintenance()[0];
        if ($method === 'GET' && $route === 'hall') {
            return [200, ['maintenance' => $closed, 'closeIn' => self::closeIn(), 'machines' => array_map(fn($m) => ['no' => (int)$m['no'], 'games' => (int)$m['games'], 'big' => (int)$m['big'], 'reg' => (int)$m['reg'], 'user' => $m['user_name'],
                'me' => $m['lease'] !== null && (int)$m['user_id'] === $id], $this->rows('SELECT no, games, big, reg, user_id, user_name, lease FROM machines ORDER BY no'))]];
        }
        $no = is_array($b) ? filter_var($b['no'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1, 'max_range' => self::MACHINES]]) : false;
        if (!$no) return [400, ['error' => 'no']];
        $lease = is_string($b['lease'] ?? null) ? $b['lease'] : '';
        if ($closed && ($route === 'start' || $route === 'save')) return [503, ['error' => 'maintenance']];
        switch ("$method $route") {
            case 'GET machine': return $this->machine($no, $lease, $id, preg_match('/^[0-9]{1,15}$/', (string)($b['since'] ?? '')) ? (int)$b['since'] : -1);
            case 'POST start': return $this->start($no, $id, (string)$u['name']);
            case 'POST save': return $this->save($no, $lease, $id, (string)$u['name'], $b);
            case 'POST release':
                $this->run('UPDATE machines SET ' . self::FREE . ' WHERE no = ? AND user_id = ? AND lease = ?', [$no, $id, $lease]);
                return [200, null];
        }
        return [404, ['error' => 'not found']];
    }
    private function machine(int $no, string $lease, int $id, int $since): array {
        $rows = $since < 0 ? $this->rows('SELECT * FROM (SELECT * FROM wins WHERE created_at >= ? ORDER BY id DESC LIMIT 5) ORDER BY id', [time() - self::NEWS])
            : $this->rows('SELECT * FROM wins WHERE id > ? ORDER BY id LIMIT 20', [$since]);
        $wins = array_map(fn($w) => ['id' => (int)$w['id'], 'no' => (int)$w['no'], 'name' => $w['name'], 'type' => $w['type']], $rows);
        $last = $wins ? end($wins)['id'] : ($since < 0 ? (int)$this->row('SELECT COALESCE(MAX(id), 0) AS n FROM wins')['n'] : $since);
        return [200, ['maintenance' => self::maintenance()[0], 'closeIn' => self::closeIn(), 'machine' => $this->view($no, $lease, $id), 'player' => $this->player($id), 'wins' => $wins, 'last' => $last]];
    }
    private function start(int $no, int $id, string $name): array {
        $this->releaseIdle(); // Cron が止まっていても、40分を過ぎた台には座れるようにする
        $lease = bin2hex(random_bytes(16));
        $ok = $this->tx(function () use ($no, $id, $name, $lease): bool {
            $m = $this->row('SELECT user_id, lease FROM machines WHERE no = ?', [$no]);
            if ($m['lease'] !== null && (int)$m['user_id'] !== $id) return false;
            $this->run('UPDATE machines SET ' . self::FREE . ' WHERE user_id = ?', [$id]); // 座れるのは1人1台
            $this->run('UPDATE machines SET user_id = ?, user_name = ?, lease = ?, played_at = ? WHERE no = ?', [$id, $name, $lease, time(), $no]);
            return true;
        });
        $view = $this->view($no, $lease, $id);
        return $ok ? [200, ['lease' => $lease, 'closeIn' => self::closeIn(), 'machine' => $view, 'player' => $this->player($id)]] : [409, ['error' => 'busy', 'machine' => $view]];
    }
    private function save(int $no, string $lease, int $id, string $name, array $b): array {
        $s = self::state($b['state'] ?? null); $stat = self::stat($b['stat'] ?? null); $player = self::stat($b['player'] ?? null); $win = $b['win'] ?? null;
        if (!$s || !$stat || !$player || !in_array($win, [null, 'big', 'reg'], true)) return [422, ['error' => 'invalid']];
        $mode = $s['mode']; unset($s['mode']);
        $ok = $this->tx(function () use ($no, $lease, $id, $name, $s, $stat, $player, $win, $mode): bool {
            $now = time();
            if (!$this->run('UPDATE machines SET mode = ?, state = ?, games = ?, big = ?, reg = ?, graph = ?, log = ?, user_name = ?, played_at = ? WHERE no = ? AND user_id = ? AND lease = ?',
                [$mode, json_encode($s), $stat['games'], $stat['big'], $stat['reg'], json_encode(['diff' => $stat['diff'], 'days' => $stat['days']]), json_encode($stat['log']), $name, $now, $no, $id, $lease])->rowCount()) return false;
            $this->run('INSERT INTO players(user_id, name, stat, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, stat = excluded.stat, updated_at = excluded.updated_at', [$id, $name, json_encode($player), $now]);
            if ($win && !$this->row('SELECT id FROM wins WHERE user_id = ? AND created_at > ?', [$id, $now - self::WIN_GAP]))
                $this->run('INSERT INTO wins(no, user_id, name, type, games, created_at) VALUES(?, ?, ?, ?, ?, ?)', [$no, $id, $name, $win, $stat['log'][0]['g'] ?? 0, $now]);
            return true;
        });
        return $ok ? [200, null] : [409, ['error' => 'lost']]; // lost：40分たって解放された、または別の画面で座り直した
    }
}
