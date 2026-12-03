//! MCP transport: one long-lived `cua-driver` server over stdio JSON-RPC.
//!
//! MCP による通信。標準入出力で JSON-RPC をやり取りする `cua-driver` サーバーを一つ起動し、接続を保つ。

// 【補足】このファイルの役割: テストから cua-driver を MCP（Model Context Protocol）経由で
// 操作するクライアント `McpDriver` を提供する。
// 構成は「テスト専用デーモン（daemon.rs の TestDaemon）」+「`cua-driver mcp --socket <sock>`
// という標準入出力プロキシ」の 2 プロセス。テストはプロキシの stdin に JSON-RPC を 1 行ずつ書き、
// stdout から 1 行ずつ応答を読む（読み取りは別スレッド → mpsc チャネル経由）。
// 主な利用者は `crates/cua-driver/tests/*.rs` の統合テスト・E2E テストで、
// `Driver` トレイト（driver.rs）を通じて CLI 版（cli.rs の CliDriver）と同じ書き方で使える。
// 環境変数 `CUA_E2E_RECORDINGS_ROOT` があると、テストごとに録画ディレクトリと
// trajectory.json（証跡マニフェスト）を作り、操作の様子を動画として残す。

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::daemon::TestDaemon;
use crate::driver::{BehaviorRecording, Driver};
use crate::paths::driver_binary;
use crate::reaper::{spawn_in_job, ChildReaper};
use crate::response::ToolResponse;
use crate::CALL_TIMEOUT;

/// A spawned cua-driver MCP server. State (e.g. `set_config`) persists for the
/// lifetime of this one connection — which is why config-scope tests drive a
/// single `McpDriver`. The server (and any apps spawned through [`reaper`]) are
/// reaped when this value drops.
///
/// [`reaper`]: McpDriver::reaper
///
/// 起動済みの cua-driver MCP サーバー。`set_config` などの
/// 状態は、この接続が続く間保持される。設定スコープのテストが
/// 一つの `McpDriver` を使い続けるのはこのためである。この値を破棄すると
/// サーバーを終了し、[`reaper`] を使って起動したアプリも回収する。
//
// 【補足】各フィールドの役割:
// - reaper: 起動した子プロセス（デーモン・プロキシ・テスト対象アプリ）を Drop 時にまとめて終了させる。
// - _daemon: テスト専用デーモン。先頭の `_` は「読まないが所有して寿命を保つ」ための Rust の慣習
//   （Java と違い GC ではなく所有権でリソース解放時期が決まるため、保持しておく必要がある）。
// - stdin / rx: プロキシへの書き込み口と、読み取りスレッドから届く応答行の受信口。
// - next_id: JSON-RPC のリクエスト ID。1 は initialize 用なので 2 から始める。
// - recording_dir / recording_started: E2E 録画の保存先と、録画を開始済みかどうか。
pub struct McpDriver {
    reaper: ChildReaper,
    _daemon: Option<TestDaemon>,
    stdin: ChildStdin,
    rx: Receiver<String>,
    next_id: u32,
    recording_dir: Option<PathBuf>,
    recording_started: bool,
}

// 【補足】プロセス内で録画ディレクトリ名を一意にする連番。テストは並列スレッドで動くため
// アトミック変数（Java の AtomicLong 相当）で採番する。
static RECORDING_SEQUENCE: AtomicU64 = AtomicU64::new(1);

impl McpDriver {
    /// Spawn the driver, start the stdout reader thread, and `initialize`.
    /// Returns `None` (with a skip message) if the binary isn't built — the
    /// caller's test should early-return so an un-built binary skips, not fails.
    ///
    /// ドライバーを起動して標準出力の読み取りスレッドを開始し、`initialize` を
    /// 実行する。バイナリが未ビルドならスキップのメッセージとともに `None` を
    /// 返す。呼び出し元は早期に戻り、テストを失敗扱いせずスキップする。
    pub fn spawn() -> Option<Self> {
        Self::spawn_internal(&[], &[], None, false)
    }

    /// Spawn the driver with a stable recording label for artifact naming.
    ///
    /// 成果物の名前に使う録画ラベルを指定してドライバーを起動する。
    pub fn spawn_named(recording_label: &str) -> Option<Self> {
        Self::spawn_internal(&[], &[], Some(recording_label), false)
    }

