//! Pure math for `MOUSEEVENTF_VIRTUALDESK` absolute-coordinate normalization.
//!
//! `SendInput` with `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` interprets
//! `MOUSEINPUT::dx`/`dy` as **normalized** coordinates in `0..=65535` spanning
//! the union of all monitors (the "virtual desktop"). `(0, 0)` is the upper-left
//! of the virtual screen and `(65535, 65535)` is the lower-right.
//!
//! In multi-monitor layouts where a secondary monitor sits to the **left** of
//! (or **above**) the primary, `GetSystemMetrics(SM_XVIRTUALSCREEN)` /
//! `SM_YVIRTUALSCREEN` are **negative** (the primary's top-left stays at
//! `(0, 0)` and the virtual rect extends into negative space). The forward
//! mapping must therefore translate by the virtual origin BEFORE the scale, and
//! the result must land within the `0..=65535` band — issue #1979 reports
//! clicks misrouting on exactly these layouts, so the math lives in a pure
//! function we can unit-test on any host (no Windows runtime needed).
//!
//! Round-trip target: feeding `to_virtualdesk_absolute` followed by the inverse
//! `from_virtualdesk_absolute` must recover the input screen pixel within ±1
//! (rounding only — never sign-flip, never land on a different monitor).
//!
//! `MOUSEEVENTF_VIRTUALDESK` が使う絶対座標の
//! 正規化を、外部状態に依存しない計算として実装する。
//!
//! `SendInput` に `MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK` を指定すると、
//! `MOUSEINPUT::dx` と `dy` は全モニターを合わせた仮想デスクトップを `0..=65535` に
//! 収めた**正規化座標**として解釈される。`(0, 0)` が仮想画面の左上、`(65535, 65535)` が右下に当たる。
//!
//! セカンダリモニターがプライマリーの**左側**または**上側**にある場合、
//! `GetSystemMetrics(SM_XVIRTUALSCREEN)` または `SM_YVIRTUALSCREEN` は負に
//! なる。プライマリーの左上は `(0, 0)` のまま、仮想矩形が負の領域に広がるため
//! である。順変換ではスケーリングの**前に**仮想原点の分だけ平行移動し、
//! 結果を `0..=65535` に収める必要がある。issue #1979 ではこの構成でクリックが
//! 別の画面へ届いたため、Windows がなくても単体テストできる純粋関数にしている。
//!
//! `to_virtualdesk_absolute` と逆変換 `from_virtualdesk_absolute` を
//! 続けて行うと、入力した画面上のピクセルに丸め誤差 ±1 以内で
//! 戻ること。符号が変わったり、別のモニターに移ったりしてはならない。

