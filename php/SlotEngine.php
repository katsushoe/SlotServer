<?php
// スロットじじいの抽選（PHP 8.0 以上）。確率表と、1ゲームの計算だけを行う。通信・保存・本人の確認は SlotServer.php が行う。
// 確率と規則の正本は、このファイル。変える時の手順は README の「確率を変える時」。同じ乱数なら照合用データと同じ結果になることを、tests/test_slot_engine.cjs で確かめる。
// 乱数を使う順番も規則の一部なので、入れ替えない
declare(strict_types=1);

final class SlotEngine {
    // 確率表。GET rules でそのまま返す。順に調べる表（stockLoop・cherryStock・after など）は、書いた順にも意味がある
    public const RULES = [
        'range' => 65535, // 役の表の合計。表の値は、このうちの個数
        'wins' => ['mcherry', 'seven', 'bar', 'strong', 'smelon', 'sbell', 'rare', 'tcherry', 'scherry', 'melon', 'bell', 'sreplay', 'replay', 'miss'],
        'tables' => [null, // 設定1〜6。並びは wins と同じ
            [7, 51, 51, 728, 819, 1638, 3277, 1928, 3855, 3277, 7860, 2048, 14336, 25660],
            [7, 54, 54, 728, 819, 1638, 3277, 1928, 3855, 3277, 7860, 2048, 14336, 25654],
            [7, 57, 57, 728, 819, 1638, 3277, 1928, 3855, 3277, 7860, 2048, 14336, 25648],
            [7, 59, 59, 728, 819, 1638, 3277, 1928, 3855, 3277, 7860, 2048, 14336, 25644],
            [7, 62, 62, 728, 819, 1638, 3277, 1928, 3855, 3277, 7860, 2048, 14336, 25638],
            [7, 65, 65, 728, 819, 1638, 3277, 1928, 3855, 3277, 7860, 2048, 14336, 25632]],
        'pay' => ['bell' => 3, 'sbell' => 3, 'melon' => 6, 'smelon' => 6, 'scherry' => 1, 'tcherry' => 2, 'mcherry' => 1, 'reg' => 0, 'big' => 0],
        'lineCount' => [0, 1, 3, 5], // 賭けた枚数ごとの、有効なラインの数
        'bonusGames' => ['reg' => 20, 'big' => 50],
        'bonusPay' => ['bell' => 15, 'sbell' => 21, 'melon' => 18, 'smelon' => 18], // ボーナス中だけ変わる払い出し。3枚掛けの枚数で、1・2枚掛けでは賭けた枚数に比例する（どれも3の倍数にする）
        'bonusWins' => ['strong' => 512, 'rare' => 1024, 'tcherry' => 512, 'scherry' => 1024, 'melon' => 669], // ボーナス中の表。ベルは bonusBell() で決め、スイカも同じ割合で増減する
        'bonusStrong' => 1 / 30, // ボーナス中のベルのうち、強ベルの割合
        'bonusTarget' => ['reg' => 140, 'big' => 330], 'bonusHelp' => 0.1, 'bonusBellMin' => 0.05, 'bonusBellMax' => 0.9, // 小役お助けカウンター。目標は3枚掛けの払い出しの合計で、賭けた分（20・50ゲーム×3枚）を引くと、増えるのは80枚・180枚
        'big' => [null, 0.476, 0.476, 0.482, 0.479, 0.485, 0.496], // 表のセブン・BAR 以外から当たった時に BIG になる割合
        'odds' => [null, ['big' => 122, 'reg' => 113], ['big' => 116, 'reg' => 108], ['big' => 109, 'reg' => 103], ['big' => 104, 'reg' => 97], ['big' => 97, 'reg' => 92], ['big' => 89, 'reg' => 88]], // 説明画面用（分母）
        'payback' => [null, 117.2, 119.2, 121.3, 123.0, 125.5, 128.2], // 機械割（%）。説明画面用
        'rise' => [ // モードが1つ上がる確率（行き先ごと）
            'B' => ['scherry' => 0.01, 'bell' => 0.02, 'sreplay' => 0.05, 'melon' => 0.03, 'rare' => 0.06, 'tcherry' => 0.12, 'sbell' => 0.18, 'smelon' => 0.35, 'strong' => 0.7, 'miss' => 0.01],
            'H' => ['scherry' => 0.0005, 'bell' => 0.001, 'sreplay' => 0.002, 'melon' => 0.002, 'rare' => 0.003, 'tcherry' => 0.006, 'sbell' => 0.0075, 'smelon' => 0.015, 'strong' => 0.03, 'miss' => 0.0005],
            'I' => ['scherry' => 0.0005, 'bell' => 0.001, 'sreplay' => 0.002, 'melon' => 0.002, 'rare' => 0.003, 'tcherry' => 0.006, 'sbell' => 0.0075, 'smelon' => 0.015, 'strong' => 0.03, 'miss' => 0.0005]],
        'fall' => ['miss' => 0.12, 'replay' => 0.2, 'scherry' => 0.04, 'bell' => 0.04], // B から A へ落ちる確率
        'continue' => ['H' => [null, 0.5, 0.54, 0.58, 0.62, 0.66, 0.7], 'I' => [null, 0.87, 0.88, 0.89, 0.9, 0.91, 0.92]], // 天国・超天国のフラグが、当たるたびに残る確率（設定ごと）
        'high' => [null, 240, 260, 279, 299, 319, 337], 'highCherry' => 21845, // モードB の、セブン・BAR それぞれと単チェリーの個数
        'stock' => ['miss' => 0.0005, 'scherry' => 0.03, 'rare' => 0.05, 'tcherry' => 0.04, 'melon' => 0.2, 'sbell' => 0.1, 'strong' => 0.2], // ボーナス中に、ボーナスが1つ貯まる確率
        'chance' => 0.4, // ストックに当たったゲームが、チャンス（JIJI 狙い）になる確率
        'fake' => ['miss' => 0.0003, 'scherry' => 0.02, 'rare' => 0.02, 'tcherry' => 0.02, 'melon' => 0.09, 'sbell' => 0.05, 'strong' => 0.08],
        'trigger' => [ // 役からボーナスに当たる確率（モードごと）。A では当たらず、強い役からの当選は主に B で起こす
            'A' => ['scherry' => 0, 'melon' => 0, 'rare' => 0, 'tcherry' => 0, 'sbell' => 0, 'smelon' => 0, 'strong' => 0],
            'B' => ['scherry' => 0.004, 'melon' => 0.02, 'rare' => 0.04, 'tcherry' => 0.06, 'sbell' => 0.1, 'smelon' => 0.16, 'strong' => 0.24],
            'H' => ['scherry' => 0.15, 'melon' => 0.25, 'rare' => 0.3, 'tcherry' => 0.35, 'sbell' => 0.4, 'smelon' => 0.5, 'strong' => 0.6],
            'I' => ['scherry' => 1, 'melon' => 1, 'rare' => 1, 'tcherry' => 1, 'sbell' => 1, 'smelon' => 1, 'strong' => 1],
            'G' => ['scherry' => 0.00125, 'melon' => 0.0025, 'rare' => 0.00375, 'tcherry' => 0.005, 'sbell' => 0.0075, 'smelon' => 0.0125, 'strong' => 0.0625],
            'F' => ['scherry' => 0.00125, 'melon' => 0.0025, 'rare' => 0.00375, 'tcherry' => 0.005, 'sbell' => 0.0075, 'smelon' => 0.0125, 'strong' => 0.0625]],
        'triggerLow' => ['scherry' => 0.004, 'melon' => 0.02, 'rare' => 0.04, 'tcherry' => 0.06, 'sbell' => 0.1, 'smelon' => 0.16, 'strong' => 0.24], // 設定1のモードB。今は、ほかの設定（trigger の B）と同じ値
        'triggerHeld' => ['scherry' => 0.0696, 'melon' => 0.116, 'rare' => 0.1392, 'tcherry' => 0.1624, 'sbell' => 0.18560000000000001, 'smelon' => 0.232, 'strong' => 0.2784], // 天国・超天国のフラグが立っている間の F・G
        'afterWin' => 5, // F・G で、セブン・BAR に当たる確率をモードA の何倍にするか
        'ceiling' => ['A' => 999, 'B' => 999, 'H' => 99, 'I' => 99], // 天井
        'after' => ['F' => 0.1, 'H' => 0.03, 'I' => 0.01], // ボーナスが終わった時の行き先（残りは G）
        'afterGames' => 32, 'afterHigh' => [null, 0.05, 0.07, 0.09, 0.12, 0.16, 0.2], // F・G のゲーム数と、G の終わりに B へ移る確率（設定ごと）
        'through' => [0.02, 0.03, 0.05, 0.08, 0.13, 0.25, 1], 'throughSuper' => 0.1, // スルー回数ごとの、天国・超天国へ移る確率と、そのうち超天国の割合
        'stockLoop' => [60 => 0, 70 => 0, 80 => 0], 'cherryLoop' => [80 => 0.3], 'ceilingLoop' => [60 => 0.3, 70 => 0.3, 80 => 0.3], // ループストックが手に入る確率（当選時・中段チェリー・A と B の天井）。当選時の獲得は廃止したので 0。説明画面が使うので、項目は残す
        'cherryStock' => [3 => 0.8, 4 => 0.11, 5 => 0.05, 6 => 0.03, 7 => 0.01], // 中段チェリーで貯まる個数
        'cue' => ['rare', 'strong', 'melon', 'smelon'], 'cueMiss' => 0.05, // 特殊なスタート音
        'tell' => [null, null, 0, 1, 2, 3], // 告知の時機
        'orders' => ['012', '021', '102', '120', '201', '210'], // 押し順ナビ
        'boost' => 1 / 20, // DEBUGメニューで ON にした抽選の確率
    ];
    // ボーナス中は賭けない、v=2 で座った台（0.1.22.0 までのゲーム）の値。GET rules でも、v=3 が無ければこの値を返す
    public const FREE = ['bonusPay' => ['bell' => 8, 'sbell' => 12, 'melon' => 12, 'smelon' => 12], 'bonusTarget' => ['reg' => 80, 'big' => 180], 'payback' => [null, 125.3, 128.8, 132.7, 136.2, 141.3, 147.2]];
    public const BOOSTS = ['mcherry', 'seven', 'bar', 'loop60', 'loop70', 'loop80', 'tcherry', 'sreplay', 'sbell', 'smelon', 'strong'];
    private const REPLAYS = ['replay', 'sreplay'];
    private const NAV = ['bell' => ['bell', 'sbell'], 'sbell' => ['bell', 'sbell'], 'melon' => ['melon', 'smelon'], 'smelon' => ['melon', 'smelon']]; // 押し順ナビが出る役と、揃い得る形
    private const MISSED = ['sbell' => 'bell', 'smelon' => 'melon', 'sreplay' => 'replay', 'tcherry' => 'scherry']; // 取りこぼした時に揃い得る、弱い形
    private const MODE_UP = ['A' => 'B', 'F' => 'B', 'G' => 'B', 'B' => 'H', 'H' => 'I'];
    private const BONUS_MODE = ['big' => 'D', 'reg' => 'E'];
    private const DAYS = 7, POINTS = 120, LOGS = 10; // グラフの日数と1日の点の数、当選履歴の件数
    // レバーで決まり、止まってから台に写す項目
    private const NEXT = ['mode' => 1, 'loop' => 1, 'flag' => 1, 'stock' => 1, 'stockLoop' => 1, 'd' => 1, 'hit' => 1, 'through' => 1, 'jiji' => 1, 'since' => 1, 'stay' => 1, 'lit' => 1];
    public const STAT = ['games' => 0, 'big' => 0, 'reg' => 0, 'diff' => 0, 'days' => [], 'log' => []];
    // 台：mode モード、loop 天国・超天国のフラグ、flag 当選、stock 貯まった数、bonus ボーナスの途中、d・hit 終了後の32ゲーム、through スルー、since・stay 天井まで、quiet 未告知、free リプレイの枚数、heaven 超天国の曲、stat この台の記録、player 自分の累計、
    // lit 当選のきっかけと、その時のモード（記録用。抽選には使わない）：by は direct 表で直接、役の名前、after ボーナス終了後の32ゲーム、ceiling 天井、stock 貯まった分、item 券、
    // cherry 券で決まった中段チェリーの、残りの回数、full ボーナス中の払い出しを、すべて3枚掛けとして数えた合計（小役お助けカウンター用。この項目が無かった版で始まったボーナスでは null で、カウンターは働かない）
    public const MACHINE = ['mode' => 'A', 'loop' => null, 'flag' => null, 'stock' => 0, 'stockLoop' => 0, 'bonus' => null, 'd' => 0, 'hit' => 0, 'through' => 0, 'jiji' => false, 'since' => 0, 'stay' => 0,
        'quiet' => false, 'free' => 0, 'heaven' => false, 'lit' => null, 'cherry' => 0, 'full' => null, 'stat' => self::STAT, 'player' => self::STAT];

