//! get_accessibility_tree — lightweight desktop snapshot: running apps + visible windows.
//!
//! This is the fast, no-TCC-grant discovery tool. For the full per-window AX subtree
//! with interactive element indices, use `get_window_state` (or
//! `get_window_state` with `capture_mode="ax"` to skip the screenshot).
//!
//! get_accessibility_tree は、実行中のアプリと表示中の
//! ウィンドウを含む軽量なデスクトップスナップショットを返す。
//!
//! TCC の許可を必要としない高速な探索ツール。操作可能な要素のインデックスを
//! 含む、ウィンドウごとの完全な AX 部分ツリーには `get_window_state` を使う。
//! スクリーンショットを省く場合は `get_window_state` に `capture_mode="ax"` を指定する。

// 【補足】このファイルの役割: MCP ツール `get_accessibility_tree` の macOS 実装。
// エージェントが最初に「今どのアプリ・ウィンドウがあるか」を把握し、操作対象の pid / window_id を
// 選ぶための入口。ここで得た pid と window_id を get_window_state や click 等の操作ツールに渡す。
// TCC（macOS のプライバシー許可: アクセシビリティ・画面収録など）が無くても動く情報だけを使う。
// 登録は tools/mod.rs。アプリ一覧は crate::apps、ウィンドウ一覧は crate::windows に委譲している。

use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::sync::Arc;

use super::ToolState;

pub struct GetAccessibilityTreeTool {
    state: Arc<ToolState>,
}

impl GetAccessibilityTreeTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "get_accessibility_tree".into(),
        description: "Return a lightweight snapshot of the desktop: running regular apps and \
             on-screen visible windows with their bounds, z-order, and owner pid.\n\n\
             For the full AX subtree of a single window (with interactive element indices \
             you can click by), use `get_window_state` instead — that's the heavy per-window \
             tool. This one is a fast discovery read that needs no TCC grants."
            .into(),
        // 【補足】引数なしのツール。additionalProperties: false で未知の引数を受け付けない。
        // read_only / idempotent はクライアント（MCP ホスト）向けのヒントで、副作用が無く何度呼んでも安全なことを示す。
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {},
            "additionalProperties": false
        }),
        read_only: true,
        destructive: false,
        idempotent: true,
        open_world: false,
    })
}

#[async_trait]
impl Tool for GetAccessibilityTreeTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, _args: Value) -> ToolResult {
        let _ = &self.state; // state not needed for this tool
                             // このツールは状態を使用しない。

        let apps = crate::apps::list_running_apps();
        let windows = crate::windows::visible_windows();

        // 【補足】結果は 2 形式で返す: LLM が読む人間向けテキスト（lines）と、
        // プログラムが扱う構造化 JSON（structured）。テキスト末尾の「→ Call get_window_state…」は
        // 次に呼ぶべきツールを LLM に案内するためのヒント。
        let mut lines = vec![format!(
            "{} running app(s), {} visible window(s)",
            apps.len(),
            windows.len()
        )];

        for app in &apps {
            let bid = app
                .bundle_id
                .as_deref()
                .map(|b| format!(" [{b}]"))
                .unwrap_or_default();
            lines.push(format!("- {} (pid {}){}", app.name, app.pid, bid));
        }

        if !windows.is_empty() {
            lines.push(String::new());
            lines.push("Windows:".to_owned());
            for w in &windows {
                let title = if w.title.is_empty() {
                    "(no title)".to_owned()
                } else {
                    format!("\"{}\"", w.title)
                };
                lines.push(format!(
                    "- {} (pid {}) {} [window_id: {}]",
                    w.app_name, w.pid, title, w.window_id
                ));
            }
            lines.push(
                "→ Call get_window_state(pid, window_id) to inspect a window's UI.".to_owned(),
            );
        }

        let structured = serde_json::json!({
            "apps": apps.iter().map(|a| serde_json::json!({
                "pid": a.pid,
                "name": a.name,
                "bundle_id": a.bundle_id
            })).collect::<Vec<_>>(),
            "windows": windows.iter().map(|w| serde_json::json!({
                "window_id": w.window_id,
                "pid": w.pid,
                "app_name": w.app_name,
                "title": w.title
            })).collect::<Vec<_>>()
        });
        ToolResult::text(lines.join("\n")).with_structured(structured)
    }
}
