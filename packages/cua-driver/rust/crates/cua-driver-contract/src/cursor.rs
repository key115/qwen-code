// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Transport-neutral semantic contract for the agent cursor.
//!
//! Tool implementations emit these semantics as best-effort visual telemetry.
//! They never affect authorization, dispatch, input delivery, or tool results.
//!
//! 通信方式に依存しないエージェントカーソルの意味付け。
//!
//! ツールがこれらの情報を送るのは、動作を視覚的に伝えるためであり、送信は
//! ベストエフォートとする。認可、ディスパッチ、入力の送達、ツールの結果には影響しない。

// 【補足】このファイルの役割: エージェントカーソル（AI が今どんな操作をしているかを画面上で見せる仮想カーソル）の
// 「演出の語彙」を定義する。ツール呼び出し（名前 + 引数）を、クリック・ドラッグ・入力などの少数の動作種別に分類し、
// カーソルのアニメーション（1 回再生／ループ／押しっぱなし）や対象（AX 要素・ピクセル座標・ブラウザ等）を決める。
// - classify_cursor_semantics(): crates/cua-driver-core/src/cursor_events.rs から呼ばれ、カーソル表示用イベントを作る。
// - CursorSemantics は lib.rs の ToolContract.cursor_semantics としてマニフェストにも載る。
// あくまで見た目のための情報で、ツールの実行可否や結果には一切影響しない（上の //! 参照）。
use serde::{Deserialize, Serialize};
use serde_json::Value;

// 【補足】CursorAction: カーソル演出の動作種別（12 種類）。JSON では snake_case の文字列（"click" など）になる。
// #[default] 付きの Idle が Default::default() の値（Java の enum には既定値の概念がないので補足）。
#[derive(
    Debug,
    Clone,
    Copy,
    Default,
    Serialize,
    Deserialize,
    schemars::JsonSchema,
    PartialEq,
    Eq,
    Hash,
    PartialOrd,
    Ord,
    uniffi::Enum,
)]
#[serde(rename_all = "snake_case")]
pub enum CursorAction {
    #[default]
    Idle,
    Observe,
    Click,
    Drag,
    Scroll,
    Text,
    Key,
    Navigate,
    App,
    Transfer,
    Record,
    System,
}

impl CursorAction {
    // 【補足】全種別の一覧。テスト canonical_vocabulary_is_complete_and_unique で漏れ・重複がないことを確認している。
    // Rust の enum には Java の values() に相当する標準機能がないため、手で列挙している。
    pub const ALL: [Self; 12] = [
        Self::Idle,
        Self::Observe,
        Self::Click,
        Self::Drag,
        Self::Scroll,
        Self::Text,
        Self::Key,
        Self::Navigate,
        Self::App,
        Self::Transfer,
        Self::Record,
        Self::System,
    ];

    // 【補足】ワイヤー形式（JSON）と同じ文字列表現を返す。`const fn` はコンパイル時にも評価できる関数。
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Observe => "observe",
            Self::Click => "click",
            Self::Drag => "drag",
            Self::Scroll => "scroll",
            Self::Text => "text",
            Self::Key => "key",
            Self::Navigate => "navigate",
            Self::App => "app",
            Self::Transfer => "transfer",
            Self::Record => "record",
            Self::System => "system",
        }
    }

    // 【補足】動作種別ごとのアニメーション再生方式:
    //   Idle → Resting（静止）/ 観測・スクロール・転送・録画 → Loop（繰り返し）/
    //   ドラッグ・文字入力 → Held（操作中は保持）/ クリック・キー・移動・アプリ・システム → OneShot（1 回だけ再生）
    pub const fn playback(self) -> CursorPlayback {
        match self {
            Self::Idle => CursorPlayback::Resting,
            Self::Observe | Self::Scroll | Self::Transfer | Self::Record => CursorPlayback::Loop,
            Self::Drag | Self::Text => CursorPlayback::Held,
            Self::Click | Self::Key | Self::Navigate | Self::App | Self::System => {
                CursorPlayback::OneShot
            }
        }
    }

    // 【補足】アニメーション 1 回分の長さ（秒）。Idle は 4 秒、Click は 0.67 秒、その他は 1.6 秒。
    pub const fn duration_secs(self) -> f64 {
        match self {
            Self::Idle => 4.0,
            Self::Click => 0.67,
            Self::Observe
            | Self::Drag
            | Self::Scroll
            | Self::Text
            | Self::Key
            | Self::Navigate
            | Self::App
            | Self::Transfer
            | Self::Record
            | Self::System => 1.6,
        }
    }
}

// 【補足】CursorPlayback: アニメーションの再生方式（上の playback() の戻り値）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum CursorPlayback {
    Resting,
    OneShot,
    Held,
    Loop,
}

