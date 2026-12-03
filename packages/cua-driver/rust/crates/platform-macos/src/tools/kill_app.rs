//! macOS `kill_app` tool — force-terminate a process by pid via SIGKILL.
//!
//! Cross-platform mirror of the Windows `kill_app` tool (which calls
//! `TerminateProcess`). On macOS the canonical force-terminate is
//! `kill(pid, SIGKILL)` — same semantics as `kill -9 <pid>`.
//!
//! Used as the escalation path when the cooperative quit-app flow
//! (`hotkey cmd+q` / sending an `NSWorkspaceTerminate` Apple Event)
//! doesn't actually exit the target — e.g. an app that has caught the
//! quit handler and is showing a "save before quitting?" dialog the
//! agent can't interact with.
//!
//! macOS の `kill_app` は SIGKILL で指定 PID のプロセスを強制終了する。
//!
//! `TerminateProcess` を呼ぶ Windows の `kill_app` と同じ機能を提供する。macOS で
//! 通常使う強制終了の API は `kill(pid, SIGKILL)` で、`kill -9 <pid>` と同じ意味を持つ。
//!
//! `hotkey cmd+q` や `NSWorkspaceTerminate` Apple Event で通常終了を求めてもアプリが
//! 終了しない場合に使う。たとえば、アプリが終了処理を受け止めて「終了前に保存し
//! ますか？」というダイアログを表示し、エージェントからその画面を操作できない場合がある。

// 【補足】このファイルの役割: 上の `//!`（モジュール doc コメント）のとおり `kill_app` ツールの macOS 実装。
// 安全のため 2 段構えになっている:
// 1. protected_resource_scope(): 承認時に「どのプロセスか」をフィンガープリント（pid だけでなく
//    起動時刻などで同一プロセスかを識別する値）として取得する。
// 2. invoke(): 実行直前にもう一度フィンガープリントを取り、承認時と違えば（pid が再利用されて
//    別プロセスになった等）kill せずに拒否する。
// 承認・フィンガープリントの埋め込みは cua-driver-core/src/tool.rs の権限チェック側で行われる。
use async_trait::async_trait;
use cua_driver_core::{
    browser::platform::BrowserPlatform,
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;

pub struct KillAppTool;

static DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

fn def() -> &'static ToolDef {
    DEF.get_or_init(|| ToolDef {
        name: "kill_app".into(),
        description: "Force-terminate a process by pid (kill -9 equivalent on macOS / Linux; \
             taskkill /F equivalent on Windows). Use as escalation when the cooperative \
             close path (hotkey cmd+q on macOS, click-the-X on Windows) failed to make \
             the process exit. Unsaved state is lost — prefer the cooperative path first."
            .into(),
        input_schema: serde_json::json!({
            "type": "object",
            "required": ["pid"],
            "properties": {
                "pid": { "type": "integer", "description": "PID of the process to terminate." }
            },
            "additionalProperties": false,
        }),
        read_only: false,
        destructive: true,
        idempotent: true,
        open_world: false,
    })
}

#[async_trait]
impl Tool for KillAppTool {
    fn def(&self) -> &ToolDef {
        def()
    }

    // 【補足】Tool トレイトの既定実装（tool.rs、既定は Ok(None)）を上書きする。
    // adapter_id が "process_control"（プロセス操作の権限アダプター）のときだけ、対象プロセスの
    // フィンガープリントを返す。ここで得た値が承認範囲（scope）として記録され、後で再照合される。
    // `?` 演算子は Err ならその場で return する糖衣構文（Java の throws に近いが例外ではなく戻り値）。
    async fn protected_resource_scope(
        &self,
        adapter_id: &str,
        args: &Value,
    ) -> Result<Option<Value>, String> {
        if adapter_id != "process_control" {
            return Ok(None);
        }
        let pid = args
            .get("pid")
            .and_then(Value::as_i64)
            .filter(|pid| *pid > 0)
            .ok_or_else(|| "kill_app requires a positive integer pid".to_owned())?;
        let fingerprint = crate::browser::MacOsBrowserPlatform::default()
            .process_fingerprint(pid)
            .await
            .map_err(|error| error.message)?;
        Ok(Some(serde_json::json!({
            "kind": "process_instance",
            "fingerprint": fingerprint,
        })))
    }

    async fn invoke(&self, args: Value) -> ToolResult {
        // 【補足】`_protected_process_fingerprint` はクライアントからは渡せない予約引数で、
        // cua-driver-core/src/tool.rs が「このランタイムが起動したプロセス」と証明できたときだけ埋め込む。
        // 存在する場合は今のフィンガープリントと比較し、確認から実行までの間（TOCTOU）に
        // pid が別プロセスへ再利用されていたら kill せず拒否する。
        if let Some(expected) = args.get("_protected_process_fingerprint") {
            let current = match self
                .protected_resource_scope("process_control", &args)
                .await
            {
                Ok(Some(scope)) => scope["fingerprint"].clone(),
                Ok(None) => Value::Null,
                Err(message) => {
                    return stale_process_refusal(message);
                }
            };
            if current != *expected {
                return stale_process_refusal(
                    "the process identity changed at the termination boundary".to_owned(),
                );
            }
        }
        let pid_i = match args.get("pid").and_then(|v| v.as_i64()) {
            Some(p) if p > 0 && p <= i32::MAX as i64 => p as i32,
            Some(_) => {
                return ToolResult::error("kill_app: `pid` must be a positive integer".to_string())
            }
            None => {
                return ToolResult::error(
                    "kill_app: missing required integer field `pid`".to_string(),
                )
            }
        };

        // libc::kill is fast and synchronous; no need to spawn_blocking.
        // Returns 0 on success, -1 on error (errno).
        // SAFETY: SIGKILL (9) is the standard force-kill signal; libc::kill
        // is a thin syscall wrapper with no thread-safety concerns.
        // libc::kill は高速な同期呼び出しなので spawn_blocking は必要ない。
        // 成功時は 0、エラー時は -1 を返し、詳細は errno に入る。SIGKILL（9）は標準の
        // 強制終了シグナルで、libc::kill はスレッドセーフな薄いシステムコールラッパー。
        let rc = unsafe { libc::kill(pid_i, libc::SIGKILL) };
        if rc == 0 {
            ToolResult::text(format!("✅ Sent SIGKILL to pid {pid_i}."))
        } else {
            // Capture errno before any allocation that might overwrite it.
            // メモリ確保などで値が上書きされる前に errno を取得する。
            let err = std::io::Error::last_os_error();
            ToolResult::error(format!(
                "kill_app: kill(pid={pid_i}, SIGKILL) failed: {err}. \
                 The process may not exist, or the daemon lacks permission to signal it \
                 (cross-user or root-owned processes will return EPERM)."
            ))
        }
    }
}

// 【補足】プロセス同一性の再確認に失敗したときの拒否レスポンス。structured に
// status="refused" と code="protected_resource_scope_stale" を入れ、呼び出し側が
// 単なるエラーではなく「安全上の拒否」だと機械的に判別できるようにしている。
fn stale_process_refusal(message: String) -> ToolResult {
    ToolResult::error(message.clone()).with_structured(serde_json::json!({
        "status": "refused",
        "refusal": {
            "code": "protected_resource_scope_stale",
            "message": message,
        }
    }))
}
