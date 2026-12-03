//! Motion / timing configuration — 1:1 port of `AgentCursorMotion.cs`.
//!
//! 動きとタイミングの設定。`AgentCursorMotion.cs` の実装をそのまま移植したもの。

// 【補足】このファイルの役割:
// - エージェント用カーソルが「人間らしく」動くための数値パラメーター（曲がり具合・速度・ばね・
//   クリック後の停止時間・自動非表示までの時間など）をまとめた MotionConfig と、到着後のばね運動の
//   状態 Spring を定義する。もとは C#（Windows 版）の AgentCursorMotion.cs を移植したもの。
// - 既定値は CursorConfig（src/lib.rs）が持ち、CLI の --glide-ms 等や、MCP ツール経由の
//   with_overrides()（例: crates/platform-macos/src/tools/cursor_tools.rs）で実行中に変更される。
// - 経路計算そのものは path_planner.rs / bezier.rs、描画時の時間計算は render_state.rs が行う。
use serde::{Deserialize, Serialize};

/// Runtime-tunable timing and path-shape parameters.
/// All clamp ranges are identical to the C# reference.
///
/// 実行中に調整できるタイミングと経路形状のパラメーター。
/// 値を制限する範囲はすべて C# の参照実装と同じである。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MotionConfig {
    /// Control-point offset from start, as fraction of distance. [0, 1]
    ///
    /// 始点から制御点までのオフセットを距離に対する比率で表す。[0, 1]
    pub start_handle: f64,
    /// Control-point offset from end.  [0, 1]
    ///
    /// 終点から制御点までのオフセット。[0, 1]
    pub end_handle: f64,
    /// Perpendicular deflection magnitude as fraction of distance. [0, 1]
    ///
    /// 経路と垂直な方向への変位の大きさを距離に対する比率で表す。[0, 1]
    pub arc_size: f64,
    /// Deflection asymmetry: positive = apex near destination. [-1, 1]
    ///
    /// 変位の非対称性。正の値では経路の頂点が目的地に近づく。[-1, 1]
    pub arc_flow: f64,
    /// Post-arrival spring damping: 1.0 = critical, 0.3 = bouncy. [0.3, 1.0]
    ///
    /// 到着後のばねの減衰。1.0 で臨界減衰、0.3 では弾むように振動する。[0.3, 1.0]
    pub spring: f64,
    /// Main glide duration in milliseconds — used only as a legacy override.
    /// When <= 0 the render engine uses speed-based timing instead. [50, 5000]
    ///
    /// 主移動の所要時間（ミリ秒）。従来方式の上書き指定にのみ使用する。
    /// 値が 0 以下なら、描画エンジンは速度を基準に時間を決める。[50, 5000]
    ///
    /// 【注意: 実装との差異】コメントでは範囲を [50, 5000] としているが、with_overrides() の clamp は
    /// 0.0〜5000.0 で、既定値も 0.0（= 速度基準モード）である。実際には 0 以下 = 速度基準、と読むのが正しい。
    pub glide_duration_ms: f64,
    /// Post-click dwell in milliseconds. [0, 5000]
    ///
    /// クリック後の停止時間（ミリ秒）。[0, 5000]
    pub dwell_after_click_ms: f64,
    /// Auto-hide delay in milliseconds. 0 = never hide. [0, 60000]
    ///
    /// 自動で非表示にするまでの遅延（ミリ秒）。0 は非表示にしない。[0, 60000]
    pub idle_hide_ms: f64,
    /// Click-press visual duration. [0, 5000]
    ///
    /// ボタンを押した状態を表示する時間。[0, 5000]
    pub press_duration_ms: f64,
    /// Peak cursor speed in pts/sec (speed-based mode). Matches Swift peakSpeed=900.
    ///
    /// 速度基準モードでの最大カーソル速度（ポイント／秒）。Swift の peakSpeed=900 と一致する。
    pub peak_speed: f64,
    /// Minimum cursor speed at start of glide, pts/sec.
    ///
    /// 移動開始時の最小カーソル速度（ポイント／秒）。
    pub min_start_speed: f64,
    /// Minimum cursor speed at end of glide (deceleration floor), pts/sec.
    ///
    /// 移動終了時の最小カーソル速度（減速の下限、ポイント／秒）。
    pub min_end_speed: f64,
    /// Minimum turning radius of the Dubins glide path, in points. Smaller =
    /// tighter curves. Matches the Swift reference default of 80.
    ///
    /// Dubins 経路の最小旋回半径（ポイント）。小さい値ほど急に
    /// 曲がる。Swift の参照実装と同じく既定は 80。
    pub turn_radius: f64,
}

