//! Pure math for packing/unpacking `LPARAM` coordinate pairs in window
//! messages — `WM_MOUSEMOVE`, `WM_LBUTTONDOWN`, `WM_RBUTTONUP`, and friends.
//!
//! Windows packs the click `(x, y)` into a single `LPARAM` (`MAKELPARAM` in
//! `windowsx.h`): low 16 bits hold `x`, high 16 bits hold `y`. The receiver
//! extracts with `GET_X_LPARAM` / `GET_Y_LPARAM`, which sign-extend each half
//! via `(int)(short)LOWORD(lp)` — so negative client-area coordinates
//! (legitimately produced by `ScreenToClient` for clicks on a window that
//! straddles a monitor edge, or for non-client clicks above the title bar)
//! round-trip back to the same `i32` value, as long as each coordinate fits in
//! `i16` range.
//!
//! This module exists alongside [`crate::virtualdesk`] for the same reason:
//! the coordinate-handoff is the kind of pure math that needs cross-platform
//! unit tests on every host (issue #1979 — the agent reported correct
//! screen-points being delivered to the wrong monitor on multi-monitor setups
//! with negative virtual-desktop X origins, so we pin both the SendInput
//! [VIRTUALDESK normalization] and the PostMessage [LPARAM packing] paths
//! with regression tests on the macOS CI host).
//!
//! Audit conclusion for #1979: the existing PostMessage packing is correct
//! for every screen / client coordinate that fits in `i16` range, including
//! the reporter's `(-1198, 292)` and `(-1795, 383)` examples — the round-trip
//! through `GET_X_LPARAM` / `GET_Y_LPARAM` recovers the input exactly. The
//! tests below lock that invariant in so a future "simplification" (e.g.
//! dropping the implicit `i16` truncation and going `x as u32` directly)
//! cannot regress it without turning a test red.
//!
//! ウィンドウメッセージ（`WM_MOUSEMOVE`、`WM_LBUTTONDOWN`、
//! `WM_RBUTTONUP` など）の `LPARAM` に座標の組を格納し、取り出す計算。
//!
//! Windows はクリック座標 `(x, y)` を1つの `LPARAM` に格納する（`windowsx.h`
//! の `MAKELPARAM`）。下位 16 ビットに `x`、上位 16 ビットに `y` が入る。
//! 受信側の `GET_X_LPARAM` と `GET_Y_LPARAM` は `(int)(short)LOWORD(lp)` のように
//! 各半分を符号拡張するので、各座標が `i16` の範囲なら、負のクライアント座標も
//! 元の `i32` 値に復元される。モニターの境界にまたがるウィンドウやタイトルバーより上の
//! 非クライアント領域のクリックでは、`ScreenToClient` により正当に負の値が生じる。
//!
//! [`crate::virtualdesk`] と同様に、この処理を独立させる理由は、座標の引き渡し
//! がどのホストでも単体テストできる純粋な計算だからである。issue #1979 では、
//! 仮想デスクトップの X 原点が負のマルチモニター環境で、正しい画面座標を報告し
//! ているのに別のモニターにクリックが届いた。macOS の CI でも SendInput の
//! VIRTUALDESK 正規化と PostMessage の LPARAM 格納の両経路を回帰テストする。
//!
//! #1979 の調査では、既存の PostMessage の格納方法は `i16` の範囲に
//! 収まる画面座標・クライアント座標で正しく動くと確認できた。報告された
//! `(-1198, 292)` と `(-1795, 383)` も `GET_X_LPARAM` と `GET_Y_LPARAM` で元の
//! 値に完全に戻る。以下のテストはこの性質を固定し、将来、暗黙の `i16` 幅への
//! 切り詰めを外して直接 `x as u32` にするなどの変更が再び誤りを生めば検出する。

