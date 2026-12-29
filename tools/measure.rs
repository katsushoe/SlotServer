// tools/measure.php から呼ぶ、計算だけを速く行うプログラム。1ゲームの処理は php/SlotEngine.php を、3枚掛け・取りこぼしなしに絞って写したもの。
// 確率表は標準入力で受け取る（1行に「項目.項目 値」）。乱数を使う順番も PHP と同じにし、measure.php が毎回、同じ乱数で PHP と結果が一致することを確かめる
// 引数: check 設定 ゲーム数 種（照合用の乱数で1設定だけ） ／ run ゲーム数 種（全設定を並列で）。結果は1行に1つの JSON
use std::{collections::HashMap, io::Read, sync::Mutex};

const W: [&str; 14] = ["mcherry", "seven", "bar", "strong", "smelon", "sbell", "rare", "tcherry", "scherry", "melon", "bell", "sreplay", "replay", "miss"];
const MCHERRY: usize = 0; const SEVEN: usize = 1; const BAR: usize = 2; const SMELON: usize = 4; const SBELL: usize = 5; const TCHERRY: usize = 7; const SCHERRY: usize = 8;
const MELON: usize = 9; const BELL: usize = 10; const SREPLAY: usize = 11; const REPLAY: usize = 12; const MISS: usize = 13;
const M: [&str; 9] = ["A", "B", "C", "D", "E", "F", "G", "H", "I"];
const PARTS: u64 = 50;

trait Rand { fn r(&mut self) -> f64; }
struct Lcg(u64); // 照合用。PHP 側と同じ
impl Rand for Lcg { fn r(&mut self) -> f64 { self.0 = self.0 * 48271 % 2147483647; self.0 as f64 / 2147483647.0 } }
struct Xoshiro([u64; 4]); // 測定用（xoshiro256++）
impl Xoshiro {
    fn new(mut s: u64) -> Self { Xoshiro(std::array::from_fn(|_| { s = s.wrapping_add(0x9E3779B97F4A7C15); let z = (s ^ (s >> 30)).wrapping_mul(0xBF58476D1CE4E5B9); let z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB); z ^ (z >> 31) })) }
}
impl Rand for Xoshiro {
    #[inline] fn r(&mut self) -> f64 {
        let s = &mut self.0; let v = s[0].wrapping_add(s[3]).rotate_left(23).wrapping_add(s[0]); let t = s[1] << 17;
        s[2] ^= s[0]; s[3] ^= s[1]; s[1] ^= s[2]; s[0] ^= s[3]; s[2] ^= t; s[3] = s[3].rotate_left(45);
        (v >> 11) as f64 / (1u64 << 53) as f64
    }
}

struct Rules { list: Vec<(String, f64)>, map: HashMap<String, f64> }
impl Rules {
    fn read(text: &str) -> Self {
        let list: Vec<(String, f64)> = text.lines().filter_map(|l| l.split_once(' ')).map(|(k, v)| (k.to_string(), v.trim().parse().expect("value"))).collect();
        Rules { map: list.iter().cloned().collect(), list }
    }
    fn opt(&self, k: &str) -> Option<f64> { self.map.get(k).copied() }
    fn get(&self, k: &str) -> f64 { self.opt(k).unwrap_or_else(|| panic!("no rule: {k}")) }
    fn odds(&self, k: &str) -> Vec<(String, f64)> { let p = format!("{k}."); self.list.iter().filter_map(|(n, v)| n.strip_prefix(&p).map(|n| (n.to_string(), *v))).collect() } // 書いた順
    fn nums(&self, k: &str) -> Vec<(i64, f64)> { self.odds(k).into_iter().map(|(n, v)| (n.parse().expect("key"), v)).collect() }
    fn roles(&self, k: &str) -> [f64; 14] { std::array::from_fn(|i| self.opt(&format!("{k}.{}", W[i])).unwrap_or(0.0)) }
}
fn round(x: f64) -> i64 { (x + 0.5).floor() as i64 }

