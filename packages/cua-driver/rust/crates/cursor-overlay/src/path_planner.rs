//! Dubins path planner — 1:1 port of the Swift `AgentCursorRenderer` Dubins
//! implementation (`planPath` / `planDubins` / `DubinsPlannedPath`).
//!
//! Plans a minimum-turning-radius arc–straight–arc path from `(x0,y0,th0)`
//! to `(x1,y1,th1)` with turn radius `R`, then samples it at any arc-length.
//!
//! Dubins 経路プランナー。Swift の `AgentCursorRenderer` にある Dubins 実装
//! （`planPath`、`planDubins`、`DubinsPlannedPath`）をそのまま移植したもの。
//!
//! 始点姿勢 `(x0,y0,th0)` から終点姿勢 `(x1,y1,th1)` へ、旋回半径 `R` の円弧・直線・円弧で
//! 最小旋回半径を守る経路を計画する。その後、任意の弧長で経路をサンプリングできる。

// 【補足】このファイルの役割:
// - エージェント用カーソルを A 地点から B 地点へ「車のように滑らかに曲がりながら」動かすための
//   経路計算。Dubins 経路とは、最小旋回半径 R を持つ乗り物が、指定の向きで出発し指定の向きで
//   到着する最短経路のことで、必ず「円弧・直線・円弧」または「円弧・円弧・円弧」の 3 区間で表せる
//   （L = 左旋回、R = 右旋回、S = 直進。LSL・RSR・LSR・RSL・RLR・LRL の 6 パターン）。
// - 呼び出し元: src/render_state.rs が MoveTo コマンドを受けたときに PathPlanner::plan() で経路を作り、
//   毎フレーム PlannedPath::sample(進んだ距離) で現在位置と向きを求めてカーソルを描く。
// - 角度はラジアン、座標は画面のポイント単位。
use std::f64::consts::PI;

// ── Public types ──────────────────────────────────────────────────────────
// ── 公開する型 ──

/// Position + heading at a sampled point on the path.
///
/// 経路上のサンプリング地点の位置と向き。
#[derive(Debug, Clone, Copy)]
pub struct PathState {
    pub x: f64,
    pub y: f64,
    pub heading: f64,
}

/// The kind of path (Dubins arc–straight–arc, or linear fallback).
///
/// 経路の種類（Dubins の円弧・直線・円弧、または代替の直線）。
#[derive(Debug, Clone, Copy, PartialEq)]
enum PathKind {
    Dubins,
    Linear,
}

/// The three Dubins segment types.
///
/// Dubins 経路を構成する 3 種類の区間。
#[derive(Debug, Clone, Copy, PartialEq)]
enum SegType {
    L,
    R,
    S,
}

/// A planned path (Dubins or linear fallback).
///
/// 計画済みの経路（Dubins 経路または代替の直線）。
#[derive(Debug, Clone)]
pub struct PlannedPath {
    pub length: f64,
    pub end_visual_heading: f64,
    kind: PathKind,
    // Dubins state
    // Dubins 経路の状態
    x0: f64,
    y0: f64,
    th0: f64,
    r: f64,
    seg1: f64,
    seg2: f64,
    seg3: f64,
    types: [SegType; 3],
    // Linear fallback
    // 代替の直線経路
    x1: f64,
    y1: f64,
    th1: f64,
}

impl PlannedPath {
    /// Sample the path at `distance` arc-length from the start.
    /// Matches `DubinsPlannedPath.sample(at:)`.
    ///
    /// 始点から弧長 `distance` の地点をサンプリングする。
    /// `DubinsPlannedPath.sample(at:)` と同じ動作。
    pub fn sample(&self, distance: f64) -> PathState {
        match self.kind {
            PathKind::Linear => self.sample_linear(distance),
            PathKind::Dubins => self.sample_dubins(distance),
        }
    }

