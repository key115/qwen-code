//! Shared delivery-mode logic for cua-driver Linux input tools.
//!
//! X11 background delivery uses semantic actions, XSendEvent or MPX. Foreground
//! delivery activates the target and restores the prior active window.
//!
//! cua-driver の Linux 入力ツールが共有する配送モードの処理。
//!
//! X11 のバックグラウンド配送には意味上のアクション、XSendEvent、または MPX を使う。
//! フォアグラウンド配送では対象をアクティブにし、完了後に元のアクティブウィンドウを復元する。
//!
//! 【補足】このファイルの役割:
//! - AI エージェントがクリック・キー入力などの入力ツールを呼ぶとき、引数 `delivery_mode` で
//!   「バックグラウンド（ユーザーの作業を邪魔しない）」か「フォアグラウンド（対象を一時的に前面化）」
//!   かを選ぶ。その解析（`DeliveryMode`）と JSON スキーマ断片をここで一元管理する。
//! - バックグラウンド配送が技術的に不可能な場合に返す構造化エラー（`background_unavailable_error`）
//!   もここで作る。エージェントはこのエラーの `code` / `escalation` を見て foreground で再試行できる。
//! - 主な呼び出し元: `platform-linux/src/tools/impl_.rs`（各入力ツールの実装）。
//! - macOS・Windows 版にも同名の型があり、エージェントから見た契約を OS 間で揃えている。

// 【補足】serde_json::Value は JSON 値を表す列挙型（Java の Jackson の JsonNode に近い）。

use serde_json::Value;

/// Input delivery modality — the agent-selected rung of the best-effort-
/// background ladder, passed per call (never a stored/config setting). Mirrors
/// macOS `tools::DeliveryMode` and Windows `input::delivery::DeliveryMode`.
///
/// 入力の配送方式。エージェントがバックグラウンドで試行可能な方式から1つを選び、
/// 呼び出しごとに渡す。永続設定ではない。macOS の `tools::DeliveryMode`
/// および Windows の `input::delivery::DeliveryMode` に対応する。
#[derive(Copy, Clone, Debug, PartialEq, Eq, Default)]
pub enum DeliveryMode {
    /// Inject without activating the target (X11 XTEST/MPX).
    ///
    /// 対象をアクティブにせずに入力を送る（X11 XTEST／MPX）。
    #[default]
    Background,
    /// Activate the target, inject, restore prior active window.
    ///
    /// 対象をアクティブにして入力を送り、元のアクティブウィンドウを復元する。
    Foreground,
}

impl DeliveryMode {
    /// Parse the per-call `delivery_mode` argument. Anything other than an
    /// explicit case-insensitive `"foreground"` resolves to `Background` — the
    /// correct default, so an omitted/garbage value never silently fronts.
    /// Matches macOS / Windows `DeliveryMode::parse`.
    ///
    /// 呼び出し単位の `delivery_mode` 引数を解析する。大文字・小文字を区別せず明示的に
    /// `"foreground"` が指定された場合を除き、既定値の `Background` にする。省略や不正な値が
    /// 原因で勝手に前面化しないようにするためで、macOS・Windows の `DeliveryMode::parse` と同じ。
    pub fn parse(arg: Option<&str>) -> Self {
        match arg {
            Some(s) if s.eq_ignore_ascii_case("foreground") => Self::Foreground,
            _ => Self::Background,
        }
    }

    /// Parse from a tool's JSON args, reading the `delivery_mode` field.
    ///
    /// ツール引数の JSON から `delivery_mode` フィールドを読み取る。
    pub fn from_args(args: &Value) -> Self {
        Self::parse(args.get("delivery_mode").and_then(|v| v.as_str()))
    }

    // 【補足】`matches!` はパターンに一致するかを bool で返すマクロ（Java の instanceof 的な判定に近い）。
    pub fn is_foreground(self) -> bool {
        matches!(self, Self::Foreground)
    }
}

/// JSON-schema fragment for the `delivery_mode` field. Include this in every
/// input tool's `input_schema.properties.delivery_mode`. Two modes, matching
/// the macOS / Windows surface.
///
/// `delivery_mode` フィールドの JSON スキーマ断片。各入力ツールの
/// `input_schema.properties.delivery_mode` に含める。macOS と Windows と同じ2モードを持つ。
// 【補足】共通クレート（cua_driver_core）が enum ["background","foreground"] を持つ断片を作り、
// ここでは Linux 固有の説明文と既定値 "background" を上書きしているだけ。
pub fn delivery_mode_schema() -> Value {
    let mut v = cua_driver_core::tool_schema::delivery_mode_schema_with(
        "Input delivery mode. 'background' (default) does not activate the target. 'foreground' activates the exact X11 window for input and then restores the previous foreground.",
    );
    v["default"] = serde_json::json!("background");
    v
}

