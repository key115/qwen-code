//! `capture_mode` — **deprecated and ignored.**
//!
//! `get_window_state` is now perception-mode-agnostic: it always returns BOTH
//! the element tree AND a screenshot, so a vision-capable agent grounds on both
//! and cross-checks one against the other (the element tree lies often enough —
//! Electron echo-confirms, Catalyst null values, virtualized off-viewport
//! `h:1` frames — that a grounding screenshot should always be present).
//!
//! The modality choice is no longer made at *capture* time. It is expressed at
//! *action* time by how you address the target: an **element ax action**
//! (`element_index` / `element_token` → the accessibility rung) or an **element
//! px action** (`x` / `y` → the pixel rung).
//!
//! `capture_mode` is still *accepted* on `get_window_state` so older MCP/CLI
//! callers don't hard-break under `additionalProperties:false`, but it has no
//! effect — both tree and screenshot come back regardless of its value.
//!
//! `capture_mode` は**非推奨。指定しても効果はない。**
//!
//! 現在の `get_window_state` は認識方式にかかわらず、要素ツリーと
//! スクリーンショットを必ず両方返す。画像を扱えるエージェントは両方から対象を
//! 特定し、結果を照合できる。Electron が入力をそのまま確認済みとして返す、
//! Catalyst が null を返す、仮想化された表示範囲外のフレームが `h:1` に
//! なるなど、ツリーだけでは誤ることがあるため、照合用の画像を常に返す。
//!
//! 入力方式を選ぶのは*キャプチャ時*ではなく、対象を
//! 指定する*操作時*である。**アクセシビリティ経由の
//! 要素操作**は `element_index` または `element_token` で
//! 指定し、**ピクセル経由の要素操作**は `x` と `y` で指定する。
//!
//! 古い MCP／CLI クライアントが `additionalProperties:false` によって
//! 拒否されるのを防ぐため、`get_window_state` は今も `capture_mode` を
//! *受け付ける*。値にかかわらず、ツリーとスクリーンショットを両方返す。

// 【補足】このファイルの役割:
// get_window_state ツール（対象ウィンドウの要素ツリー＋スクリーンショットを返す）の
// 入力スキーマのうち、廃止済みパラメーター `capture_mode` の定義だけを一か所にまとめている。
// 呼び出し元: tool_schema.rs、platform-macos/src/tools/get_window_state.rs、
// platform-linux / platform-windows の tools/impl_.rs・tools/stubs.rs。
// 入力スキーマが `additionalProperties:false`（未知のキーを拒否）なので、定義を消すと
// 古いクライアントが `capture_mode` を送った時点でエラーになる。そのため値は無視しつつ残している。
// 用語: 「ax」はアクセシビリティ API（OS が提供する UI 要素ツリー）経由、
// 「px」「vision」は画面のピクセル座標・画像経由の操作を指す。

/// The `capture_mode` JSON-schema fragment, shared by every platform's
/// `get_window_state` so the (deprecated) param advertises an identical shape
/// across macOS / Linux / Windows. Retained for back-compat only — see the
/// module docs. The enum keeps `ax` / `vision` so a client that still sends one
/// validates, but the value is ignored.
///
/// `capture_mode` の JSON Schema 断片。全プラットフォームの
/// `get_window_state` が共有し、macOS、Linux、Windows でこの
/// 非推奨パラメーターを同じ形で公開する。後方互換のためだけに残して
/// いる。詳細はモジュールの説明を参照。今も `ax` または `vision` を
/// 送るクライアントが検証を通るよう列挙値を維持し、指定された値は無視する。
///
/// 【補足】戻り値は serde_json::Value（任意の JSON を表す型。Java の JsonNode に近い）。
/// `json!` マクロで JSON リテラルをそのまま書ける。description 文字列は MCP クライアント経由で
/// LLM にも見えるため、「指定しても無意味」と明記して使われないよう誘導している。
pub fn capture_mode_schema() -> serde_json::Value {
    serde_json::json!({
        "type": "string",
        "enum": ["ax", "vision"],
        "description": "DEPRECATED and ignored. get_window_state always returns \
            BOTH the element tree and a screenshot — ground on both. The modality \
            is chosen at action time by how you address the target: an element ax \
            action (element_index/element_token) or an element px action (x,y). \
            Any value (including the old \"som\"/\"screenshot\" aliases) is \
            accepted but has no effect."
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】後方互換のための列挙値が残っていること、説明文が非推奨と「両方返す」ことを
    // 明示していることを検証する。誤って列挙値を消したり説明を変えたりする退行を防ぐ。
    #[test]
    fn schema_is_marked_deprecated_and_keeps_enum_for_back_compat() {
        let schema = capture_mode_schema();
        // Enum retained so an old client sending ax/vision still validates.
        // 古いクライアントが ax または vision を送っても検証を通るよう、列挙値を維持する。
        let modes = schema["enum"].as_array().unwrap();
        assert!(modes.iter().any(|m| m == "ax"));
        assert!(modes.iter().any(|m| m == "vision"));
        // Description must signal it's a no-op so nobody relies on it.
        // この指定に依存する利用者が出ないよう、効果がないことを説明に明記する。
        let desc = schema["description"].as_str().unwrap();
        assert!(desc.contains("DEPRECATED"), "must flag deprecation: {desc}");
        assert!(desc.contains("both"), "must say both are returned: {desc}");
    }
}