    // 【補足】直線経路での補間。u = 進捗率（0〜1）で位置を線形補間し、向きは差分を -π〜π に
    // 正規化してから補間する（例: 350° → 10° を 340° 逆回りでなく 20° 回るようにするため）。
    fn sample_linear(&self, s: f64) -> PathState {
        let len = self.length.max(1.0);
        let u = (s / len).clamp(0.0, 1.0);
        let mut diff = self.th1 - self.th0;
        while diff > PI {
            diff -= 2.0 * PI;
        }
        while diff < -PI {
            diff += 2.0 * PI;
        }
        PathState {
            x: self.x0 + (self.x1 - self.x0) * u,
            y: self.y0 + (self.y1 - self.y0) * u,
            heading: self.th0 + diff * u,
        }
    }

    // 【補足】Dubins 経路上の距離 s_in の地点を求める。
    // 1. 各区間の長さ l1〜l3 = 角度（ラジアン単位の区間長）× 半径 r
    // 2. advance クロージャで区間を 1 つずつ進める: S なら向きの方向へ直進、L/R なら旋回中心
    //    （進行方向の左/右 90° 先、距離 r）を求め、その周りを len/r ラジアン回転させる
    // 3. s が収まる区間まで進めたらそこで返す（s は全長で頭打ち）
    // `let mut advance = |...| {...}` は外側の x, y, th を書き換えるクロージャ（Java のラムダと違い、
    // キャプチャした変数を変更できる）。
    fn sample_dubins(&self, s_in: f64) -> PathState {
        if s_in <= 0.0 {
            return PathState {
                x: self.x0,
                y: self.y0,
                heading: self.th0,
            };
        }
        let r = self.r;
        let l1 = self.seg1 * r;
        let l2 = self.seg2 * r;
        let l3 = self.seg3 * r;
        let s = s_in.min(l1 + l2 + l3);

        let mut x = self.x0;
        let mut y = self.y0;
        let mut th = self.th0;

        let mut advance = |len: f64, seg: SegType| {
            if seg == SegType::S {
                x += th.cos() * len;
                y += th.sin() * len;
            } else {
                let dth = (len / r) * if seg == SegType::L { 1.0 } else { -1.0 };
                let perp = if seg == SegType::L {
                    PI / 2.0
                } else {
                    -PI / 2.0
                };
                let cx = x + (th + perp).cos() * r;
                let cy = y + (th + perp).sin() * r;
                let ang = (y - cy).atan2(x - cx);
                x = cx + (ang + dth).cos() * r;
                y = cy + (ang + dth).sin() * r;
                th += dth;
            }
        };

        if s <= l1 {
            advance(s, self.types[0]);
            return PathState { x, y, heading: th };
        }
        advance(l1, self.types[0]);
        if s <= l1 + l2 {
            advance(s - l1, self.types[1]);
            return PathState { x, y, heading: th };
        }
        advance(l2, self.types[1]);
        advance(s - l1 - l2, self.types[2]);
        PathState { x, y, heading: th }
    }
}

// ── PathPlanner entry-point ───────────────────────────────────────────────
// ── PathPlanner の入口 ──

// 【補足】フィールドを持たない構造体（ユニット構造体）。Java の static メソッドだけのユーティリティ
// クラスのような使い方で、PathPlanner::plan(...) として呼ぶ。
pub struct PathPlanner;

impl PathPlanner {
    /// Plan a Dubins cursor path from `(x0,y0)` heading `th0` to `(x1,y1)` heading `th1`.
    ///
    /// * `end_visual_heading` — the arrow heading at rest (for the rendered tip).
    /// * `turn_radius` — minimum turning radius in points (Swift default: 80).
    ///
    /// 位置 `(x0,y0)`・向き `th0` から、位置 `(x1,y1)`・向き `th1` までの Dubins カーソル経路を計画する。
    ///
    /// * `end_visual_heading` は、停止したときに表示する矢印の先端の向き。
    /// * `turn_radius` は、ポイント単位の最小旋回半径。Swift での既定値は 80。
    // The flattened start/end poses are part of the cross-language overlay API.
    // 始点と終点の姿勢を個別の引数に分けた形式は、言語間で共用するオーバーレイ API の仕様に含まれる。
    #[allow(clippy::too_many_arguments)]
    pub fn plan(
        x0: f64,
        y0: f64,
        th0: f64,
        x1: f64,
        y1: f64,
        th1: f64,
        end_visual_heading: f64,
        turn_radius: f64,
    ) -> PlannedPath {
        // 【補足】Dubins 経路が求まればそれを使い、求まらない（始点と終点がほぼ同じ位置など）場合は
        // 直線補間の経路にフォールバックする。半径は 0 除算を避けるため最低 1。
        let r = turn_radius.max(1.0);
        if let Some(p) = plan_dubins(x0, y0, th0, x1, y1, th1, r, end_visual_heading) {
            return p;
        }
        // Linear fallback.
        // 代替の直線経路。
        let d = (x1 - x0).hypot(y1 - y0).max(1.0);
        PlannedPath {
            length: d,
            end_visual_heading,
            kind: PathKind::Linear,
            x0,
            y0,
            th0,
            r,
            seg1: 0.0,
            seg2: 0.0,
            seg3: 0.0,
            types: [SegType::S, SegType::S, SegType::S],
            x1,
            y1,
            th1,
        }
    }
}

