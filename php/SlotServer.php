<?php
// スロットじじいの台を全ユーザーで共有するサーバーの本体（PHP 8.0 以上）。
// 台ごとの設定・モード・カウンタ・履歴と、ユーザーごとのプレイデータを、ゲームとは別の SQLite ファイルに保存する。
// 抽選（SlotEngine.php）もここで行い、画面には決まった結果だけを渡す。手持ちのメダルの枚数も、座るごとに保存する（ゴールドはゲームが持つ）。仕様：README.md
// ユーザーの確認（ログイン）は呼び出し側（WonderDungeon の server/slot.php と、手元用の tools/slot_worker.php）が行い、確かめたユーザーの ID と名前を渡す。
declare(strict_types=1);
require_once __DIR__ . '/SlotEngine.php';

final class SlotServer {
    public const MACHINES = 100;       // 台の数（001〜100）
    private const SETTINGS = [1 => 30, 2 => 20, 3 => 15, 4 => 15, 5 => 10, 6 => 10]; // 設定ごとの台の数。合計は MACHINES と同じにする
    public const IDLE = 2400;          // この秒数（40分）を超えてプレイしていない台は解放する（テストでは環境変数 SLOT_IDLE で変えられる）
    public const MAX_BODY = 256 * 1024; // 受け取る本文の上限（呼び出し側で確かめる）
    public const MAINTENANCE = '3-6';  // メンテナンスの時間。営業は6時から翌日の3時まで（日本時間の何時から何時まで。テストでは環境変数 SLOT_MAINTENANCE で変えられ、'0-0' で無し）
    private const DAY = 32400 - 3 * 3600; // 「1日」の数え方。日本時間（+9時間）の、閉店の3時で日付を替える（0時をまたいで遊んでも、同じ日の続きにする）
    private const SET_TIME = 3600;     // 設定を変える券が効く秒数
    private const NEWS = 600;          // 画面を開いた時にテロップへ流す、過去の大当たりの範囲（秒）
    private const WIN_GAP = 10;        // 同じユーザーの大当たりの知らせは、この秒数に1回まで（本物のボーナスは、必ずこれより長く間が空く）
    private const PACE = 4;            // 1ゲームの最短の秒数（平均）。先に送る分のために、1ゲームの余裕を持たせる（テストでは環境変数 SLOT_PACE で変えられる）
    // state に入る、抽選の台（SlotEngine::MACHINE）のほかの項目：n 最後の通し番号、last その返事、prev 仮に確定した前のゲーム、next 次のゲームの受付の基準の時刻。
    // 席を立つと消す。ほかに、win 最後の大当たりの、wins の番号と、set 最後のゲームの時に効いていた設定がある
    private const SPIN = ['n' => 1, 'last' => 1, 'prev' => 1, 'next' => 1];
    // 使える券。枚数と代金は呼び出し側が受け持つ。取り決めは WonderDungeon の docs/slot-server-design.md の10章
    private const ITEMS = ['bonus', 'mcherry', 'set1', 'set3', 'high4', 'high5', 'high6', 'look', 'flag30', 'flag60', 'mode30', 'mode60', 'stock30', 'stock60'];
    private const PACKS = [10, 20, 50]; // 1回に買えるメダルの枚数
    private const WAIT = 10;           // ほかの書き込みが終わるのを待つ秒数
    private const FREE = 'user_id = NULL, user_name = NULL, lease = NULL, played_at = NULL';
    private PDO $db;
    private bool $debug;
    private string $path;
    private bool $test = false;        // 試験用のデータベースか（メンテナンス中も遊べる）
    private ?int $until = null;        // 試験を終える時刻（決まった時間のメンテナンスが終わる時）。無ければ、次の閉店まで