    public array $m;            // 台
    public ?array $prev = null; // 仮に確定した前のゲーム：before そのゲームの前の台、g 引いた内容
    public array $monitor = []; // after の monitor に入れるもの：flag・mode・stock（中身の value と、flag の loop・stockLoop は、ここで付ける）と set（設定を変える券。value は券の id）
    public ?int $medals = null; // 手持ちのメダル。null なら数えない（v=2 で座った台）
    public bool $bonusBet = true; // ボーナス中も賭けるか。false は v=2 で座った台で、賭けない代わりに払い出しが少ない
    private int $set;
    private $rand;
    private array $boost = [];

    // $rand：0以上1未満の小数を返す関数（テストで決まった乱数を渡すため）。省くと、推測できない乱数を使う
    public function __construct(int $set, array $m = [], ?array $prev = null, ?callable $rand = null) {
        $this->set = $set; $this->m = array_intersect_key($m, self::MACHINE) + self::MACHINE; $this->prev = $prev;
        $this->rand = $rand ?? static fn(): float => random_int(0, (1 << 53) - 1) / (1 << 53);
    }
    private function r(): float { return ($this->rand)(); }
    private function rint(int $a, int $b): int { return $a + (int)floor($this->r() * ($b - $a + 1)); }
    private static function round(float $x): int { return (int)floor($x + 0.5); }
    // 確率の表（値ごとの確率）から1つ選ぶ。どれにも当たらなければ null
    private function pick(array $odds) { $v = $this->r(); foreach ($odds as $k => $p) if (($v -= $p) < 0) return $k; return null; }

