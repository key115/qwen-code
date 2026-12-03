use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::sync::Arc;

use super::ToolState;

// 【補足】このファイルの役割: MCP ツール `type_text_chars` の macOS 実装。
// 文字を 1 文字ずつ、指定した間隔（delay_ms）を空けて対象プロセスへキー入力として送る。
// 速すぎる入力を取りこぼすアプリ向けで、それ以外は type_text と同じ CGEvent 方式
// （フォーカスを奪わずに対象 pid へ直接イベントを送る）を使う。
// tools/mod.rs の build_registry ではツール一覧に登録されず、mcp-server 側の
// ToolRegistry::invoke が `type_text_chars` を type_text の非推奨エイリアスとして解決する。
// 実際のキー送信は input/keyboard.rs の type_text_with_delay() が行う。

// 【補足】ツール本体。`_state` は現状使っていないが、他ツールと同じコンストラクタ形
// （ToolState の共有参照 Arc を受け取る）に揃えるため保持している【推測】。
// Arc は Java でいう「参照カウント付きの共有ポインタ」で、複数スレッドから安全に共有できる。
pub struct TypeTextCharsTool {
    _state: Arc<ToolState>,
}

impl TypeTextCharsTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { _state: state }
    }
}

// 【補足】ツール定義（名前・説明・入力 JSON Schema）は一度だけ生成して使い回す。
// OnceLock は Java の遅延初期化シングルトン（double-checked locking）に相当する。
// description や input_schema は LLM に提示される文字列なので、変更すると AI の振る舞いが変わる。
static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "type_text_chars".into(),
        description: "Type text character-by-character with a configurable inter-character delay. \
            Useful for apps that miss keystrokes when characters arrive too quickly. \
            Otherwise identical to type_text (CGEvent, no focus steal).".into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["pid", "text"],
            "properties": {
                "pid":           { "type": "integer", "description": "Target process ID." },
                "text":          { "type": "string",  "description": "Text to type." },
                "delay_ms":      { "type": "integer", "description": "Milliseconds between characters (default 30)." },
                "window_id":     { "type": "integer", "description": "Window ID for element focus. Optional when element_token is supplied." },
                "element_index": cua_driver_core::tool_schema::element_index_schema(),
                "element_token": cua_driver_core::tool_schema::element_token_schema(),
                "snapshot_id": cua_driver_core::tool_schema::snapshot_id_schema(),
                "type_chars_only": { "type": "boolean", "description": "Skip AX focus, type directly. Default false." }
            },
            "additionalProperties": false
        }),
        read_only: false,
        destructive: true,
        idempotent: false,
        open_world: true,
    })
}