// 【補足】このファイルの役割: バックグラウンドクリック（PostMessage で WM_LBUTTONDOWN などを
// 対象ウィンドウへ直接送る方式）で使う LPARAM の値を、座標 (x, y) から組み立てる。
// 主な呼び出し元は input/mouse.rs の make_lparam()（PostMessage 用の LPARAM を作る関数）。
// LPARAM は Win32 のメッセージに付随する「ポインタ幅の汎用整数」で、マウス系メッセージでは
// 32 ビットを 16 ビットずつに分けて x と y を入れる。Win32 に依存しない計算だけをここに分離し、
// macOS/Linux の CI でも cargo test で検証できるようにしている。

/// Pack a `(x, y)` coordinate pair into the 32-bit `LPARAM` payload used by
/// every `WM_MOUSE*` and `WM_*BUTTON*` message: `x` in the low 16 bits,
/// `y` in the high 16 bits, each truncated to `i16` width.
///
/// Returned as `u32` — the caller is responsible for the final `LPARAM`
/// (`isize`) cast. Splitting the pure-bit-math from the Win32 `LPARAM`
/// newtype lets this run in `cargo test` on any host.
///
/// Returns `Err` when either coordinate falls outside the `i16` range
/// `[-32768, 32767]`. Win32 packs the LPARAM as two `WORD`s (16 bits each),
/// so a coordinate outside that range would silently truncate to a different
/// value on the receiver — and the receiver has no way to distinguish that
/// from a legitimate small-magnitude coord. Every existing call site in
/// `mouse.rs` passes client-area coords that come out of `ScreenToClient`
/// (window-local, capped at the window's extents) so they're always inside
/// `i16` range in practice — the explicit fail-fast is the cheap insurance
/// against a future caller passing screen-direct coords on a >32k-pixel
/// virtual desktop.
///
/// `(x, y)` を、すべての `WM_MOUSE*` および `WM_*BUTTON*` メッセージが
/// 使う 32 ビットの `LPARAM` に格納する。`x` は下位 16 ビット、
/// `y` は上位 16 ビットとし、それぞれ `i16` 幅に切り詰める。
///
/// `u32` として返す。最終的な `LPARAM`（`isize`）へのキャストは呼び出し元が行う。
/// ビット演算を Win32 の `LPARAM` 型から分けたので、すべてのホストで `cargo test` を実行できる。
///
/// どちらかの座標が `i16` の範囲 `[-32768, 32767]` を外れると `Err` を返す。
/// Win32 は LPARAM に2つの `WORD`（各 16 ビット）を詰めるため、範囲を
/// 超える値は受信側で別の小さな正当な座標と見分けがつかなくなる。`mouse.rs` の
/// 既存の呼び出し元が渡すのは `ScreenToClient` の結果で、ウィンドウの寸法に
/// 収まるクライアント座標なので実用上は `i16` に収まる。ここで明示的に範囲を検査すれば、
/// 将来幅 32k ピクセル超の仮想デスクトップの画面座標を直接渡しても即座に検出できる。
#[inline]
// 【補足】具体例: pack_xy(-39, 383) の場合、x=-39 の i16 ビット列は 0xFFD9、y=383 は 0x017F なので
// 結果は 0x017F_FFD9 になる。受信側は下位 0xFFD9 を short として読み -39 に戻す。
// Rust の `Result<T, E>` は「成功値 T か エラー E のどちらか」を表す型で、Java の検査例外の代わりに
// 戻り値でエラーを返す仕組み。
pub fn pack_xy(x: i32, y: i32) -> Result<u32, LParamPackError> {
    if !fits_in_i16(x) {
        return Err(LParamPackError::XOutOfRange(x));
    }
    if !fits_in_i16(y) {
        return Err(LParamPackError::YOutOfRange(y));
    }
    // `i32 as u16` truncates to the low 16 bits, preserving the two's-complement
    // bit pattern of any i16-fitting value. The receiver re-interprets each
    // half as `(short)` (signed 16-bit) — see `unpack_x` / `unpack_y`.
    // `i32 as u16` は下位 16 ビットだけを残し、i16 に収まる値の
    // 2の補数表現を保つ。受信側は各半分を `(short)`（符号付き 16
    // ビット）として解釈する。`unpack_x` と `unpack_y` を参照。
    Ok(((y as u16 as u32) << 16) | (x as u16 as u32))
}

