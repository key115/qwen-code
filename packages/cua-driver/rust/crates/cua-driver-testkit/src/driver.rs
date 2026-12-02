//! The transport abstraction every test targets.
//!
//! すべてのテストが使用する通信方式の抽象インターフェース。

use crate::response::ToolResponse;
use serde_json::Value;

/// A way to invoke cua-driver tools. Implemented by [`crate::McpDriver`]
/// (long-lived proxy) and [`crate::CliDriver`] (one shell process per call).
///
/// Write scenarios against `Driver` to run them over either transport — the one
/// behavior that only surfaces across both is config persistence (`set_config`
/// is session-scoped over MCP but persists to disk over the CLI).
///
/// cua-driver のツールを呼び出すためのインターフェース。長時間起動するプロキシの
/// [`crate::McpDriver`] と、呼び出しごとにシェルプロセスを立ち上げる [`crate::CliDriver`] が実装する。
///
/// `Driver` に対してシナリオを書けば、どちらの通信方式でも実行できる。
/// 両方を試して初めて分かる違いは設定の永続化で、`set_config` は MCP では
/// セッション内に限って有効だが、CLI ではディスクに保存される。
pub trait Driver {
    /// Invoke `tool` with `args`, returning the normalized response.
    ///
    /// `tool` を `args` で呼び出し、正規化した応答を返す。
    fn call(&mut self, tool: &str, args: Value) -> ToolResponse;
}

/// Explicit lifecycle capability for canonical per-cell behavioral clips.
///
/// 実行条件ごとに動作を録画する標準の仕組みに、ライフサイクル操作を明示的に提供する。
pub trait BehaviorRecording {
    fn start_behavior_recording(&mut self);
}