// 【補足】CursorDelivery: 入力の届け方。Background はウィンドウを前面に出さずに裏で操作、
// Foreground は実際にウィンドウを前面にしてマウス・キー入力を送る。カーソルの見せ方を変えるのに使う。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum CursorDelivery {
    Background,
    Foreground,
}

impl CursorDelivery {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Background => "background",
            Self::Foreground => "foreground",
        }
    }
}

// 【補足】CursorTarget: 操作対象の種類。Ax = アクセシビリティ（AX）要素、Pixel = 画面座標、
// Browser = ブラウザ操作、Desktop = デスクトップ／ウィンドウ全体。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum CursorTarget {
    Ax,
    Pixel,
    Browser,
    Desktop,
}

// 【補足】CursorReducedMotion: OS の「視差効果を減らす（reduce motion）」設定への追従方法。
// Auto = OS 設定に従う（既定）、On = 常に動きを減らす、Off = 減らさない。
#[derive(
    Debug,
    Clone,
    Copy,
    Default,
    Serialize,
    Deserialize,
    schemars::JsonSchema,
    PartialEq,
    Eq,
    uniffi::Enum,
)]
#[serde(rename_all = "snake_case")]
pub enum CursorReducedMotion {
    #[default]
    Auto,
    On,
    Off,
}

// 【補足】CursorThemeSelection: 選択されたカーソルテーマ（theme_id）と reduced_motion の組。
// #[serde(default)] により JSON で reduced_motion を省略すると Auto になる。uniffi::Record は他言語に構造体として公開する指定。
#[derive(
    Debug, Clone, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq, uniffi::Record,
)]
pub struct CursorThemeSelection {
    pub theme_id: String,
    #[serde(default)]
    pub reduced_motion: CursorReducedMotion,
}

impl CursorTarget {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ax => "ax",
            Self::Pixel => "pixel",
            Self::Browser => "browser",
            Self::Desktop => "desktop",
        }
    }
}

// 【補足】CursorSemantics: 1 回のツール呼び出しに対するカーソル演出情報。
// delivery / target は判別できない場合 None で、その場合 JSON にキー自体を出さない（skip_serializing_if）。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, schemars::JsonSchema, PartialEq, Eq, Hash)]
pub struct CursorSemantics {
    pub action: CursorAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<CursorDelivery>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<CursorTarget>,
}

impl CursorSemantics {
    pub const fn new(action: CursorAction) -> Self {
        Self {
            action,
            delivery: None,
            target: None,
        }
    }
}