// 確率表を、引きやすい形に直したもの（1設定分）
struct Table {
    set: usize, range: f64, normal: [i64; 14], high: [i64; 14], after: [i64; 14], lit: [i64; 14], trigger: [[f64; 14]; 9], held: [f64; 14], rise: [[f64; 14]; 9], fall: [f64; 14],
    pay: [i64; 14], bonus_pay: [i64; 14], bonus_wins: [i64; 14], stock: [f64; 14], fake: [Option<f64>; 14], ceiling: [Option<i64>; 9], cont: [f64; 9],
    games: [i64; 2], first: [i64; 2], big: f64, bell: f64, other: f64, target: [f64; 2], start: [f64; 2], strong: f64, help: f64, min: f64, max: f64, chance: f64, cue_miss: bool,
    stock_loop: Vec<(i64, f64)>, cherry_stock: Vec<(i64, f64)>, cherry_loop: Vec<(i64, f64)>, ceiling_loop: Vec<(i64, f64)>, to: Vec<(usize, f64)>, after_games: i64, after_high: f64, through: Vec<f64>, through_super: f64, tell: [bool; 6],
}
impl Table {
    fn new(c: &Rules, set: usize) -> Self {
        for (i, w) in W.iter().enumerate() { assert!(c.opt(&format!("wins.{i}.{w}")).is_some(), "wins"); }
        let base: [i64; 14] = std::array::from_fn(|i| c.get(&format!("tables.{set}.{i}")) as i64); let range = c.get("range");
        let cum = |f: &dyn Fn(&mut [i64; 14])| { let mut n = base; f(&mut n); n[MISS] = 0; n[MISS] = range as i64 - n.iter().sum::<i64>(); let mut t = 0; n.map(|x| { t += x; t }) }; // 役ごとの上の端
        let after = c.get("afterWin") as i64; let h = c.get(&format!("high.{set}")) as i64; let hc = c.get("highCherry") as i64;
        let pay = c.roles("pay"); let bp: [i64; 14] = std::array::from_fn(|i| c.opt(&format!("bonusPay.{}", W[i])).unwrap_or(pay[i]) as i64);
        let bw = c.roles("bonusWins"); let mut other = 0.0; for i in [SCHERRY, TCHERRY, MELON] { other += bw[i] / range * bp[i] as f64; }
        let strong = c.get("bonusStrong"); let two = |k: &str| [c.get(&format!("{k}.big")), c.get(&format!("{k}.reg"))];
        let mut trigger: [[f64; 14]; 9] = std::array::from_fn(|m| c.roles(&format!("trigger.{}", M[m]))); if set == 1 { trigger[1] = c.roles("triggerLow"); }
        let mut t = Table { set, range, normal: cum(&|_| {}), high: cum(&|n| { n[SEVEN] = h; n[BAR] = h; n[SCHERRY] = hc; }), after: cum(&|n| { n[SEVEN] *= after; n[BAR] *= after; }), lit: cum(&|n| { n[SEVEN] = 0; n[BAR] = 0; }),
            trigger, held: c.roles("triggerHeld"), rise: std::array::from_fn(|m| c.roles(&format!("rise.{}", M[m]))), fall: c.roles("fall"),
            pay: pay.map(|x| x as i64), bonus_pay: bp, bonus_wins: bw.map(|x| x as i64), stock: c.roles("stock"), fake: std::array::from_fn(|i| c.opt(&format!("fake.{}", W[i]))),
            ceiling: std::array::from_fn(|m| c.opt(&format!("ceiling.{}", M[m])).map(|x| x as i64)), cont: std::array::from_fn(|m| c.opt(&format!("continue.{}.{set}", M[m])).unwrap_or(0.0)),
            games: two("bonusGames").map(|x| x as i64), first: [0, 0], big: c.get(&format!("big.{set}")), bell: c.get("bonusPay.bell") + (c.get("bonusPay.sbell") - c.get("bonusPay.bell")) * strong, other,
            target: two("bonusTarget"), start: two("pay"), strong, help: c.get("bonusHelp"), min: c.get("bonusBellMin"), max: c.get("bonusBellMax"), chance: c.get("chance"), cue_miss: c.odds("cue").iter().all(|(k, _)| !k.ends_with(".miss")),
            stock_loop: c.nums("stockLoop"), cherry_stock: c.nums("cherryStock"), cherry_loop: c.nums("cherryLoop"), ceiling_loop: c.nums("ceilingLoop"),
            to: c.odds("after").into_iter().map(|(k, v)| (M.iter().position(|m| *m == k).expect("mode"), v)).collect(), after_games: c.get("afterGames") as i64, after_high: c.get(&format!("afterHigh.{set}")),
            through: c.odds("through").into_iter().map(|x| x.1).collect(), through_super: c.get("throughSuper"), tell: std::array::from_fn(|i| c.opt(&format!("tell.{i}")).is_some()) };
        t.first = [t.bells(0, t.games[0], t.start[0] as i64), t.bells(1, t.games[1], t.start[1] as i64)];
        t
    }
    fn bells(&self, ty: usize, left: i64, pay: i64) -> i64 {
        let g = self.games[ty] as f64; let (st, tg) = (self.start[ty], self.target[ty]);
        let base = ((tg - st) / g - self.other) / self.bell; let ahead = pay as f64 - (st + (tg - st) * (g - left as f64) / g);
        round(self.range * self.max.min(self.min.max(base - self.help * ahead / self.bell)))
    }
}