    // ---------- 外から使う処理 ----------
    // 座った時：前の人のゲームの途中を消す
    public function sit(): void { $this->m['quiet'] = false; $this->m['free'] = 0; $this->m['heaven'] = false; $this->prev = null; $this->tune(); }

    // 前のゲームで、実際に止まった役として受け付けるか
    public function accepts($landed): bool {
        if ($landed === null || !$this->prev) return true;
        $g = $this->prev['g'];
        return in_array($landed, [$g['role'], self::MISSED[$g['role']] ?? $g['role'], 'miss', 'scherry', ...($g['nav'] !== null ? self::NAV[$g['role']] : []), ...($g['aim'] !== null && !$g['fake'] ? [$g['aim']] : [])], true);
    }
    // 前のゲームを、実際に止まった役で確定する（accepts で確かめてから呼ぶ）。[start 揃ったボーナスの種類か null, end 終わったボーナスか null] を返す。仮に確定した内容のままなら、どちらも null。メダルは、払い出しの差だけを直す
    public function commit(?string $landed): array {
        $p = $this->prev; $this->prev = null;
        if (!$p || $landed === null || $landed === $p['g']['role']) return ['start' => null, 'end' => null];
        $this->m = $p['before'];
        if ($this->medals !== null) $this->medals += self::payOf($p['g'], $landed) - self::payOf($p['g'], $p['g']['role']);
        return $this->settle($p['g'], $landed);
    }
    // 券の働き（commit の後に呼ぶ）。設定を変える券とモニターは SlotServer が行う
    public function item(string $id): void {
        $m = &$this->m;
        if ($id === 'mcherry') $m['cherry']++;
        elseif ($id === 'bonus') { // 天国・超天国のフラグとループストックは引き直さず、そのまま残す
            if ($m['flag'] !== null || $m['bonus']) $m['stock']++; else $this->light($m, null, 'item');
            $m['quiet'] = false; // 未告知の当選も、ここで告知する。光らないと、先に当たっていたことが分かってしまう
        }
        $this->tune();
    }
    // 賭けなくてよいか（リプレイの次と、v=2 のボーナス中）
    public function fixedBet(): bool { return $this->m['free'] > 0 || $this->m['bonus'] !== null && !$this->bonusBet; }
    // 1ゲーム（commit の後に呼ぶ）。$today：日付（通し番号。日本時間の3時で替わる）。画面へ返す内容を返す。debug は、デバッグモード以外では呼び出し側が取り除く
    public function spin(int $bet, int $today, array $boost = []): array {
        $this->boost = $boost;
        $before = $this->m; $rank = $this->rank();
        $g = $this->lever($bet, $today); $r = $this->settle($g, $g['role']); $m = $this->m;
        if ($this->medals !== null) $this->medals += $r['pay'] - $g['cost'];
        $out = ['role' => $g['role'], 'pay' => $r['pay'], 'flag' => in_array($g['role'], ['miss', 'scherry', 'mcherry'], true) ? $g['flag'] : null, 'aim' => $g['aim'], 'cue' => $g['cue'], 'rev' => $g['rev'], 'fake' => $g['fake'], 'nav' => $g['nav'], 'tell' => $g['tell'],
            'after' => $this->after($r['end']), 'player' => $m['player']];
        if ($g['aim'] === 'big' || $g['aim'] === 'reg') { // 目押しが成功した場合の様子
            $medals = $this->medals; $this->m = $before; $hit = $this->settle($g, $g['aim']);
            if ($medals !== null) $this->medals += $hit['pay'] - $r['pay'];
            $out['hit'] = ['after' => $this->after(), 'player' => $this->m['player']];
            $this->m = $m; $this->medals = $medals;
        }
        $out['debug'] = ['value' => $g['draw']['value'], 'win' => $g['draw']['win'], 'from' => $g['draw']['from'], 'to' => $g['draw']['to'], 'before' => $before['mode'], 'move' => !empty($g['next']['hit']) ? 0 : $this->rank() <=> $rank] + $this->debug();
        unset($g['draw'], $g['cue'], $g['rev']);
        $this->prev = ['before' => $before, 'g' => $g];
        return $out;
    }
    // 3つ止まった後の様子。設定・モード・ストックと、まだ告知していない当選は入れない（モニターが効いている人には、その分だけを monitor に入れる）
    public function after(?array $end = null): array {
        $m = $this->m; $monitor = [];
        foreach ($this->monitor as $k => $v) $monitor[$k] = $v + ['value' => $m[$k] ?? null];
        if (isset($monitor['flag'])) $monitor['flag'] += ['loop' => $m['loop'], 'stockLoop' => $m['stockLoop']]; // 天国・超天国のフラグと、ループストックの継続率
        return ['lamp' => $m['flag'] !== null && !$m['quiet'], 'jiji' => $m['jiji'], 'heaven' => $m['heaven'], 'bonus' => $m['bonus'], 'free' => $m['free'], 'end' => $end, 'stat' => $m['stat']] + ($monitor ? ['monitor' => $monitor] : []) + ($this->medals !== null ? ['medals' => $this->medals] : []);
    }
    // デバッグパネル用の、台の中身
    public function debug(): array { return ['set' => $this->set] + array_intersect_key($this->m, ['mode' => 1, 'flag' => 1, 'stock' => 1, 'stockLoop' => 1, 'loop' => 1]); }

