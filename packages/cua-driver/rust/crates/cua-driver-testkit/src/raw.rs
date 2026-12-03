//! Raw JSON-RPC transport — lockstep send/recv with **no** auto-initialize.
//!
//! [`crate::McpDriver`] auto-`initialize`s on spawn and only exposes
//! `tools/call`, which is the right ergonomics for behavior tests. The MCP
//! *protocol* tests need the opposite: drive the `initialize` handshake
//! themselves, send arbitrary methods (`tools/list`, `unknown/method`,
//! malformed frames), and read each raw response line in order. `RawDriver`
//! gives them exactly that, shared across the `protocol_*` test files so they
//! don't each re-implement `send_request`/`read_response`.
//!
//! 生の JSON-RPC を送受信する。要求と応答を一組ずつ扱い、**自動初期化は行わない**。
//!
//! [`crate::McpDriver`] は起動時に `initialize` を自動実行し、
//! `tools/call` だけを公開するので、動作テストに向いている。一方、
//! MCP の*プロトコル*テストは `initialize` のハンドシェイクを自分で進め、
//! 任意のメソッド（`tools/list`、`unknown/method`、あるいは不正な形式の
//! フレーム）を送って未加工の応答を 1 行ずつ順に読み取る必要が
//! ある。`RawDriver` がこの操作を提供するため、各 `protocol_*`
//! テストファイルが `send_request` と `read_response` を再実装せずに済む。

// 【補足】このファイルの役割: 結合テスト用の「低レベル MCP クライアント」。
// cua-driver（PC の画面操作を AI エージェントに提供する MCP サーバー）を子プロセスとして起動し、
// 標準入力に JSON-RPC を 1 行ずつ書き、標準出力から 1 行ずつ応答を読む。
// 主な利用元: crates/cua-driver/tests/protocol_handshake_test.rs、protocol_schema_test.rs など
// `protocol_*` / `policy_*` 系テスト。高レベルな McpDriver（mcp.rs）と違い、
// 初期化ハンドシェイクを含む全メッセージをテスト側が自由に組み立てられる。
// 子プロセスの後始末は reaper.rs の ChildReaper に任せている（Java でいう try-with-resources の
// close に相当する処理を Rust では Drop トレイトで行う）。

use std::io::{BufRead, BufReader, Write};
use std::process::{ChildStdin, ChildStdout, Command, Stdio};

use serde_json::Value;

use crate::daemon::TestDaemon;
use crate::paths::driver_binary;
use crate::reaper::{spawn_in_job, ChildReaper};

/// A spawned cua-driver with raw stdio access and no handshake performed.
/// Killed on drop.
///
/// 標準入出力に直接アクセスできる起動済みの cua-driver。
/// ハンドシェイクは行っておらず、破棄時に終了する。
pub struct RawDriver {
    // 【補足】フィールド名の先頭 `_` は「直接は読まないが、保持しておくこと自体に意味がある」印。
    // RawDriver が破棄（drop）されると、まず _reaper の Drop が子プロセス群を kill し、
    // _daemon（テスト用デーモン）も一緒に片付けられる。Rust の構造体フィールドは宣言順に drop される。
    // _daemon は spawn_direct 系（デーモンを介さない直接実行）では None になる。
    _reaper: ChildReaper,
    _daemon: Option<TestDaemon>,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

impl RawDriver {
    /// Process id of the daemon that owns platform UI state, when this raw
    /// transport is daemon-backed. Linux lifecycle tests use it to inspect
    /// the daemon's kernel thread accounting without relying on `ps` races.
    ///
    /// デーモン経由の通信の場合に、プラットフォームの UI 状態を所有する
    /// デーモンのプロセス ID。Linux のライフサイクルテストは `ps` の
    /// 実行タイミングに左右されず、デーモンのカーネルスレッドの数を調べられる。
    pub fn daemon_pid(&self) -> Option<u32> {
        self._daemon.as_ref().map(|daemon| daemon.pid)
    }

    /// Spawn the driver with piped stdio. Returns `None` (with a skip eprintln)
    /// if the binary isn't built — callers early-return so an un-built binary
    /// skips rather than fails.
    ///
    /// 標準入出力をパイプにしてドライバーを起動する。バイナリが
    /// 未ビルドならスキップを示すメッセージを標準エラーに出し
    /// て `None` を返す。呼び出し元は早期に戻り、テストをスキップする。
    pub fn spawn() -> Option<Self> {
        Self::spawn_daemon_backed(false, &[])
    }

    /// Spawn the daemon-backed driver with an explicit test environment.
    ///
    /// Permission-mode tests use this to model a trusted host's launch-time
    /// configuration without mutating the test process environment.
    ///
    /// 明示したテスト環境を使い、デーモン経由のドライバーを起動する。
    ///
    /// 権限モードのテストが使う。テストプロセスの環境を
    /// 変更せず、信頼済みホストによる起動時設定を再現する。
    pub fn spawn_with_env(env: &[(&str, &str)]) -> Option<Self> {
        Self::spawn_daemon_backed(false, env)
    }

    /// Spawn a daemon-backed raw driver with the certified platform overlay
    /// host enabled. Cursor protocol tests use this deliberately; ordinary
    /// protocol tests keep the no-overlay daemon so they remain headless.
    ///
    /// 検証済みのプラットフォーム用オーバーレイホストを有効にし、デーモン経由でプロトコルを
    /// 直接扱うドライバーを起動する。カーソルのプロトコルテストで明示的に使い、通常の
    /// プロトコルテストではオーバーレイのないデーモンを使ってヘッドレス動作を維持する。
    pub fn spawn_with_overlay() -> Option<Self> {
        Self::spawn_daemon_backed(true, &[])
    }

