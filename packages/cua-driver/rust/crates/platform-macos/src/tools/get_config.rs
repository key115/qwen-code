use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::sync::Arc;

use super::ToolState;

// 【補足】このファイルの役割: MCP ツール `get_config` の macOS 実装。cua-driver の現在の設定
// （バージョン、画像の最大サイズ、エージェントカーソル有効状態、実験的 PiP プレビュー設定）を返す。
// 設定の変更は対になる set_config ツール（同じ tools/ ディレクトリ）が行う。登録は tools/mod.rs。
// 呼び出し元のセッションごとに「実効値」（グローバル設定 + セッション別上書き）を返す点が特徴。
pub struct GetConfigTool {
    state: Arc<ToolState>,
}

impl GetConfigTool {
    pub fn new(state: Arc<ToolState>) -> Self {
        Self { state }
    }
}

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "get_config".into(),
        description: "Return the current cua-driver-rs configuration.".into(),
        input_schema: serde_json::json!({"type":"object","properties":{},"additionalProperties":false}),
        read_only: true,
        destructive: false,
        idempotent: true,
        open_world: false,
    })
}

#[async_trait]
impl Tool for GetConfigTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        use cua_driver_core::tool_args::ArgsExt;
        // Resolve effective values for the CALLING session: a named session
        // sees its own override layered over the global; the anonymous session
        // (absent `_session_id`) sees the raw global — today's behavior.
        // 呼び出し元のセッションに対する実効値を求める。名前付きセッションでは
        // グローバル設定に自身の上書きを重ね、匿名セッション
        // （`_session_id` なし）では従来どおりグローバル値そのものを返す。
        let session_id = args.opt_str("_session_id");
        // 【補足】config は RwLock（読み取りは並行可・書き込みは排他のロック）で守られている。
        // ブロック `{ ... }` で囲むことで、値を計算したらすぐ読み取りロックを解放する。
        let max_image_dimension = {
            let cfg = self.state.config.read().unwrap();
            self.state
                .session_config
                .effective_max_image_dimension(session_id.as_deref(), &cfg)
        };
        // Report the CALLING session's own cursor enabled-state, not a
        // nondeterministic HashMap.first(). Resolve the same key the click /
        // cursor tools use (cursor_id > _session_id > "default"); fall back to
        // the seeded "default" cursor when this session hasn't materialised its
        // own cursor yet, and finally to `true` (the overlay default).
        // 呼び出し元のセッション自身のカーソルの有効状態を返す。HashMap.first() では
        // どれになるか決まらないので、クリックやカーソルツールと同じキーの
        // 優先順位（cursor_id、_session_id、「default」の順）で解決する。
        // 【注意: 実装との差異】実際の resolve_cursor_key()（cursor_tools.rs）は
        // "session" > "_session_id" > プロセス単位の "auto-<pid>" の順で、cursor_id は廃止済み。
        // "default" へのフォールバックはその後の or_else で別途行っている。
        // セッション独自のカーソルがまだなければ初期登録の「default」を
        // 使い、それもなければオーバーレイの既定値 `true` を使う。
        let cursor_key = super::cursor_tools::resolve_cursor_key(&args);
        let cursor_enabled = self
            .state
            .cursor_registry
            .get(&cursor_key)
            .or_else(|| self.state.cursor_registry.get("default"))
            .map(|s| s.config.enabled)
            .unwrap_or(true);
        // PiP values aren't in DriverConfig — they're file-only since the
        // backend is initialised once at startup. Read fresh so the
        // response reflects whatever set_config (or a direct JSON edit)
        // last wrote.
        // PiP バックエンドは起動時に一度だけ初期化されるため、
        // 設定値はファイルだけにあり、DriverConfig にはない。
        // set_config または JSON の直接編集による最新の
        // 変更を返せるよう、ファイルを読み直す。
        let (pip_enabled, pip_geometry) = pip_preview::read_pip_keys_from_file();
        ToolResult::text("cua-driver-rs configuration").with_structured(serde_json::json!({
            "version": env!("CARGO_PKG_VERSION"),
            // Maintainer E2E builds set this at compile time so the
            // preflight can prove that the installed, TCC-authorized
            // daemon came from the requested commit rather than merely
            // sharing its package version.
            // メンテナー向け E2E ビルドはコンパイル時にこの値を
            // 設定する。事前検査で、インストール済みで TCC の許可を
            // 受けたデーモンが、単にパッケージのバージョンが同じだけで
            // なく、指定のコミットからビルドされたことを確かめられる。
            "source_sha": option_env!("CUA_DRIVER_SOURCE_SHA"),
            "platform": "macos",
            // capture_mode is deprecated; capture_scope is retired from
            // persistent config. Actions select a target per call.
            // capture_mode は非推奨。capture_scope は永続設定から
            // 削除されており、各操作は呼び出しごとに対象を選ぶ。
            "max_image_dimension": max_image_dimension,
            "agent_cursor": {
                "enabled": cursor_enabled,
            },
            "experimental_pip": pip_enabled,
            "experimental_pip_geometry": pip_geometry,
        }))
    }
}