impl Default for MotionConfig {
    fn default() -> Self {
        Self {
            start_handle: 0.3,
            end_handle: 0.3,
            arc_size: 0.25,
            arc_flow: 0.0,
            spring: 0.72,
            glide_duration_ms: 0.0, // 0 = speed-based mode
            // 0 は速度基準のモード。
            dwell_after_click_ms: 80.0,
            idle_hide_ms: 20_000.0, // fade 20s after last activity (matches .NET reference)
            // 最後の操作から 20 秒でフェードアウトする（.NET の参照実装と同じ）。
            press_duration_ms: 120.0,
            peak_speed: 900.0,
            min_start_speed: 300.0,
            min_end_speed: 200.0,
            turn_radius: 80.0,
        }
    }
}

impl MotionConfig {
    // 【補足】MCP ツール（カーソルの動きを調整するツール）から呼ばれ、指定された項目だけ上書きした
    // 新しい MotionConfig を返す（self は変更しない = イミュータブルな更新）。
    // - 引数が None の項目は現在値をそのまま使う（unwrap_or）。
    // - 値は各フィールドのコメントにある範囲へ clamp で強制的に収める（異常値でアニメが壊れるのを防ぐ）。
    // - peak_speed / min_start_speed / min_end_speed はここでは変更できない（常に現在値を引き継ぐ）。
    // 呼び出し元: platform-macos/src/tools/cursor_tools.rs、platform-linux / platform-windows の tools/impl_.rs。
    #[allow(clippy::too_many_arguments)]
    pub fn with_overrides(
        &self,
        start_handle: Option<f64>,
        end_handle: Option<f64>,
        arc_size: Option<f64>,
        arc_flow: Option<f64>,
        spring: Option<f64>,
        glide_duration_ms: Option<f64>,
        dwell_after_click_ms: Option<f64>,
        idle_hide_ms: Option<f64>,
        press_duration_ms: Option<f64>,
        turn_radius: Option<f64>,
    ) -> Self {
        fn clamp(v: f64, lo: f64, hi: f64) -> f64 {
            v.clamp(lo, hi)
        }
        Self {
            start_handle: clamp(start_handle.unwrap_or(self.start_handle), 0.0, 1.0),
            end_handle: clamp(end_handle.unwrap_or(self.end_handle), 0.0, 1.0),
            arc_size: clamp(arc_size.unwrap_or(self.arc_size), 0.0, 1.0),
            arc_flow: clamp(arc_flow.unwrap_or(self.arc_flow), -1.0, 1.0),
            spring: clamp(spring.unwrap_or(self.spring), 0.3, 1.0),
            glide_duration_ms: clamp(
                glide_duration_ms.unwrap_or(self.glide_duration_ms),
                0.0,
                5000.0,
            ),
            dwell_after_click_ms: clamp(
                dwell_after_click_ms.unwrap_or(self.dwell_after_click_ms),
                0.0,
                5000.0,
            ),
            idle_hide_ms: clamp(idle_hide_ms.unwrap_or(self.idle_hide_ms), 0.0, 60_000.0),
            press_duration_ms: clamp(
                press_duration_ms.unwrap_or(self.press_duration_ms),
                0.0,
                5000.0,
            ),
            peak_speed: self.peak_speed,
            min_start_speed: self.min_start_speed,
            min_end_speed: self.min_end_speed,
            turn_radius: clamp(turn_radius.unwrap_or(self.turn_radius), 1.0, 1000.0),
        }
    }
}

/// Post-arrival spring physics state.
///
/// When the cursor reaches the end of a planned path the engine
/// hands control to a spring-damper that overshoots a touch and
/// settles to the target. This struct holds the spring's mutable
/// state across ticks. Identical across all platform crates — was
/// duplicated 3× before the 2026-05 dedup audit.
///
/// `(ox, oy)` = offset from the spring target; `(vx, vy)` = velocity.
///
/// 到着後のばね運動の状態。
///
/// 計画した経路の終点に達すると、エンジンはばね・ダンパー系に
/// 制御を渡す。カーソルは少し行き過ぎてから目的地に落ち着く。
/// この構造体は各ティックの間で変化するばねの状態を
/// 保持する。どのプラットフォームのクレートでも同じであり、
/// 2026 年 5 月に重複を整理するまでは 3 か所に同じ実装があった。
///
/// `(ox, oy)` はばねの目標点からの変位、`(vx, vy)` は速度を表す。
// 【補足】ばね・ダンパー（spring-damper）は「目標からのずれに比例して引き戻す力」と「速度に比例して
// 減速させる力」で動く単純な物理モデル。MotionConfig::spring（減衰率）が小さいほど行き過ぎて揺れる。
// Default を derive しているので Spring::default() で全値 0（ずれも速度もない静止状態）になる。
#[derive(Clone, Copy, Default)]
pub struct Spring {
    pub ox: f64,
    pub oy: f64,
    pub vx: f64,
    pub vy: f64,
}