    /// Spawn a named driver with the native cursor overlay enabled.
    ///
    /// Most testkit daemons disable the overlay so unrelated behavior tests
    /// cannot paint over their own pixel oracles. Cursor-specific E2E tests
    /// opt in through this constructor.
    ///
    /// ネイティブのカーソルオーバーレイを有効にして名前付きドライバーを起動する。
    ///
    /// 多くのテスト用デーモンでは、無関係な動作テストが判定に
    /// 使うピクセルに重ね描きしないよう、オーバーレイを無効にする。
    /// カーソル専用の E2E テストはこのコンストラクターで明示的に有効にする。
    pub fn spawn_named_with_overlay(recording_label: &str) -> Option<Self> {
        Self::spawn_internal(&[], &[], Some(recording_label), true)
    }

    /// Spawn a named driver with environment variables scoped to this child.
    ///
    /// この子プロセスにだけ環境変数を設定し、名前付きドライバーを起動する。
    pub fn spawn_named_with_env(recording_label: &str, env: &[(&str, &str)]) -> Option<Self> {
        Self::spawn_internal(env, &[], Some(recording_label), false)
    }

    /// Spawn the driver with extra environment variables set on the child.
    ///
    /// 追加の環境変数を子プロセスに設定してドライバーを起動する。
    pub fn spawn_with_env(env: &[(&str, &str)]) -> Option<Self> {
        Self::spawn_internal(env, &[], None, false)
    }

