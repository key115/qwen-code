//! `get_desktop_state` — full-display vision screenshot (macOS).
//!
//! Vision-only desktop capture: grabs the ENTIRE main display at native
//! pixel size (no downscale) so screen-absolute pixel picks land exactly,
//! then reports the true screen size + backing scale. No AX walk, no
//! pid/window_id. This is the capture surface for actions with a primary-display
//! desktop target and screen-absolute coordinates.
//!
//! Mirrors `get_window_state.rs`'s vision ToolResult shape: an `image_png`
//! content part (or a written-out file path), a text summary line, and a
//! `structuredContent` object.
//!
//! `get_desktop_state` は macOS のディスプレイ全体を画像として取得する。
//!
//! メインディスプレイの全域を縮小せず、ネイティブのピクセル寸法でキャプチャする。
//! これで画面上の絶対ピクセル座標が正確に対応する。実際の画面サイズと
//! バッキングスケールも返す。AX ツリーは走査せず、pid と window_id も使わない。
//! プライマリディスプレイ全体を対象に絶対座標で行う操作に使う画像を提供する。
//!
//! `get_window_state.rs` の画像取得時と同じ ToolResult の形式を使う。
//! `image_png` のコンテンツパート（または書き出したファイルの
//! パス）、1行の要約、`structuredContent` オブジェクトを返す。

// 【補足】このファイルの役割: MCP ツール `get_desktop_state` の macOS 実装。
// 特定ウィンドウではなく画面全体を撮影し、エージェント（画像を見る LLM）が
// 「画面上の座標 (x, y) をクリック」するときの座標の基準を提供する。
// 縮小しない理由: 縮小すると画像上のピクセル位置と画面座標の対応がずれ、クリック位置が外れるため。
// 実際の撮影は crate::capture（screencapture コマンド実行）、画面サイズは get_screen_size.rs の
// main_screen_size() を使う。登録は tools/mod.rs。

use async_trait::async_trait;
use cua_driver_contract::GetDesktopStateInput;
use cua_driver_core::{
    protocol::{Content, ToolResult},
    tool::{Tool, ToolDef},
    tool_args::parse_typed_input,
};
use serde_json::Value;

use super::get_screen_size::main_screen_size;

pub struct GetDesktopStateTool;

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "get_desktop_state".into(),
        description: "Capture the full display in true screen pixels with no downscale. \
            Use its native-size PNG as the coordinate source for actions whose target is \
            {kind:\"desktop\",display_id:\"primary\"}. Returns the true screen size and \
            backing scale factor. Vision-only: no AX tree walk."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "screenshot_out_file": { "type": "string", "description": "Write PNG here instead of base64." }
            },
            "additionalProperties": false
        }),
        read_only: true,
        destructive: false,
        // 【補足】画面の内容は呼ぶたびに変わりうるため idempotent（同じ結果になる）は false。
        idempotent: false,
        open_world: false,
    })
}