// ── Dubins internals ──────────────────────────────────────────────────────
// ── Dubins 経路の内部処理 ──

// 【補足】角度を [0, 2π) の範囲に正規化する（負の角度も正の等価な角度に直す）。
fn mod2pi(x: f64) -> f64 {
    let tau = 2.0 * PI;
    let r = x - tau * (x / tau).floor();
    if r < 0.0 {
        r + tau
    } else {
        r
    }
}

// 【補足】Dubins 経路の 1 つの解。t, p, q は 3 区間それぞれの長さを「半径 1 に正規化した値」で持つ
// （旋回区間なら回転角[ラジアン]、直進区間なら距離/半径）。実際の長さは × r。
struct DubinsSol {
    t: f64,
    p: f64,
    q: f64,
    types: [SegType; 3],
}

impl DubinsSol {
    fn length(&self) -> f64 {
        self.t + self.p + self.q
    }
}

// 【補足】以下 6 つの関数は Dubins 経路の各パターン（LSL, RSR, LSR, RSL, RLR, LRL）の解の公式。
// 引数は正規化済み: d = 始点〜終点の距離 / r、a = 始点の向き、b = 終点の向き（いずれも始点→終点を
// 結ぶ直線を基準とした角度）。幾何的に成立しない場合（p2 < 0 や |tmp| > 1）は None を返す。
// 【推測】一般に知られる Dubins 経路の解析解の公式と同じ形をしている。
fn dubins_lsl(d: f64, a: f64, b: f64) -> Option<DubinsSol> {
    let tmp0 = d + a.sin() - b.sin();
    let p2 = 2.0 + d * d - 2.0 * (a - b).cos() + 2.0 * d * (a.sin() - b.sin());
    if p2 < 0.0 {
        return None;
    }
    let tmp1 = (b.cos() - a.cos()).atan2(tmp0);
    Some(DubinsSol {
        t: mod2pi(-a + tmp1),
        p: p2.sqrt(),
        q: mod2pi(b - tmp1),
        types: [SegType::L, SegType::S, SegType::L],
    })
}

fn dubins_rsr(d: f64, a: f64, b: f64) -> Option<DubinsSol> {
    let tmp0 = d - a.sin() + b.sin();
    let p2 = 2.0 + d * d - 2.0 * (a - b).cos() + 2.0 * d * (b.sin() - a.sin());
    if p2 < 0.0 {
        return None;
    }
    let tmp1 = (a.cos() - b.cos()).atan2(tmp0);
    Some(DubinsSol {
        t: mod2pi(a - tmp1),
        p: p2.sqrt(),
        q: mod2pi(-b + tmp1),
        types: [SegType::R, SegType::S, SegType::R],
    })
}

fn dubins_lsr(d: f64, a: f64, b: f64) -> Option<DubinsSol> {
    let p2 = -2.0 + d * d + 2.0 * (a - b).cos() + 2.0 * d * (a.sin() + b.sin());
    if p2 < 0.0 {
        return None;
    }
    let p = p2.sqrt();
    let tmp1 = (-(a.cos() + b.cos())).atan2(d + a.sin() + b.sin()) - (-2.0_f64).atan2(p);
    Some(DubinsSol {
        t: mod2pi(-a + tmp1),
        p,
        q: mod2pi(-mod2pi(b) + tmp1),
        types: [SegType::L, SegType::S, SegType::R],
    })
}