    // 【補足】全 spawn_* の共通実装。処理の流れ:
    // 1. 環境変数 CUA_E2E_UNRESTRICTED_GUI があれば、デーモン用に権限モードを unrestricted にする。
    // 2. ドライバーのバイナリが無ければ None（＝テストはスキップ）。
    // 3. args が空なら専用デーモンを起動し、`cua-driver mcp --socket <sock>` をプロキシとして起動。
    //    args があれば（macOS の既存デーモン利用時）その引数でプロキシを起動する。
    // 4. stdout を 1 行ずつ読むスレッドを立て、mpsc チャネルで本体に渡す。
    // 5. MCP の initialize を送り、必要なら録画ディレクトリを準備する。
    // 戻り値の Option は Java の Optional に近い。途中の `?` は None を即座に返す早期 return。
    fn spawn_internal(
        env: &[(&str, &str)],
        args: &[&str],
        recording_label: Option<&str>,
        overlay_enabled: bool,
    ) -> Option<Self> {
        let mut daemon_env = env.to_vec();
        let e2e_unrestricted = std::env::var_os("CUA_E2E_UNRESTRICTED_GUI").is_some();
        let caller_selected_mode = daemon_env
            .iter()
            .any(|(name, _)| *name == "CUA_DRIVER_PERMISSION_MODE");
        if args.is_empty() && e2e_unrestricted && !caller_selected_mode {
            // Canonical GUI behavior runners execute in disposable desktops
            // and opt into this testkit-only switch. Translate it at the
            // daemon boundary so unrelated SDK/runtime tests in the same
            // runner do not inherit product authorization variables.
            // 標準の GUI 動作テスト用ランナーは使い捨てのデスクトップで
            // 実行し、テストキット専用のこのスイッチを明示的に有効にする。
            // デーモン境界で製品の設定に変換することで、同じランナーの
            // 他の SDK／ランタイムテストが製品の認可用環境変数を継承するのを防ぐ。
            daemon_env.extend([
                ("CUA_DRIVER_PERMISSION_MODE", "unrestricted"),
                ("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", "1"),
            ]);
        }
        let bin = driver_binary();
        if !bin.exists() {
            eprintln!("[testkit] driver binary not built at {bin:?} — skipping");
            return None;
        }

        let mut reaper = ChildReaper::new();
        let daemon = if args.is_empty() {
            // Environment that changes tool behavior belongs on the daemon,
            // because the stdio process is now only a transport proxy.
            // 現在、標準入出力のプロセスは通信プロキシにすぎないため、
            // ツールの挙動を変える環境変数はデーモンに設定する。
            Some(if overlay_enabled {
                TestDaemon::spawn_with_overlay(&bin, &mut reaper, &daemon_env)?
            } else {
                TestDaemon::spawn(&bin, &mut reaper, &daemon_env)?
            })
        } else {
            None
        };
        let mut cmd = Command::new(&bin);
        let stderr = if std::env::var_os("CUA_TEST_DRIVER_STDERR").is_some() {
            Stdio::inherit()
        } else {
            Stdio::null()
        };
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(stderr)
            // Product telemetry is default-on, but behavior harnesses should
            // remain deterministic and must not send CI traffic to PostHog.
            // A test that exercises telemetry can explicitly override this
            // through `spawn_with_env` / `spawn_named_with_env` below.
            // 製品のテレメトリは既定で有効だが、動作テストは結果を
            // 再現できるようにし、CI から PostHog に通信してはならない。
            // テレメトリ自体を試すテストでは、下の `spawn_with_env`
            // または `spawn_named_with_env` で明示的に上書きできる。
            .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false");
        if let Some(daemon) = &daemon {
            cmd.args(["mcp", "--socket", &daemon.socket]);
        } else {
            cmd.args(args);
        }
        for (key, value) in &daemon_env {
            cmd.env(key, value);
        }
        let mut driver = spawn_in_job(&mut cmd)
            .inspect_err(|e| eprintln!("[testkit] driver spawn failed: {e}"))
            .ok()?;
        let stdin = driver.stdin.take().unwrap();
        let stdout = driver.stdout.take().unwrap();
        reaper.push(driver);

        // 【補足】stdout の読み取りは別スレッドで行う。本体スレッドで直接 read_line すると
        // ドライバーが無応答のとき永遠にブロックするが、チャネル経由なら recv_timeout で
        // CALL_TIMEOUT（25 秒）を超えたら諦められる。プロセス終了（Ok(0)）か受信側の破棄で終了する。
        let (tx, rx) = channel::<String>();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if tx.send(line.trim().to_string()).is_err() {
                            break;
                        }
                    }
                }
            }
        });

        let mut d = McpDriver {
            reaper,
            _daemon: daemon,
            stdin,
            rx,
            next_id: 2,
            recording_dir: None,
            recording_started: false,
        };
        d.initialize();
        d.prepare_e2e_recording(recording_label);
        Some(d)
    }

    /// macOS GUI harness tests need the installed, TCC-authorized daemon path.
    ///
    /// A raw `target/debug/qwen-cua-driver` MCP process initializes AppKit for the
    /// cursor overlay and can lose Screen Recording-attributed window titles even
    /// when the shell's one-shot `cua-driver call` path can see them. The installed
    /// daemon is the product path agents use, so ignored GUI tests proxy through an
    /// already-running daemon and skip with a clear note when it is absent.
    ///
    /// macOS の GUI ハーネステストでは、インストール済みで TCC の許可を受けたデーモンのパスが必要になる。
    ///
    /// ビルド直後の `target/debug/qwen-cua-driver` を MCP プロセスとして起動すると、
    /// カーソルオーバーレイに AppKit を初期化する。シェルからの単発の `cua-driver call` では
    /// 読めるウィンドウタイトルが、画面収録の許可の帰属によっては取得できなくなる。
    /// エージェントが実際に使うのはインストール済みデーモンなので、通常は無効の GUI テストも
    /// 起動中のデーモンを経由する。存在しなければ理由を示してスキップする。
    #[cfg(target_os = "macos")]
    pub fn spawn_macos_daemon_proxy() -> Option<Self> {
        Self::spawn_macos_daemon_proxy_internal(None)
    }

    /// macOS daemon-proxy variant with a stable recording artifact label.
    ///
    /// macOS でデーモンプロキシを使用し、録画成果物に固定のラベルを付けるバリアント。
    #[cfg(target_os = "macos")]
    pub fn spawn_macos_daemon_proxy_named(recording_label: &str) -> Option<Self> {
        Self::spawn_macos_daemon_proxy_internal(Some(recording_label))
    }

    #[cfg(target_os = "macos")]
    fn spawn_macos_daemon_proxy_internal(recording_label: Option<&str>) -> Option<Self> {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
        let socket = std::env::var("CUA_E2E_MACOS_DAEMON_SOCKET").unwrap_or_else(|_| {
            format!("{home}/Library/Caches/qwen-cua-driver-local/qwen-cua-driver-local.sock")
        });
        if std::os::unix::net::UnixStream::connect(&socket).is_err() {
            eprintln!(
                "[testkit] QwenCuaDriverLocal daemon not listening at {socket} — \
                 run `./scripts/install-local.sh` and `open -n -g -a QwenCuaDriverLocal --args serve`; skipping"
            );
            return None;
        }
        Self::spawn_internal(&[], &["mcp", "--socket", &socket], recording_label, false)
    }

    // 【補足】MCP の初期化ハンドシェイク（id=1 の initialize）。応答の中身は使わず、
    // 1 行受け取るまで（最大 CALL_TIMEOUT）待つだけ。
    fn initialize(&mut self) {
        self.send(serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}
        }));
        let _ = self.rx.recv_timeout(CALL_TIMEOUT);
    }

    // 【補足】JSON-RPC を 1 行の JSON として書き込む（改行区切りのプロトコル）。書き込み失敗は無視し、
    // 応答待ちのタイムアウトとして表面化させる。
    fn send(&mut self, req: Value) {
        let _ = writeln!(self.stdin, "{}", serde_json::to_string(&req).unwrap());
        let _ = self.stdin.flush();
    }

    // 【補足】E2E 録画の下準備。環境変数 CUA_E2E_RECORDINGS_ROOT が無ければ何もしない。
    // 1. ラベル（明示指定かテストスレッド名）+ PID + 連番でディレクトリ名を作る。
    // 2. CI のホステッドランナーのコンソール窓を最小化する（windows_setup.rs）。録画に映り込むのを防ぐ。
    // 3. trajectory.json に behavior_video.status = "pending" を書く。
    //    実際の録画開始は、テストアプリの準備後に start_behavior_recording() で行う。
    // コンソール最小化の失敗は、マニフェストに記録したうえでパニックにする（証跡が汚れるため）。
    fn prepare_e2e_recording(&mut self, explicit_label: Option<&str>) {
        let Some(root) = std::env::var_os("CUA_E2E_RECORDINGS_ROOT") else {
            return;
        };
        let sequence = RECORDING_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let thread_name = std::thread::current()
            .name()
            .unwrap_or("unnamed-test")
            .to_owned();
        let label = recording_label(explicit_label.unwrap_or(&thread_name));
        let output_dir =
            PathBuf::from(root).join(format!("{label}-pid{}-{sequence:03}", std::process::id()));
        std::fs::create_dir_all(&output_dir).unwrap_or_else(|error| {
            panic!("could not prepare E2E recording directory for {thread_name}: {error}")
        });
        let runner_console = crate::windows_setup::minimize_hosted_runner_console();
        let runner_console_status = runner_console.as_deref().unwrap_or("error");
        let manifest = serde_json::json!({
            "schema": "cua-e2e-trajectory/v1",
            "label": label,
            "rust_test_thread": thread_name,
            "process_id": std::process::id(),
            "sequence": sequence,
            "behavior_video": {
                "status": "pending",
                "baseline_settle_ms": 300
            },
            "hosted_runner_console": {
                "status": runner_console_status
            }
        });
        std::fs::write(
            output_dir.join("trajectory.json"),
            serde_json::to_vec_pretty(&manifest).unwrap_or_default(),
        )
        .expect("write prepared E2E trajectory manifest");
        eprintln!(
            "[testkit] prepared E2E evidence directory {}",
            output_dir.display()
        );
        self.recording_dir = Some(output_dir);
        if let Err(error) = runner_console {
            panic!("hosted-runner console cleanup failed before fixture setup: {error}");
        }
    }

    /// Begin the behavioral clip after fixture readiness and foreground or
    /// background posture have been established. The settle interval gives
    /// the video backend time to encode a visible baseline before dispatch.
    ///
    /// テストアプリの準備が整い、前面または背面という配置が確定した
    /// 時点で動作の録画を開始する。操作を送る前に安定時間を置き、
    /// 映像バックエンドが初期状態を記録できるようにする。
    pub fn start_behavior_recording(&mut self) {
        let Some(output_dir) = self.recording_dir.clone() else {
            return;
        };
        if self.recording_started {
            return;
        }
        let response = self.call(
            "start_recording",
            serde_json::json!({
                "output_dir": output_dir.to_string_lossy(),
                "record_video": true
            }),
        );
        let video_active = response.structured()["video_active"]
            .as_bool()
            .unwrap_or(false);
        if response.is_error() || !video_active {
            update_behavior_video_status(&output_dir, "error");
            panic!(
                "E2E behavioral video did not start after setup: {}; structured={}",
                response.text(),
                response.structured()
            );
        }
        self.recording_started = true;
        update_behavior_video_status(&output_dir, "started");
        std::thread::sleep(Duration::from_millis(300));
        mark_behavior_video_baseline_ready(&output_dir);
        eprintln!(
            "[testkit] behavioral E2E video started at {}",
            output_dir.display()
        );
    }

    // 【補足】Drop 時に呼ばれ、録画を終了して結果を trajectory.json に記録する。
    // - 録画開始前に終わった（準備段階で失敗した）場合は recording-error.txt を残すだけ。
    // - stop_recording の応答が成功し、recording.mp4 が空でなければ "finalized"。
    // - それ以外は "error" とし、理由を recording-error.txt に書く。
    // Drop 中なのでパニックはせず、成果物ファイルで失敗を伝える。
    fn stop_e2e_recording(&mut self) {
        let Some(output_dir) = self.recording_dir.take() else {
            return;
        };
        if !self.recording_started {
            let message = "E2E behavioral video boundary was never reached; fixture setup or posture failed before capture";
            eprintln!("[testkit] {message}");
            let _ = std::fs::write(output_dir.join("recording-error.txt"), message);
            return;
        }
        let response = self.call("stop_recording", serde_json::json!({}));
        let video_path = output_dir.join("recording.mp4");
        let valid_video = !response.is_error()
            && response.structured()["last_video_path"].as_str().is_some()
            && std::fs::metadata(&video_path)
                .map(|metadata| metadata.len() > 0)
                .unwrap_or(false);
        if valid_video {
            update_behavior_video_status(&output_dir, "finalized");
            eprintln!("[testkit] finalized E2E video at {}", video_path.display());
            return;
        }

        let message = format!(
            "E2E video failed to finalize at {}: {}",
            video_path.display(),
            response.text()
        );
        eprintln!("[testkit] {message}");
        update_behavior_video_status(&output_dir, "error");
        let _ = std::fs::create_dir_all(&output_dir);
        let _ = std::fs::write(output_dir.join("recording-error.txt"), message);
    }

    /// Mutable access to the child reaper, e.g. to launch a target app whose
    /// lifetime should be tied to this driver.
    ///
    /// 子プロセスの回収処理を変更可能な形で参照する。たとえば、この
    /// ドライバーの終了時に一緒に終了させる対象アプリを起動するのに使う。
    pub fn reaper(&mut self) -> &mut ChildReaper {
        &mut self.reaper
    }

    /// Directory for this driver's active per-cell recording, when enabled.
    ///
    /// 録画が有効な場合に、このドライバーが現在のテストケースの録画を保存するディレクトリ。
    pub fn recording_dir(&self) -> Option<&std::path::Path> {
        self.recording_dir.as_deref()
    }

    /// Poll `list_windows` until a window of `pid` whose title contains
    /// `title_substr` appears (up to ~12s). Returns `(window_id, title)`.
    /// Replaces the per-file `find_harness_window` helper.
    ///
    /// `pid` のウィンドウのうちタイトルに `title_substr` を含むものが
    /// 現れるまで `list_windows` を繰り返す（最大約 12 秒）。`(window_id, title)` を
    /// 返す。テストファイルごとにあった `find_harness_window` の代わりに使う。
    pub fn find_window(&mut self, pid: i64, title_substr: &str) -> Option<(u64, String)> {
        let deadline = Instant::now() + Duration::from_secs(12);
        loop {
            let r = self.call("list_windows", serde_json::json!({ "pid": pid }));
            if let Some(wins) = r.structured()["windows"].as_array() {
                for w in wins {
                    if w["pid"].as_i64() != Some(pid) {
                        continue;
                    }
                    let title = w["title"].as_str().unwrap_or("");
                    if title.contains(title_substr) {
                        return Some((w["window_id"].as_u64()?, title.to_string()));
                    }
                }
            }
            if Instant::now() >= deadline {
                return None;
            }
            std::thread::sleep(Duration::from_millis(150));
        }
    }

    /// Raw JSON-RPC response envelope, for the rare assertion needing it.
    ///
    /// 応答の外枠自体を検証する場合のための、生の JSON-RPC エンベロープ。
    // 【補足】MCP の tools/call を送り、応答 1 行を待つ。応答が壊れた JSON やタイムアウトの場合も
    // パニックせず `{"error": ...}` を返すので、呼び出し側（ToolResponse::from_mcp）でエラーとして扱える。
    // 【注意】ID の照合はしていない。1 リクエストずつ同期的に待つ前提のため、前の呼び出しが
    // タイムアウトした後に遅れて届いた応答を次の呼び出しが受け取る可能性がある。【推測】
    pub fn call_raw(&mut self, tool: &str, args: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        self.send(serde_json::json!({
            "jsonrpc": "2.0", "id": id, "method": "tools/call",
            "params": { "name": tool, "arguments": args }
        }));
        match self.rx.recv_timeout(CALL_TIMEOUT) {
            Ok(line) => serde_json::from_str(&line)
                .unwrap_or_else(|_| serde_json::json!({ "error": format!("bad json: {line}") })),
            Err(_) => serde_json::json!({
                "error": format!("TIMEOUT (>{}s) on {tool}", CALL_TIMEOUT.as_secs())
            }),
        }
    }
}

