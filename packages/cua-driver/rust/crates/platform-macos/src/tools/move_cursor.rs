use async_trait::async_trait;
use cua_driver_contract::MoveCursorInput;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
    tool_args::parse_typed_projection,
};
use serde_json::Value;
use std::sync::Arc;

use super::ToolState;

// 【補足】このファイルの役割: MCP ツール `move_cursor` の macOS 実装。scope によって 2 種類の「カーソル」を動かす。
// - scope=window（既定）: エージェントの操作を人間に見せるために画面に描く「エージェントカーソル」
//   （オーバーレイ表示。本物のマウスポインタではない）の位置だけを更新する。
// - scope=desktop: OS の本物のマウスポインタを get_desktop_state のスクリーンショット座標で指定した位置へ移動する。
// 登録元は tools/mod.rs のツール一覧。座標変換は tools/mod.rs の desktop_screenshot_point、
// 実際のポインタ移動は input/mouse.rs の move_cursor_desktop を使う。

pub struct MoveCursorTool {
    state: Arc<ToolState>,
}

impl MoveCursorTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

// 【補足】ツール定義。idempotent=true: 同じ座標への移動は何度呼んでも結果が同じ。
static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "move_cursor".into(),
        description: "Move a cursor to (x, y). In window scope (default), moves only the \
            agent cursor overlay. With scope=desktop, moves the real OS pointer in native \
            get_desktop_state screenshot coordinates.".into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["x", "y"],
            "properties": {
                "session": { "type": "string", "description": "For multi-call work, prefer a short public session label and repeat it on every call that accepts it. Omit it to use the authenticated transport's implicit lifecycle session." },
                "x": { "type": "number" },
                "y": { "type": "number" },
                "scope": { "type": "string", "enum": ["window", "desktop"], "default": "window" },
                "cursor_id": { "type": "string", "description": "Cursor instance to move. Default: 'default'." }
            },
            "additionalProperties": false
        }),
        read_only: false,
        destructive: false,
        idempotent: true,
        open_world: false,
    })
}

#[async_trait]
impl Tool for MoveCursorTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        // 【補足】desktop スコープ: 本物のポインタを動かす経路。
        //   1. 引数を型付き構造体 MoveCursorInput に変換（スキーマ違反ならエラーを返す）
        //   2. スクリーンショット座標を論理座標に変換（Retina 等で画像の解像度が論理解像度より大きい場合に比率で割る）
        //   3. CoreGraphics のポインタ移動はブロッキングなので spawn_blocking で実行
        // 移動後に本当にその位置にあるかは確認しないため effect は "unverifiable"。
        if args.opt_str("scope").as_deref() == Some("desktop") {
            let input = match parse_typed_projection::<MoveCursorInput>("move_cursor", &args) {
                Ok(input) => input,
                Err(result) => return result,
            };
            let (x, y) = (input.x, input.y);
            let (x, y) = super::desktop_screenshot_point(x, y).await;
            let result =
                tokio::task::spawn_blocking(move || crate::input::mouse::move_cursor_desktop(x, y))
                    .await;
            return match result {
                Ok(Ok(())) => ToolResult::text(format!(
                    "Moved the real desktop pointer to ({x:.1}, {y:.1})."
                ))
                .with_structured(serde_json::json!({
                    "scope": "desktop",
                    "x": x,
                    "y": y,
                    "effect": "unverifiable"
                })),
                Ok(Err(error)) => {
                    ToolResult::error(format!("desktop pointer move failed: {error}"))
                }
                Err(error) => ToolResult::error(format!("desktop pointer task failed: {error}")),
            };
        }
        // 【補足】以降は window スコープ: オーバーレイを描ける環境（AppKit メインスレッドのホスト等）でなければ拒否する。
        if !self.state.cursor_overlay_available {
            return super::cursor_overlay_unavailable();
        }
        let x = match args.require_f64("x") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let y = match args.require_f64("y") {
            Ok(v) => v,
            Err(e) => return e,
        };
        let cursor_id = super::cursor_tools::resolve_cursor_key(&args);

        // 【補足】まずカーソルレジストリ上の位置（他ツールが参照する論理位置）を更新し、続けて描画を動かす。
        self.state.cursor_registry.update_position(&cursor_id, x, y);
        // Drive the DRAWN cursor via the same path as click's animation. A raw
        // `MoveTo` doesn't reliably bring a brand-new session cursor on-screen —
        // it sits at the off-screen sentinel until a click seeds it, so the
        // visible cursor wouldn't move (the reported position would, but the
        // overlay wouldn't). `animate_cursor_to` seeds the sentinel on-screen
        // then glides in, identical to `click`. No-op for an empty (anonymous)
        // key or when the overlay is disabled for this cursor.
        // 画面に描画するカーソルを、クリック時のアニメーションと同じ経路で
        // 動かす。新しいセッションのカーソルに直接 `MoveTo` を送っても
        // 確実には表示されない。初回クリックで初期化するまで座標が
        // 画面外の番兵値にあり、報告位置だけが変わってオーバーレイが
        // 動かないため。`animate_cursor_to` は `click` と同様に
        // 画面内で初期化してから滑らかに移動する。キーが空（匿名）か、
        // そのカーソルでオーバーレイが無効な場合は何もしない。
        crate::cursor::overlay::animate_cursor_to(cursor_id.clone(), x, y).await;
        ToolResult::text(format!(
            "Agent cursor '{cursor_id}' moved to ({x:.1}, {y:.1})."
        ))
    }
}