#[async_trait]
impl Tool for TypeTextCharsTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】ツール呼び出しの処理手順:
    // 1. 引数（pid, text, delay_ms, 要素指定）を取り出して検証する。
    // 2. element_token / element_index から対象ウィンドウと要素を解決する。
    // 3. 要素を retain（参照保持）し、バックグラウンド入力ゲートで配送先を確認する。
    // 4. 必要なら要素へ AX フォーカスを移し、1 文字ずつキーイベントを送る。
    // 引数エラーは `match ... Err(e) => return e` で早期 return する（Java の例外の代わりに
    // Result 型でエラーを返す Rust の流儀）。
    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        let pid = match args.require_i32("pid") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let text_raw = match args.require_str("text") {
            Ok(v) => v,
            Err(e) => return e,
        };
        // Same trailing-protocol-tag scrub as TypeTextTool — see
        // cua_driver_core::text_sanitize for rationale.
        // 末尾に残るプロトコルタグを TypeTextTool と同様に除去する。
        // その理由は cua_driver_core::text_sanitize を参照。
        let text = cua_driver_core::text_sanitize::strip_trailing_agent_protocol_tags(&text_raw)
            .into_owned();
        let delay_ms = args.u64_or("delay_ms", 30);
        // Surface 6: element_token / element_index precedence resolution.
        // Surface 6 における element_token と element_index の優先順位の解決。
        let element_token_arg = args.opt_str("element_token");
        let window_id_arg = args.opt_u64("window_id").map(|v| v as u32);
        let element_index_arg = args.opt_u64("element_index").map(|v| v as usize);
        let resolved = match cua_driver_core::element_token::resolve_element_args(
            pid,
            element_index_arg,
            element_token_arg.as_deref(),
            args.opt_str("snapshot_id").as_deref(),
            window_id_arg,
            "type_text_chars",
        ) {
            Ok(r) => r,
            Err(e) => return e,
        };
        // 【補足】resolved は列挙型（enum）で、要素指定なし（None）か、
        // 特定ウィンドウの要素（Element）のどちらか。下の match で
        // (要素インデックス, ウィンドウID) の組に変換する。Java の switch + instanceof に近い。
        let element_cache = crate::ax::cache::BoundElementCache::from_resolved(&resolved);
        let (element_index, window_id) = match resolved {
            cua_driver_core::element_token::ResolvedElement::None => (None, window_id_arg),
            cua_driver_core::element_token::ResolvedElement::Element {
                window_id: wid,
                element_index: idx,
                via_token: _,
                ..
            } => (Some(idx), wid),
        };
        let type_chars_only = args.bool_or("type_chars_only", false);

        // Retain the addressed element (if any) so a concurrent
        // get_window_state can't free it during the gate/focus below
        // (use-after-free → daemon crash). Guard lives past the focus call.
        // 対象要素があれば参照を保持する。後続の確認やフォーカス処理中に
        // 並行する get_window_state が要素を解放すると、解放済みメモリの
        // 参照によりデーモンがクラッシュする。ガードはフォーカス呼び出しの後まで保持する。
        let element_guard = if let (Some(idx), Some(wid)) = (element_index, window_id) {
            match element_cache.get_element_retained(pid, wid, idx) {
                Some(guard) => Some(guard),
                None => {
                    return ToolResult::error(format!(
                        "Element index {idx} not found. Call get_window_state first."
                    ));
                }
            }
        } else {
            None
        };
        let element_ptr: Option<usize> = element_guard.as_ref().map(|g| g.as_ptr());

        // ── Exact-target background gate (macOS background input v1) ──
        // This tool is always background CGEvent keystrokes — process-scoped
        // transport with no semantic AX rung. A window-addressed request must
        // prove exact delivery before any event is posted; there is no
        // semantic fallback here, so a refusal is final.
        // バックグラウンド入力で配送先を確認する（macOS バックグラウンド入力 v1）。
        // このツールは常にバックグラウンドの CGEvent のキー入力を使い、プロセス単位で
        // 送信する。対象の AX アクションを直接呼ぶ経路はない。ウィンドウを
        // 指定した要求では、イベントを送る前に配送先が正しいことを確かめる。
        // AX 操作への代替経路もないため、ここで拒否した場合は処理を終了する。
        let _mutation_lease = if let Some(wid) = window_id {
            match super::gate_background_window_action(
                pid,
                wid,
                element_ptr,
                cua_driver_core::background_input::BackgroundAction::InsertText,
            )
            .await
            {
                Ok(lease) => Some(lease),
                Err(refusal_result) => return refusal_result,
            }
        } else {
            None
        };

        // Pre-focus element if requested.
        // 要求があれば、事前に要素へフォーカスを移す。
        if !type_chars_only {
            if let Some(element_ptr) = element_ptr {
                let _ = tokio::task::spawn_blocking(move || {
                    crate::input::ax_actions::focus_element(element_ptr)
                })
                .await;
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        }
        drop(element_guard);

        // 【補足】キー送信は同期的にスレッドを sleep するため、非同期ランタイム（tokio）の
        // ワーカーを塞がないよう spawn_blocking で別スレッドに逃がす。
        // 結果は二重の Result: 外側がタスク実行自体の失敗（panic 等）、内側が入力処理の失敗。
        let text_len = text.chars().count();
        let result = tokio::task::spawn_blocking(move || {
            crate::input::keyboard::type_text_with_delay(pid, &text, delay_ms)
        })
        .await;

        match result {
            Ok(Ok(())) => ToolResult::text(format!(
                "Typed {text_len} character(s) with {delay_ms}ms delay."
            )),
            Ok(Err(e)) => ToolResult::error(format!("Type text chars failed: {e}")),
            Err(e) => ToolResult::error(format!("Task error: {e}")),
        }
    }
}
