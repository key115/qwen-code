//! cursor-overlay — shared types and math for the cua-driver cursor overlay.
//!
//! Platform renderers (macOS, Windows, Linux) depend on this crate for:
//! - `CursorConfig` — theme, accessibility, visibility, and motion settings
//! - `MotionConfig` — glide duration, spring, dwell, idle-hide timings
//! - `CubicBezier` + `PathPlanner` — Bezier path math (ported 1:1 from C#)
//! - `OverlayCommand` — messages sent from MCP tools to the overlay thread
//!
//! cursor-overlay は、cua-driver のカーソルオーバーレイで共用する型と計算処理を提供する。
//!
//! macOS、Windows、Linux のレンダラーがこのクレートの次の機能を使う。
//! - `CursorConfig` はテーマ、アクセシビリティ、表示、動きの設定をまとめる。
//! - `MotionConfig` は移動時間、ばね、停止時間、アイドル時の非表示までの時間を定める。
//! - `CubicBezier` と `PathPlanner` はベジェ曲線の経路を計算する。C# の実装をそのまま移植したもの。
//! - `OverlayCommand` は MCP ツールからオーバーレイスレッドに送るメッセージ。

// 【補足】このファイルの役割:
// - cua-driver（AI エージェントが PC の GUI を操作するためのドライバー）で、エージェントの操作位置を
//   画面上に「もう 1 つのカーソル」として描くオーバーレイ機能の共通クレートの入口（Java でいう
//   パッケージの公開 API をまとめたファサード）。
// - 下の `pub mod` はサブモジュール宣言、`pub use` は外部に再公開する型・関数の一覧。
//   利用側（crates/platform-macos・platform-linux・platform-windows の overlay.rs など）は
//   `cursor_overlay::RenderStateCore` のように短いパスで参照できる。
// - このファイル自体には、CLI 引数からの設定（CursorConfig）、カーソルの共有レジストリ
//   （CursorRegistry）、描画スレッドへ送るメッセージ型（OverlayMsg / OverlayCommand）を定義している。
// - 全体の流れ: MCP ツール（click/drag 等）の処理 → OverlayCommand をチャネルで送信 →
//   各 OS の描画スレッドが render_state.rs の RenderStateCore に適用 → render_frame() で描画。
pub mod badge_glyphs;
pub mod bezier;
pub mod capture_utils;
pub mod motion;
pub mod path_planner;
pub mod render_state;
pub mod session_badge;
pub mod theme;
pub mod theme_artifact;
pub mod util;
pub mod z_order;

pub use badge_glyphs::{BadgeChip, BadgeGlyph};
pub use bezier::CubicBezier;
pub use motion::{MotionConfig, Spring};
pub use path_planner::{PathPlanner, PathState, PlannedPath};
pub use render_state::{
    paint_cursor, render_frame, FocusRect, RenderStateCore, SESSION_BADGE_FADE_SECS,
    SESSION_BADGE_HOLD_SECS,
};
pub use session_badge::{
    paint_session_badge, sanitize_session_label, session_badge_extents, session_badge_layout,
    BadgeExtents, BadgeLabelLayout, SessionBadgeInput, SessionBadgeLayout, BADGE_CHIP_GAP,
    BADGE_CHIP_GROUP_GAP, BADGE_CHIP_SIZE, BADGE_CURSOR_GAP, BADGE_HEIGHT, BADGE_MAX_WIDTH,
    MAX_SESSION_LABEL_CHARS,
};
pub use theme::{
    session_fill_hex, session_fill_rgba, CursorAction, CursorVisualState, DeliveryModifier,
    PlaybackKind, ReducedMotion, TargetModifier, DEFAULT_CURSOR_FILL, DEFAULT_THEME_ID,
    DEFAULT_THEME_VERSION, THEME_PROFILE,
};
pub use theme_artifact::{
    decode_theme, embedded_default_theme, inspect_artifact, list_installed_themes,
    load_installed_theme, paint_compiled_theme, paint_compiled_theme_with_tint,
    resolve_theme_selection, theme_store_root, validate_compiled_theme, CompiledAnimation,
    CompiledDrawCommand, CompiledFrame, CompiledGeometry, CompiledStroke, CompiledTheme,
    CompiledTransform,
};
// 【補足】テーマの書き出し・インストール系 API は Cargo の feature "theme-authoring" を有効に
// したビルド（cursor-theme-cli など）でだけ公開される（条件付きコンパイル）。
#[cfg(feature = "theme-authoring")]
pub use theme_artifact::{encode_theme, install_artifact, uninstall_theme};
pub use z_order::ZOrderEnforcer;