// 【補足】このファイルの役割: マウス入力を SendInput で送るときの座標変換（画面ピクセル → 0〜65535 の正規化座標）。
// 呼び出し元: platform-windows/src/input/mouse.rs（クリック送信時と、実カーソル移動 move_cursor_desktop()）。
// GetSystemMetrics で仮想デスクトップの原点・寸法を取得してから、この関数に渡す。
// Windows API に依存しない純粋な計算なので、Linux/macOS の CI でも単体テストできる。
// 具体例（左に 1920 幅のセカンダリ、仮想矩形 (-1920, 0, 3840, 1080)）:
//   sx = -1920 → dx = 0、sx = 0 → dx = 1920*65535/3839 ≈ 32776、sx = 1919 → dx = 65535。
/// Convert a screen-space pixel `(sx, sy)` to the `MOUSEEVENTF_VIRTUALDESK`
/// normalized absolute coordinate `(dx, dy)` for `MOUSEINPUT`.
///
/// Inputs:
/// - `sx`, `sy`: screen pixel, in the virtual-desktop coordinate system
///   (may be negative if the click target is on a monitor to the left of /
///   above the primary).
/// - `virt_x`, `virt_y`: `GetSystemMetrics(SM_XVIRTUALSCREEN | SM_YVIRTUALSCREEN)`.
///   Negative when a secondary monitor extends past the primary's origin.
/// - `virt_w`, `virt_h`: `GetSystemMetrics(SM_CXVIRTUALSCREEN | SM_CYVIRTUALSCREEN)`.
///   Always positive; the call sites clamp `.max(1)` to avoid divide-by-zero
///   on (impossible-in-practice) 0-width virtual desks.
///
/// Returns a value in `0..=65535` (clamped) that, when reverse-mapped by
/// Windows using the same virtual-desktop rect, recovers `(sx, sy)` within ±1
/// pixel of rounding.
///
/// All intermediate math is i64 so that products like
/// `(sx - virt_x) * 65535` cannot overflow on any realistic display
/// configuration (10k px wide × 65535 still fits comfortably).
///
/// Reasoning for the `(virt_w - 1)` divisor (vs the more obvious `virt_w`):
/// Windows maps `dx = 0` to the **first** column of the virtual screen
/// (`screen_x = virt_x`) and `dx = 65535` to the **last** column
/// (`screen_x = virt_x + virt_w - 1`). The forward map is therefore
/// `dx = (sx - virt_x) * 65535 / (virt_w - 1)`. The off-by-one matters for the
/// rightmost / bottommost pixel of the virtual desktop (dx = 65535 ↔ last
/// pixel, not "one past the last"); negative-offset layouts inherit the same
/// fence-post logic on their left/top edges.
///
/// 画面上のピクセル `(sx, sy)` を、`MOUSEINPUT` に設定する
/// `MOUSEEVENTF_VIRTUALDESK` の正規化絶対座標 `(dx, dy)` に変換する。
///
/// 入力
/// - `sx` と `sy` は仮想デスクトップの画面ピクセル。対象の
/// モニターがプライマリーの左または上にあれば負になり得る。
/// - `virt_x` と `virt_y` は `GetSystemMetrics(SM_XVIRTUALSCREEN | SM_YVIRTUALSCREEN)` が
/// 返す値。セカンダリモニターがプライマリーの原点より外側に延びる方向では負になる。
/// - `virt_w` と `virt_h` は `GetSystemMetrics(SM_CXVIRTUALSCREEN | SM_CYVIRTUALSCREEN)` が
/// 返す正の寸法。実際には想定しにくい幅 0 の仮想デスクトップでも
/// ゼロ除算しないよう、呼び出し元でも `.max(1)` を適用する。
///
/// `0..=65535` に制限した値を返す。Windows で同じ仮想デスクトップ矩形を
/// 使って逆変換すると、丸め誤差 ±1 ピクセル以内で `(sx, sy)` に戻る。
///
/// 中間計算はすべて i64 を使い、`(sx - virt_x) * 65535` などの積が現実的なディスプレイ構成で
/// オーバーフローしないようにする。幅 10,000 ピクセル × 65,535 も十分に収まる。
///
/// `virt_w` ではなく `(virt_w - 1)` で割る理由。Windows は `dx = 0` を仮想画面の最初の
/// 列（`screen_x = virt_x`）、`dx = 65535` を最後の列（`screen_x = virt_x + virt_w - 1`）に
/// 対応付けるので、順変換は `dx = (sx - virt_x) * 65535 / (virt_w - 1)` と
/// なる。右端・下端のピクセルは 65,535 に対応し、末尾の次を指すわけでは
/// ない。オフセットが負の構成でも、左端・上端で同じように境界を数える。
#[inline]
pub fn to_virtualdesk_absolute(
    sx: i32,
    sy: i32,
    virt_x: i32,
    virt_y: i32,
    virt_w: i32,
    virt_h: i32,
) -> (i32, i32) {
    // Divisor floor of 1 — virt_w/virt_h are sourced from GetSystemMetrics with
    // `.max(1)` at the call site, so a zero divisor cannot reach here, but we
    // keep the guard local in case the helper is reused elsewhere.
    // 除数の最小値は 1。virt_w と virt_h は呼び出し元で GetSystemMetrics の
    // 値に `.max(1)` を適用するので通常 0 は来ないが、将来ほかで
    // この補助関数を使ってもよいようにここでも確認する。
    let denom_x = (virt_w as i64 - 1).max(1);
    let denom_y = (virt_h as i64 - 1).max(1);
    // i64 arithmetic — `sx - virt_x` stays in i32 range for any realistic
    // monitor layout, and the * 65535 multiply needs i64 headroom.
    // i64 で計算する。現実的なモニター配置で `sx - virt_x` は i32 に
    // 収まるが、65,535 を掛けた値には i64 の余裕が必要。
    let nx = (sx as i64 - virt_x as i64) * 65535 / denom_x;
    let ny = (sy as i64 - virt_y as i64) * 65535 / denom_y;
    (nx.clamp(0, 65535) as i32, ny.clamp(0, 65535) as i32)
}