fn dubins_rsl(d: f64, a: f64, b: f64) -> Option<DubinsSol> {
    let p2 = d * d - 2.0 + 2.0 * (a - b).cos() - 2.0 * d * (a.sin() + b.sin());
    if p2 < 0.0 {
        return None;
    }
    let p = p2.sqrt();
    let tmp1 = (a.cos() + b.cos()).atan2(d - a.sin() - b.sin()) - 2.0_f64.atan2(p);
    Some(DubinsSol {
        t: mod2pi(a - tmp1),
        p,
        q: mod2pi(b - tmp1),
        types: [SegType::R, SegType::S, SegType::L],
    })
}

fn dubins_rlr(d: f64, a: f64, b: f64) -> Option<DubinsSol> {
    let tmp = (6.0 - d * d + 2.0 * (a - b).cos() + 2.0 * d * (a.sin() - b.sin())) / 8.0;
    if tmp.abs() > 1.0 {
        return None;
    }
    let p = mod2pi(2.0 * PI - tmp.acos());
    let t = mod2pi(a - (a.cos() - b.cos()).atan2(d - a.sin() + b.sin()) + p / 2.0);
    Some(DubinsSol {
        t,
        p,
        q: mod2pi(a - b - t + p),
        types: [SegType::R, SegType::L, SegType::R],
    })
}

fn dubins_lrl(d: f64, a: f64, b: f64) -> Option<DubinsSol> {
    let tmp = (6.0 - d * d + 2.0 * (a - b).cos() + 2.0 * d * (b.sin() - a.sin())) / 8.0;
    if tmp.abs() > 1.0 {
        return None;
    }
    let p = mod2pi(2.0 * PI - tmp.acos());
    let t = mod2pi(-a + (-a.cos() + b.cos()).atan2(d + a.sin() - b.sin()) + p / 2.0);
    Some(DubinsSol {
        t,
        p,
        q: mod2pi(mod2pi(b) - a - t + p),
        types: [SegType::L, SegType::R, SegType::L],
    })
}

// Keep this helper's arguments aligned with `PathPlanner::plan` so the fallback
// and Dubins routes cannot accidentally swap pose components.
// 代替の直線経路と Dubins 経路で姿勢の成分を取り違えないよう、
// この補助関数の引数順を `PathPlanner::plan` と揃える。
#[allow(clippy::too_many_arguments)]
fn plan_dubins(
    x0: f64,
    y0: f64,
    th0: f64,
    x1: f64,
    y1: f64,
    th1: f64,
    r: f64,
    end_visual_heading: f64,
) -> Option<PlannedPath> {
    let dx = x1 - x0;
    let dy = y1 - y0;
    let d_dist = dx.hypot(dy);
    if d_dist < 0.5 {
        return None;
    }
    let d = d_dist / r;
    let theta = mod2pi(dy.atan2(dx));
    let a = mod2pi(th0 - theta);
    let b = mod2pi(th1 - theta);

    // 【補足】6 パターンをすべて試し、成立した解のうち全長が最短のものを採用する。
    // `fn(...)` は関数ポインタ型（Java の関数型インターフェースの参照に近い）。
    type DubinsSolver = fn(f64, f64, f64) -> Option<DubinsSol>;
    let solvers: [DubinsSolver; 6] = [
        dubins_lsl, dubins_rsr, dubins_lsr, dubins_rsl, dubins_rlr, dubins_lrl,
    ];

    let mut best_len = f64::INFINITY;
    let mut best: Option<DubinsSol> = None;
    for solver in &solvers {
        if let Some(sol) = solver(d, a, b) {
            let len = sol.length();
            if len.is_finite() && len >= 0.0 && len < best_len {
                best_len = len;
                best = Some(sol);
            }
        }
    }

    let sol = best?;
    Some(PlannedPath {
        length: (sol.t + sol.p + sol.q) * r,
        end_visual_heading,
        kind: PathKind::Dubins,
        x0,
        y0,
        th0,
        r,
        seg1: sol.t,
        seg2: sol.p,
        seg3: sol.q,
        types: sol.types,
        x1,
        y1,
        th1,
    })
}