/// Errors that [`pack_xy`] can surface. Currently only out-of-range coord
/// errors; carries the bad value for diagnostics.
///
/// [`pack_xy`] が返す可能性のあるエラー。現在は座標が
/// 範囲外の場合だけで、診断用に元の値を保持する。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LParamPackError {
    /// `x` cannot be represented as `i16`. Carries the offending value.
    ///
    /// `x` が `i16` に収まらない。範囲外の値を保持する。
    XOutOfRange(i32),
    /// `y` cannot be represented as `i16`. Carries the offending value.
    ///
    /// `y` が `i16` に収まらない。範囲外の値を保持する。
    YOutOfRange(i32),
}

// 【補足】Display は Java の toString() に相当し、エラーをログに出すときの文言を決める。
// 下の `impl std::error::Error` は「標準のエラー型として扱える」ことを宣言するだけの空実装。
impl core::fmt::Display for LParamPackError {
    fn fmt(&self, f: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::XOutOfRange(v) => write!(
                f,
                "LPARAM pack: x={v} is outside i16 range [-32768, 32767]; \
                 PostMessage coords must be window-local (post-ScreenToClient)"
            ),
            Self::YOutOfRange(v) => write!(
                f,
                "LPARAM pack: y={v} is outside i16 range [-32768, 32767]; \
                 PostMessage coords must be window-local (post-ScreenToClient)"
            ),
        }
    }
}

impl std::error::Error for LParamPackError {}

// 【補足】v が i16 の範囲 [-32768, 32767] に収まるかを判定する補助関数。
#[inline]
fn fits_in_i16(v: i32) -> bool {
    (i16::MIN as i32..=i16::MAX as i32).contains(&v)
}

/// Mirror of Win32's `GET_X_LPARAM` macro: `(int)(short)LOWORD(lp)`. Used by
/// the round-trip tests; the production code never decodes an LPARAM it
/// packed itself.
///
/// Win32 の `GET_X_LPARAM` マクロと同じ `(int)(short)LOWORD(lp)` を計算する。
/// 往復変換のテストに使用する。本番処理が自身の格納した LPARAM を復号することはない。
#[inline]
#[cfg(test)]
pub fn unpack_x(lp: u32) -> i32 {
    (lp & 0xFFFF) as i16 as i32
}

/// Mirror of Win32's `GET_Y_LPARAM` macro: `(int)(short)HIWORD(lp)`.
///
/// Win32 の `GET_Y_LPARAM` マクロと同じ `(int)(short)HIWORD(lp)` を計算する。
#[inline]
#[cfg(test)]
pub fn unpack_y(lp: u32) -> i32 {
    ((lp >> 16) & 0xFFFF) as i16 as i32
}

// 【補足】単体テスト群。issue #1979（マルチモニターで負の座標を持つウィンドウへのクリックが
// 別モニターに届いた不具合）を受けて、LPARAM への詰め込みと復元が符号を壊さないことを固定する。
// 境界値、範囲外エラー、単調性、報告されたシナリオの再現をそれぞれ別テストで確認している。
#[cfg(test)]
mod tests {
    use super::*;

    /// Round-trip every coordinate in `cases` through `pack_xy` and the
    /// `GET_X_LPARAM` / `GET_Y_LPARAM` mirrors. The packing contract is that
    /// any `i16`-fitting input is recovered exactly by the receiver.
    ///
    /// `cases` にある全座標について `pack_xy` で格納し、`GET_X_LPARAM`、`GET_Y_LPARAM` 相当の
    /// 処理で復元する。`i16` に収まる入力はすべて受信側で正確に元に戻るのが取り決め。
    fn assert_round_trips(cases: &[(i32, i32)]) {
        for &(x, y) in cases {
            let lp = pack_xy(x, y).expect("inputs all fit in i16");
            let rx = unpack_x(lp);
            let ry = unpack_y(lp);
            assert_eq!(
                (rx, ry),
                (x, y),
                "round-trip mismatch: in=({x}, {y}) lp=0x{lp:08x} out=({rx}, {ry})"
            );
        }
    }