    // $debug：デバッグモード（手元用）。台の中身を返し、DEBUGメニュー（boost）を受け付ける。公開版では渡さない
    public function __construct(string $path, bool $debug = false) {
        $this->debug = $debug; $this->path = $path;
        if (!is_dir(dirname($path))) mkdir(dirname($path), 0770, true);
        $this->db = new PDO('sqlite:' . $path, null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
        $this->db->exec('PRAGMA busy_timeout=' . self::WAIT * 1000);
        $this->wal();
        $this->db->exec(<<<SQL
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS machines(no INTEGER PRIMARY KEY, setting INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'A', state TEXT NOT NULL DEFAULT '{}',
  games INTEGER NOT NULL DEFAULT 0, big INTEGER NOT NULL DEFAULT 0, reg INTEGER NOT NULL DEFAULT 0, graph TEXT NOT NULL DEFAULT '{}', log TEXT NOT NULL DEFAULT '[]',
  user_id INTEGER, user_name TEXT, lease TEXT, played_at INTEGER);
CREATE TABLE IF NOT EXISTS players(user_id INTEGER PRIMARY KEY, name TEXT NOT NULL, stat TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wins(id INTEGER PRIMARY KEY AUTOINCREMENT, no INTEGER NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, games INTEGER NOT NULL, created_at INTEGER NOT NULL);
SQL);
        $this->migrate();
        if ((int)$this->row('SELECT COUNT(*) AS n FROM machines')['n'] < self::MACHINES) {
            $this->tx(function (): void { // 設定（1〜6）は、台を初めて作る時に決める
                foreach (self::drawSettings() as $i => $setting) $this->run('INSERT OR IGNORE INTO machines(no, setting) VALUES(?, ?)', [$i + 1, $setting]);
                $this->run('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)', ['reset_at', time()]);
            });
        }
    }

    // 書き込みの方式を WAL にする（切り替えるのは、新しいデータベースを最初に開いた時だけ）。
    // 切り替えがほかの書き込みと重なると、busy_timeout では待たずに失敗するので、ここで待ってやり直す
    private function wal(): void {
        for ($until = microtime(true) + self::WAIT; ; usleep(random_int(20000, 80000))) {
            try { $this->db->exec('PRAGMA journal_mode=WAL'); return; }
            catch (PDOException $e) { if (($e->errorInfo[1] ?? 0) !== 5 || microtime(true) >= $until) throw $e; } // 5：SQLITE_BUSY
        }
    }

    // 表の作り替え。前からのデータベースにも、1回だけ行う（済んだ番号は user_version）
    private function migrate(): void {
        $version = fn(): int => (int)$this->row('PRAGMA user_version')['user_version'];
        if ($version() >= 8) return;
        $this->tx(function () use ($version): void {
            $v = $version(); // 同時に来た別の要求が済ませていれば、何もしない
            $now = "CAST(strftime('%s', 'now') AS INTEGER)"; $pace = self::PACE;
            if ($v < 1) { // 大当たりの記録に、詳しい内容の列を加える。前からの記録では空欄（NULL）になる
                foreach (['setting INTEGER', 'pay INTEGER', 'ended_at INTEGER', 'cause TEXT', 'mode TEXT'] as $col) $this->db->exec("ALTER TABLE wins ADD COLUMN $col");
                $this->db->exec('CREATE INDEX IF NOT EXISTS wins_created ON wins(created_at)'); // 記録が増えても、知らせの検索を遅くしない
            }
            if ($v < 2) { // 着席の記録（1行が、座ってから空くまで）。台は管理画面からも空けられるので、時刻はトリガーで付ける
                $this->db->exec('CREATE TABLE sits(id INTEGER PRIMARY KEY AUTOINCREMENT, no INTEGER NOT NULL, user_id INTEGER NOT NULL, name TEXT NOT NULL, start_at INTEGER NOT NULL, end_at INTEGER, levers INTEGER NOT NULL DEFAULT 0)');
                $this->db->exec('CREATE UNIQUE INDEX sits_open ON sits(no) WHERE end_at IS NULL');
                $this->db->exec("INSERT INTO sits(no, user_id, name, start_at) SELECT no, user_id, COALESCE(user_name, ''), COALESCE(played_at, $now) FROM machines WHERE lease IS NOT NULL"); // いま座っている人は、最後のゲームから数える
            }
            if ($v < 3) { // 着席の時刻を付けるトリガー（ユーザーごとの集計は 6 で作る）。プレイ回数は台を占有した回数、プレイ時間はレバーの回数×4秒、滞在時間は座ってから空くまで（座っている間は今まで）の合計。
                // 同じ人が、占有したまま同じ台に座り直した時（画面の開き直しなど）は、1回の占有の続きとする
                $this->db->exec('DROP TRIGGER IF EXISTS sits_lease');
                $this->db->exec("CREATE TRIGGER sits_lease AFTER UPDATE OF lease ON machines WHEN (OLD.lease IS NULL) <> (NEW.lease IS NULL) OR OLD.user_id IS NOT NEW.user_id BEGIN
                    UPDATE sits SET end_at = $now WHERE no = OLD.no AND end_at IS NULL;
                    INSERT INTO sits(no, user_id, name, start_at) SELECT NEW.no, NEW.user_id, COALESCE(NEW.user_name, ''), $now WHERE NEW.lease IS NOT NULL;
                END");
                $this->db->exec('CREATE INDEX sits_user ON sits(user_id, id)'); // ユーザーID での検索用
            }
            if ($v < 4) { // 券：使った記録（同じ key の送り直しに、同じ返事を返す）
                $this->db->exec('CREATE TABLE IF NOT EXISTS item_uses(user_id INTEGER NOT NULL, key TEXT NOT NULL, item TEXT NOT NULL, no INTEGER NOT NULL, reply TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(user_id, key)) WITHOUT ROWID');
            }
            if ($v < 5) { // モニターの total（最後に使った時の残り秒数）と、台ごとの、設定を変える券（元の設定は machines.setting に残す）。4 の版は設置していないので、monitors は作り直す
                $this->db->exec('DROP TABLE IF EXISTS monitors');
                $this->db->exec('CREATE TABLE monitors(user_id INTEGER PRIMARY KEY, flag INTEGER NOT NULL DEFAULT 0, flag_total INTEGER NOT NULL DEFAULT 0, mode INTEGER NOT NULL DEFAULT 0, mode_total INTEGER NOT NULL DEFAULT 0)');
                $this->db->exec('CREATE TABLE IF NOT EXISTS set_items(no INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, item TEXT NOT NULL, setting INTEGER NOT NULL, until INTEGER NOT NULL, total INTEGER NOT NULL)');
            }
            if ($v < 6) { // 営業時間を 9時〜24時から、6時〜翌日3時に変えた。ユーザーごとの集計の当日分は、閉店の3時から数える（全体リセットで必ず席が空くので、日をまたぐ着席は無い）
                $day = self::DAY; $today = "(start_at + $day) / 86400 = ($now + $day) / 86400";
                $this->db->exec('DROP VIEW IF EXISTS play_times');
                $this->db->exec("CREATE VIEW play_times AS SELECT user_id, (SELECT name FROM sits AS s WHERE s.user_id = sits.user_id ORDER BY id DESC LIMIT 1) AS name, COUNT(*) AS sits, SUM($today) AS sits_today, SUM(levers) AS levers,
                    SUM(levers) * $pace AS play_seconds, SUM(MAX(0, COALESCE(end_at, $now) - start_at)) AS stay_seconds, MAX(start_at) AS last_start_at, MAX(end_at IS NULL) AS seated FROM sits GROUP BY user_id");
                // 0時に済ませたその日の全体リセットを、3時に済ませたことにする（営業中に入れ替えても、遊んでいる台を空けない）
                $this->db->exec("UPDATE meta SET value = MIN(value + 10800, $now) WHERE key = 'reset_at'");
            }
            if ($v < 7) { // ボーナスストックのモニター。効いているモニターは、そのまま残す
                $cols = array_column($this->rows('PRAGMA table_info(monitors)'), 'name');
                foreach (['stock', 'stock_total'] as $col) if (!in_array($col, $cols, true)) $this->db->exec("ALTER TABLE monitors ADD COLUMN $col INTEGER NOT NULL DEFAULT 0");
            }
            if ($v < 8) { // メダル：座るごと（lease ごと）の、今の枚数 medals と、買った枚数の累計 bought。台が空いた後も、残りを受け取れるように、消さずに残す
                $this->db->exec('CREATE TABLE IF NOT EXISTS medals(lease TEXT PRIMARY KEY, user_id INTEGER NOT NULL, no INTEGER NOT NULL, medals INTEGER NOT NULL DEFAULT 0, bought INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL) WITHOUT ROWID');
                $this->db->exec('CREATE INDEX IF NOT EXISTS medals_user ON medals(user_id)'); // 利用者1人分の記録の削除用
            }
            $this->db->exec('PRAGMA user_version = 8');
        });
    }
    // レバーの回数を、いまの着席の記録に加える
    private function levers(int $no, int $n): void { if ($n > 0) $this->run('UPDATE sits SET levers = levers + ? WHERE no = ? AND end_at IS NULL', [$n, $no]); }

    // 座った時の lease のメダル [medals, bought]。v=2 で座った台、知らない lease、ほかの人の lease なら null
    private function medals(string $lease, int $id): ?array {
        $r = $this->row('SELECT medals, bought FROM medals WHERE lease = ? AND user_id = ?', [$lease, $id]);
        return $r ? array_map('intval', $r) : null;
    }
    private function saveMedals(string $lease, ?int $n): void { if ($n !== null) $this->run('UPDATE medals SET medals = ?, updated_at = ? WHERE lease = ?', [$n, time(), $lease]); }

    private function run(string $sql, array $args = []): PDOStatement { $st = $this->db->prepare($sql); $st->execute($args); return $st; }
    private function rows(string $sql, array $args = []): array { return $this->run($sql, $args)->fetchAll(); }
    private function row(string $sql, array $args = []): ?array { return $this->rows($sql, $args)[0] ?? null; }
    // 読んでから書く処理は、最初から書き込みのロックを取る（途中で切り替えると、ほかの要求と重なった時に待たずに失敗するため）
    private function tx(callable $fn) {
        $this->db->exec('BEGIN IMMEDIATE');
        try { $r = $fn(); $this->db->exec('COMMIT'); return $r; } catch (Throwable $e) { $this->db->exec('ROLLBACK'); throw $e; }
    }

    // 決まった時間のメンテナンス：[いまがその時間か、いちばん近い過去の開始時刻、その終了時刻]。時間が無い設定なら [false, 0, 0]
    private static function clock(): array {
        [$from, $to] = array_map('intval', explode('-', getenv('SLOT_MAINTENANCE') ?: self::MAINTENANCE));
        if ($from >= $to) return [false, 0, 0];
        $now = time(); $day = $now - ($now + 32400) % 86400; // 日本時間の今日の0時
        $start = $day + $from * 3600;
        $end = $day + $to * 3600;
        return $now < $start ? [false, $start - 86400, $end - 86400] : [$now < $end, $start, $end];
    }
    // 手動のメンテナンスを始めた時刻。していなければ null
    private function manual(): ?int { $r = $this->row("SELECT value FROM meta WHERE key = 'manual'"); return $r ? (int)$r['value'] : null; }
    // 手動のメンテナンスを始める・終える（maintenance.php から呼ぶ）。始めた後にもう一度始めても、時刻は変えない
    public function setManual(bool $on): void {
        if ($on) $this->run("INSERT OR IGNORE INTO meta(key, value) VALUES('manual', ?)", [time()]); else $this->run("DELETE FROM meta WHERE key = 'manual'");
    }
    // [手動のメンテナンスを始めた時刻か null、決まった時間のメンテナンス中か、使用中の台の数]
    public function status(): array { return [$this->manual(), self::clock()[0], (int)$this->row('SELECT COUNT(*) AS n FROM machines WHERE lease IS NOT NULL')['n']]; }
    // メンテナンス：[いま遊べないか、決まった時間のメンテナンスの、いちばん近い過去の開始時刻]。試験用のデータベースでは、いつも遊べる
    private function maintenance(): array {
        [$closed, $start] = self::clock();
        return [!$this->test && ($closed || $this->manual() !== null), $start];
    }
    // 試験用のデータベース（本物の台と記録に影響を残さないように、ファイルを分ける）。$create が false なら、まだ無い時は null
    public function testServer(bool $create = false): ?self {
        $path = $this->path . '.test';
        if (!$create && !is_file($path)) return null;
        $t = new self($path, $this->debug); $t->test = true;
        [$closed, , $end] = self::clock();
        if ($closed && $this->manual() === null) $t->until = $end;
        return $t;
    }
    // 試験用の利用者の要求を、試験用のデータベースで受けるなら、それを返す。メンテナンス中が対象。
    // 営業との切り替わりをまたいだ清算と、券の送り直しは、座った時・使った時のデータベースで受ける
    private function testFor(string $route, $b, int $id, bool $closed): ?self {
        if ($route === 'release') {
            $lease = is_array($b) && is_string($b['lease'] ?? null) ? $b['lease'] : '';
            return $this->row('SELECT 1 FROM machines WHERE lease = ? UNION ALL SELECT 1 FROM medals WHERE lease = ?', [$lease, $lease]) ? null : $this->testServer();
        }
        if (!$closed) return null;
        if ($route === 'item' && is_array($b) && is_string($b['key'] ?? null) && $this->row('SELECT 1 FROM item_uses WHERE user_id = ? AND key = ?', [$id, $b['key']])) return null;
        return $this->testServer(true);
    }
    // 閉店（メンテナンスの開始）までの残り秒数。閉店中は 0、メンテナンスの時間が無い設定なら null。決まった時間のメンテナンス中の試験では、営業を始めるまでの残り。端末の時計は変えられるので、画面はこの値を基準にする
    private function closeIn(): ?int {
        if ($this->until !== null) return max(0, $this->until - time());
        [$closed, $start] = $this->maintenance();
        return $closed ? 0 : ($start ? max(1, $start + 86400 - time()) : null);
    }
    // 全台の設定を引く：SETTINGS の台数ちょうどになるように並べ、どの台がどの設定かだけを混ぜる
    private static function drawSettings(): array {
        $list = [];
        foreach (self::SETTINGS as $setting => $count) array_push($list, ...array_fill(0, $count, $setting));
        for ($i = count($list) - 1; $i > 0; $i--) { $j = random_int(0, $i); [$list[$i], $list[$j]] = [$list[$j], $list[$i]]; }
        return $list;
    }
    // 全体リセット：メンテナンスの時間に入ったら1日1回、全部の台を空けて、設定を引き直し、モードなどの内部の状態・回数・グラフ・当選履歴を消す。
    // ユーザーごとの累計（players）と大当たりの記録（wins）は残す。Cron が止まっていた時は、次に呼ばれた時に行う。行ったら true
    public function resetIfDue(): bool {
        $start = $this->maintenance()[1];
        $due = fn() => (int)$this->row('SELECT value FROM meta WHERE key = ?', ['reset_at'])['value'] < $start;
        if (!$due()) return false;
        return $this->tx(function () use ($due): bool {
            if (!$due()) return false; // 同時に来た別の要求が済ませていた
            foreach (self::drawSettings() as $i => $setting) $this->run("UPDATE machines SET setting = ?, mode = 'A', state = '{}', games = 0, big = 0, reg = 0, graph = '{}', log = '[]', " . self::FREE . ' WHERE no = ?', [$setting, $i + 1]);
            $this->run('DELETE FROM monitors'); $this->run('DELETE FROM set_items');
            $this->run('UPDATE meta SET value = ? WHERE key = ?', [time(), 'reset_at']);
            return true;
        });
    }

    // 解放処理：40分を超えてプレイしていない台を空ける。空けた台の数を返す。Cron が cron.php から定期的に呼ぶ
    public function releaseIdle(): int {
        $idle = getenv('SLOT_IDLE');
        return $this->run('UPDATE machines SET ' . self::FREE . ' WHERE lease IS NOT NULL AND played_at < ?', [time() - ($idle !== false && $idle !== '' ? (int)$idle : self::IDLE)])->rowCount();
    }

    // 利用者1人分の記録を消す（user_delete.php から呼ぶ）。表ごとの件数を返す。$delete が false なら、数えるだけで何も変えない。
    // 台のゲーム数・グラフなどは残す。座っている台は、席を立った時と同じく、ゲームの途中の内容を消して空ける（最後のゲームは、仮に確定した内容のまま）
    public function deleteUser(int $id, bool $delete): array {
        return $this->tx(function () use ($id, $delete): array {
            $seats = $this->rows('SELECT * FROM machines WHERE user_id = ?', [$id]); $n = ['machines' => count($seats)];
            if ($delete) foreach ($seats as $m) {
                $s = json_decode($m['state'], true) ?: [];
                $e = self::engine($this->current($m), $s); $e->sit(); $this->store((int)$m['no'], $e, ['win' => $s['win'] ?? null]);
                $this->run('UPDATE machines SET ' . self::FREE . ' WHERE no = ?', [$m['no']]);
            }
            foreach (['players', 'wins', 'sits', 'item_uses', 'monitors', 'set_items', 'medals'] as $t) { // sits は、台を空けて着席の記録を閉じた後に消す
                $n[$t] = (int)$this->row("SELECT COUNT(*) AS n FROM $t WHERE user_id = ?", [$id])['n'];
                if ($delete) $this->run("DELETE FROM $t WHERE user_id = ?", [$id]);
            }
            return $n;
        });
    }
    // データベースのファイルを詰め直し、消したり書き換えたりした前の内容を、空いた場所と、書き込みの途中のファイル（-wal）に残さない。
    // 終わるまで、ほかの書き込みは待つ。ほかの人が使っていてできなければ例外
    public function compact(): void {
        $this->db->exec('VACUUM');
        if ((int)$this->row('PRAGMA wal_checkpoint(TRUNCATE)')['busy']) throw new RuntimeException('データベースが使用中です');
    }

    // ---------- 受け取った値の確認：決まった項目だけを、範囲を確かめて取り出す。おかしければ null ----------
    private static function int($v, int $min, int $max): bool { return is_int($v) && $v >= $min && $v <= $max; }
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
    // 台の様子。続きは、いま座っている本人（lease が合う）にだけ返す。設定・モードなどの中身は返さず、画面に出す様子（after）と通し番号（n）を返す
    private function view(int $no, string $lease, int $userId): array {
        $m = $this->current($this->row('SELECT * FROM machines WHERE no = ?', [$no]));
        $graph = json_decode($m['graph'], true) ?: [];
        $me = $m['lease'] !== null && (int)$m['user_id'] === $userId;
        $out = ['no' => $no, 'user' => $m['user_name'], 'me' => $me, 'mine' => $me && $lease !== '' && hash_equals($m['lease'], $lease),
            'stat' => ['games' => (int)$m['games'], 'big' => (int)$m['big'], 'reg' => (int)$m['reg'], 'diff' => $graph['diff'] ?? 0, 'days' => $graph['days'] ?? [], 'log' => json_decode($m['log'], true) ?: []]];
        if (!$out['mine']) return $out;
        $s = json_decode($m['state'], true) ?: [];
        $e = self::engine($m, $s); $e->monitor = $this->monitor($userId, $m);
        return $out + ['n' => $s['n'] ?? null, 'after' => $e->after()] + ($this->medals($lease, $userId) ?? []) + ($this->debug ? ['debug' => $e->debug()] : []);
    }
    // 台の行から、抽選を行う SlotEngine を作る
    private static function engine(array $m, array $s, ?array $player = null): SlotEngine {
        $graph = json_decode($m['graph'], true) ?: [];
        return new SlotEngine((int)$m['setting'], ['mode' => $m['mode'], 'stat' => ['games' => (int)$m['games'], 'big' => (int)$m['big'], 'reg' => (int)$m['reg'], 'diff' => $graph['diff'] ?? 0, 'days' => $graph['days'] ?? [], 'log' => json_decode($m['log'], true) ?: []],
            'player' => $player ?? SlotEngine::STAT] + $s, $s['prev'] ?? null);
    }
    // 座っている人が遊ぶ時の SlotEngine。v=2 で座った台では、メダルを数えず、ボーナス中は賭けない
    private function seated(array $m, array $s, string $lease, int $id): SlotEngine {
        $e = self::engine($m, $s, $this->player($id)); $e->medals = $this->medals($lease, $id)['medals'] ?? null; $e->bonusBet = $e->medals !== null;
        return $e;
    }
    // SlotEngine の台を保存する。$extra：n・last・prev・next・win
    private function store(int $no, SlotEngine $e, array $extra): void {
        $m = $e->m; $stat = $m['stat'];
        $this->run('UPDATE machines SET mode = ?, state = ?, games = ?, big = ?, reg = ?, graph = ?, log = ? WHERE no = ?', [$m['mode'], json_encode(array_diff_key($m, ['mode' => 1, 'stat' => 1, 'player' => 1]) + $extra),
            $stat['games'], $stat['big'], $stat['reg'], json_encode(['diff' => $stat['diff'], 'days' => $stat['days']]), json_encode($stat['log']), $no]);
    }
    private function savePlayer(int $id, string $name, array $stat): void {
        $this->run('INSERT INTO players(user_id, name, stat, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, stat = excluded.stat, updated_at = excluded.updated_at', [$id, $name, json_encode($stat), time()]);
    }
    // 大当たりを記録し、全員に知らせる。$m：台の行、$lit：当選のきっかけ。記録の番号を返す。続けざまの2つ目は記録せず、同じ台なら前の番号（同じ知らせの送り直し）、別の台なら null を返す
    private function news(array $m, int $id, string $name, string $type, int $games, ?array $lit): ?int {
        $last = $this->row('SELECT id, no FROM wins WHERE user_id = ? AND created_at > ? ORDER BY created_at DESC, id DESC', [$id, time() - self::WIN_GAP]);
        if ($last) return (int)$last['no'] === (int)$m['no'] ? (int)$last['id'] : null;
        $this->run('INSERT INTO wins(no, user_id, name, type, games, created_at, setting, cause, mode) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)', [$m['no'], $id, $name, $type, $games, time(), $m['setting'], $lit['by'] ?? null, $lit['mode'] ?? null]);
        return (int)$this->db->lastInsertId();
    }
    // ボーナスの終わりを記録する。最後のゲームを確定し直した時は、獲得枚数だけを直す
    private function ended(?int $win, int $pay): void {
        if ($win !== null) $this->run('UPDATE wins SET pay = ?, ended_at = COALESCE(ended_at, ?) WHERE id = ?', [$pay, time(), $win]);
    }
    // 前のゲームを確定した結果（$r）から、大当たりとボーナスの終わりを記録する。最後の大当たりの番号を返す
    private function record(array $r, SlotEngine $e, array $m, ?int $win, int $id): ?int {
        $m['setting'] = json_decode($m['state'], true)['set'] ?? $m['setting']; // 前のゲームの後に、設定を変える券の期限が切れていても、その時の設定を残す
        if ($r['end']) $this->ended($win, $r['end']['pay']);
        return $r['start'] ? $this->news($m, $id, $m['user_name'], $r['start'], $e->m['stat']['log'][0]['g'], $e->m['lit']) : $win;
    }
    // 台の行の setting を、いま効いている設定にする。設定を変える券が効いていれば、その値と、券の行（up）を入れる。元の設定は base に残す
    private function current(array $m): array {
        $up = $this->row('SELECT * FROM set_items WHERE no = ? AND until > ?', [$m['no'], time()]);
        return ['setting' => $up ? $up['setting'] : $m['setting'], 'base' => (int)$m['setting'], 'up' => $up] + $m;
    }
    // その人に見せる、効いているモニター（flag・mode・stock）と、その人がこの台（$m：current の行）に使った、設定を変える券（set。設定の値は入れない）。left 残り秒数、total 最後に使った時の残り秒数
    private function monitor(int $userId, array $m): array {
        $now = time(); $out = []; $r = $this->row('SELECT * FROM monitors WHERE user_id = ?', [$userId]);
        foreach (['flag', 'mode', 'stock'] as $k) if ($r && $r[$k] > $now) $out[$k] = ['left' => $r[$k] - $now, 'total' => (int)$r[$k . '_total']];
        $up = $m['up'];
        if ($up && (int)$up['user_id'] === $userId && $up['until'] > $now) $out['set'] = ['left' => $up['until'] - $now, 'total' => (int)$up['total'], 'value' => $up['item']];
        return $out;
    }
    private function player(int $userId): ?array {
        $p = $this->row('SELECT stat FROM players WHERE user_id = ?', [$userId]);
        return $p ? json_decode($p['stat'], true) : null;
    }

    // API。$b は GET なら問い合わせの引数、POST なら本文の JSON、$u は確かめ済みのユーザー ['id' => 番号, 'name' => 名前]。[状態コード, 返す内容] を返す
    // hall 全部の台の回数と使っている人、machine 1台の様子と新しい大当たり、start プレイ開始、spin 1ゲームの抽選と保存、item 券を使う、medals メダルの購入、release 解放、rules 確率表と使える券。
    // 抽選を画面で行う古い版（0.1.17.0 まで）では遊べない。start に v=2 が無ければ座らせず、save には、台を空けてから、解放された時と同じ返事をする（開いたままの古い画面は、メダルを払い戻して席を立つが、release は送らない）
    public function handle(string $method, string $route, $b, array $u): array {
        $id = (int)$u['id'];
        $this->resetIfDue();
        $closed = $this->maintenance()[0];
        // tester：試験用の利用者。呼び出し側が、サーバーの設定で決めて付ける（本文の値は見ない）
        if (($u['tester'] ?? null) === true && $test = $this->testFor($route, $b, $id, $closed)) return $test->handle($method, $route, $b, ['tester' => false] + $u);
        if ($method === 'GET' && $route === 'hall') {
            return [200, ['maintenance' => $closed, 'closeIn' => $this->closeIn(), 'machines' => array_map(fn($m) => ['no' => (int)$m['no'], 'games' => (int)$m['games'], 'big' => (int)$m['big'], 'reg' => (int)$m['reg'], 'user' => $m['user_name'],
                'me' => $m['lease'] !== null && (int)$m['user_id'] === $id], $this->rows('SELECT no, games, big, reg, user_id, user_name, lease FROM machines ORDER BY no'))]];
        }
        if ($method === 'GET' && $route === 'rules') return [200, array_replace(SlotEngine::RULES, ($b['v'] ?? null) === '3' ? [] : SlotEngine::FREE) + ['items' => self::ITEMS]];
        $no = is_array($b) ? filter_var($b['no'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1, 'max_range' => self::MACHINES]]) : false;
        if (!$no) return [400, ['error' => 'no']];
        $lease = is_string($b['lease'] ?? null) ? $b['lease'] : '';
        if ($closed && in_array($route, ['start', 'save', 'spin', 'medals'], true)) return [503, ['error' => 'maintenance']];
        switch ("$method $route") {
            case 'GET machine': return $this->machine($no, $lease, $id, preg_match('/^[0-9]{1,15}$/', (string)($b['since'] ?? '')) ? (int)$b['since'] : -1);
            case 'POST start': return in_array($b['v'] ?? null, [2, 3], true) ? $this->start($no, $id, (string)$u['name'], $b['player'] ?? null, $b['v'] === 3) : [422, ['error' => 'invalid']];
            case 'POST spin': return $this->spin($no, $lease, $id, $b);
            case 'POST item': return $this->item($no, $lease, $id, $b, $closed);
            case 'POST medals': return $this->buy($no, $lease, $id, $b);
            case 'POST save': $this->release($no, $lease, $id, []); return [409, ['error' => 'lost']];
            case 'POST release': return $this->release($no, $lease, $id, $b);
        }
        return [404, ['error' => 'not found']];
    }
    private function machine(int $no, string $lease, int $id, int $since): array {
        $rows = $since < 0 ? $this->rows('SELECT * FROM (SELECT * FROM wins WHERE created_at >= ? ORDER BY created_at DESC, id DESC LIMIT 5) ORDER BY id', [time() - self::NEWS])
            : $this->rows('SELECT * FROM wins WHERE id > ? ORDER BY id LIMIT 20', [$since]);
        $wins = array_map(fn($w) => ['id' => (int)$w['id'], 'no' => (int)$w['no'], 'name' => $w['name'], 'type' => $w['type']], $rows);
        $last = $wins ? end($wins)['id'] : ($since < 0 ? (int)$this->row('SELECT COALESCE(MAX(id), 0) AS n FROM wins')['n'] : $since);
        return [200, ['maintenance' => $this->maintenance()[0], 'closeIn' => $this->closeIn(), 'machine' => $this->view($no, $lease, $id), 'player' => $this->player($id), 'wins' => $wins, 'last' => $last]];
    }
    // $old：ゲームのセーブに残る、前からの累計。サーバーに累計が無い人の分だけ引き継ぐ。$medals：メダルの枚数をサーバーで持つ（v=3）
    private function start(int $no, int $id, string $name, $old, bool $medals): array {
        if ($old !== null && !($old = self::stat($old))) return [422, ['error' => 'invalid']];
        $this->releaseIdle(); // Cron が止まっていても、40分を過ぎた台には座れるようにする
        $lease = bin2hex(random_bytes(16));
        $ok = $this->tx(function () use ($no, $id, $name, $lease, $old, $medals): bool {
            $m = $this->current($this->row('SELECT * FROM machines WHERE no = ?', [$no]));
            if ($m['lease'] !== null && (int)$m['user_id'] !== $id) return false;
            $this->run('UPDATE machines SET ' . self::FREE . ' WHERE user_id = ? AND no <> ?', [$id, $no]); // 座れるのは1人1台
            $this->run('UPDATE machines SET user_id = ?, user_name = ?, lease = ?, played_at = ? WHERE no = ?', [$id, $name, $lease, time(), $no]);
            if ($medals) $this->run('INSERT INTO medals(lease, user_id, no, updated_at) VALUES(?, ?, ?, ?)', [$lease, $id, $no, time()]);
            // 前に座っていた人の、ゲームの途中（目押し・リプレイ・未告知）は引き継がない
            $s = json_decode($m['state'], true) ?: [];
            $e = self::engine($m, $s); $e->sit(); $this->store($no, $e, ['n' => 0, 'win' => $s['win'] ?? null]);
            if ($old && !$this->player($id)) $this->savePlayer($id, $name, $old);
            return true;
        });
        $view = $this->view($no, $lease, $id);
        return $ok ? [200, ['n' => 0, 'lease' => $lease, 'closeIn' => $this->closeIn(), 'machine' => $view, 'player' => $this->player($id)]] : [409, ['error' => 'busy', 'machine' => $view]];
    }
    // 座っている本人の台。解放されたか、別の画面で座り直していれば null
    private function seat(int $no, string $lease, int $id): ?array {
        $m = $this->row('SELECT * FROM machines WHERE no = ? AND user_id = ? AND lease = ?', [$no, $id, $lease]);
        return $m ? $this->current($m) : null;
    }
    // 1ゲーム：前のゲームを、実際に止まった役（landed）で確定し、今のゲームの結果をすべて決めて保存する。
    // 同じ通し番号（n）の送り直しには、抽選せずに同じ返事を返す。名前は、座った時のものを使う
    private function spin(int $no, string $lease, int $id, array $b): array {
        $n = $b['n'] ?? null; $landed = $b['landed'] ?? null; $boost = $this->debug && is_array($b['boost'] ?? null) ? array_values(array_intersect(SlotEngine::BOOSTS, array_filter($b['boost'], 'is_string'))) : [];
        return $this->tx(function () use ($no, $lease, $id, $b, $n, $landed, $boost): array {
            $m = $this->seat($no, $lease, $id);
            if (!$m) return [409, ['error' => 'lost']];
            $s = json_decode($m['state'], true) ?: [];
            if (!isset($s['n']) || !is_int($n)) return [422, ['error' => 'invalid']];
            if ($n === $s['n'] && isset($s['last'])) return [200, $s['last']];
            if ($n !== $s['n'] + 1) return [409, ['error' => 'order']];
            $e = $this->seated($m, $s, $lease, $id);
            if (!$e->accepts($landed)) return [422, ['error' => 'invalid']];
            $r = $e->commit($landed);
            if (!$e->fixedBet() && !self::int($b['bet'] ?? null, 1, 3)) return [422, ['error' => 'invalid']];
            if ($e->medals !== null && !$e->fixedBet() && $e->medals < $b['bet']) return [422, ['error' => 'medals']];
            // 平均で PACE 秒に1回まで。早く届いた分は、1ゲームだけ先に受け付ける
            $now = microtime(true); $pace = getenv('SLOT_PACE'); $pace = $pace !== false && $pace !== '' ? (float)$pace : self::PACE; $next = $s['next'] ?? 0;
            if ($now < $next - $pace) return [429, ['error' => 'fast', 'wait' => (int)ceil(($next - $pace - $now) * 1000)]];
            $win = $this->record($r, $e, $m, $s['win'] ?? null, $id); $e->monitor = $this->monitor($id, $m);
            $out = ['n' => $n] + $e->spin($e->fixedBet() ? 3 : $b['bet'], intdiv(time() + self::DAY, 86400), $boost);
            if (!$this->debug) unset($out['debug']);
            if ($out['after']['end']) $this->ended($win, $out['after']['end']['pay']);
            $this->store($no, $e, ['n' => $n, 'last' => $out, 'prev' => $e->prev, 'next' => max($now, $next) + $pace, 'win' => $win, 'set' => (int)$m['setting']]);
            $this->run('UPDATE machines SET played_at = ? WHERE no = ?', [time(), $no]);
            $this->levers($no, 1); $this->saveMedals($lease, $e->medals);
            $this->savePlayer($id, $m['user_name'], $e->m['player']);
            return [200, $out];
        });
    }
    // メダルを買う。代金のゴールドはゲームが受け持つ。$b['bought'] は買う前の累計で、もう足してあれば送り直しとみなし、足さずに今の枚数を返す
    private function buy(int $no, string $lease, int $id, array $b): array {
        $add = $b['add'] ?? null; $bought = $b['bought'] ?? null;
        if (!in_array($add, self::PACKS, true) || !self::int($bought, 0, 10 ** 12)) return [422, ['error' => 'invalid']];
        return $this->tx(function () use ($no, $lease, $id, $add, $bought): array {
            if (!$this->seat($no, $lease, $id)) return [409, ['error' => 'lost']];
            $now = $this->medals($lease, $id);
            if (!$now) return [422, ['error' => 'invalid']];
            if ($now['bought'] === $bought + $add) return [200, $now];
            if ($now['bought'] !== $bought) return [409, ['error' => 'order'] + $now];
            $this->run('UPDATE medals SET medals = medals + ?, bought = bought + ?, updated_at = ? WHERE lease = ?', [$add, $add, time(), $lease]);
            return [200, $this->medals($lease, $id)];
        });
    }
    // 券を使う：前のゲームを確定してから働かせる。呼び出し側は 200 以外で券を戻すので、断る時は何も変えない（確かめ終わるまで書き込まない）。
    // 同じ key の送り直しには、席を立った後や閉店の後でも、働かせずに前と同じ返事を返す（ここで断ると、働いた券が戻ってしまう）
    private function item(int $no, string $lease, int $id, array $b, bool $closed): array {
        $item = $b['item'] ?? null; $key = $b['key'] ?? null; $n = $b['n'] ?? null; $landed = $b['landed'] ?? null;
        if (!in_array($item, self::ITEMS, true) || !is_string($key) || preg_match('/\A[a-z0-9]{8,40}\z/', $key) !== 1) return [422, ['error' => 'invalid']];
        return $this->tx(function () use ($no, $lease, $id, $item, $key, $n, $landed, $closed): array {
            if ($old = $this->row('SELECT item, reply FROM item_uses WHERE user_id = ? AND key = ?', [$id, $key])) return $old['item'] === $item ? [200, json_decode($old['reply'], true)] : [422, ['error' => 'invalid']];
            if ($closed) return [503, ['error' => 'maintenance']];
            $m = $this->seat($no, $lease, $id);
            if (!$m) return [409, ['error' => 'lost']];
            $s = json_decode($m['state'], true) ?: [];
            if (!isset($s['n']) || !is_int($n)) return [422, ['error' => 'invalid']];
            if ($n !== $s['n']) return [409, ['error' => 'order']];
            $e = $this->seated($m, $s, $lease, $id);
            if (!$e->accepts($landed)) return [422, ['error' => 'invalid']];
            $extra = array_intersect_key($s, self::SPIN); unset($extra['prev']);
            if ($e->prev) {
                $extra['win'] = $this->record($e->commit($landed), $e, $m, $s['win'] ?? null, $id);
                $this->savePlayer($id, $m['user_name'], $e->m['player']); $this->saveMedals($lease, $e->medals);
            } else $extra['win'] = $s['win'] ?? null;
            $e->item($item);
            $this->store($no, $e, $extra);
            $kind = rtrim($item, '0..9'); $value = (int)substr($item, strlen($kind));
            $left = fn(int $sec): int => min($sec, $this->closeIn() ?? $sec); // 閉店で終わる
            if ($kind === 'set' || $kind === 'high') { // 重ねず、最後の券だけが効く。値は、いつも元の設定から決める
                $total = $left(self::SET_TIME);
                $this->run('REPLACE INTO set_items(no, user_id, item, setting, until, total) VALUES(?, ?, ?, ?, ?, ?)', [$no, $id, $item, $kind === 'set' ? min(6, $m['base'] + $value) : random_int($value, 6), time() + $total, $total]);
            }
            if (in_array($kind, ['flag', 'mode', 'stock'], true)) { // 効いている間なら、残り時間に足す
                $total = $left(($this->monitor($id, $m)[$kind]['left'] ?? 0) + $value * 60);
                $this->run("INSERT INTO monitors(user_id, $kind, {$kind}_total) VALUES(?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET $kind = excluded.$kind, {$kind}_total = excluded.{$kind}_total", [$id, time() + $total, $total]);
            }
            $out = ['item' => $item] + ($item === 'look' ? ['set' => (int)$m['setting']] : []) + ['machine' => $this->view($no, $lease, $id)];
            $this->run('INSERT INTO item_uses(user_id, key, item, no, reply, created_at) VALUES(?, ?, ?, ?, ?, ?)', [$id, $key, $item, $no, json_encode($out, JSON_THROW_ON_ERROR), time()]);
            return [200, $out];
        });
    }
    // 解放：spin で遊んだ台は、最後のゲームを、実際に止まった役で確定してから空ける。番号や役が合わなければ、仮に確定した内容のまま空ける（席を立てなくなるのを防ぐ）。
    // 清算するメダルを返す（v=2 の台は null）。先に台が空いていても、同じ lease で何度呼んでも、残っている枚数を返す
    private function release(int $no, string $lease, int $id, array $b): array {
        return $this->tx(function () use ($no, $lease, $id, $b): array {
            $m = $this->seat($no, $lease, $id);
            if (!$m) return [200, $this->medals($lease, $id)];
            $s = json_decode($m['state'], true) ?: []; $landed = $b['landed'] ?? null;
            if (isset($s['n'])) {
                $win = $s['win'] ?? null; $e = $this->seated($m, $s, $lease, $id);
                if (($b['n'] ?? null) === $s['n'] && $e->prev && $e->accepts($landed)) {
                    $win = $this->record($e->commit($landed), $e, $m, $win, $id);
                    $this->savePlayer($id, $m['user_name'], $e->m['player']); $this->saveMedals($lease, $e->medals);
                }
                $e->sit(); $this->store($no, $e, ['win' => $win]);
            }
            $this->run('UPDATE machines SET ' . self::FREE . ' WHERE no = ?', [$no]);
            return [200, $this->medals($lease, $id)];
        });
    }
}