    // ---------- 1ゲーム ----------
    // レバー：乱数で決まることを、すべてここで決める
    private function lever(int $bet, int $today): array {
        $s = $this->m; $bonus = $s['bonus'];
        $cost = $this->fixedBet() ? 0 : $bet;
        $bet = $bonus && !$cost ? 3 : ($s['free'] ?: $bet);
        $draw = $this->draw($s, $bet); $win = $draw['win'];
        $role = $win === 'seven' || $win === 'bar' ? 'miss' : $win; $flag = $bonus ? null : $s['flag'];
        $g = ['draw' => $draw, 'bet' => $bet, 'cost' => $cost, 'flag' => $flag, 'role' => $role, 'aim' => null, 'stock' => false, 'fake' => false, 'rev' => false, 'nav' => null, 'cue' => false, 'tell' => null, 'next' => null, 'bonus' => $bonus !== null, 'today' => $today];
        if ($bonus) {
            $g['stock'] = $this->r() < (self::RULES['stock'][$role] ?? 0); // 確率 0 の役でも、乱数は1つ使う
            $g['fake'] = !$g['stock'] && isset(self::RULES['fake'][$role]) && $this->r() < self::RULES['fake'][$role];
            $g['rev'] = $g['fake'] || $g['stock'] && $this->r() < self::RULES['chance'];
            if ($g['rev']) { $g['role'] = 'miss'; $g['aim'] = 'stock'; }
            elseif (isset(self::NAV[$role])) $g['nav'] = self::RULES['orders'][$this->rint(0, 5)];
            if ($bonus['left'] <= 1) $g['next'] = $this->lastGame($s, $g['stock']);
            return $g;
        }
        if ($flag !== null && $role === 'miss') $g['aim'] = $flag;
        $g['cue'] = ($flag === null || $s['quiet']) && (in_array($win, self::RULES['cue'], true) || $win === 'miss' && $this->r() < self::RULES['cueMiss']);
        if ($flag === null) { $t = $s; $hit = $this->drawBonus($t, $win, $bet); $g['next'] = ['hit' => $hit, 'state' => array_intersect_key($t, self::NEXT)]; }
        if ($flag !== null ? $s['quiet'] : $g['next']['hit']) $g['tell'] = self::RULES['tell'][$this->rint(0, 5)];
        if ($flag !== null && $win === 'mcherry') { // 当たっている間の中段チェリー
            $t = $s; $t['loop'] = 'I'; $t['jiji'] = true; $this->cherryPrize($t);
            $g['next'] = ['hit' => false, 'state' => array_intersect_key($t, self::NEXT)];
        }
        return $g;
    }
    // 止まってから：実際に止まった役で確定する。乱数は使わない
    private function settle(array $g, string $landed): array {
        $m = &$this->m; $start = $landed === 'big' || $landed === 'reg' ? $landed : null; $end = null;
        $pay = self::payOf($g, $landed);
        if ($g['bonus']) {
            $m['bonus']['left']--; $m['bonus']['pay'] += $pay; if ($m['full'] !== null) $m['full'] += self::bonusPay($landed);
            if ($m['bonus']['left'] <= 0) { $end = $m['bonus']; $m['bonus'] = null; $m = $g['next']['state'] + $m; }
            elseif ($g['stock']) $m['stock']++;
        } else {
            if ($m['cherry'] > 0) $m['cherry']--;
            $m['free'] = in_array($landed, self::REPLAYS, true) ? $g['bet'] : 0;
            if ($start) {
                $m['flag'] = null; $m['quiet'] = false; $m['jiji'] = $m['loop'] === 'I'; $m['mode'] = self::BONUS_MODE[$start];
                $m['bonus'] = ['type' => $start, 'left' => self::RULES['bonusGames'][$start], 'pay' => $pay]; $m['full'] = $pay;
            } else {
                if ($g['next']) $m = $g['next']['state'] + $m;
                if ($g['flag'] === null) $m['quiet'] = $g['next']['hit'];
                if ($g['tell'] !== null) $m['quiet'] = false;
            }
        }
        foreach (['stat', 'player'] as $k) self::record($m[$k], $g['today'], $pay - $g['cost'], !$g['bonus'], $start);
        if ($start) $m['stat']['log'] = array_slice([['d' => $g['today'], 'g' => $m['stat']['games'], 't' => $start], ...array_values(array_filter($m['stat']['log'], fn($e) => $e['d'] === $g['today']))], 0, self::LOGS);
        if ($end) $m['stat']['games'] = 0;
        $this->tune();
        return ['pay' => $pay, 'start' => $start, 'end' => $end];
    }
    // 回数・差枚数・グラフの記録。1日の点が多くなったら、1つおきに間引く
    private static function record(array &$st, int $today, int $diff, bool $normal, ?string $start): void {
        $i = count($st['days']) - 1;
        if ($i < 0 || $st['days'][$i]['d'] !== $today) {
            $st['days'][] = ['d' => $today, 'start' => $st['diff'], 'n' => 0, 'step' => 1, 'pts' => []];
            $st['days'] = array_slice($st['days'], -self::DAYS); $i = count($st['days']) - 1;
        }
        $st['diff'] += $diff; if ($normal) $st['games']++; if ($start) $st[$start]++;
        $day = &$st['days'][$i];
        if (++$day['n'] % $day['step'] === 0) $day['pts'][] = $st['diff'];
        if (count($day['pts']) > self::POINTS) { $day['pts'] = array_values(array_filter($day['pts'], fn($i) => $i % 2 === 1, ARRAY_FILTER_USE_KEY)); $day['step'] *= 2; }
    }
    // 超天国の曲を流すか：モードI か、I で当たってから揃うまで。ボーナス終了後の32ゲームは、前から流れている時だけ続ける
    private function tune(): void {
        $m = &$this->m;
        $glow = !$m['bonus'] && $m['stat']['big'] + $m['stat']['reg'] > 0 && $m['stat']['games'] < self::RULES['afterGames'];
        $m['heaven'] = $m['mode'] === 'I' || $m['mode'] === 'C' && $m['jiji'] && (!$glow || $m['heaven']);
    }
    // モードの高さ（デバッグパネルの、上がった・落ちたの表示用）
    private function rank(): int { return $this->m['loop'] !== null ? ($this->m['loop'] === 'I' ? 3 : 2) : ($this->m['mode'] === 'B' ? 1 : 0); }

