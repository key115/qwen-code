use async_trait::async_trait;
use cua_driver_contract::GetCursorPositionInput;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_input,
};
use serde_json::Value;

// 【補足】このファイルの役割: MCP ツール `get_cursor_position` の macOS 実装。
// 本物のマウスカーソルの現在位置をスクリーン座標（ポイント単位、左上が原点）で返す。
// エージェントカーソル（オーバーレイ）の位置ではない点に注意（そちらは get_agent_cursor_state）。
// 元の Swift 実装（GetCursorPositionTool.swift）と出力形式を揃えている。登録は tools/mod.rs。
pub struct GetCursorPositionTool;

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "get_cursor_position".into(),
        description: "Return the current mouse cursor position in screen points (origin top-left)."
            .into(),
        input_schema: serde_json::json!({"type":"object","properties":{
            "session": cua_driver_core::tool_schema::session_schema()
        },"additionalProperties":false}),
        read_only: true,
        destructive: false,
        idempotent: true,
        open_world: false,
    })
}

#[async_trait]
impl Tool for GetCursorPositionTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        if let Err(result) =
            parse_typed_input::<GetCursorPositionInput>("get_cursor_position", args)
        {
            return result;
        }
        // Create a null event and query its location to get cursor position.
        // 空のイベントを作成し、その位置を問い合わせてカーソル位置を取得する。
        use core_graphics::event::CGEvent;

        // 【補足】CoreGraphics の呼び出しは同期（ブロッキング）API なので、tokio の非同期ワーカースレッドを
        // 塞がないよう spawn_blocking で専用スレッドに逃がす。結果は二重の Result になる:
        // 外側 = タスク自体の失敗（panic 等、JoinError）、内側 = CGEvent 作成の失敗。下の match で両方を処理する。
        let result = tokio::task::spawn_blocking(|| {
            let source = crate::input::new_event_source()
                .map_err(|_| anyhow::anyhow!("CGEventSource::new failed"))?;
            let event = CGEvent::new(source).map_err(|_| anyhow::anyhow!("CGEvent::new failed"))?;
            let loc = event.location();
            Ok::<(f64, f64), anyhow::Error>((loc.x, loc.y))
        })
        .await;

        match result {
            Ok(Ok((x, y))) => {
                // Truncate to integers and use Swift's text format 1:1
                // (`GetCursorPositionTool.swift`: `Int(pos.x)`, `Int(pos.y)`,
                // `"✅ Cursor at (X, Y)"`).
                // 整数に切り詰め、Swift のテキスト形式に厳密に
                // 合わせる（`GetCursorPositionTool.swift` の `Int(pos.x)`、
                // `Int(pos.y)`、`"✅ Cursor at (X, Y)"`）。
                let (xi, yi) = (x as i64, y as i64);
                ToolResult::text(format!("✅ Cursor at ({xi}, {yi})"))
                    .with_structured(serde_json::json!({ "x": xi, "y": yi }))
            }
            Ok(Err(e)) => ToolResult::error(format!("Failed to get cursor position: {e}")),
            Err(e) => ToolResult::error(format!("Task error: {e}")),
        }
    }
}
