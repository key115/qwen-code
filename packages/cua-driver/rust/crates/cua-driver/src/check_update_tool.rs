//! `check_for_update` MCP tool — programmatic mirror of
//! `qwen-cua-driver check-update`.
//!
//! Lives in the `cua-driver` binary crate (not in `cua-driver-core` or the
//! per-platform `tools/` modules) for one reason: the implementation calls
//! into `version_check`, which pulls `ureq` + rustls. Putting that crypto
//! stack into `cua-driver-core` would propagate it into every platform
//! crate's dep graph and break cross-target builds from macOS host (ring's
//! C bits can't find MSVC headers without an MSVC toolchain installed).
//! Keeping it here, behind a thin registry-injection seam, means
//! `cua-driver` keeps its existing dep footprint while every platform's
//! tool table still exposes the new MCP tool.
//!
//! Registered by [`register_into`] from `main.rs` immediately after the
//! per-platform `register_tools()` call, so the result is identical to
//! the per-platform tools registering it themselves.
//!
//! MCP の check_for_update ツール。
//! プログラムから qwen-cua-driver check-update と同じ更新確認を行える。
//!
//! このツールを cua-driver バイナリクレートに置くのは、
//! 呼び出し先の version_check が ureq と rustls に依存するため。
//! これらを cua-driver-core に入れると、暗号ライブラリが
//! 全プラットフォームのクレートに依存関係として加わる。
//! たとえば macOS ホストに MSVC ツールチェーンがないと、
//! ring の C コードが MSVC ヘッダーを見つけられずクロスビルドに失敗する。
//! ここでレジストリにツールを追加すれば、cua-driver の依存関係を
//! 広げず、全プラットフォームのツール一覧に MCP ツールを公開できる。
//!
//! main.rs で各プラットフォームの register_tools() を呼んだ直後に register_into で登録する。
//! 各プラットフォーム側で直接登録した場合と同じ結果になる。

// 【補足】このファイルの役割: AI エージェント（MCP クライアント）が「cua-driver の新版が出ているか」を
// 確認するための MCP ツール check_for_update を定義する。処理本体は version_check.rs の
// check_update_state で、ここは MCP ツールとしての定義（名前・説明・入力スキーマ）と結果の整形だけを担う。
// Rust の Tool トレイト（Java のインターフェースに相当）を実装し、ToolRegistry に登録すると
// MCP の tools/list に現れ、tools/call で invoke が呼ばれる。

use async_trait::async_trait;
use serde_json::Value;

use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef, ToolRegistry},
};

pub struct CheckForUpdateTool;

// 【補足】ToolDef は最初に必要になったとき 1 度だけ作り、以後は同じ参照を返す（OnceLock = スレッド安全な
// 遅延初期化。Java の static final + ホルダークラスによる遅延初期化に近い）。
// description は LLM が読んでツールの使いどころを判断する文章なので、戻り値の内容まで具体的に書いてある。
static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "check_for_update".into(),
        description: "Check the saved stable/nightly Cua Driver channel for a release on GitHub. \
             Returns current and selected channels, current and latest versions, an `update_available` boolean, \
             the install one-liner, and the release notes URL. Read-only — never \
             installs. Mirror of `qwen-cua-driver check-update --json`."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "properties": {},
            "additionalProperties": false
        }),
        read_only: true,
        destructive: false,
        idempotent: true,
        // The check hits GitHub over the network, so the response can
        // change between invocations even though the tool is read-only
        // from the caller's perspective.
        // 呼び出す側からは読み取り専用のツールだが、ネットワーク越し
        // に GitHub に問い合わせるので、呼び出すたびに結果が変わり得る。
        open_world: true,
    })
}

#[async_trait]
impl Tool for CheckForUpdateTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    async fn invoke(&self, _args: Value) -> ToolResult {
        // The fetch hits the network with a 4s timeout — run on a
        // blocking pool so the MCP server's tokio runtime keeps
        // multiplexing other tool calls during the round-trip.
        // ネットワークからの取得には 4 秒の制限時間がある。
        // 通信の応答待ちの間も MCP サーバーの Tokio ランタイムでほかのツール呼び出し
        // を処理できるよう、ブロッキング処理用のスレッドプールで実行する。
        let state = tokio::task::spawn_blocking(|| crate::version_check::check_update_state(false))
            .await
            .expect("version_check::check_update_state never panics");
        // 【補足】結果をテレメトリ（利用統計）に記録する。呼び出し元が MCP 経由であることも併せて送る。
        // その後、人間／LLM 向けの 1 行要約を text に、詳細（バージョンやインストール用コマンド等）を
        // structuredContent に入れて返す。失敗時もエラー扱いにせず、要約文で失敗を伝える。
        crate::version_check::capture_update_state(
            &state,
            crate::telemetry::UpdateCheckSource::Mcp,
        );

        let summary = if let Some(err) = &state.error {
            format!("Update check failed: {err}")
        } else if state.update_available {
            let latest = state.latest_version.as_deref().unwrap_or("?");
            format!(
                "Update available: qwen-cua-driver {latest} (you have {}).",
                state.current_version
            )
        } else {
            format!("Up to date (qwen-cua-driver {}).", state.current_version)
        };

        let structured = serde_json::to_value(&state).unwrap_or_else(|_| serde_json::json!({}));

        ToolResult::text(summary).with_structured(structured)
    }
}

/// Register the `check_for_update` tool into a freshly-built platform
/// registry. Call site lives in `main.rs`; this keeps the per-platform
/// `register_tools()` signature untouched.
///
/// 作成直後のプラットフォーム用レジストリに check_for_update を登録する。
/// 呼び出し元を main.rs に置くことで、各プラットフォームの register_tools() のシグネチャを維持できる。
pub fn register_into(registry: &mut ToolRegistry) {
    registry.register(Box::new(CheckForUpdateTool));
}