    // ---------- 役の抽選 ----------
    // 払い出し。ボーナス中のベルとスイカは賭けた枚数に比例し、賭けない台（cost が 0）では FREE の枚数
    private static function payOf(array $g, string $landed): int {
        if ($g['bonus'] && isset(self::RULES['bonusPay'][$landed])) return $g['cost'] ? intdiv(self::RULES['bonusPay'][$landed] * $g['cost'], 3) : self::FREE['bonusPay'][$landed];
        return self::RULES['pay'][$landed] ?? 0;
    }
    private static function bonusPay(string $role): int { return self::RULES['bonusPay'][$role] ?? self::RULES['pay'][$role] ?? 0; }
    // 小役お助けカウンター：3枚掛けの払い出しの合計（$full）が平均で目標（bonusTarget）になるように、ボーナス中のベルの個数（弱と強の合計）を決める
    private static function bonusBell(array $b, ?int $full): int {
        $c = self::RULES; $games = $c['bonusGames'][$b['type']]; $start = $c['pay'][$b['type']]; $target = $c['bonusTarget'][$b['type']];
        $other = 0; foreach (['scherry', 'tcherry', 'melon'] as $id) $other += $c['bonusWins'][$id] / $c['range'] * self::bonusPay($id);
        $bell = $c['bonusPay']['bell'] + ($c['bonusPay']['sbell'] - $c['bonusPay']['bell']) * $c['bonusStrong'];
        $base = (($target - $start) / $games - $other) / $bell;
        $ahead = $full === null ? 0 : $full - ($start + ($target - $start) * ($games - $b['left']) / $games); // 目標を何枚上回っているか
        return self::round($c['range'] * min($c['bonusBellMax'], max($c['bonusBellMin'], $base - $c['bonusHelp'] * $ahead / $bell)));
    }
    // 今のゲームで使う表：役 => 個数
    private function table(array $s, int $bet): array {
        $c = self::RULES;
        if ($s['bonus']) {
            $type = $s['bonus']['type']; $bells = self::bonusBell($s['bonus'], $s['full']); $sbell = self::round($bells * $c['bonusStrong']); $n = $c['bonusWins'];
            $n['melon'] = self::round($n['melon'] * $bells / self::bonusBell(['type' => $type, 'left' => $c['bonusGames'][$type]], $c['pay'][$type]));
            $n['sbell'] = $sbell; $n['bell'] = $bells - $sbell; $n['miss'] = 0;
        } else {
            $n = array_combine($c['wins'], $c['tables'][$this->set]);
            if ($s['mode'] === 'B') { $n['seven'] = $n['bar'] = $c['high'][$this->set]; $n['scherry'] = $c['highCherry']; }
            if (($s['mode'] === 'F' || $s['mode'] === 'G') && $s['loop'] === null) { $n['seven'] *= $c['afterWin']; $n['bar'] *= $c['afterWin']; }
            if ($s['flag'] !== null) $n['seven'] = $n['bar'] = 0; // 当たっている間は、重ねて当たらない
            foreach ($n as $id => $v) if ($id !== 'mcherry' && !in_array($id, self::REPLAYS, true)) $n[$id] = self::round($v * $c['lineCount'][$bet] / 5); // 1・2枚掛けは当たりにくい
            if ($bet === 1) { $n['scherry'] += $n['tcherry']; $n['tcherry'] = 0; } // 中央の1本だけではチェリーを揃えない
            $n['miss'] = 0;
            if ($this->boost) { // 増えた分は純ハズレから、足りなければ単チェリーから取る
                foreach ($n as $id => $v) if (in_array($id, $this->boost, true) && !($s['flag'] !== null && ($id === 'seven' || $id === 'bar')) && !($bet === 1 && $id === 'tcherry')) $n[$id] = max($v, self::round($c['range'] * $c['boost']));
                $n['scherry'] -= max(0, array_sum($n) - $c['range']);
            }
        }
        $n['miss'] = $c['range'] - array_sum($n); // 残りはすべて純ハズレ
        return $n;
    }
    private function draw(array $s, int $bet): array { // 券で決まった中段チェリーは、表の先頭（値 1）を引いたことにする
        $value = $s['cherry'] > 0 && !$s['bonus'] ? 1 : $this->rint(1, self::RULES['range']); $n = $this->table($s, $bet); $from = 1;
        foreach (self::RULES['wins'] as $id) {
            $to = $from + ($n[$id] ?? 0) - 1;
            if ($value <= $to) return ['value' => $value, 'win' => $id, 'from' => $from, 'to' => $to];
            $from = $to + 1;
        }
        throw new LogicException('slot table');
    }