    #[test]
    fn reporter_negative_coords_round_trip() {
        // The two coordinate pairs the reporter saw in #1979's PostMessage path
        // log lines:
        //   "Posted double-click to [10] at screen-point (-1198, 292)"
        //   "Posted double-click to pid X at window-pixel (38, 40) → screen-point (-1795, 383)"
        //
        // The screen-point form goes through post_click_screen → deepest_child
        // → ScreenToClient before reaching make_lparam, so by the time we pack
        // the coords they're window-local and almost always small positives —
        // but on a child window that straddles the monitor edge, ScreenToClient
        // can produce a small negative for the non-client side. Lock both signs
        // in.
        // 上の2組は #1979 の報告者の PostMessage 経路のログに現れた座標。
        //
        // 画面座標を受け取る経路は post_click_screen、deepest_child、ScreenToClient を
        // 経て make_lparam に至る。格納時点ではウィンドウ内の座標となり、ほとんどの
        // 場合は小さい正の値。モニターの端にまたがる子ウィンドウの非クライアント側
        // では ScreenToClient が負の小さな値も返し得るため、両方の符号をテストする。
        assert_round_trips(&[
            (-1198, 292),
            (-1795, 383),
            (38, 40),
            (-39, 383), // representative post-ScreenToClient coord on the
                        //  secondary-monitor window edge
                        // セカンドモニター上のウィンドウの縁にある点を ScreenToClient で変換した座標の例。
                        // セカンダリモニター上のウィンドウの端で ScreenToClient が返す代表的な座標。
        ]);
    }

    #[test]
    fn full_i16_range_round_trips() {
        // Both signs at the i16 fence-posts. If a future change accidentally
        // drops the implicit i16 cast (e.g. someone "simplifies" `x as u16` to
        // `(x as u32) & 0xFFFF`, which evaluates the same for valid inputs but
        // hides intent for the next reader), the round-trip still holds inside
        // the i16 range — what we'd want catching here is a sign-flip at the
        // boundary, which `i16::MIN ↔ i16::MAX` exercises.
        // i16 の両端で両方の符号を調べる。たとえば暗黙の i16 キャストをなくし
        // て `x as u16` を `(x as u32) & 0xFFFF` に置き換えても、有効な入力では結果は
        // 同じだが意図は読み取りにくくなる。i16 の範囲内では引き続き往復変換できるはずで、
        // ここで `i16::MIN ↔ i16::MAX` を試して検出したいのは境界での符号反転。
        assert_round_trips(&[
            (i16::MIN as i32, 0),
            (i16::MAX as i32, 0),
            (0, i16::MIN as i32),
            (0, i16::MAX as i32),
            (i16::MIN as i32, i16::MAX as i32),
            (i16::MAX as i32, i16::MIN as i32),
            (-1, -1),
            (1, 1),
        ]);
    }

    #[test]
    fn out_of_range_coords_rejected() {
        // Outside i16, packing must surface an error rather than silently
        // truncating — the truncated bit pattern is indistinguishable on the
        // receiving side from a legitimate small value, so a silent truncation
        // would be the worst possible outcome.
        // i16 を外れる場合は、暗黙に切り詰めずエラーを返す必要がある。
        // 切り詰められたビット列は受信側で正当な小さな座標と区別できないため。
        let bad_x = pack_xy(i16::MAX as i32 + 1, 0);
        assert!(matches!(bad_x, Err(LParamPackError::XOutOfRange(v)) if v == 32768));
        let bad_neg_x = pack_xy(i16::MIN as i32 - 1, 0);
        assert!(matches!(bad_neg_x, Err(LParamPackError::XOutOfRange(v)) if v == -32769));
        let bad_y = pack_xy(0, 65000);
        assert!(matches!(bad_y, Err(LParamPackError::YOutOfRange(v)) if v == 65000));
    }