/// Configuration assembled from CLI arguments and passed to every
/// platform backend when it initialises the overlay window.
///
/// CLI 引数から構築し、オーバーレイウィンドウの
/// 初期化時に各プラットフォームのバックエンドに渡す設定。
#[derive(Debug, Clone)]
pub struct CursorConfig {
    /// Multi-cursor instance identifier. Defaults to `"default"`.
    ///
    /// 複数カーソルのうち、このインスタンスを示す識別子。既定は `"default"`。
    pub cursor_id: String,

    /// Installed theme selected at launch.
    ///
    /// 起動時に選ばれた、インストール済みのテーマ。
    pub theme_id: String,

    /// Accessibility motion preference.
    ///
    /// アクセシビリティ上の動きに関する設定。
    pub reduced_motion: ReducedMotion,

    /// Initial motion config (can be updated at runtime via MCP tool).
    ///
    /// 動きの初期設定。実行中に MCP ツールで更新できる。
    pub motion: MotionConfig,

    /// Whether the overlay is visible at startup.
    /// Pass `--no-overlay` to disable.
    ///
    /// 起動時にオーバーレイを表示するかどうか。
    /// `--no-overlay` を指定すると無効になる。
    pub enabled: bool,
}

impl Default for CursorConfig {
    fn default() -> Self {
        Self {
            cursor_id: "default".into(),
            theme_id: DEFAULT_THEME_ID.into(),
            reduced_motion: ReducedMotion::Auto,
            motion: MotionConfig::default(),
            enabled: true,
        }
    }
}

impl CursorConfig {
    /// Parse from `std::env::args()`.
    ///
    /// Recognised flags:
    /// ```text
    /// --cursor-theme <installed-theme-id>
    /// --cursor-reduced-motion <auto|on|off>
    /// --no-overlay                (start with overlay disabled)
    /// --glide-ms     <f64>        (glideDurationMs override)
    /// --dwell-ms     <f64>        (dwellAfterClickMs override)
    /// --idle-hide-ms <f64>        (idleHideMs override)
    /// ```
    ///
    /// `std::env::args()` から設定を読み取る。
    ///
    /// 受け付けるフラグ。
    pub fn from_args() -> Self {
        let args: Vec<String> = std::env::args().collect();
        Self::parse(&args[1..])
    }

