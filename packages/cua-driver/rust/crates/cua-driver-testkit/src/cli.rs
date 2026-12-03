//! CLI transport: one `cua-driver call <tool>` process per action, all backed
//! by a shared test-owned daemon.
//!
//! Each shell call is its own process, while tool state and enforcement live in
//! the daemon just as they do in production.
//! Args are piped via **stdin** rather than a positional arg, which the CLI
//! accepts and which dodges PowerShell 5.1's quote-stripping on JSON (see #1637).
//!
//! CLI による通信。テストが所有する共通のデーモンに対して、
//! 操作ごとに `cua-driver call <tool>` を 1 プロセス起動する。
//!
//! シェル呼び出しごとにプロセスを分け、ツールの状態管理と
//! 規則の適用は本番と同じくデーモンが担う。引数は、CLI が
//! 受け付ける**標準入力**からパイプで渡す。位置引数を使うと PowerShell
//! 5.1 が JSON の引用符を取り除いてしまうためである（#1637）。
//!
//! 【補足】このファイルの役割:
//! - テスト用の `Driver` トレイト（driver.rs。Java のインターフェース相当）の CLI 実装。
//!   同じテストを MCP 経由（mcp.rs）と CLI 経由（このファイル）の両方で動かせるようにするためのもの。
//! - 生成時に `TestDaemon::spawn()`（daemon.rs）でテスト専用デーモンを起動し、
//!   `call()` のたびに `cua-driver call <tool> --socket <path>` を子プロセスとして実行する。
//! - `ChildReaper`（reaper.rs）は、テスト終了時に起動した子プロセスを確実に回収する仕組み。

use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::Value;

use crate::daemon::TestDaemon;
use crate::driver::Driver;
use crate::paths::driver_binary;
use crate::reaper::ChildReaper;
use crate::response::ToolResponse;

/// Drives cua-driver over the stateless CLI surface.
///
/// 状態を持たない CLI を通じて cua-driver を操作する。
pub struct CliDriver {
    bin: std::path::PathBuf,
    _reaper: Option<ChildReaper>,
    daemon: Option<TestDaemon>,
}

impl CliDriver {
    pub fn new() -> Self {
        Self::with_daemon_env(&[])
    }

    /// Start a test-owned daemon with explicit immutable startup settings.
    /// This is used for permission-mode and policy tests; tool-call child
    /// processes remain ordinary clients and do not receive these values.
    ///
    /// 起動設定を明示的に固定した、テスト所有のデーモンを起動する。
    /// 権限モードやポリシーのテストに使う。ツールを呼び出す子プロセスは
    /// 通常のクライアントとして動き、これらの値は受け取らない。
    ///
    /// 【補足】バイナリが未ビルドならデーモンを起動せず、available() が false になる。
    /// デーモンの起動に失敗した場合も daemon は None になり、同様にテストはスキップされる。
    pub fn with_daemon_env(env: &[(&str, &str)]) -> Self {
        let bin = driver_binary();
        if !bin.exists() {
            return CliDriver {
                bin,
                _reaper: None,
                daemon: None,
            };
        }
        let mut reaper = ChildReaper::new();
        let daemon = TestDaemon::spawn(&bin, &mut reaper, env);
        CliDriver {
            bin,
            _reaper: Some(reaper),
            daemon,
        }
    }

    /// Whether the driver binary exists (caller should skip the test if not).
    ///
    /// ドライバーのバイナリが存在するかどうか。存在しなければ呼び出し元はテストをスキップする。
    pub fn available(&self) -> bool {
        self.bin.exists() && self.daemon.is_some()
    }

    pub fn daemon_socket(&self) -> Option<&str> {
        self.daemon.as_ref().map(|daemon| daemon.socket.as_str())
    }
}

impl Default for CliDriver {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】call() の流れ:
// 1. デーモンが無ければエラー応答を返す。
// 2. `cua-driver call <tool> --socket <socket>` を起動し、引数 JSON を標準入力に 1 行で書く。
// 3. 終了を待ち、標準出力を JSON として解析できれば structured に入れる。
// 4. 終了コードが非 0 ならエラー扱い。標準出力が空なら標準エラーの内容をメッセージにする。
impl Driver for CliDriver {
    fn call(&mut self, tool: &str, args: Value) -> ToolResponse {
        let Some(daemon) = &self.daemon else {
            return ToolResponse::new(
                "test daemon unavailable".into(),
                Value::Null,
                true,
                Value::Null,
            );
        };
        let mut child = match Command::new(&self.bin)
            .arg("call")
            .arg(tool)
            .args(["--socket", &daemon.socket])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("spawn failed: {e}");
                return ToolResponse::new(msg, Value::Null, true, Value::Null);
            }
        };

        if let Some(mut stdin) = child.stdin.take() {
            let _ = writeln!(stdin, "{}", serde_json::to_string(&args).unwrap());
        }
        let out = match child.wait_with_output() {
            Ok(o) => o,
            Err(e) => {
                let msg = format!("wait failed: {e}");
                return ToolResponse::new(msg, Value::Null, true, Value::Null);
            }
        };

        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        // The CLI prints structuredContent (pretty JSON) or plain text — parse
        // when it's JSON, else keep it as text.
        // CLI が出力するのは structuredContent（整形済み JSON）かプレーンテキスト。
        // JSON なら解析し、それ以外ならテキストのまま保持する。
        let structured = serde_json::from_str::<Value>(&stdout).unwrap_or(Value::Null);
        let is_error = !out.status.success();
        let text = if stdout.is_empty() && is_error {
            stderr
        } else {
            stdout
        };
        ToolResponse::new(text, structured, is_error, Value::Null)
    }
}