/// Reason background input is unavailable on the exact X11 target.
///
/// 指定した X11 の対象にバックグラウンド入力を届けられない理由。
#[derive(Copy, Clone, Debug)]
pub enum BackgroundUnavailable {
    /// X11/Chromium does not accept synthetic pointer or keyboard input
    /// addressed to an occluded, unfocused renderer without briefly moving
    /// focus, which background delivery forbids.
    ///
    /// X11 上の Chromium は、他のウィンドウに隠れ、フォーカスされてい
    /// ないレンダラー宛ての合成ポインター・キーボード入力を受け取るには、
    /// 一時的なフォーカス移動が必要。バックグラウンド配送ではその移動を許可しない。
    ChromiumInput,
    /// The remaining backend can only inject into the globally focused widget.
    ///
    /// 残るバックエンドは、グローバルにフォーカスされているウィジェットにしか入力を送れない。
    FocusedInputOnly,
    /// WebKitGTK rejects synthetic XSendEvent input and no real target-addressed
    /// pointer backend is available in this session.
    ///
    /// WebKitGTK は XSendEvent の合成入力を受け付けず、このセッションに
    /// は実際のポインター入力を対象に直接送れるバックエンドがない。
    WebKitSyntheticInput,
    /// Openbox promotes an MPX master's core FocusIn to global activation.
    ///
    /// Openbox は MPX マスターのコア FocusIn を
    /// 受け取ると、グローバルにも対象をアクティブにする。
    WindowManagerFocus,
}

// 【補足】`code()` は機械判定用のコード（現状は全理由で同じ "background_unavailable"。
// 呼び出し側の分岐を OS 間で揃えるため）、`detail()` は人間／LLM 向けの詳細理由文。
impl BackgroundUnavailable {
    fn code(self) -> &'static str {
        match self {
            Self::ChromiumInput => "background_unavailable",
            Self::FocusedInputOnly => "background_unavailable",
            Self::WebKitSyntheticInput => "background_unavailable",
            Self::WindowManagerFocus => "background_unavailable",
        }
    }
    fn detail(self) -> &'static str {
        match self {
            Self::ChromiumInput => {
                "Chromium/Electron does not accept pointer or keyboard input \
                 addressed to an occluded, unfocused renderer through X11 \
                 background injection"
            }
            Self::FocusedInputOnly => {
                "the requested target has no focus-free input backend; the remaining XTest/X11 route can only deliver to the globally focused widget"
            }
            Self::WebKitSyntheticInput => {
                "WebKitGTK rejects synthetic XSendEvent input and this session has no real target-addressed pointer backend"
            }
            Self::WindowManagerFocus => {
                "Openbox treats virtual keyboard focus as global window activation"
            }
        }
    }
}

// 【補足】Display と Error を実装すると、この列挙型を Rust の標準エラー（`Box<dyn Error>` や `?` 演算子）
// として扱える。Java で言えば Exception を継承して getMessage() を実装するのに近い。
impl std::fmt::Display for BackgroundUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.detail())
    }
}

impl std::error::Error for BackgroundUnavailable {}

/// Build the structured `background_unavailable` error returned when a
/// background injection has no usable backend. Mirrors the
/// Windows silent-drop error so callers branch on `code` identically.
///
/// バックグラウンド入力に使えるバックエンドがない場合の構造化
/// `background_unavailable` エラーを組み立てる。Windows で入力が黙って破棄される
/// 場合のエラーと同じ形式なので、呼び出し元は `code` を見て同じように分岐できる。
pub fn background_unavailable_error(
    reason: BackgroundUnavailable,
) -> cua_driver_core::protocol::ToolResult {
    // 【補足】返す ToolResult は 2 層構造:
    // 1. テキスト本文: LLM がそのまま読む説明文（foreground での再試行を促す）。
    // 2. structured_content: プログラム／エージェントが機械的に判定する JSON
    //    （`code`, `sent: false` = 入力は送られていない, `escalation.recommended` = 次に試すモード）。
    let detail = reason.detail();
    cua_driver_core::protocol::ToolResult::error(format!(
        "Background delivery is not available: {detail}. Retry this action with \
         delivery_mode:\"foreground\"; Cua Driver will activate the target for \
         the action and restore the previous foreground afterward."
    ))
    .with_structured(serde_json::json!({
        "code": reason.code(),
        "sent": false,
        "detail": detail,
        "suggestion": "Retry this action with delivery_mode:\"foreground\".",
        "escalation": {
            "recommended": "foreground",
            "reason": "background input is unavailable on this surface; retry this \
                       action with delivery_mode:\"foreground\".",
        },
    }))
}