// 【補足】Drop は Java の try-with-resources の close() に近く、値がスコープを抜けると自動で呼ばれる。
// 先に録画を確定させ、その後フィールドの Drop（ChildReaper による子プロセス終了）が走る。
impl Drop for McpDriver {
    fn drop(&mut self) {
        self.stop_e2e_recording();
    }
}

// 【補足】テスト名をファイル名に使える形に変換する。英数字と `-` `_` `.` 以外は `-` に置き換え、
// 前後の `-` を除き、最大 96 文字に切り詰める。空になったら "unnamed-test"。
// 例: "module::test name/windows" → "module--test-name-windows"
fn recording_label(name: &str) -> String {
    let label: String = name
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.') {
                character
            } else {
                '-'
            }
        })
        .collect();
    let label = label.trim_matches('-');
    if label.is_empty() {
        "unnamed-test".to_owned()
    } else {
        label.chars().take(96).collect()
    }
}

impl Driver for McpDriver {
    fn call(&mut self, tool: &str, args: Value) -> ToolResponse {
        ToolResponse::from_mcp(self.call_raw(tool, args))
    }
}

impl BehaviorRecording for McpDriver {
    fn start_behavior_recording(&mut self) {
        McpDriver::start_behavior_recording(self);
    }
}

// 【補足】trajectory.json の behavior_video.status を更新し、状態に応じた時刻（UNIX ミリ秒）を記録する。
// 読み書きに失敗しても黙って戻る（証跡の更新失敗でテスト自体を落とさないため）。
fn update_behavior_video_status(output_dir: &std::path::Path, status: &str) {
    let path = output_dir.join("trajectory.json");
    let Ok(bytes) = std::fs::read(&path) else {
        return;
    };
    let Ok(mut manifest) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    manifest["behavior_video"]["status"] = Value::String(status.to_owned());
    let timestamp_field = match status {
        "started" => Some("started_at_unix_ms"),
        "finalized" => Some("finalized_at_unix_ms"),
        "error" => Some("error_at_unix_ms"),
        _ => None,
    };
    if let Some(field) = timestamp_field {
        manifest["behavior_video"][field] = Value::from(unix_ms());
    }
    let _ = std::fs::write(
        path,
        serde_json::to_vec_pretty(&manifest).unwrap_or_default(),
    );
}

// 【補足】録画開始後の安定待ち（300ms）が終わった時刻を記録する。動画のどこからが
// 「操作前の初期状態」として使えるかを後段の証跡解析が判断するための目印。【推測】
fn mark_behavior_video_baseline_ready(output_dir: &std::path::Path) {
    let path = output_dir.join("trajectory.json");
    let Ok(bytes) = std::fs::read(&path) else {
        return;
    };
    let Ok(mut manifest) = serde_json::from_slice::<Value>(&bytes) else {
        return;
    };
    manifest["behavior_video"]["baseline_ready_at_unix_ms"] = Value::from(unix_ms());
    let _ = std::fs::write(
        path,
        serde_json::to_vec_pretty(&manifest).unwrap_or_default(),
    );
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::recording_label;

    // 【補足】記号を含むテスト名がファイル名として安全な形になること、
    // 記号だけの名前は "unnamed-test" になることを確認する。
    #[test]
    fn recording_label_is_artifact_safe() {
        assert_eq!(
            recording_label("module::test name/windows"),
            "module--test-name-windows"
        );
        assert_eq!(recording_label("///"), "unnamed-test");
        // 【補足】上の "///" は文字列リテラルで、コメントではない。
    }
}