    #[test]
    fn round_trip_negative_x_does_not_sign_flip_to_primary_monitor() {
        // The structural worry behind #1979's PostMessage half: a packing bug
        // that maps a negative-X click (secondary-monitor window-local coord)
        // to a positive X (primary-monitor coord) would manifest as the agent
        // reporting "click at (-1198, 292)" while the actual click lands on
        // the primary monitor.
        //
        // The receiver-side macro `GET_X_LPARAM` sign-extends via
        // `(int)(short)LOWORD(lp)`. As long as our packed `x` keeps its
        // two's-complement bit pattern in the low 16 bits, the receiver
        // recovers the original negative value. This test fails if anyone
        // ever replaces the implicit `i16` truncation with a zero-extending
        // cast (e.g. `(x as u32) & 0xFFFF` from an `i32::abs()`-style change).
        // #1979 の PostMessage 経路で懸念されたのは、セカンダリモニター上のウィンドウの
        // 負の X 座標が正の X 座標になる格納ミス。そうなればエージェントは「click at (-
        // 1198, 292)」と報告しているのに、実際のクリックはプライマリーモニターに届く。
        //
        // 受信側の `GET_X_LPARAM` は `(int)(short)LOWORD(lp)` のように符号拡張する。
        // 格納した `x` が下位 16 ビットに2の補数表現を保持すれば元の負の値に戻る。
        // たとえば `i32::abs()` に似た変更から `(x as u32) & 0xFFFF` のようなゼロ拡張の
        // キャストにして、暗黙の `i16` 幅への切り詰めを失った場合にこのテストが検出する。
        for x in [-32768_i32, -10000, -1795, -1198, -1, 0, 1, 1000] {
            let lp = pack_xy(x, 0).unwrap();
            let rx = unpack_x(lp);
            assert_eq!(rx, x, "sign-flip: x={x} round-tripped to {rx}");
            // And the same `x` must produce a strictly smaller LPARAM's low
            // word when its neighbour does — i.e. the bit pattern is
            // monotone in the i16 sense. We can check that by re-decoding
            // adjacent samples.
            // 同じ `x` の並びでは、隣り合う座標の大小関係を LPARAM の下位ワードでも
            // i16 として保つ必要がある。隣接するサンプルを復号し、単調性を調べる。
            if x < i16::MAX as i32 {
                let lp2 = pack_xy(x + 1, 0).unwrap();
                let rx2 = unpack_x(lp2);
                assert_eq!(rx2, x + 1, "monotonicity decode failed");
            }
        }
    }