// 【補足】以下は単体テスト。`#[cfg(test)]` により `cargo test` 時のみコンパイルされる
// （Java の src/test 配下に相当するが、Rust では同じファイル内に置くのが慣例）。
#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】正しい値（background / foreground、大文字混じり含む）が期待どおりに解析されることを検証。
    #[test]
    fn delivery_mode_parses_known_values() {
        let j = |s: &str| serde_json::json!({"delivery_mode": s});
        assert_eq!(
            DeliveryMode::from_args(&j("background")),
            DeliveryMode::Background
        );
        assert_eq!(
            DeliveryMode::from_args(&j("foreground")),
            DeliveryMode::Foreground
        );
        // Case-insensitive, matching macOS / Windows.
        // 大文字・小文字を区別しない。macOS と Windows に合わせる。
        assert_eq!(
            DeliveryMode::from_args(&j("Foreground")),
            DeliveryMode::Foreground
        );
    }

    #[test]
    fn delivery_mode_defaults_to_background() {
        // Missing field, garbage value, null, and the removed legacy "auto" all
        // resolve to Background — the no-foreground-by-default contract.
        // フィールドがない場合、不正な値、null、削除済みの旧値「auto」は
        // いずれも Background に解決する。明示指定がなければ対象を前面に出さない契約。
        assert_eq!(
            DeliveryMode::from_args(&serde_json::json!({})),
            DeliveryMode::Background
        );
        assert_eq!(
            DeliveryMode::from_args(&serde_json::json!({"delivery_mode": "garbage"})),
            DeliveryMode::Background
        );
        assert_eq!(
            DeliveryMode::from_args(&serde_json::json!({"delivery_mode": "auto"})),
            DeliveryMode::Background
        );
        assert_eq!(
            DeliveryMode::from_args(&serde_json::json!({"delivery_mode": null})),
            DeliveryMode::Background
        );
    }

    // 【補足】スキーマが 2 モードのみを列挙し、既定値が background で、廃止済みの旧用語
    // "bring_to_front" を説明文に含まないことを検証（LLM に古い使い方を教えないため）。
    #[test]
    fn delivery_mode_schema_advertises_two_modes() {
        let s = delivery_mode_schema();
        let en: Vec<&str> = s["enum"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert_eq!(en, vec!["background", "foreground"]);
        assert_eq!(s["default"], "background");
        let description = s["description"]
            .as_str()
            .expect("delivery_mode description");
        assert!(!description.contains("bring_to_front"));
    }

    // 【補足】エラー結果が is_error=true、code="background_unavailable" を持ち、本文・suggestion・
    // escalation のいずれも foreground での再試行を案内し、旧用語を含まないことを検証。
    #[test]
    fn background_unavailable_error_carries_code() {
        let r = background_unavailable_error(BackgroundUnavailable::FocusedInputOnly);
        assert_eq!(r.is_error, Some(true));
        assert_eq!(
            r.structured_content.as_ref().unwrap()["code"],
            serde_json::json!("background_unavailable")
        );
        let text = match &r.content[0] {
            cua_driver_core::protocol::Content::Text { text, .. } => text,
            _ => panic!("expected text content"),
        };
        let structured = r.structured_content.as_ref().unwrap();
        assert!(text.contains("Retry this action with delivery_mode:\"foreground\""));
        assert!(!text.contains("bring_to_front"));
        assert_eq!(
            structured["suggestion"].as_str(),
            Some("Retry this action with delivery_mode:\"foreground\".")
        );
        assert_eq!(
            structured["escalation"]["recommended"].as_str(),
            Some("foreground")
        );
        assert!(!structured["escalation"]["reason"]
            .as_str()
            .unwrap_or_default()
            .contains("bring_to_front"));
    }
}