#[derive(Default)]
struct Count { wait: u64, wins: [u64; 2], direct: u64, after: u64, ceiling: u64, stock: u64, role: [u64; 14], modes: [u64; 9], parts: Vec<(i64, i64)> }
#[derive(Clone, Copy, PartialEq)]
enum By { Direct, Role(usize), After, Ceiling, Stock }
const NONE: usize = 9;
struct Sim<'a, R: Rand> { t: &'a Table, rnd: R, n: Count, mode: usize, held: usize, flag: Option<usize>, stock: i64, stock_loop: i64, d: i64, hit: i64, through: usize, since: i64, stay: i64, quiet: bool, bonus: Option<(usize, i64, i64)> } // held：RULES の loop（天国・超天国のフラグ）
impl<'a, R: Rand> Sim<'a, R> {
    fn new(t: &'a Table, rnd: R) -> Self { Sim { t, rnd, n: Count::default(), mode: 0, held: NONE, flag: None, stock: 0, stock_loop: 0, d: 0, hit: 0, through: 0, since: 0, stay: 0, quiet: false, bonus: None } }
    #[inline] fn r(&mut self) -> f64 { self.rnd.r() }
    fn rint(&mut self, a: i64, b: i64) -> i64 { a + (self.r() * (b - a + 1) as f64).floor() as i64 }
    fn pick<K: Copy>(&mut self, o: &[(K, f64)]) -> Option<K> { let mut v = self.r(); for &(k, p) in o { v -= p; if v < 0.0 { return Some(k); } } None }
    fn loop_stock(&mut self) {
        let t = self.t;
        if self.stock_loop == 0 { self.stock_loop = self.pick(&t.stock_loop).unwrap_or(0); } else if self.r() < self.stock_loop as f64 / 100.0 { self.stock += 1; } else { self.stock_loop = 0; }
    }
    fn cherry_prize(&mut self) { let t = self.t; self.stock += self.pick(&t.cherry_stock).unwrap_or(0); if let Some(k) = self.pick(&t.cherry_loop) { self.stock_loop = k; } }
    fn light(&mut self, ty: Option<usize>, by: By) {
        let ty = match ty { Some(x) => x, None => if self.r() < self.t.big { 0 } else { 1 } };
        self.n.wins[ty] += 1;
        match by { By::Direct => self.n.direct += 1, By::After => self.n.after += 1, By::Ceiling => self.n.ceiling += 1, By::Stock => self.n.stock += 1, By::Role(w) => { self.n.role[w] += 1; self.n.modes[self.mode] += 1; } }
        self.flag = Some(ty); self.mode = 2; self.d = 0; self.hit = 0; self.since = 0; self.stay = 0;
    }
    fn enter(&mut self, m: usize) {
        if m != self.mode && !(self.mode == 7 && m == 8) { self.stay = 0; }
        let heaven = m >= 7; self.mode = m; self.held = if heaven { m } else { NONE };
        if heaven { self.through = 0; if self.hit == 0 { self.d = 0; } }
    }
    fn draw_bonus(&mut self, w: usize) -> bool {
        let t = self.t; let mode = self.mode; let ty = match w { SEVEN => Some(0), BAR => Some(1), _ => None }; let role = if ty.is_some() { MISS } else { w };
        let fg = mode == 5 || mode == 6; let trigger = if fg && self.held != NONE { t.held[role] } else { t.trigger[mode][role] };
        let mut by = ty.map(|_| By::Direct); let (mut ended, mut top) = (false, false);
        if trigger != 0.0 && self.r() < trigger { by = by.or(Some(By::Role(role))); }
        self.since += 1; self.stay += 1;
        if self.d > 0 { self.d -= 1; if self.hit > 0 { self.hit -= 1; if self.hit == 0 { by = by.or(Some(By::After)); } } ended = self.d == 0; }
        let low = mode <= 1;
        if let Some(c) = t.ceiling[mode] { if (if low { self.since } else { self.stay }) >= c { by = by.or(Some(By::Ceiling)); top = low; } }
        if role == MCHERRY { self.cherry_prize(); }
        if let Some(by) = by {
            self.light(ty, by);
            if self.stock_loop == 0 && self.held != NONE && self.r() >= t.cont[self.held] { self.held = NONE; }
            self.loop_stock();
            if top { self.stock_loop = self.stock_loop.max(self.pick(&t.ceiling_loop).unwrap_or(0)); }
            return true;
        }
        if ended {
            if self.held != NONE { self.enter(self.held); } else {
                self.through = (self.through + 1).min(t.through.len());
                if self.r() < t.through[self.through - 1] { let m = if self.r() < t.through_super { 8 } else { 7 }; self.enter(m); }
                else if self.mode == 6 { let m = if self.r() < t.after_high { 1 } else { 0 }; self.enter(m); }
            }
        }
        if role == MCHERRY { self.enter(8); return false; }
        let keep = self.held != NONE && (self.mode == 5 || self.mode == 6); let at = if keep { self.held } else { self.mode };
        let up = match at { 0 | 5 | 6 => 1, 1 => 7, 7 => 8, _ => NONE }; let rise = if up == NONE { 0.0 } else { t.rise[up][role] }; let v = self.r();
        if v < rise { if keep { self.held = up; } else { self.enter(up); } } else if v < rise + if at == 1 { t.fall[role] } else { 0.0 } { self.enter(0); }
        false
    }
    // 1ゲーム。使った枚数と戻った枚数を返す
    fn game(&mut self) -> (i64, i64) {
        let t = self.t; let value = 1 + (self.r() * t.range).floor() as i64;
        if let Some((ty, left, pay)) = self.bonus {
            let bells = t.bells(ty, left, pay); let sbell = round(bells as f64 * t.strong); let melon = round(t.bonus_wins[MELON] as f64 * bells as f64 / t.first[ty] as f64);
            let mut v = value; let mut role = MISS;
            for i in 0..MISS { let k = match i { MELON => melon, SBELL => sbell, BELL => bells - sbell, _ => t.bonus_wins[i] }; if v <= k { role = i; break; } v -= k; }
            let stock = self.r() < t.stock[role]; let fake = !stock && match t.fake[role] { Some(p) => self.r() < p, None => false };
            if fake || stock && self.r() < t.chance { role = MISS; } else if matches!(role, BELL | SBELL | MELON | SMELON) { self.r(); }
            let p = t.bonus_pay[role]; if stock { self.stock += 1; }
            if left > 1 { self.bonus = Some((ty, left - 1, pay + p)); return (0, p); }
            self.bonus = None;
            if self.stock > 0 { self.stock -= 1; self.light(None, By::Stock); self.loop_stock(); } else {
                let held = self.held; let to = self.pick(&t.to).unwrap_or(6);
                self.hit = 0; self.enter(if held != NONE && to != 5 { 6 } else { to }); if held != NONE { self.held = held; }
                self.since = 0; self.stay = 0; self.d = if self.mode == 5 || self.mode == 6 { t.after_games } else { 0 }; self.hit = if self.mode == 5 { self.rint(1, t.after_games) } else { 0 };
            }
            return (0, p);
        }
        let flag = self.flag; let quiet = self.quiet;
        let tb = if flag.is_some() { &t.lit } else if self.mode == 1 { &t.high } else if (self.mode == 5 || self.mode == 6) && self.held == NONE { &t.after } else { &t.normal };
        // 出やすい役から先に比べる必要は無い。14個を順に見る
        let w = tb.iter().position(|&x| value <= x).expect("table"); let role = if w == SEVEN || w == BAR { MISS } else { w };
        if (flag.is_none() || quiet) && w == MISS && t.cue_miss { self.r(); }
        let hit = if flag.is_none() { self.n.wait += 1; self.draw_bonus(w) } else { false };
        let tell = (if flag.is_some() { quiet } else { hit }) && { let i = self.rint(0, 5); t.tell[i as usize] };
        if flag.is_some() && w == MCHERRY { self.held = 8; self.cherry_prize(); }
        if flag.is_none() { self.quiet = hit; } if tell { self.quiet = false; }
        if let (Some(ty), false, MISS) = (flag, quiet, role) { self.flag = None; self.quiet = false; self.mode = 3 + ty; self.bonus = Some((ty, t.games[ty], 0)); }
        (3, t.pay[role] + if role == REPLAY || role == SREPLAY { 3 } else { 0 })
    }
    fn run(mut self, games: u64) -> Count {
        for p in 0..PARTS { let (mut i, mut o) = (0, 0); for _ in games * p / PARTS..games * (p + 1) / PARTS { let (a, b) = self.game(); i += a; o += b; } self.n.parts.push((i, o)); }
        self.n
    }
}
fn show(set: usize, l: &[Count]) {
    let sum = |f: &dyn Fn(&Count) -> u64| l.iter().map(f).sum::<u64>(); let parts: Vec<(i64, i64)> = l.iter().flat_map(|c| c.parts.clone()).collect();
    let (i, o) = parts.iter().fold((0, 0), |a, p| (a.0 + p.0, a.1 + p.1)); let rate = o as f64 / i as f64; let k = parts.len() as f64;
    let error = 200.0 * (parts.iter().map(|p| (p.1 as f64 - rate * p.0 as f64).powi(2)).sum::<f64>() * k / (k - 1.0)).sqrt() / i as f64; // 標準誤差の2倍
    let obj = |v: Vec<(&str, u64)>| v.iter().filter(|x| x.1 > 0).map(|x| format!("\"{}\":{}", x.0, x.1)).collect::<Vec<_>>().join(",");
    let mut by = vec![("direct", sum(&|c| c.direct)), ("after", sum(&|c| c.after)), ("ceiling", sum(&|c| c.ceiling)), ("stock", sum(&|c| c.stock))]; for (j, w) in W.iter().enumerate() { by.push((w, sum(&|c| c.role[j]))); }
    let modes = M.iter().enumerate().map(|(j, m)| (*m, sum(&|c| c.modes[j]))).collect();
    println!("{{\"set\":{set},\"wait\":{},\"wins\":{{\"big\":{},\"reg\":{}}},\"by\":{{{}}},\"modes\":{{{}}},\"in\":{i},\"out\":{o},\"error\":{error}}}", sum(&|c| c.wait), sum(&|c| c.wins[0]), sum(&|c| c.wins[1]), obj(by), obj(modes));
}
fn main() {
    let a: Vec<String> = std::env::args().collect(); let mut text = String::new(); std::io::stdin().read_to_string(&mut text).expect("stdin"); let c = Rules::read(&text);
    let num = |i: usize| a[i].parse::<u64>().expect("number");
    if a[1] == "check" { let t = Table::new(&c, num(2) as usize); show(t.set, &[Sim::new(&t, Lcg(num(4))).run(num(3))]); return; }
    let (games, seed) = (num(2), num(3)); let tables: Vec<Table> = (1..=6).map(|s| Table::new(&c, s)).collect(); const SPLIT: u64 = 8; // 1設定を8つに分けて並列に回す
    let next = Mutex::new(0u64); let done: Mutex<Vec<Vec<Count>>> = Mutex::new((0..6).map(|_| Vec::new()).collect());
    std::thread::scope(|s| for _ in 0..std::thread::available_parallelism().map_or(1, |n| n.get()) { s.spawn(|| loop {
        let j = { let mut n = next.lock().unwrap(); let j = *n; *n += 1; j }; if j >= 6 * SPLIT { break; }
        let set = (j / SPLIT) as usize; let n = Sim::new(&tables[set], Xoshiro::new(seed.wrapping_mul(1000).wrapping_add(j))).run(games / SPLIT); done.lock().unwrap()[set].push(n);
    }); });
    for (i, l) in done.into_inner().unwrap().iter().enumerate() { show(i + 1, l); }
}