/// Resolve a public tool call into the small visual vocabulary.
///
/// The mapping deliberately uses the resolved route in `args` where the
/// runtime exposes it. Unknown and cursor-management tools return `None`
/// rather than inventing a misleading cue.
///
/// 公開ツールの呼び出しを、カーソルで表現可能な限られた種類の合図に変換する。
///
/// ランタイムが解決後の経路を `args` に示す場合は、
/// それを使って変換する。未知のツールとカーソル管理用の
/// ツールには、誤解を招く合図を作らず `None` を返す。
pub fn classify_cursor_semantics(name: &str, args: &Value) -> Option<CursorSemantics> {
    // 【補足】分類の手順:
    //   1. ツール名から動作種別（action）を決める。カーソル設定系ツールと未知のツールは None を返して終了
    //      （カーソル設定を変える操作でカーソル自身がアニメーションしないように）
    //   2. 対象（target）を決める: browser_* → Browser、ウィンドウ枠変更・メニュー → Desktop、
    //      引数に element_index / element_token（AX 要素の指定）があれば Ax、x/y 座標があれば Pixel、それ以外は Desktop
    //   3. 届け方（delivery）を決める: delivery_mode または delivery の文字列、無ければ真偽値の background から判断。
    //      どれも無い／未知の値なら None
    // `match` は Java の switch 式に相当し、`|` で複数の文字列をまとめて 1 つの分岐にしている。
    let action = match name {
        "get_desktop_state"
        | "get_window_state"
        | "get_accessibility_tree"
        | "get_ax_tree"
        | "get_screen_size"
        | "get_cursor_position"
        | "screenshot"
        | "zoom"
        | "browser_get_state"
        | "browser_snapshot"
        | "browser_screenshot"
        | "browser_tabs"
        | "browser_get_tabs" => CursorAction::Observe,

        "click"
        | "double_click"
        | "right_click"
        | "browser_click"
        | "browser_double_click"
        | "browser_right_click" => CursorAction::Click,

        "drag" | "browser_drag" => CursorAction::Drag,
        "scroll" | "browser_scroll" => CursorAction::Scroll,
        "type_text" | "set_value" | "paste" | "select_text" | "browser_type" | "browser_fill" => {
            CursorAction::Text
        }
        "press_key" | "hotkey" | "browser_press_key" | "browser_hotkey" => CursorAction::Key,

        "move_cursor" | "browser_navigate" | "browser_go_back" | "browser_go_forward"
        | "browser_reload" | "browser_new_tab" | "browser_close_tab" | "browser_select_tab" => {
            CursorAction::Navigate
        }

        "launch_app" | "activate_app" | "bring_to_front" | "set_window_frame" | "invoke_menu"
        | "list_apps" | "list_windows" | "kill_app" => CursorAction::App,

        "upload_file" | "download_file" | "copy_file" | "move_file" => CursorAction::Transfer,

        "start_recording" | "stop_recording" | "get_recording_state" | "replay_trajectory" => {
            CursorAction::Record
        }

        "start_session" | "escalate_session" | "get_session_state" | "end_session"
        | "check_permissions" | "get_config" | "set_config" | "health_report"
        | "browser_prepare" | "browser_close" | "browser_release" | "browser_activate"
        | "install_ffmpeg" | "check_update" | "update" => CursorAction::System,

        "set_agent_cursor_enabled"
        | "set_agent_cursor_motion"
        | "set_agent_cursor_theme"
        | "get_agent_cursor_state" => return None,
        _ => return None,
    };

    let target = if name.starts_with("browser_") {
        Some(CursorTarget::Browser)
    } else if matches!(name, "set_window_frame" | "invoke_menu") {
        Some(CursorTarget::Desktop)
    } else if args
        .get("element_index")
        .or_else(|| args.get("element_token"))
        .is_some_and(|value| !value.is_null())
    {
        Some(CursorTarget::Ax)
    } else if args.get("x").is_some() || args.get("y").is_some() {
        Some(CursorTarget::Pixel)
    } else {
        Some(CursorTarget::Desktop)
    };

    let delivery = args
        .get("delivery_mode")
        .or_else(|| args.get("delivery"))
        .and_then(Value::as_str)
        .and_then(|value| match value {
            "background" | "background_ax" | "background_pixel" => Some(CursorDelivery::Background),
            "foreground" => Some(CursorDelivery::Foreground),
            _ => None,
        })
        .or_else(|| {
            args.get("background")
                .and_then(Value::as_bool)
                .map(|background| {
                    if background {
                        CursorDelivery::Background
                    } else {
                        CursorDelivery::Foreground
                    }
                })
        });

    Some(CursorSemantics {
        action,
        delivery,
        target,
    })
}

// 【補足】テスト: 動作種別の語彙と、ツール呼び出しの分類結果を検証する。
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 【補足】12 種類すべての文字列表現が重複なく揃っていること（ALL への追加漏れや文字列の重複を検出）。
    #[test]
    fn canonical_vocabulary_is_complete_and_unique() {
        let mut names = std::collections::BTreeSet::new();
        for action in CursorAction::ALL {
            assert!(names.insert(action.as_str()));
        }
        assert_eq!(names.len(), 12);
    }

    // 【補足】引数から対象と届け方が正しく判定されること。
    // 例: AX 要素 + background → Ax/Background、browser_click は座標があっても Browser、
    // set_window_frame は x/y を含んでも Desktop（名前による判定が座標判定より優先される）。
    #[test]
    fn classifier_uses_resolved_target_and_delivery() {
        assert_eq!(
            classify_cursor_semantics(
                "click",
                &json!({"element_index":"ax:1","delivery_mode":"background"})
            ),
            Some(CursorSemantics {
                action: CursorAction::Click,
                delivery: Some(CursorDelivery::Background),
                target: Some(CursorTarget::Ax),
            })
        );
        assert_eq!(
            classify_cursor_semantics("browser_click", &json!({"x":12,"y":14})),
            Some(CursorSemantics {
                action: CursorAction::Click,
                delivery: None,
                target: Some(CursorTarget::Browser),
            })
        );
        assert_eq!(
            classify_cursor_semantics(
                "type_text",
                &json!({"element_token":"opaque", "delivery_mode":"foreground"})
            ),
            Some(CursorSemantics {
                action: CursorAction::Text,
                delivery: Some(CursorDelivery::Foreground),
                target: Some(CursorTarget::Ax),
            })
        );
        assert_eq!(
            classify_cursor_semantics(
                "set_window_frame",
                &json!({"pid": 7, "window_id": 9, "x": 0, "y": 0})
            ),
            Some(CursorSemantics {
                action: CursorAction::App,
                delivery: None,
                target: Some(CursorTarget::Desktop),
            })
        );
    }

    // 【補足】カーソル設定系ツールは演出対象外（None）であること。
    #[test]
    fn cursor_configuration_does_not_animate_itself() {
        assert_eq!(
            classify_cursor_semantics("set_agent_cursor_theme", &json!({})),
            None
        );
    }
}
