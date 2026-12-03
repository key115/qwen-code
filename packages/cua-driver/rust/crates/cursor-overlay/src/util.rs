//! Tiny shared utilities for per-OS overlay renderers.
//!
//! These were duplicated verbatim in `platform-windows/src/overlay.rs` and
//! `platform-linux/src/overlay.rs`. Centralising them here keeps the math
//! truth in one place + lets future ports (Wayland-native, X11 v2, etc.)
//! reuse the same primitives without re-deriving them.
//!
//! 各 OS のオーバーレイレンダラーで共用する小さな補助処理。
//!
//! 以前は `platform-windows/src/overlay.rs` と `platform-linux/src/overlay.rs` に
//! 同じ実装を複製していた。計算をここに集約することで、
//! 今後 Wayland ネイティブ版や X11 v2 などへ移植する
//! ときにも、同じ基本計算を導出し直さずに再利用できる。

// 【補足】このファイルの役割:
// - 各 OS のオーバーレイ描画で共有する小さな数学ヘルパー（現状は rotate_toward() のみ）。
// - 【注意: 実装との差異】上のモジュール説明・下の関数説明は「各 OS の描画ループが使う」とあるが、
//   基準コミット時点で rust/ 配下に rotate_toward の呼び出し元は見当たらない（テストのみ）。
//   現在の render_state.rs は、カーソルの向き（heading）を経路のサンプル結果から直接設定している。
/// Rotate the `current` angle toward `desired` by at most `max_step` radians
/// per call, normalising both inputs to (-π, π].
///
/// Used by the per-OS overlay render loops to ease the cursor's heading
/// toward its planned-path tangent without instant snap. Both Windows + Linux
/// renderers want identical semantics here — exact constants matter because
/// the easing rate is tuned against the same Motion config knobs.
///
/// `current` の角度を `desired` に向け、呼び出し 1 回につき最大
/// `max_step` ラジアンだけ回す。両方の入力を (-π, π] に正規化する。
///
/// 各 OS の描画ループが、カーソルを計画経路の接線に
/// 向けるとき、向きを急に切り替えず滑らかに近づけるために
/// 使う。Windows と Linux は同じ Motion 設定で変化速度を
/// 調整しているため、定数も含めて同じ挙動が必要になる。
pub fn rotate_toward(current: f64, desired: f64, max_step: f64) -> f64 {
    // 【補足】例: current = 170°, desired = -170° のとき、差は -340° だが 360° 足して +20° とし、
    // 遠回り（-340°）ではなく近い方（+20°）へ回す。そのうえで 1 回の回転量を ±max_step に制限する。
    // 戻り値は正規化しない（current + 差分）ので、±π を少し超えた値を返すことがある。
    let mut diff = desired - current;
    while diff > std::f64::consts::PI {
        diff -= 2.0 * std::f64::consts::PI;
    }
    while diff < -std::f64::consts::PI {
        diff += 2.0 * std::f64::consts::PI;
    }
    current + diff.clamp(-max_step, max_step)
}

// 【補足】テスト: 角度が一致していれば動かない／1 回の回転量が max_step で頭打ちになる／
// ±π の境界をまたぐ近道を正方向・負方向のどちらでも選ぶ、を検証する。
#[cfg(test)]
mod tests {
    use super::*;
    const PI: f64 = std::f64::consts::PI;

    #[test]
    fn no_motion_when_aligned() {
        assert_eq!(rotate_toward(0.5, 0.5, 0.1), 0.5);
    }

    #[test]
    fn clamps_to_max_step() {
        // desired is +1.0 ahead, max_step = 0.1, so we only move 0.1
        // 目標角度は +1.0 先にあるが、max_step = 0.1 なので 0.1 だけ進む。
        assert!((rotate_toward(0.0, 1.0, 0.1) - 0.1).abs() < 1e-12);
    }

    #[test]
    fn picks_short_way_around() {
        // current = 0.95π, desired = -0.95π (almost a full rotation away).
        // Short way is +0.1π (across the wrap), NOT -1.9π.
        // current = 0.95π、desired = -0.95π で、数値上はほぼ一回転
        // 離れている。近道は境界をまたぐ +0.1π で、-1.9π ではない。
        let out = rotate_toward(0.95 * PI, -0.95 * PI, 0.5);
        // We expect motion in the POSITIVE direction (forward wrap).
        // 正方向に進み、角度の境界をまたぐことを期待する。
        assert!(out > 0.95 * PI, "expected positive motion, got {}", out);
    }

    #[test]
    fn negative_direction_when_shorter() {
        // current = -0.95π, desired = 0.95π — short way is the negative wrap.
        // current = -0.95π、desired = 0.95π の場合、近道は負方向に境界をまたぐ経路。
        let out = rotate_toward(-0.95 * PI, 0.95 * PI, 0.5);
        assert!(out < -0.95 * PI, "expected negative motion, got {}", out);
    }
}