    // ---------- ボーナスの当選とモード（$s は台の写し） ----------
    // 上がる・落ちる確率を決めるモード。F・G にいても、天国・超天国のフラグが立っている間は H・I と同じ
    private static function level(array $s): string { return $s['loop'] !== null && ($s['mode'] === 'F' || $s['mode'] === 'G') ? $s['loop'] : $s['mode']; }
    // ボーナスに当たったら true
    private function drawBonus(array &$s, string $win0, int $bet): bool {
        $c = self::RULES; $mode = $s['mode']; $type = ['seven' => 'big', 'bar' => 'reg'][$win0] ?? null; $role = $type ? 'miss' : $win0;
        $trigger = (self::level($s) !== $mode ? $c['triggerHeld'] : ($mode === 'B' && $this->set === 1 ? $c['triggerLow'] : $c['trigger'][$mode] ?? []))[$role] ?? 0;
        $win = $type !== null; $by = $win ? 'direct' : null; $ended = $top = false; // ended：終了後の32ゲームが、このゲームで終わった、top：A・B の天井に着いた
        if ($trigger && $this->r() < $trigger) { $win = true; $by ??= $role; }
        if ($bet === 3) {
            $s['since']++; $s['stay']++;
            if ($s['d'] > 0) { $s['d']--; if ($s['hit'] > 0 && --$s['hit'] === 0) { $win = true; $by ??= 'after'; } $ended = $s['d'] === 0; }
            $low = $mode === 'A' || $mode === 'B';
            if (isset($c['ceiling'][$mode]) && ($low ? $s['since'] : $s['stay']) >= $c['ceiling'][$mode]) { $win = true; $by ??= 'ceiling'; $top = $low; }
        }
        if ($role === 'mcherry') $this->cherryPrize($s);
        if ($win) {
            $this->light($s, $type, $by);
            // ループストックを持っていれば、その抽選だけをして、天国・超天国のフラグは残す。フラグが消えても jiji は揃うまで残す（告知より先に気づかれないように）
            if (!$s['stockLoop'] && $s['loop'] !== null && $this->r() >= $c['continue'][$s['loop']][$this->set]) $s['loop'] = null;
            $this->loopStock($s);
            if ($top) $s['stockLoop'] = max($s['stockLoop'], $this->pick($c['ceilingLoop']) ?? 0); // 天井の恩恵。持っているものより低い継続率には変えない
            return true;
        }
        foreach ([80, 70, 60] as $rate) if (!$s['stockLoop'] && in_array('loop' . $rate, $this->boost, true) && $this->r() < $c['boost']) $s['stockLoop'] = $rate;
        if ($ended) $this->through($s);
        if ($role === 'mcherry') { self::enter($s, 'I'); return false; }
        $at = self::level($s); $held = $at !== $s['mode']; $up = self::MODE_UP[$at] ?? null; // held：フラグが立ったまま F・G にいる
        $rise = $up ? (in_array($role, $this->boost, true) ? 1 : $c['rise'][$up][$role] ?? 0) : 0; $v = $this->r();
        if ($v < $rise) { if ($held) { $s['loop'] = $up; $s['jiji'] = $up === 'I'; } else self::enter($s, $up); }
        elseif ($v < $rise + ($at === 'B' ? $c['fall'][$role] ?? 0 : 0)) self::enter($s, 'A');
        return false;
    }
    // モードを移る。天井のゲーム数は数え直す（H から I へは引き継ぐ）
    private static function enter(array &$s, string $mode): void {
        if ($mode !== $s['mode'] && !($s['mode'] === 'H' && $mode === 'I')) $s['stay'] = 0;
        $heaven = $mode === 'H' || $mode === 'I';
        $s['mode'] = $mode; $s['loop'] = $heaven ? $mode : null; $s['jiji'] = $mode === 'I';
        if ($heaven) { $s['through'] = 0; if (!$s['hit']) $s['d'] = 0; }
    }
    // ボーナス終了後の32ゲームで当たらなかった（スルー）
    private function through(array &$s): void {
        $c = self::RULES;
        if ($s['loop'] !== null) { self::enter($s, $s['loop']); return; }
        $s['through'] = min($s['through'] + 1, count($c['through']));
        if ($this->r() < $c['through'][$s['through'] - 1]) self::enter($s, $this->r() < $c['throughSuper'] ? 'I' : 'H');
        elseif ($s['mode'] === 'G') self::enter($s, $this->r() < $c['afterHigh'][$this->set] ? 'B' : 'A');
    }
    // ボーナスの最後のゲーム：貯まったボーナスがあれば光らせ、無ければ行き先を決める
    private function lastGame(array $t, bool $stock): array {
        $t['bonus'] = null; $t['jiji'] = $t['loop'] === 'I'; if ($stock) $t['stock']++;
        $hit = $t['stock'] > 0;
        if ($hit) { $t['stock']--; $this->light($t, null, 'stock'); $this->loopStock($t); }
        else {
            $loop = $t['loop']; $to = $this->pick(self::RULES['after']) ?? 'G';
            $t['hit'] = 0; self::enter($t, $loop !== null && $to !== 'F' ? 'G' : $to);
            if ($loop !== null) { $t['loop'] = $loop; $t['jiji'] = $loop === 'I'; } // フラグを残したまま、必ず F か G
            $t['since'] = $t['stay'] = 0;
            $t['d'] = $t['mode'] === 'F' || $t['mode'] === 'G' ? self::RULES['afterGames'] : 0;
            $t['hit'] = $t['mode'] === 'F' ? $this->rint(1, self::RULES['afterGames']) : 0;
        }
        return ['hit' => $hit, 'state' => array_intersect_key($t, self::NEXT)];
    }
    // ボーナスのフラグを立てる。$type：表で決まったボーナス。無ければ、ここで決める。$by：きっかけ
    private function light(array &$s, ?string $type, string $by): void {
        $s['lit'] = ['by' => $by, 'mode' => $s['mode']];
        $s['flag'] = $type ?? ($this->r() < self::RULES['big'][$this->set] ? 'big' : 'reg');
        $s['mode'] = 'C'; $s['d'] = $s['hit'] = $s['since'] = $s['stay'] = 0;
    }
    // ループストック：フラグが立つたびに、獲得か継続を引く
    private function loopStock(array &$s): void {
        if (!$s['stockLoop']) $s['stockLoop'] = $this->pick(self::RULES['stockLoop']) ?? 0;
        elseif ($this->r() < $s['stockLoop'] / 100) $s['stock']++;
        else $s['stockLoop'] = 0;
    }
    private function cherryPrize(array &$s): void { $s['stock'] += $this->pick(self::RULES['cherryStock']) ?? 0; $s['stockLoop'] = $this->pick(self::RULES['cherryLoop']) ?? $s['stockLoop']; }
}