#[async_trait]
impl Tool for GetDesktopStateTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        let input = match parse_typed_input::<GetDesktopStateInput>("get_desktop_state", args) {
            Ok(input) => input,
            Err(result) => return result,
        };
        let screenshot_out_file = input.screenshot_out_file.map(|s| {
            // Expand ~ prefix (mirrors get_window_state).
            // get_window_state と同じように、パス先頭の ~ をホームディレクトリに展開する。
            if let Some(relative) = s.strip_prefix("~/") {
                let home = std::env::var("HOME").unwrap_or_default();
                format!("{home}/{relative}")
            } else {
                s
            }
        });

        // True screen geometry (points + backing scale). Safe off the main thread.
        // 実際の画面寸法をポイント単位で取得し、バッキングスケールも
        // 取得する。メインスレッド以外からも安全に呼び出せる。
        let (screen_width, screen_height, scale_factor) = match main_screen_size() {
            Some(t) => t,
            None => return ToolResult::error("No main display detected."),
        };

        // Capture the FULL display at native size — no resize. Run the
        // blocking screencapture subprocess off the async runtime.
        // ディスプレイ全体をネイティブ寸法で取得し、リサイズは行わない。
        // screencapture の同期サブプロセスを非同期ランタイムの外で実行する。
        // 【補足】spawn_blocking のクロージャは別スレッドへ move（所有権ごと移動）されるため、
        // 後で使う screenshot_out_file を残すよう clone して渡している。
        // screenshot_out_file 指定時はファイルに書いてパスを返し、未指定時は base64 文字列で画像を返す
        // （大きな画像を JSON に埋め込みたくないクライアント向けの選択肢）。
        let out_file = screenshot_out_file.clone();
        let res = tokio::task::spawn_blocking(
            move || -> anyhow::Result<(Option<String>, Option<String>, u32, u32)> {
                use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
                let png = crate::capture::screenshot_display_bytes()?;
                let (w, h) = crate::capture::png_dimensions(&png)?;
                if let Some(ref path) = out_file {
                    std::fs::write(path, &png)?;
                    Ok((None, Some(path.clone()), w, h))
                } else {
                    Ok((Some(BASE64.encode(&png)), None, w, h))
                }
            },
        )
        .await;

        let (b64_opt, file_path, screenshot_width, screenshot_height) = match res {
            Ok(Ok(v)) => v,
            Ok(Err(e)) => return ToolResult::error(format!("Desktop screenshot failed: {e}")),
            Err(e) => return ToolResult::error(format!("Desktop screenshot task error: {e}")),
        };

        // 【補足】レスポンス組み立て: content（画像 + 要約テキスト）と structured（数値情報）。
        // screenshot_width（ピクセル）と screen_width（ポイント）の比が scale_factor（Retina なら 2）になる。
        let mut content: Vec<Content> = Vec::new();
        if let Some(b64) = b64_opt {
            content.push(Content::image_png(b64));
        }
        let summary = format!(
            "desktop screenshot {screenshot_width}x{screenshot_height} px \
             (screen {screen_width}x{screen_height} pts @ {scale_factor}x)"
        );
        content.push(Content::text(summary));

        let mut structured = serde_json::json!({
            "platform": "macos",
            "display": "primary",
            "screenshot_width": screenshot_width,
            "screenshot_height": screenshot_height,
            "screen_width": screen_width,
            "screen_height": screen_height,
            "scale_factor": scale_factor,
            "screenshot_mime_type": "image/png",
        });
        if let Some(ref fp) = file_path {
            structured["screenshot_file_path"] = serde_json::json!(fp);
        }

        ToolResult {
            content,
            is_error: None,
            structured_content: Some(structured),
            action_record: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】スキーマの契約テスト: 画面全体用ツールなので pid / window_id / capture_mode を受け付けず、
    // 読み取り専用フラグが正しく、未知の引数を拒否することを確認する。
    #[test]
    fn schema_has_no_pid_or_window_id_and_is_read_only() {
        let d = def();
        assert!(d.read_only, "get_desktop_state must be read_only");
        assert!(!d.destructive);
        assert!(!d.idempotent);
        assert!(!d.open_world);

        let props = d.input_schema["properties"].as_object().unwrap();
        assert!(!props.contains_key("pid"), "must not accept pid");
        assert!(
            !props.contains_key("window_id"),
            "must not accept window_id"
        );
        assert!(
            !props.contains_key("capture_mode"),
            "must not accept capture_mode"
        );
        assert!(props.contains_key("session"));
        assert!(props.contains_key("screenshot_out_file"));
        assert_eq!(
            d.input_schema["additionalProperties"],
            serde_json::json!(false)
        );
    }

    // 【補足】LLM がツールを選ぶ手がかりになる説明文に「全体（full）」「画面/ディスプレイ」の語が含まれることを確認する。
    #[test]
    fn description_mentions_full_and_screen_or_display() {
        let desc = def().description.to_lowercase();
        assert!(desc.contains("full"), "description must mention 'full'");
        assert!(
            desc.contains("screen") || desc.contains("display"),
            "description must mention 'screen' or 'display'"
        );
    }
}