    // 【補足】引数を先頭から順に見る素朴なパーサー。値を取るフラグは次の要素を読んで i を余分に
    // 1 進める。値が欠けている・数値として解釈できない場合は黙って無視し既定値のまま
    // （--cursor-reduced-motion だけは不正値を警告ログに出して auto にする）。
    // 未知のフラグも無視するので、本体の CLI 引数と混在していても安全に読める。
    pub fn parse(args: &[String]) -> Self {
        let mut cfg = CursorConfig::default();
        let mut i = 0usize;
        while i < args.len() {
            match args[i].as_str() {
                "--cursor-theme" => {
                    if let Some(theme_id) = args.get(i + 1) {
                        cfg.theme_id = theme_id.clone();
                        i += 1;
                    }
                }
                "--cursor-reduced-motion" => {
                    if let Some(value) = args.get(i + 1) {
                        cfg.reduced_motion = match value.as_str() {
                            "auto" => ReducedMotion::Auto,
                            "on" => ReducedMotion::On,
                            "off" => ReducedMotion::Off,
                            _ => {
                                tracing::warn!(
                                    "--cursor-reduced-motion {value}: expected auto|on|off; using auto"
                                );
                                ReducedMotion::Auto
                            }
                        };
                        i += 1;
                    }
                }
                "--no-overlay" => cfg.enabled = false,
                "--glide-ms" => {
                    if let Some(v) = args.get(i + 1).and_then(|s| s.parse().ok()) {
                        cfg.motion.glide_duration_ms = v;
                        i += 1;
                    }
                }
                "--dwell-ms" => {
                    if let Some(v) = args.get(i + 1).and_then(|s| s.parse().ok()) {
                        cfg.motion.dwell_after_click_ms = v;
                        i += 1;
                    }
                }
                "--idle-hide-ms" => {
                    if let Some(v) = args.get(i + 1).and_then(|s| s.parse().ok()) {
                        cfg.motion.idle_hide_ms = v;
                        i += 1;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        cfg
    }
}

// ── Shared cursor instance registry ──────────────────────────────────────────
// ── カーソルインスタンスの共有レジストリ ──

// 【補足】ここから下は、複数のカーソル（= 複数のエージェントセッション）を cursor_id ごとに
// 管理するための仕組み。Serialize/Deserialize（serde）を derive すると JSON 等へ変換できる。
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;

/// Per-instance cursor configuration.
///
/// インスタンスごとのカーソル設定。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CursorInstanceConfig {
    pub cursor_id: String,
    pub theme_id: String,
    pub reduced_motion: ReducedMotion,
    pub enabled: bool,
}

impl Default for CursorInstanceConfig {
    fn default() -> Self {
        Self {
            cursor_id: "default".into(),
            theme_id: DEFAULT_THEME_ID.into(),
            reduced_motion: ReducedMotion::Auto,
            enabled: true,
        }
    }
}

/// Runtime state for a cursor instance (config + last known position).
///
/// カーソルインスタンスの実行時状態（設定と最後に確認した位置）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CursorInstanceState {
    pub config: CursorInstanceConfig,
    pub x: Option<f64>,
    pub y: Option<f64>,
}

/// Global registry of cursor instances, keyed by `cursor_id`.
///
/// `cursor_id` をキーとするカーソルインスタンスのグローバルレジストリ。
// 【補足】Mutex<HashMap> で包んでいるため、複数スレッド（MCP リクエスト処理スレッド等）から
// 同時に呼んでも安全（Java の Collections.synchronizedMap に近い）。各プラットフォームでは
// Arc<CursorRegistry>（参照カウント付き共有ポインタ）として共有される
// （例: crates/platform-linux/src/tools/impl_.rs、platform-linux/src/browser_platform.rs）。
// lock().unwrap() は、他スレッドが lock 中に panic した（ロックが poisoned）場合は panic する。
pub struct CursorRegistry {
    inner: Mutex<HashMap<String, CursorInstanceState>>,
}

impl CursorRegistry {
    pub fn new() -> Self {
        let mut map = HashMap::new();
        map.insert(
            "default".into(),
            CursorInstanceState {
                config: CursorInstanceConfig::default(),
                x: None,
                y: None,
            },
        );
        Self {
            inner: Mutex::new(map),
        }
    }

    // 【補足】entry(...).or_insert_with(...) は「キーがなければ既定値で作って挿入し、その参照を返す」
    // HashMap の API（Java の computeIfAbsent に相当）。最後に clone() してロック外へコピーを返す。
    // 以下の update_position / set_enabled / update_config も同じく「無ければ作る」動作。
    pub fn get_or_create(&self, cursor_id: &str) -> CursorInstanceState {
        let mut inner = self.inner.lock().unwrap();
        inner
            .entry(cursor_id.to_owned())
            .or_insert_with(|| CursorInstanceState {
                config: CursorInstanceConfig {
                    cursor_id: cursor_id.to_owned(),
                    ..Default::default()
                },
                x: None,
                y: None,
            })
            .clone()
    }

    /// Read one cursor without materializing a new registry entry.
    ///
    /// レジストリに新しい項目を作らず、カーソルを一つ読み取る。
    pub fn get(&self, cursor_id: &str) -> Option<CursorInstanceState> {
        self.inner.lock().unwrap().get(cursor_id).cloned()
    }

    pub fn update_position(&self, cursor_id: &str, x: f64, y: f64) {
        let mut inner = self.inner.lock().unwrap();
        let state = inner
            .entry(cursor_id.to_owned())
            .or_insert_with(|| CursorInstanceState {
                config: CursorInstanceConfig {
                    cursor_id: cursor_id.to_owned(),
                    ..Default::default()
                },
                x: None,
                y: None,
            });
        state.x = Some(x);
        state.y = Some(y);
    }

    pub fn set_enabled(&self, cursor_id: &str, enabled: bool) {
        let mut inner = self.inner.lock().unwrap();
        let state = inner
            .entry(cursor_id.to_owned())
            .or_insert_with(|| CursorInstanceState {
                config: CursorInstanceConfig {
                    cursor_id: cursor_id.to_owned(),
                    ..Default::default()
                },
                x: None,
                y: None,
            });
        state.config.enabled = enabled;
    }

    pub fn update_config(&self, cursor_id: &str, f: impl FnOnce(&mut CursorInstanceConfig)) {
        let mut inner = self.inner.lock().unwrap();
        let state = inner
            .entry(cursor_id.to_owned())
            .or_insert_with(|| CursorInstanceState {
                config: CursorInstanceConfig {
                    cursor_id: cursor_id.to_owned(),
                    ..Default::default()
                },
                x: None,
                y: None,
            });
        f(&mut state.config);
    }

    pub fn all_states(&self) -> Vec<CursorInstanceState> {
        self.inner.lock().unwrap().values().cloned().collect()
    }

    /// Drop a session's cursor metadata entry (fired from the `session_end`
    /// hook). The `"default"` key backs the anonymous / one-shot path and is
    /// guarded against removal; an empty or absent key is a harmless no-op.
    ///
    /// `session_end` フックがセッションのカーソルメタデータを
    /// 削除する。匿名呼び出しや単発実行が使う `"default"` は
    /// 削除から保護する。キーが空または存在しなければ何も起きない。
    pub fn remove(&self, cursor_id: &str) {
        if cursor_id.is_empty() || cursor_id == "default" {
            return;
        }
        self.inner.lock().unwrap().remove(cursor_id);
    }
}

impl Default for CursorRegistry {
    fn default() -> Self {
        Self::new()
    }
}

/// Identifier for one owned cursor in the keyed render collection.
///
/// Resolved by the macOS tool layer (see `resolve_cursor_key`) with the
/// precedence: explicit `cursor_id` arg > injected `_session_id` > `"default"`.
/// The render side treats it as an opaque insertion-ordered map key; the
/// `"default"` key is special-cased (never removed) so the anonymous /
/// one-shot `cua-driver call` path is backward compatible.
///
/// キー付き描画コレクションが所有する一つのカーソルの識別子。
///
/// macOS のツール層（`resolve_cursor_key` を参照）が、
/// 明示した `cursor_id` 引数、注入された `_session_id`、`"default"` の
/// 順に選ぶ。描画側はこの値を内部構造を解釈しない挿入順マップの
/// キーとして扱う。`"default"` は削除せず、匿名または
/// 単発の `cua-driver call` が以前と同じように動くようにする。
pub type CursorKey = String;

/// A render command tagged with the cursor it targets. Wrapping the key
/// here (rather than inside [`OverlayCommand`]) keeps `OverlayCommand` and
/// the shared `apply_command_base` / `render_frame` API untouched, so the
/// Windows and Linux overlays — which never see a key — keep compiling
/// and behaving exactly as before.
///
/// 対象カーソルのキーを付けた描画コマンド。キーを [`OverlayCommand`]
/// 自体ではなくここで包むことで、`OverlayCommand` および
/// 共有 API の `apply_command_base` と `render_frame` を
/// 維持する。キーを受け取らない Windows／Linux の
/// オーバーレイは従来どおりコンパイルでき、挙動も変わらない。
#[derive(Debug, Clone)]
pub struct KeyedOverlayCommand {
    pub key: CursorKey,
    pub cmd: OverlayCommand,
}

/// Message carried over a platform overlay channel. Either a keyed render
/// command or an explicit session-lifecycle transition. A separate lifecycle
/// enum (rather than `OverlayCommand` variants) keeps render commands
/// render-only.
///
/// プラットフォームのオーバーレイ用チャネルに流すメッセージ。
/// キー付き描画コマンドと、セッションの明示的なライフサイクル遷移の
/// いずれかを送る。後者は `OverlayCommand` に追加せず別の
/// 列挙型にして、描画コマンドを描画だけに限定する。
#[derive(Debug, Clone)]
pub enum OverlayMsg {
    Cmd(KeyedOverlayCommand),
    Remove(CursorKey),
    /// Clear the render-side tombstone for an explicitly revived session.
    /// This deliberately does not recreate a cursor; the next command does so
    /// lazily after the successful `start_session` boundary.
    ///
    /// 明示的に再開したセッションについて、描画側の削除印を消す。
    /// ここではカーソルを作り直さない。`start_session` の
    /// 成功後、次のコマンドが必要に応じて作成する。
    Revive(CursorKey),
}

/// Commands sent from MCP tool handlers to the overlay's render thread.
///
/// MCP ツールのハンドラーからオーバーレイの描画スレッドに送るコマンド。
#[derive(Debug, Clone)]
pub enum OverlayCommand {
    /// Animate the cursor to a new screen position.
    ///
    /// アニメーションでカーソルを画面上の新しい位置に移動する。
    MoveTo {
        x: f64,
        y: f64,
        end_heading_radians: f64,
    },
    /// Snap the cursor immediately to a screen position, optionally updating heading.
    ///
    /// カーソルを指定の画面位置に即座に移し、必要に応じて向きも更新する。
    SnapTo {
        x: f64,
        y: f64,
        heading_radians: Option<f64>,
    },
    /// Start the click-press visual.
    ///
    /// クリックでボタンを押したときの表示を開始する。
    ClickPulse { x: f64, y: f64 },
    /// Toggle the held-button visual state.
    ///
    /// ボタンを押し続けていることを示す表示を切り替える。
    SetPressed(bool),
    /// Show or hide the overlay.
    ///
    /// オーバーレイの表示・非表示を切り替える。
    SetEnabled(bool),
    /// Update the motion/timing config live.
    ///
    /// 動きとタイミングの設定を実行中に更新する。
    SetMotion(MotionConfig),
    /// Pin the overlay above a specific window (by platform window id).
    ///
    /// プラットフォームのウィンドウ ID を使い、指定したウィンドウの上にオーバーレイを固定する。
    PinAbove(u64),
    /// Begin a best-effort semantic cursor cue.
    ///
    /// 操作の意味を伝えるカーソル表示をベストエフォートで開始する。
    BeginAction {
        action: CursorAction,
        delivery: Option<DeliveryModifier>,
        target: Option<TargetModifier>,
    },
    /// End a held or looping cue if it still owns the visual state.
    ///
    /// 保持または繰り返し中の表示が、まだ表示状態を所有していれば終了する。
    EndAction(CursorAction),
    /// Select an already-installed cursor theme for this cursor instance.
    ///
    /// このカーソルインスタンスに適用するテーマを、インストール済みのものから選ぶ。
    SetTheme {
        theme_id: String,
        reduced_motion: ReducedMotion,
    },
    /// Set the sanitized public label shown beneath this cursor.
    ///
    /// このカーソルの下に表示するサニタイズ済みの公開ラベルを設定する。
    SetSessionLabel(String),
    /// Show a focus-highlight rectangle around an AX-targeted element.
    /// `[x, y, width, height]` in screen coordinates (top-left origin).
    /// `None` clears the highlight.
    ///
    /// AX で指定した要素を囲むフォーカス強調枠を
    /// 表示する。`[x, y, width, height]` は左上を
    /// 原点とする画面座標。`None` を渡すと強調を消す。
    ShowFocusRect(Option<[f64; 4]>),
}

/// Build the shared overlay command for one native pointer position.
///
/// Native drag implementations report the actual event coordinate while the
/// cursor artwork is centred 16 points down-right so its tip lands on that
/// coordinate. Keeping this transform here prevents platform-specific drag
/// loops from drifting apart.
///
/// ネイティブポインターの 1 地点に対する共通のオーバーレイコマンドを作る。
///
/// ネイティブのドラッグ実装が報告するのは実際のイベント座標である。
/// カーソル画像の中心は右下に 16 ポイントずらし、その先端が
/// イベント座標に合うようにする。この変換をここに集約し、
/// プラットフォームごとのドラッグループでずれないようにする。
// 【補足】例: ポインター座標 (120, 80) → 45 度方向へ 16 ずらした約 (131.3, 91.3) に
// カーソル画像の中心を置く（向きは常に 45 度 = 左上を指す通常の矢印の向き）。
// 呼び出し元: crates/platform-macos/src/tools/drag.rs のドラッグ中ループ。
pub fn track_pointer_command(x: f64, y: f64) -> OverlayCommand {
    const CLICK_OFFSET: f64 = 16.0;
    let heading = std::f64::consts::FRAC_PI_4;
    OverlayCommand::SnapTo {
        x: x + heading.cos() * CLICK_OFFSET,
        y: y + heading.sin() * CLICK_OFFSET,
        heading_radians: Some(heading),
    }
}

// 【補足】テスト: track_pointer_command() が SnapTo を返し、座標が「45 度方向に 16 ずらす」
// 計算どおりであること（= カーソルの先端が実ポインターに一致すること）を検証する。
#[cfg(test)]
mod pointer_tracking_tests {
    use super::*;

    #[test]
    fn tracked_artwork_keeps_its_tip_on_the_native_pointer() {
        let OverlayCommand::SnapTo {
            x,
            y,
            heading_radians: Some(heading),
        } = track_pointer_command(120.0, 80.0)
        else {
            panic!("pointer tracking must produce an anchored snap");
        };
        assert!((x - (120.0 + heading.cos() * 16.0)).abs() < f64::EPSILON);
        assert!((y - (80.0 + heading.sin() * 16.0)).abs() < f64::EPSILON);
    }
}