    /// Spawn an overlay-enabled daemon with explicit trusted launch settings.
    ///
    /// 信頼済みの起動設定を明示して、オーバーレイを有効にしたデーモンを起動する。
    pub fn spawn_with_overlay_and_env(env: &[(&str, &str)]) -> Option<Self> {
        Self::spawn_daemon_backed(true, env)
    }

    fn spawn_daemon_backed(overlay_enabled: bool, env: &[(&str, &str)]) -> Option<Self> {
        // 【補足】デーモン経由で起動する手順:
        //   1. ビルド済みの cua-driver バイナリを探す（無ければ None を返してテストをスキップ扱いにする）
        //   2. TestDaemon（daemon.rs）でデーモンを起動する。UI 状態はこのデーモンが持つ
        //   3. `cua-driver mcp --socket <ソケット>` を起動する。この mcp プロセスは標準入出力の
        //      JSON-RPC をデーモンのソケットへ中継する薄いフロントになる
        //   4. stdin/stdout のパイプを取り出してから、子プロセス本体を reaper に預ける
        // `?` は Option が None なら即座に None を返す演算子（Java の早期 return に相当）。
        // stderr を null に捨てているのは、ログがテスト出力に混ざらないようにするため。
        let bin = driver_binary();
        if !bin.exists() {
            eprintln!("[testkit] driver binary not built at {bin:?} — skipping");
            return None;
        }
        let mut reaper = ChildReaper::new();
        let daemon = if overlay_enabled {
            TestDaemon::spawn_with_overlay(&bin, &mut reaper, env)?
        } else {
            TestDaemon::spawn(&bin, &mut reaper, env)?
        };
        let mut command = Command::new(&bin);
        command
            .args(["mcp", "--socket", &daemon.socket])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = spawn_in_job(&mut command)
            .inspect_err(|e| eprintln!("[testkit] driver spawn failed: {e}"))
            .ok()?;
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        reaper.push(child);
        Some(RawDriver {
            _reaper: reaper,
            _daemon: Some(daemon),
            stdin,
            stdout,
        })
    }

    /// Spawn the platform-default direct MCP runtime without a service.
    ///
    /// Standalone macOS intentionally retains the signed app/service topology,
    /// so this helper is available only where bare `mcp` owns its runtime.
    ///
    /// サービスを介さず、そのプラットフォームで既定の直接実行型 MCP ランタイムを起動する。
    ///
    /// macOS の単独実行では署名済みアプリ／サービス構成を意図的に維持する。そのため、
    /// この補助関数を使えるのは単独の `mcp` がランタイムを所有するプラットフォームに限る。
    #[cfg(not(target_os = "macos"))]
    pub fn spawn_direct() -> Option<Self> {
        Self::spawn_direct_with_args(&["mcp"])
    }

    /// Spawn the explicitly selected direct MCP runtime without a service.
    ///
    /// Unlike [`Self::spawn_direct`], this is available on macOS because the
    /// caller has deliberately opted out of the signed app/service default.
    ///
    /// サービスを介さず、明示的に選択した直接実行型 MCP ランタイムを起動する。
    ///
    /// [`Self::spawn_direct`] とは異なり、呼び出し元が既定の署名済みアプリ
    /// ／サービス構成を意図的に使わない選択をしているため、macOS でも利用できる。
    pub fn spawn_explicit_direct() -> Option<Self> {
        Self::spawn_direct_with_args(&["mcp", "--direct"])
    }

    fn spawn_direct_with_args(args: &[&str]) -> Option<Self> {
        let bin = driver_binary();
        if !bin.exists() {
            eprintln!("[testkit] driver binary not built at {bin:?} — skipping");
            return None;
        }
        let mut reaper = ChildReaper::new();
        // 【補足】直接実行モードではデーモンを使わず、mcp プロセス自身が UI 操作まで担う。
        // テレメトリ（利用統計の送信）はテスト中に外部通信しないよう環境変数で無効化している。
        let mut command = Command::new(&bin);
        command
            .args(args)
            .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = spawn_in_job(&mut command)
            .inspect_err(|e| eprintln!("[testkit] direct driver spawn failed: {e}"))
            .ok()?;
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        reaper.push(child);
        Some(Self {
            _reaper: reaper,
            _daemon: None,
            stdin,
            stdout,
        })
    }

    /// Write one JSON-RPC frame (newline-delimited) and flush.
    ///
    /// 改行区切りの JSON-RPC フレームを 1 件書き込み、フラッシュする。
    // 【補足】MCP の stdio トランスポートは「1 行 = 1 メッセージ」の JSON-RPC。
    // そのため JSON を 1 行に直列化して改行を付け、flush で即座に子プロセスへ届ける
    // （flush しないとバッファに溜まったままになり、recv が永遠に待つことがある）。
    pub fn send(&mut self, req: &Value) {
        writeln!(self.stdin, "{}", serde_json::to_string(req).unwrap()).unwrap();
        let _ = self.stdin.flush();
    }

    /// Read and parse the next response line. Panics on read/parse failure
    /// (a malformed or missing response is a protocol-test failure).
    ///
    /// 次の応答行を読み取って解析する。読み取りや解析に失敗すると
    /// パニックになる。応答の欠落や形式不正はプロトコルテストの失敗である。
    // 【補足】read_line はブロッキング読み取りで、タイムアウトは無い。応答が来ない場合は
    // テストがハングするので、呼び出し側は必ず応答が返る要求の後にだけ recv を呼ぶ前提。
    // 通知（id なしのメッセージ）には応答が返らない点に注意。
    pub fn recv(&mut self) -> Value {
        let mut line = String::new();
        self.stdout
            .read_line(&mut line)
            .expect("read response line");
        serde_json::from_str(line.trim()).expect("parse JSON response")
    }
}