/// Inverse of [`to_virtualdesk_absolute`] — given an absolute coordinate `(dx, dy)`
/// in `0..=65535` and the virtual-desktop rect, recover the screen pixel.
///
/// This mirrors Windows' own internal reverse mapping (`dx * (virt_w - 1) / 65535
/// + virt_x`) and is used **only** by the round-trip tests; the production
/// click dispatcher never needs to reverse the normalization.
///
/// [`to_virtualdesk_absolute`] の逆変換。`0..=65535` 内の絶対座標
/// `(dx, dy)` と仮想デスクトップの矩形から画面上のピクセルを復元する。
///
/// Windows 自身が使う、上記の内部の逆変換と同じ計算を行う。
/// この計算を使用するのは往復変換テストだけで、
/// 本番のクリック処理は正規化した座標を戻す必要がない。
#[inline]
#[cfg(test)]
pub fn from_virtualdesk_absolute(
    dx: i32,
    dy: i32,
    virt_x: i32,
    virt_y: i32,
    virt_w: i32,
    virt_h: i32,
) -> (i32, i32) {
    let denom = 65535_i64;
    // Round-to-nearest for the inverse — the forward direction truncates, so a
    // truncating inverse compounds rounding bias and trips the ±1 round-trip
    // assertion at the right/bottom edges.
    // 逆変換では最近傍に丸める。順方向が切り捨てなので、逆方向でも
    // 切り捨てると誤差が偏り、右端・下端で往復誤差 ±1 の検証が失敗する。
    let span_x = (virt_w as i64 - 1).max(0);
    let span_y = (virt_h as i64 - 1).max(0);
    let sx = (dx as i64 * span_x + denom / 2) / denom + virt_x as i64;
    let sy = (dy as i64 * span_y + denom / 2) / denom + virt_y as i64;
    (sx as i32, sy as i32)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Layouts we care about (issue #1979 surfaces the LEFT case).
    ///
    /// Each tuple: (label, virt_x, virt_y, virt_w, virt_h, sample screen pts).
    /// The sample points cover: the four corners of the virtual desktop, plus
    /// any case-specific pixel of interest (e.g. the reporter's `(-1795, 383)`).
    ///
    /// テスト対象の配置。issue #1979 に該当するのは左に置く場合。
    ///
    /// 各組はラベル、virt_x、virt_y、virt_w、virt_h、画面座標の
    /// サンプルで構成する。サンプルには仮想デスクトップの四隅のほか、
    /// 報告された `(-1795, 383)` など配置ごとに注目するピクセルを含める。
    fn layouts() -> Vec<(&'static str, i32, i32, i32, i32, Vec<(i32, i32)>)> {
        vec![
            (
                // The reporter's setup: secondary to the LEFT of primary, both 1920x1080.
                // Primary occupies (0..1920, 0..1080); secondary occupies (-1920..0, 0..1080).
                // 報告された配置。いずれも 1920×1080 で、セカンダリはプライマリーの左。
                // プライマリーが (0..1920, 0..1080)、セカンダリが (-1920..0, 0..1080) を占める。
                "secondary-left-of-primary",
                -1920,
                0,
                3840,
                1080,
                vec![
                    (-1920, 0),   // top-left of virtual desk (top-left of secondary) （仮想デスクトップの左上）
                    (1919, 1079), // bottom-right of virtual desk (bottom-right of primary) （仮想デスクトップの右下）
                    (-1, 0),      // last pixel of secondary on the X seam （境界のセカンダリ側最終ピクセル）
                    (0, 0),       // first pixel of primary on the X seam （境界のプライマリー側先頭ピクセル）
                    (-1795, 383), // the exact pixel from issue #1979 （issue #1979 の座標）
                    (-1198, 292), // the second pixel from issue #1979
                                  // (-1920, 0) は仮想デスクトップの左上（セカンダリの左上）。
                                  // (1919, 1079) は仮想デスクトップの右下（プライマリーの右下）。
                                  // (-1, 0) は X 方向の境界線上にあるセカンダリの最後のピクセル。
                                  // (0, 0) は X 方向の境界線上にあるプライマリーの最初のピクセル。
                                  // (-1795, 383) は issue #1979 で報告された座標。
                                  // (-1198, 292) は issue #1979 で報告された2番目の座標。
                ],
            ),
            (
                // Secondary to the RIGHT of primary. Virt origin at (0, 0), width 3840.
                // セカンダリがプライマリーの右にある。仮想原点は (0, 0)、幅は 3840。
                "secondary-right-of-primary",
                0,
                0,
                3840,
                1080,
                vec![
                    (0, 0),
                    (3839, 1079),
                    (1919, 0),   // last pixel of primary on seam （境界のプライマリー側最終ピクセル）
                    (1920, 0),   // first pixel of secondary on seam （境界のセカンダリ側先頭ピクセル）
                    (2125, 383), // mirror of the reporter's pixel onto the right layout （報告座標を右配置に反転）
                ],
            ),
            // (1919, 0) は境界線にあるプライマリーの最後のピクセル。
            // (1920, 0) は境界線にあるセカンダリの最初のピクセル。
            // (2125, 383) は報告された座標を右側の配置に合わせて反転したもの。
            (
                // Secondary ABOVE primary. Virt origin at (0, -1080), height 2160.
                // セカンダリがプライマリーの上にある。仮想原点は (0, -1080)、高さは 2160。
                "secondary-above-primary",
                0,
                -1080,
                1920,
                2160,
                vec![(0, -1080), (1919, 1079), (0, -1), (0, 0), (960, -540)],
            ),
            (
                // Secondary BELOW primary. Virt origin at (0, 0), height 2160.
                // セカンダリがプライマリーの下にある。仮想原点は (0, 0)、高さは 2160。
                "secondary-below-primary",
                0,
                0,
                1920,
                2160,
                vec![(0, 0), (1919, 2159), (0, 1079), (0, 1080), (960, 1620)],
            ),
            (
                // Three horizontal monitors: [-1920..0, 0..1920, 1920..3840], all 1080 tall.
                // virt rect (-1920, 0, 5760, 1080).
                // 横に3台並べた配置。X 範囲は [-1920..0, 0..1920, 1920..3840] で、
                // すべて高さ 1080。仮想矩形は (-1920, 0, 5760, 1080)。
                "three-horiz-mixed-signs",
                -1920,
                0,
                5760,
                1080,
                vec![
                    (-1920, 0),
                    (-1, 0),
                    (0, 0),
                    (1919, 0),
                    (1920, 0),
                    (3839, 1079),
                    (-1795, 383), // reporter's pixel still on leftmost monitor
                                  // 報告されたピクセルは、この配置でも最も左のモニターにある。
                ],
            ),
            (
                // Single monitor — the baseline. No offsets.
                // 基準となる単一モニター。オフセットはない。
                "single-monitor-1920x1080",
                0,
                0,
                1920,
                1080,
                vec![(0, 0), (1919, 1079), (960, 540), (1, 1)],
            ),
            (
                // HiDPI secondary. cua-driver runs Per-Monitor-V2 DPI-aware (see
                // win32 manifest), so GetSystemMetrics returns PIXEL extents
                // regardless of DPI scaling — the normalization math is identical
                // to the same-resolution case. We exercise a larger secondary
                // (e.g. 2560x1440) to the left of a 1920x1080 primary to confirm
                // there's no implicit DPI assumption in the helper.
                //
                // virt rect (-2560, 0, 4480, 1440); secondary occupies
                // (-2560..0, 0..1440), primary occupies (0..1920, 0..1080) inside
                // the same virt height band.
                // セカンダリが HiDPI の場合。cua-driver は Per-Monitor-V2 の DPI 対応を宣言しているため
                // （Win32 マニフェスト参照）、GetSystemMetrics が返す寸法は DPI の倍率によらずピクセル単位で
                // あり、正規化計算は同じ解像度の場合と変わらない。1920×1080 のプライマリーの左に 2560
                // ×1440 などの大きなセカンダリを置き、補助関数が特定の DPI を仮定しないことを確かめる。
                //
                // 仮想矩形は (-2560, 0, 4480, 1440)。同じ仮想高さの範囲内で、
                // セカンダリが (-2560..0, 0..1440)、プライマリーが (0..1920, 0..1080) を占める。
                "hidpi-secondary-left-2560x1440",
                -2560,
                0,
                4480,
                1440,
                vec![
                    (-2560, 0),
                    (4479 - 2560, 1439), // bottom-right of virtual desk
                    // 仮想デスクトップの右下。
                    (-1, 0),
                    (0, 0),
                    (-2000, 720),
                    (1000, 540),
                ],
            ),
            (
                // Pathological tall layout: primary at top, two secondaries stacked
                // below, mixed with one to the right of primary. Just a sanity
                // case for a virt rect spanning both positive and negative.
                // 極端に縦長の配置。プライマリーを上に置き、下に2台、さらに
                // 右側にもセカンダリを置く。正負の両方に広がる仮想矩形の確認用。
                "mixed-vertical-and-horizontal",
                -1920,
                -1080,
                3840,
                2160,
                vec![
                    (-1920, -1080),
                    (1919, 1079),
                    (0, 0),
                    (-960, -540),
                    (960, 540),
                ],
            ),
        ]
    }

    #[test]
    // 【補足】どの配置・どのサンプル点でも、出力が 0〜65535 の範囲に収まることを検証する。
    fn output_always_in_normalized_range() {
        for (label, vx, vy, vw, vh, points) in layouts() {
            for (sx, sy) in points {
                let (dx, dy) = to_virtualdesk_absolute(sx, sy, vx, vy, vw, vh);
                assert!(
                    (0..=65535).contains(&dx),
                    "{label}: dx={dx} out of [0, 65535] for screen ({sx}, {sy})"
                );
                assert!(
                    (0..=65535).contains(&dy),
                    "{label}: dy={dy} out of [0, 65535] for screen ({sx}, {sy})"
                );
            }
        }
    }

    #[test]
    // 【補足】順変換→逆変換で元のピクセルに ±1 以内で戻ることを検証する。
    // 戻らない場合、Windows 側の逆変換でクリック位置がずれる（最悪、別のモニターに当たる）ことを意味する。
    fn round_trip_recovers_input_within_one_pixel() {
        for (label, vx, vy, vw, vh, points) in layouts() {
            for (sx, sy) in points {
                let (dx, dy) = to_virtualdesk_absolute(sx, sy, vx, vy, vw, vh);
                let (rx, ry) = from_virtualdesk_absolute(dx, dy, vx, vy, vw, vh);
                assert!(
                    (rx - sx).abs() <= 1,
                    "{label}: x round-trip drift: screen={sx} → abs={dx} → screen={rx} (diff {})",
                    rx - sx
                );
                assert!(
                    (ry - sy).abs() <= 1,
                    "{label}: y round-trip drift: screen={sy} → abs={dy} → screen={ry} (diff {})",
                    ry - sy
                );
            }
        }
    }

    #[test]
    fn monotonic_in_x_and_y() {
        // Two adjacent X pixels must produce non-decreasing absolute coords;
        // ditto for Y. If the formula has a sign-flip or `.abs()` bug on
        // negative offsets, monotonicity breaks across the (-1, 0) seam.
        // X が隣り合う2ピクセルは絶対座標でも減少してはならない。Y も同様。負の
        // オフセットで符号反転や `.abs()` の誤りがあると、(-1, 0) の境界で単調性が崩れる。
        for (label, vx, vy, vw, vh, _) in layouts() {
            for sx in (vx..vx + vw - 1).step_by(7) {
                let (dx_a, _) = to_virtualdesk_absolute(sx, vy, vx, vy, vw, vh);
                let (dx_b, _) = to_virtualdesk_absolute(sx + 1, vy, vx, vy, vw, vh);
                assert!(
                    dx_a <= dx_b,
                    "{label}: x monotonicity break at sx={sx}: {dx_a} > {dx_b}"
                );
            }
            for sy in (vy..vy + vh - 1).step_by(7) {
                let (_, dy_a) = to_virtualdesk_absolute(vx, sy, vx, vy, vw, vh);
                let (_, dy_b) = to_virtualdesk_absolute(vx, sy + 1, vx, vy, vw, vh);
                assert!(
                    dy_a <= dy_b,
                    "{label}: y monotonicity break at sy={sy}: {dy_a} > {dy_b}"
                );
            }
        }
    }

    #[test]
    fn corners_map_to_extreme_normalized_values() {
        // The corners of the virtual desktop must hit the extremes of the
        // normalized range. If a sign error is folding negative coords into
        // the positive band (via `.abs()` for example), the top-left of a
        // negative-origin layout would map to a non-zero dx.
        // 仮想デスクトップの四隅は正規化範囲の端点に一致する必要がある。`.abs()` などで
        // 負の座標を誤って正の範囲へ折り返すと、負の原点の左上が 0 以外の dx になる。
        for (label, vx, vy, vw, vh, _) in layouts() {
            let (tl_x, tl_y) = to_virtualdesk_absolute(vx, vy, vx, vy, vw, vh);
            assert_eq!(tl_x, 0, "{label}: top-left x ≠ 0 (got {tl_x})");
            assert_eq!(tl_y, 0, "{label}: top-left y ≠ 0 (got {tl_y})");
            let (br_x, br_y) = to_virtualdesk_absolute(vx + vw - 1, vy + vh - 1, vx, vy, vw, vh);
            assert_eq!(br_x, 65535, "{label}: bottom-right x ≠ 65535 (got {br_x})");
            assert_eq!(br_y, 65535, "{label}: bottom-right y ≠ 65535 (got {br_y})");
        }
    }

    #[test]
    fn reporter_pixel_lands_on_secondary_monitor() {
        // Issue #1979's exact case: with the secondary monitor occupying
        // (-1920..0, 0..1080), a click at screen (-1795, 383) MUST normalize
        // into the FIRST HALF of the [0, 65535] X band — that's the half of
        // the virtual desktop owned by the secondary monitor. If the math
        // sign-flips, the click lands on the primary monitor instead.
        // issue #1979 で報告された条件。セカンダリが (-1920..0, 0..1080) を占める場合、
        // 画面座標 (-1795, 383) が正規化される先は [0, 65535] の X 範囲の**前半**でなければならない。
        // そこがセカンダリの占める領域であり、符号が反転すればプライマリーにクリックが届く。
        let (dx, dy) = to_virtualdesk_absolute(-1795, 383, -1920, 0, 3840, 1080);
        assert!(
            dx < 65535 / 2,
            "reporter pixel: dx={dx} fell on PRIMARY half (>= 32767); should be on SECONDARY half"
        );
        // Sanity floor: 125 px in on a 3840 px wide virt → dx ≈ 2133. Allow
        // a generous band so the test isn't brittle to rounding tweaks.
        // おおよその値の確認。幅 3840 の仮想デスクトップで端から 125 px の位置なら dx は
        // 約 2133。丸め方の小さな変更でテストが壊れないよう、判定範囲には余裕を持たせる。
        assert!(
            (2000..2400).contains(&dx),
            "reporter pixel: dx={dx} outside expected ~2133 ± 200 band"
        );
        assert!(
            (23000..24000).contains(&dy),
            "reporter pixel: dy={dy} outside expected ~23247 ± rounding band"
        );
        // Round-trip recovers the input within ±1 (the strongest guarantee).
        // 往復変換により元の座標を ±1 以内で復元する。これは最も厳しい保証。
        let (rx, ry) = from_virtualdesk_absolute(dx, dy, -1920, 0, 3840, 1080);
        assert!(
            (rx - (-1795)).abs() <= 1,
            "round-trip x drift: {rx} vs -1795"
        );
        assert!((ry - 383).abs() <= 1, "round-trip y drift: {ry} vs 383");
    }

    #[test]
    fn pixels_to_the_left_of_seam_stay_on_secondary_half() {
        // The (-1, 0) ↔ (0, 0) seam between secondary (left) and primary
        // (right) is exactly where a sign-flip bug surfaces. Every pixel
        // with sx < 0 in the reporter's layout must produce dx < 32768.
        // 左のセカンダリと右のプライマリーの境界 (-1, 0) ↔ (0, 0) で符号反転の誤りが
        // 現れる。報告された配置では、sx < 0 の全ピクセルで dx < 32768 になる必要がある。
        for sx in [-1920, -1500, -1000, -500, -100, -1] {
            let (dx, _) = to_virtualdesk_absolute(sx, 540, -1920, 0, 3840, 1080);
            assert!(
                dx < 32768,
                "sx={sx} (secondary monitor) produced dx={dx} which is in the PRIMARY half"
            );
        }
        // And every pixel with sx >= 0 must produce dx >= 32768.
        // 同様に、sx >= 0 の全ピクセルで dx >= 32768 になる必要がある。
        for sx in [0, 100, 500, 1000, 1919] {
            let (dx, _) = to_virtualdesk_absolute(sx, 540, -1920, 0, 3840, 1080);
            assert!(
                dx >= 32768,
                "sx={sx} (primary monitor) produced dx={dx} which is in the SECONDARY half"
            );
        }
    }
}