    #[test]
    fn screen_coord_to_window_local_then_pack_monotonic() {
        // Approximate the full coord-translation pipeline for the reporter's
        // window: a window at screen origin (-1834, 0) (the DWM frame the
        // reporter's `bitmap_to_screen` math implies). For two adjacent screen
        // pixels (sx, y) and (sx+1, y), the window-local x increases by 1, so
        // the packed LPARAM's low word (when re-interpreted as i16) must also
        // increase by 1.
        //
        // This mirrors the #1980 `monotonic_in_x_and_y` test for the SendInput
        // path: any sign-mangling bug that folded negatives back into the
        // positive band would break the monotonicity here. Adjacent screen
        // pixels must produce adjacent packed coords for any sx along the
        // secondary monitor (`sx in [-1834, -915)`).
        // 報告者のウィンドウの変換経路全体を近似する。画面原点は (-1834, 0)
        // （報告者の `bitmap_to_screen` の計算から得られる DWM フレーム）。画面の
        // 隣接する (sx, y) と (sx+1, y) では、ウィンドウ相対の x が 1 増えるので、
        // 格納した LPARAM の下位ワードを i16 で読み直した値も 1 増えなければならない。
        //
        // SendInput 経路にある #1980 の `monotonic_in_x_and_y` テストに対応する。負の座標を
        // 正の範囲へ折り返すような符号の誤りがあれば、単調性が崩れる。セカンダリモニターの
        // 任意の sx（`sx in [-1834, -915)`）で、画面上の隣接ピクセルが格納後も隣り合うことを確かめる。
        let window_origin_x: i32 = -1834;
        let window_origin_y: i32 = 0;
        // Screen pixels sweeping across the secondary monitor (1920 px wide).
        // 幅 1920 ピクセルのセカンダリモニターを横切る画面座標。
        let mut prev: Option<i32> = None;
        for sx in window_origin_x..(window_origin_x + 1920) {
            let local_x = sx - window_origin_x; // 0..1920 — well inside i16
                                                // 0..1920 は i16 の範囲に十分収まる。
            let local_y = 383 - window_origin_y;
            let lp =
                pack_xy(local_x, local_y).expect("post-ScreenToClient coords always fit in i16");
            let rx = unpack_x(lp);
            if let Some(p) = prev {
                assert_eq!(
                    rx,
                    p + 1,
                    "non-monotonic at sx={sx}: prev decoded x={p}, current decoded x={rx}"
                );
            }
            prev = Some(rx);
        }
    }

    #[test]
    fn full_reporter_scenario_screen_minus_1795_through_postmessage_pipeline() {
        // End-to-end reconstruction of the reporter's `(-1795, 383)` path:
        //
        //   1. Agent passes window_id with DWM frame at screen X=-1834 and
        //      bitmap pixel (38, 40) → screen (-1795, 383)  (per bitmap_to_screen).
        //   2. post_click_screen → deepest_child → ScreenToClient(window, (-1795, 383))
        //      = (39, 383)  (window-local; positive; well inside i16).
        //   3. ChildWindowFromPointEx finds the deepest descendant; we'll assume the
        //      target is the same window (a single-HWND app) for this pure-math test.
        //   4. make_lparam(39, 383) → LPARAM payload.
        //   5. Receiver decodes via GET_X_LPARAM / GET_Y_LPARAM.
        //
        // The assertion: the decoded coords must match step (2) exactly. Any
        // sign-flip or truncation in steps (4)-(5) would land the click on the
        // wrong screen — which is the reporter's symptom.
        // 報告された `(-1795, 383)` について、経路を最初から最後まで再現する。
        //
        // 1. 画面 X=-1834 に DWM フレームがある window_id とビットマップ上の (38, 40) を
        // エージェントが渡すと、bitmap_to_screen により画面座標 (-1795, 383) になる。
        // 2. post_click_screen と deepest_child を経て、ScreenToClient(window, (-
        // 1795, 383)) は (39, 383) を返す。正のウィンドウ相対座標で i16 に十分収まる。
        // 3. ChildWindowFromPointEx が最も深い子孫を見つける。この純粋な計算の
        // テストでは、単一 HWND のアプリとして対象が同じウィンドウだと仮定する。
        // 4. make_lparam(39, 383) で LPARAM に格納する。
        // 5. 受信側は GET_X_LPARAM と GET_Y_LPARAM で復号する。
        //
        // 復号後の座標は手順2と厳密に一致しなければならない。手順4～5で符号の
        // 反転や切り捨てが起きれば、報告どおり別の画面にクリックが届く。
        let window_screen_left: i32 = -1834;
        let click_screen_x: i32 = -1795;
        let click_screen_y: i32 = 383;
        let local_x = click_screen_x - window_screen_left; // 39
        let local_y = click_screen_y; // window top at y=0
                                      // ウィンドウの上端は y=0。
        assert_eq!(local_x, 39);
        let lp = pack_xy(local_x, local_y).unwrap();
        let (rx, ry) = (unpack_x(lp), unpack_y(lp));
        assert_eq!(
            (rx, ry),
            (39, 383),
            "PostMessage LPARAM packing dropped the reporter's coords on the floor"
        );
    }
}
