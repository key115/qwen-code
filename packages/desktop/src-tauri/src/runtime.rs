use command_group::{CommandGroup, GroupChild};
use rand::RngCore;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use url::Url;

// 【補足】このファイルの役割: デスクトップアプリ（Tauri）に同梱した Node.js ランタイムで `qwen serve` デーモンを
// 子プロセスとして起動・監視・停止する。
// - main.rs の start_runtime_async() が resolve_workspace() でワークスペースを正規化し、DesktopRuntime::start() を呼ぶ。
// - デーモンは 127.0.0.1 のランダムポート（--port 0）で待ち受け、標準出力の "qwen serve listening on <URL>" 行で URL を知らせる。
// - 起動確認は「待ち受け URL の受信」→「/health?deep=true が status:ok を返す」の 2 段階で、全体の上限は 45 秒。
// - 認証用のランダムトークンを環境変数 QWEN_SERVER_TOKEN でデーモンに渡し、WebView には URL フラグメント（#token=...）で渡す。
// - 子プロセスはプロセスグループ（command_group クレート）で起動し、停止時はグループごと kill する。
// - 監視スレッドが予期しない終了を "runtime-process-stopped" イベントで main.rs に通知する。
// 【補足】Rust の Arc<Mutex<T>> は Java の「スレッド間で共有する参照 + synchronized」に近い。
// lock() が Err（poisoned: ロック保持中のスレッドが panic した）でも into_inner() で中身を使い続ける書き方が繰り返し出てくる。

// 【補足】LISTEN_PREFIX はデーモンが標準出力に出す待ち受け通知行の接頭辞（parse_listening_url で使う）。
// STARTUP_TIMEOUT は起動全体（待ち受け + ヘルスチェック）の上限、HEALTH_* はヘルスチェックの再試行間隔と 1 回の要求の上限、
// FAILURE_OUTPUT_LIMIT は起動失敗のエラーメッセージに添えるランタイム出力の上限（16 KiB）。
// NEXT_RUNTIME_ID はランタイムごとの連番。main.rs の "runtime-process-stopped" リスナーが、
// 現在のランタイムと ID を比べて古いランタイムの終了通知を無視するのに使う。
const LISTEN_PREFIX: &str = "qwen serve listening on ";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(45);
const HEALTH_RETRY_INTERVAL: Duration = Duration::from_millis(100);
const HEALTH_REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const FAILURE_OUTPUT_LIMIT: usize = 16 * 1024;
static NEXT_RUNTIME_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

// 【補足】"runtime-process-stopped" イベントのペイロード。serde の rename_all により JSON では runtimeId になる。
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeStopped {
    runtime_id: u64,
    status: String,
}

// 【補足】起動済みのデーモン 1 つを表す。child は起動待ち中のハンドル（main.rs の PendingRuntime）と共有され、
// stopping は「意図的な停止」を示すフラグで、monitor_runtime が終了イベントを送るかの判断に使う。
// 下の Drop 実装により、値が破棄されるとデーモンも停止する（RAII。Java の try-with-resources の close に近い）。
pub struct DesktopRuntime {
    id: u64,
    pub base_url: Url,
    token: String,
    child: Arc<Mutex<Option<GroupChild>>>,
    stopping: Arc<AtomicBool>,
}

impl DesktopRuntime {
    pub fn id(&self) -> u64 {
        self.id
    }

    // 【補足】デーモンを起動し、待ち受けとヘルスチェックが成功するまでブロックする（main.rs の start_runtime_async が
    // spawn_blocking のスレッドから呼ぶ）。手順:
    // 1. 同梱 node とエントリースクリプトを解決し、トークンを生成して環境変数に設定する
    // 2. プロセスグループで起動し、stdout/stderr を読むスレッドを起動する
    // 3. on_spawned で子のハンドルを呼び出し元へ渡す（FnOnce は一度だけ呼べるクロージャ型）
    // 4. wait_for_listening で起動完了を待ち、失敗したら子を停止して Err を返す
    // 5. 終了監視スレッド（monitor_runtime）を起動する
    // 途中で失敗した場合はどの段階でも子プロセスを停止してから Err を返し、デーモンを取り残さない。
    pub fn start(
        app: &AppHandle,
        workspace: &Path,
        log_path: &Path,
        on_spawned: impl FnOnce(Arc<Mutex<Option<GroupChild>>>, Arc<AtomicBool>),
    ) -> Result<Self, String> {
        let id = NEXT_RUNTIME_ID.fetch_add(1, Ordering::Relaxed);
        let layout = RuntimeLayout::resolve(app)?;
        // Callers pass a workspace already resolved by resolve_workspace.
        // 呼び出し元が resolve_workspace で解決したワークスペースを渡す。
        let token = random_token();
        let mut command = Command::new(&layout.node);
        command
            .arg(&layout.entry)
            .args(runtime_arguments(workspace))
            .current_dir(workspace)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("QWEN_CODE_DESKTOP", "1")
            .env("QWEN_SERVER_TOKEN", &token);
        // macOS GUI apps inherit launchd's minimal PATH, which hides user
        // tooling (gh, docker, Homebrew, CLIs in ~/.local/bin) from the
        // daemon's shell subprocesses; prepend the standard locations.
        // macOS の GUI アプリは launchd の最小限の PATH を継承する。デーモンの子シェルから gh、docker、
        // Homebrew や ~/.local/bin の CLI が見つかるよう、標準的なパスを前に追加する。
        apply_daemon_path_env(&mut command);

        let mut child = spawn_runtime_group(&mut command)
            .map_err(|error| format!("Failed to start bundled Qwen Code runtime: {error}"))?;
        let Some(stdout) = child.inner().stdout.take() else {
            stop_runtime_child(&mut child);
            return Err("Bundled runtime stdout was not captured.".to_string());
        };
        let Some(stderr) = child.inner().stderr.take() else {
            stop_runtime_child(&mut child);
            return Err("Bundled runtime stderr was not captured.".to_string());
        };
        let failure_output = Arc::new(Mutex::new(String::new()));
        let log = match open_log(log_path) {
            Ok(log) => Arc::new(Mutex::new(log)),
            Err(error) => {
                stop_runtime_child(&mut child);
                return Err(error);
            }
        };
        // 【補足】mpsc チャネル: stdout 読み取りスレッドが待ち受け URL を送り、wait_for_listening が受け取る（Java の BlockingQueue に近い）。
        let (listen_sender, listen_receiver) = std::sync::mpsc::channel();
        capture_stdout(
            stdout,
            Arc::clone(&failure_output),
            Arc::clone(&log),
            listen_sender,
        );
        capture_stderr(stderr, Arc::clone(&failure_output), log);

        // Share the child before blocking on startup so a concurrent stop
        // (app exit, restart, or a newer start) can kill an in-flight daemon
        // instead of orphaning it in its own process group.
        // 起動完了を待つ前に子のハンドルを共有する。アプリの終了や再起動、新しい起動要求と重なっても、
        // 起動途中のデーモンをグループに残さず停止できる。
        let child = Arc::new(Mutex::new(Some(child)));
        let stopping = Arc::new(AtomicBool::new(false));
        on_spawned(Arc::clone(&child), Arc::clone(&stopping));

        let base_url = match wait_for_listening(&child, listen_receiver, &token, &failure_output) {
            Ok(url) => url,
            Err(error) => {
                stop_runtime_handle(&child);
                return Err(error);
            }
        };
        monitor_runtime(app.clone(), id, Arc::clone(&child), Arc::clone(&stopping));

        Ok(Self {
            id,
            base_url,
            token,
            child,
            stopping,
        })
    }

    // 【補足】stopping を先に立てることで、monitor_runtime が意図的な停止を異常終了として通知しないようにする。
    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        stop_runtime_handle(&self.child);
    }

    pub fn base_url(&self) -> &Url {
        &self.base_url
    }

    // 【補足】トークンを URL フラグメント（#token=...）に入れた Web Shell の URL。フラグメントは HTTP リクエストで送信されず、
    // Web Shell 側（packages/web-shell/client/config/daemon.ts）が読み取って保存する。main.rs が WebView をこの URL へ遷移させる。
    pub fn authenticated_web_url(&self) -> Url {
        let mut url = self.base_url.clone();
        url.set_fragment(Some(&format!("token={}", self.token)));
        url
    }
}

impl Drop for DesktopRuntime {
    fn drop(&mut self) {
        self.stop();
    }
}

// Spawns the runtime child in its own process group. On Windows the bundled
// Node.js binary is a console application, so creating it from the desktop
// (a GUI application) without `CREATE_NO_WINDOW` allocates a visible terminal
// window for it, and closing that window stops the runtime (#9043). The flag
// must be set through the group builder: `group_spawn` replaces the command's
// creation flags with the builder's own.
// ランタイムを独立したプロセスグループで起動する。Windows の同梱 Node.js はコンソールアプリなので、
// GUI から CREATE_NO_WINDOW なしで起動すると端末が現れ、その端末を閉じるとランタイムも停止する（#9043）。
// group_spawn はコマンドの作成フラグをビルダーの値で置き換えるため、フラグはグループのビルダーに設定する。
#[cfg(windows)]
fn spawn_runtime_group(command: &mut Command) -> std::io::Result<GroupChild> {
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    command.group().creation_flags(CREATE_NO_WINDOW).spawn()
}

#[cfg(not(windows))]
fn spawn_runtime_group(command: &mut Command) -> std::io::Result<GroupChild> {
    command.group_spawn()
}

// 【補足】同梱ランタイムのファイル配置（node 実行ファイルと cli-entry.js）。resolve() は
// 環境変数 QWEN_DESKTOP_RUNTIME_DIR → デバッグビルドならソースツリーの ../runtime/qwen-code → リリースなら Tauri のリソースディレクトリ
// の順にルートを決め、両方のファイルが存在することを確認する。
struct RuntimeLayout {
    node: PathBuf,
    entry: PathBuf,
}

impl RuntimeLayout {
    fn resolve(app: &AppHandle) -> Result<Self, String> {
        let root = if let Some(path) = std::env::var_os("QWEN_DESKTOP_RUNTIME_DIR") {
            PathBuf::from(path)
        } else if cfg!(debug_assertions) {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("runtime")
                .join("qwen-code")
        } else {
            app.path()
                .resource_dir()
                .map_err(|error| format!("Failed to resolve desktop resources: {error}"))?
                .join("runtime")
                .join("qwen-code")
        };
        let (node, entry) = layout_from_root(root);
        require_file(&node, "Node.js runtime")?;
        require_file(&entry, "Qwen Code runtime entry")?;
        Ok(Self { node, entry })
    }
}

fn layout_from_root(root: PathBuf) -> (PathBuf, PathBuf) {
    let node = if cfg!(windows) {
        root.join("node").join("node.exe")
    } else {
        root.join("node").join("bin").join("node")
    };
    let entry = root.join("lib").join("cli-entry.js");
    // Tauri's resource_dir() returns `\\?\` verbatim paths on Windows, and
    // Node's entry-script resolution cannot handle that prefix (#8929).
    // Windows 版 Tauri の resource_dir() は `\\?\` で始まるパスを返すが、Node はこの接頭辞付きでエントリースクリプトを解決できない（#8929）。
    (
        dunce::simplified(&node).to_path_buf(),
        dunce::simplified(&entry).to_path_buf(),
    )
}

fn require_file(path: &Path, description: &str) -> Result<(), String> {
    if path.is_file() {
        return Ok(());
    }
    Err(format!("{description} is missing at {}", path.display()))
}

// 【補足】dunce で除去できなかった Windows の拡張長パス（\\?\ 形式。UNC 共有、260 文字超のパスなど）を拒否する。
fn ensure_supported_workspace_path(path: &Path) -> Result<(), String> {
    if matches!(
        path.components().next(),
        Some(Component::Prefix(prefix)) if prefix.kind().is_verbatim()
    ) {
        return Err(format!(
            "Desktop workspace path uses an unsupported Windows extended-length form: {}. Choose a local drive path; network (UNC) shares, paths over 260 characters, and names ending in a dot or space are not supported.",
            path.display()
        ));
    }
    Ok(())
}

// 【補足】設定されたワークスペースを正規化（シンボリックリンク解決・絶対パス化）し、ディレクトリであることを確認する。
// main.rs の start_runtime_async() から呼ばれ、結果は設定に保存されて DesktopRuntime::start() に渡される。
pub(crate) fn resolve_workspace(configured: &Path) -> Result<PathBuf, String> {
    // dunce::canonicalize strips the Windows `\\?\` prefix when safe (#8615).
    // dunce::canonicalize は安全に変換できる場合に Windows の `\\?\` 接頭辞を取り除く（#8615）。
    let workspace = dunce::canonicalize(configured).map_err(|error| {
        format!(
            "Failed to resolve desktop workspace {}: {error}",
            configured.display()
        )
    })?;
    ensure_supported_workspace_path(&workspace)?;
    if workspace.is_dir() {
        Ok(workspace)
    } else {
        Err(format!(
            "Desktop workspace is not a directory: {}",
            workspace.display()
        ))
    }
}

// 【補足】32 バイトの暗号学的乱数を 16 進文字列（64 文字）にした認証トークン。起動ごとに作り直す。
fn random_token() -> String {
    use std::fmt::Write as _;
    let mut bytes = [0_u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    let mut token = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(token, "{byte:02x}");
    }
    token
}

// 【補足】stdout を行単位で読むスレッドを起動する。各行を起動失敗用バッファとログファイルに書き、待ち受け通知行なら URL をチャネルへ送る。
// プロセス終了で stdout が閉じるとループが終わり、送信側が破棄されるので受信側は Disconnected になる。
fn capture_stdout(
    stdout: impl Read + Send + 'static,
    failure_output: Arc<Mutex<String>>,
    log: Arc<Mutex<File>>,
    listen_sender: std::sync::mpsc::Sender<Url>,
) {
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            append_failure_output(&failure_output, &line);
            append_log(&log, "stdout", &line);
            if let Some(url) = parse_listening_url(&line) {
                let _ = listen_sender.send(url);
            }
        }
    });
}

fn capture_stderr(
    stderr: impl Read + Send + 'static,
    failure_output: Arc<Mutex<String>>,
    log: Arc<Mutex<File>>,
) {
    thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            append_failure_output(&failure_output, &line);
            append_log(&log, "stderr", &line);
        }
    });
}

// 【補足】起動失敗時のメッセージ用に出力を最大 FAILURE_OUTPUT_LIMIT バイトまで貯める。
// UTF-8 の文字境界（is_char_boundary）まで戻して切り詰め、マルチバイト文字の途中で切らない（&line[..end] は境界外だと panic するため）。
fn append_failure_output(output: &Mutex<String>, line: &str) {
    let mut output = match output.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if output.len() >= FAILURE_OUTPUT_LIMIT {
        return;
    }
    let remaining = FAILURE_OUTPUT_LIMIT - output.len();
    let mut end = line.len().min(remaining);
    while end > 0 && !line.is_char_boundary(end) {
        end -= 1;
    }
    if end == 0 {
        return;
    }
    output.push_str(&line[..end]);
    if output.len() < FAILURE_OUTPUT_LIMIT {
        output.push('\n');
    }
}

// 【補足】ランタイムのログファイルを追記モードで開く（親ディレクトリがなければ作成する）。
fn open_log(path: &Path) -> Result<File, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create desktop log directory: {error}"))?;
    }
    File::options()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|error| format!("Failed to open desktop runtime log: {error}"))
}

// 【補足】プロセスグループ全体を kill し、wait で回収（reap）してゾンビプロセスを残さない。エラーは無視する。
fn stop_runtime_child(child: &mut GroupChild) {
    let _ = child.kill();
    let _ = child.wait();
}

// Kills and reaps the child behind a shared startup/runtime handle. The
// `Option::take` makes concurrent stops (pending stop vs `DesktopRuntime::stop`)
// idempotent: whichever runs first owns the kill.
// 起動中・稼働中で共有するハンドルの子を停止して回収する。Option::take により、
// 起動待ちの停止要求と DesktopRuntime::stop が重なっても最初の呼び出しだけが子を停止する。
pub(crate) fn stop_runtime_handle(child: &Mutex<Option<GroupChild>>) {
    let taken = match child.lock() {
        Ok(mut guard) => guard.take(),
        Err(poisoned) => poisoned.into_inner().take(),
    };
    if let Some(mut child) = taken {
        stop_runtime_child(&mut child);
    }
}

fn append_log(log: &Mutex<File>, stream: &str, line: &str) {
    let mut log = match log.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let _ = writeln!(log, "[{stream}] {line}");
    let _ = log.flush();
}

// 【補足】250ms ごとに子プロセスの終了を try_wait（非ブロッキング）で確認する監視スレッド。
// - stopping が立っていれば（意図的な停止）何もせず終わる
// - 共有ハンドルが空なら（別の停止処理が子を取り出した）終わる
// - 終了していたらグループに残ったプロセスを kill し、意図的な停止でなければ "runtime-process-stopped" を main.rs へ送る
fn monitor_runtime(
    app: AppHandle,
    id: u64,
    child: Arc<Mutex<Option<GroupChild>>>,
    stopping: Arc<AtomicBool>,
) {
    thread::spawn(move || loop {
        thread::sleep(Duration::from_millis(250));
        if stopping.load(Ordering::SeqCst) {
            return;
        }
        let exit = {
            let mut guard = match child.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            let Some(process) = guard.as_mut() else {
                return;
            };
            match process.try_wait() {
                Ok(Some(status)) => {
                    if let Some(mut process) = guard.take() {
                        let _ = process.kill();
                    }
                    Some(status.to_string())
                }
                Ok(None) => None,
                Err(error) => {
                    if let Some(mut process) = guard.take() {
                        let _ = process.kill();
                    }
                    Some(format!("failed to inspect daemon: {error}"))
                }
            }
        };
        if let Some(status) = exit {
            if !stopping.load(Ordering::SeqCst) {
                let _ = app.emit(
                    "runtime-process-stopped",
                    RuntimeStopped {
                        runtime_id: id,
                        status,
                    },
                );
            }
            return;
        }
    });
}

// 【補足】"qwen serve listening on http://127.0.0.1:<port> (...)" の行から URL を取り出す。
// 安全のため http かつ 127.0.0.1（ループバック）の URL だけを受け付け、それ以外は None を返す。
fn parse_listening_url(line: &str) -> Option<Url> {
    let rest = line.strip_prefix(LISTEN_PREFIX)?;
    let raw_url = rest.split_whitespace().next()?;
    let url = Url::parse(raw_url).ok()?;
    if url.scheme() == "http" && url.host_str() == Some("127.0.0.1") {
        Some(url)
    } else {
        None
    }
}

// 【補足】起動待ち中の子プロセスの状態。Running（実行中）、Exited（終了済み。終了ステータス付き）、Stopped（下記）。
enum StartupChildState {
    Running,
    Exited(String),
    // A concurrent stop took the child out of the shared handle while startup
    // was still in flight.
    // 起動が完了する前に、並行する停止処理が共有ハンドルから子を取り出した。
    Stopped,
}

fn startup_child_state(child: &Mutex<Option<GroupChild>>) -> Result<StartupChildState, String> {
    let mut guard = match child.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    let Some(process) = guard.as_mut() else {
        return Ok(StartupChildState::Stopped);
    };
    match process.try_wait() {
        Ok(Some(status)) => Ok(StartupChildState::Exited(status.to_string())),
        Ok(None) => Ok(StartupChildState::Running),
        Err(error) => Err(format!("Failed to inspect bundled runtime: {error}")),
    }
}

// 【補足】起動の第 1 段階。子の状態を確認しながら、100ms ずつ待ち受け URL の受信を待つ。受信したら第 2 段階の wait_for_health へ進む。
// 子の終了・停止、stdout のクローズ、締め切り超過はいずれも（貯めた出力を添えた）エラーにする。
fn wait_for_listening(
    child: &Mutex<Option<GroupChild>>,
    listen_receiver: std::sync::mpsc::Receiver<Url>,
    token: &str,
    failure_output: &Mutex<String>,
) -> Result<Url, String> {
    let deadline = Instant::now() + STARTUP_TIMEOUT;
    loop {
        match startup_child_state(child)? {
            StartupChildState::Running => {}
            StartupChildState::Exited(status) => {
                return Err(startup_error(
                    &format!("Bundled runtime exited with status {status}."),
                    failure_output,
                ));
            }
            StartupChildState::Stopped => {
                return Err(startup_error(
                    "Runtime startup was stopped before the daemon was ready.",
                    failure_output,
                ));
            }
        }
        match listen_receiver.recv_timeout(HEALTH_RETRY_INTERVAL) {
            Ok(url) => return wait_for_health(child, url, token, deadline, failure_output),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(startup_error(
                    "Bundled runtime closed stdout before reporting its listening URL.",
                    failure_output,
                ));
            }
        }
        if Instant::now() >= deadline {
            return Err(startup_error(
                "Timed out waiting for the bundled runtime to listen.",
                failure_output,
            ));
        }
    }
}

fn wait_for_health(
    child: &Mutex<Option<GroupChild>>,
    base_url: Url,
    token: &str,
    deadline: Instant,
    failure_output: &Mutex<String>,
) -> Result<Url, String> {
    // `?deep=true` matters: the serve fast path answers a shallow `/health`
    // from its bootstrap app before the real runtime (and the Web Shell) is
    // mounted. Deep health stays 503 (`reason: "bootstrap"`) until the
    // runtime app is ready, so navigating after a 200 cannot race into the
    // deferred-runtime window.
    // 簡易の /health はランタイムや Web Shell のマウント前にも起動用アプリが応答する。
    // ?deep=true は準備完了まで 503（reason: "bootstrap"）を返すので、200 を受け取ってからなら画面を開ける。
    let health_url = base_url
        .join("health?deep=true")
        .map_err(|error| format!("Failed to construct runtime health URL: {error}"))?;
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(HEALTH_REQUEST_TIMEOUT))
        .build()
        .into();
    while Instant::now() < deadline {
        match startup_child_state(child)? {
            StartupChildState::Running => {}
            StartupChildState::Exited(status) => {
                return Err(startup_error(
                    &format!("Bundled runtime exited with status {status}."),
                    failure_output,
                ));
            }
            StartupChildState::Stopped => {
                return Err(startup_error(
                    "Runtime startup was stopped before the daemon was ready.",
                    failure_output,
                ));
            }
        }
        // 【補足】起動時に渡したトークンで Bearer 認証し、本文に "status":"ok" が含まれれば準備完了とみなす。
        // 接続エラーや 503 の間は HEALTH_RETRY_INTERVAL ごとに締め切りまで再試行する。
        let response = agent
            .get(health_url.as_str())
            .header("Authorization", &format!("Bearer {token}"))
            .call();
        if response.is_ok_and(|response| {
            response
                .into_body()
                .read_to_string()
                .is_ok_and(|body| body.contains("\"status\":\"ok\""))
        }) {
            return Ok(base_url);
        }
        thread::sleep(HEALTH_RETRY_INTERVAL);
    }
    Err(startup_error(
        "Timed out waiting for the bundled runtime health check.",
        failure_output,
    ))
}

// 【補足】エラーメッセージに、貯めておいたランタイム出力（空でなければ）を付け加える。
fn startup_error(message: &str, output: &Mutex<String>) -> String {
    let output = match output.lock() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    };
    if output.trim().is_empty() {
        message.to_string()
    } else {
        format!("{message}\n\nRuntime output:\n{}", output.trim())
    }
}

// 【補足】デーモンの起動引数。--port 0 は OS に空きポートを選ばせる指定、--hostname 127.0.0.1 でループバックのみで待ち受け、
// --require-auth でトークン認証を必須にし、--no-open でブラウザを開かせない（表示は Tauri の WebView が担う）。
fn runtime_arguments(workspace: &Path) -> Vec<OsString> {
    [
        OsString::from("serve"),
        OsString::from("--port"),
        OsString::from("0"),
        OsString::from("--hostname"),
        OsString::from("127.0.0.1"),
        OsString::from("--require-auth"),
        OsString::from("--workspace"),
        workspace.as_os_str().to_owned(),
        OsString::from("--no-open"),
    ]
    .into_iter()
    .collect()
}

// macOS apps launched from Finder or Dock run in launchd's GUI domain and
// inherit its minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin), so the daemon's
// shell subprocesses cannot find user tooling such as gh, docker, Homebrew
// installs, or CLIs under ~/.local/bin (#12690). The standard user locations
// are prepended and the inherited PATH is kept after them. Other platforms
// inherit a full session PATH and are left untouched.
// Finder や Dock から起動した macOS アプリは launchd の最小限の PATH（/usr/bin:/bin:/usr/sbin:/sbin）を継承する。
// そのままではデーモンの子シェルから gh、docker、Homebrew や ~/.local/bin の CLI を探索できない（#12690）。
// ユーザーが使う標準的なパスを先頭に追加し、もとの PATH を後ろに残す。他の OS ではセッションの PATH をそのまま使う。
#[cfg(target_os = "macos")]
fn daemon_path_prepend_entries() -> Vec<String> {
    let mut entries = vec![
        "/opt/homebrew/bin".to_string(),
        "/opt/homebrew/sbin".to_string(),
        "/usr/local/bin".to_string(),
    ];
    if let Some(home) = std::env::var_os("HOME") {
        entries.push(format!("{}/.local/bin", home.to_string_lossy()));
    }
    entries
}

#[cfg(not(target_os = "macos"))]
fn daemon_path_prepend_entries() -> Vec<String> {
    Vec::new()
}

// Prepend entries that are not already present in `inherited`. Entries that
// are present keep their original position; the inherited value is preserved
// verbatim as the tail (no empty entry when `inherited` is empty).
// inherited に含まれない項目だけを先頭に加える。既存項目の順序を保つため継承値全体を末尾に使い、
// 継承値が空なら空のパス要素を追加しない。
fn merged_daemon_path(inherited: &str, prepend: &[String]) -> String {
    let mut merged: Vec<String> = Vec::new();
    for entry in prepend {
        if !inherited
            .split(':')
            .any(|existing| existing == entry.as_str())
        {
            merged.push(entry.clone());
        }
    }
    if !inherited.is_empty() {
        merged.extend(inherited.split(':').map(str::to_owned));
    }
    merged.join(":")
}

// 【補足】追加する項目がない（macOS 以外）なら PATH を変更せず、子プロセスは親の環境をそのまま継承する。
fn apply_daemon_path_env(command: &mut Command) {
    let prepend = daemon_path_prepend_entries();
    if prepend.is_empty() {
        return;
    }
    let inherited = std::env::var_os("PATH")
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_default();
    command.env("PATH", merged_daemon_path(&inherited, &prepend));
}

// 【補足】単体テスト（cargo test で実行）。#[cfg(unix)] / #[cfg(windows)] / #[cfg(target_os = "macos")] が付いたテストは
// 該当する OS でのみコンパイル・実行される。
#[cfg(test)]
mod tests {
    use super::{
        append_failure_output, apply_daemon_path_env, daemon_path_prepend_entries,
        merged_daemon_path, parse_listening_url, resolve_workspace, runtime_arguments,
        DesktopRuntime, RuntimeStopped, FAILURE_OUTPUT_LIMIT,
    };
    #[cfg(unix)]
    use super::{stop_runtime_handle, wait_for_listening};
    #[cfg(windows)]
    use super::{layout_from_root, spawn_runtime_group};
    use std::path::Path;
    #[cfg(windows)]
    use std::path::PathBuf;
    #[cfg(unix)]
    use std::sync::Arc;
    use std::sync::Mutex;
    use url::Url;

    // 【補足】実在するディレクトリを resolve_workspace に通し、結果に Windows の \\?\ 接頭辞が残らないことを確認する（#8615 の回帰防止）。
    #[test]
    fn resolve_workspace_strips_windows_verbatim_prefix() {
        let dir = std::env::temp_dir().join(format!("qwen-desktop-ws-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create temp workspace");
        let resolved = resolve_workspace(&dir).expect("resolve workspace");
        std::fs::remove_dir_all(&dir).expect("cleanup temp workspace");
        let resolved = resolved.to_string_lossy();
        assert!(
            !resolved.starts_with("\\\\?\\"),
            "workspace keeps the verbatim prefix: {resolved}"
        );
    }

    // 【補足】dunce で除去できない \\?\ 形式（ドライブ・UNC・GLOBALROOT）を ensure_supported_workspace_path が拒否することを確認する。
    #[cfg(windows)]
    #[test]
    fn rejects_residual_windows_verbatim_workspace_paths() {
        for path in [
            r"\\?\C:\workspace",
            r"\\?\UNC\server\share",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1",
        ] {
            let error = super::ensure_supported_workspace_path(Path::new(path))
                .expect_err("reject residual verbatim path");
            assert!(error.contains("unsupported Windows extended-length form"));
        }
    }

    // 【補足】270 文字を超える長いパスは正規化しても \\?\ が残るので、resolve_workspace がエラーにすることを確認する。
    #[cfg(windows)]
    #[test]
    fn resolve_workspace_rejects_residual_verbatim_paths() {
        use std::os::windows::ffi::OsStrExt;

        let base =
            std::env::temp_dir().join(format!("qwen-desktop-long-ws-{}", std::process::id()));
        let mut workspace = PathBuf::from(format!(r"\\?\{}", base.display()));
        while workspace.as_os_str().encode_wide().count() <= 270 {
            workspace.push("long-workspace-component");
        }
        std::fs::create_dir_all(&workspace).expect("create long workspace");
        let result = resolve_workspace(&workspace);
        std::fs::remove_dir_all(PathBuf::from(format!(r"\\?\{}", base.display())))
            .expect("cleanup long workspace");
        let error = result.expect_err("reject long workspace");
        assert!(error.contains("unsupported Windows extended-length form"));
    }

    // The bundled runtime is a console application, so it must be created
    // with `CREATE_NO_WINDOW`: the probe child reports its own attached
    // console window, and there must be none (#9043).
    // 同梱ランタイムはコンソールアプリなので CREATE_NO_WINDOW で起動する。
    // テスト用の子プロセスに、接続中のコンソールウィンドウがないことを報告させる（#9043）。
    #[cfg(windows)]
    #[test]
    fn runtime_child_gets_no_windows_console() {
        let probe = concat!(
            "Add-Type -Namespace QwenDesktop -Name ConsoleProbe",
            " -MemberDefinition '[DllImport(\"kernel32.dll\")]",
            " public static extern IntPtr GetConsoleWindow();';",
            " [QwenDesktop.ConsoleProbe]::GetConsoleWindow().ToInt64()",
        );
        let mut command = std::process::Command::new("powershell.exe");
        command
            .args(["-NoProfile", "-NonInteractive", "-Command", probe])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let output = spawn_runtime_group(&mut command)
            .expect("spawn hidden runtime child")
            .wait_with_output()
            .expect("collect hidden runtime child output");
        assert!(
            output.status.success(),
            "console probe child failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&output.stdout).trim(),
            "0",
            "the runtime child must not receive a console window"
        );
    }

    // 【補足】\\?\ 付きのリソースディレクトリから作った node / エントリーのパスで接頭辞が除去されることを確認する（#8929）。
    #[cfg(windows)]
    #[test]
    fn runtime_layout_strips_windows_verbatim_prefix() {
        let root = PathBuf::from(r"\\?\C:\Users\user\AppData\Local\Qwen Code Desktop")
            .join("runtime")
            .join("qwen-code");
        let (node, entry) = layout_from_root(root);
        for path in [node, entry] {
            let path = path.to_string_lossy();
            assert!(
                !path.starts_with("\\\\?\\"),
                "runtime path keeps the verbatim prefix: {path}"
            );
        }
    }

    // 【補足】ループバックの待ち受け通知行から URL を取り出せることを確認する。
    #[test]
    fn parses_loopback_listening_line() {
        let url = parse_listening_url(
            "qwen serve listening on http://127.0.0.1:49152 (mode=stdio, workspace=/tmp)",
            // 【補足】実際の serve の出力と同じく、URL の後ろに括弧付きの付加情報がある行を使う。
        )
        .expect("listening URL");
        assert_eq!(url.as_str(), "http://127.0.0.1:49152/");
    }

    // 【補足】127.0.0.1 以外の URL は拒否されることを確認する（外部に公開されたアドレスへ接続しないため）。
    #[test]
    fn rejects_non_loopback_listening_line() {
        assert!(parse_listening_url(
            "qwen serve listening on http://0.0.0.0:4170 (mode=stdio, workspace=/tmp)" // 【補足】0.0.0.0 は全インターフェースで待ち受けるアドレスなので受け付けない。
        )
        .is_none());
    }

    // 【補足】トークンは authenticated_web_url のフラグメントにだけ入り、base_url には含まれないことを確認する。
    #[test]
    fn carries_the_daemon_token_only_in_the_url_fragment() {
        let runtime = DesktopRuntime {
            id: 1,
            base_url: Url::parse("http://127.0.0.1:49152/").expect("base URL"),
            // 【補足】child は None（子プロセスなし）でよい。このテストは URL の組み立てだけを見る。
            token: "secret-token".to_string(),
            child: std::sync::Arc::new(std::sync::Mutex::new(None)),
            stopping: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        assert_eq!(
            runtime.authenticated_web_url().as_str(),
            "http://127.0.0.1:49152/#token=secret-token" // 【補足】フラグメントはサーバーへ送られないので、トークンが HTTP リクエストのパスやアクセスログに残らない。
        );
        assert_eq!(runtime.base_url().as_str(), "http://127.0.0.1:49152/");
    }

    // 【補足】起動引数が「空きポート・ループバック限定・認証必須・ブラウザを開かない」になっていることを固定する。
    #[test]
    fn runtime_arguments_enable_ephemeral_authenticated_web_shell() {
        let args = runtime_arguments(Path::new("/tmp/workspace"));
        let args: Vec<_> = args
            .iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "serve",
                "--port",
                "0",
                "--hostname",
                "127.0.0.1",
                "--require-auth",
                "--workspace",
                "/tmp/workspace",
                "--no-open",
            ]
        );
    }

    // 【補足】不足する項目が指定順に先頭へ追加され、継承した PATH が後ろに続くことを確認する。
    #[test]
    fn merged_daemon_path_prepends_missing_entries() {
        let merged = merged_daemon_path(
            "/usr/bin:/bin:/usr/sbin:/sbin",
            &[
                "/opt/homebrew/bin".to_string(),
                "/opt/homebrew/sbin".to_string(),
                "/usr/local/bin".to_string(),
                "/Users/dev/.local/bin".to_string(),
            ],
        );
        assert_eq!(
            merged,
            "/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/Users/dev/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        );
    }

    // 【補足】継承した PATH に既にある項目は重複させず、元の位置のまま残すことを確認する。
    #[test]
    fn merged_daemon_path_keeps_inherited_entries_in_place() {
        let merged = merged_daemon_path(
            "/opt/homebrew/bin:/usr/bin",
            &[
                "/opt/homebrew/bin".to_string(),
                "/opt/homebrew/sbin".to_string(),
                "/usr/local/bin".to_string(),
            ],
        );
        assert_eq!(
            merged,
            "/opt/homebrew/sbin:/usr/local/bin:/opt/homebrew/bin:/usr/bin",
        );
    }

    // 【補足】継承した PATH が空でも末尾に空要素（末尾の ":"）を作らないことを確認する。空要素はカレントディレクトリと解釈されうる。
    #[test]
    fn merged_daemon_path_without_inherited_has_no_empty_entry() {
        assert_eq!(
            merged_daemon_path("", &["/opt/homebrew/bin".to_string()]),
            "/opt/homebrew/bin"
        );
    }

    // 【補足】macOS では Homebrew・/usr/local/bin・~/.local/bin を返し、他の OS では空であることを確認する。
    #[test]
    fn daemon_path_prepend_entries_match_the_platform() {
        let entries = daemon_path_prepend_entries();
        #[cfg(target_os = "macos")]
        {
            let home = std::env::var("HOME").expect("HOME is set on macOS");
            assert_eq!(
                entries,
                [
                    "/opt/homebrew/bin".to_string(),
                    "/opt/homebrew/sbin".to_string(),
                    "/usr/local/bin".to_string(),
                    format!("{home}/.local/bin"),
                ]
            );
        }
        #[cfg(not(target_os = "macos"))]
        {
            assert!(entries.is_empty());
        }
    }

    // 【補足】macOS で、実際の Command に設定される PATH が前置ルールどおりになることを確認する。
    #[cfg(target_os = "macos")]
    #[test]
    fn apply_daemon_path_env_prepends_macos_locations() {
        // The inherited PATH is whatever this process has, so recompute the
        // expected value from the same inputs instead of asserting a fixed
        // prefix: missing entries are prepended (in order) and the inherited
        // value is kept verbatim as the tail.
        // 継承する PATH はテスト環境で変わるので、同じ入力から期待値を計算する。
        // 不足する項目は順に先頭に追加され、継承した値は末尾にそのまま残る。
        let inherited = std::env::var_os("PATH")
            .expect("inherited PATH")
            .to_string_lossy()
            .into_owned();
        let home = std::env::var("HOME").expect("HOME is set on macOS");
        let expected_dirs = [
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            &format!("{home}/.local/bin"),
        ];
        let mut command = std::process::Command::new("echo");
        apply_daemon_path_env(&mut command);
        let path = command
            .get_envs()
            .find(|(key, _)| *key == "PATH")
            .expect("PATH is set")
            .1
            .expect("PATH has a value")
            .to_string_lossy()
            .into_owned();
        let inherited_entries: Vec<&str> = inherited.split(':').collect();
        let expected: Vec<&str> = expected_dirs
            .iter()
            .copied()
            .filter(|dir| !inherited_entries.contains(dir))
            .chain(inherited_entries.iter().copied())
            .collect();
        assert_eq!(
            path,
            expected.join(":"),
            "daemon PATH does not follow the prepend contract"
        );
        for dir in &expected_dirs {
            assert!(
                path.split(':').any(|entry| entry == *dir),
                "missing {dir} in daemon PATH: {path}"
            );
        }
    }

    // 【補足】macOS 以外では環境変数を一切設定しないことを確認する。
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn apply_daemon_path_env_is_inert_off_macos() {
        let mut command = std::process::Command::new("echo");
        apply_daemon_path_env(&mut command);
        assert_eq!(command.get_envs().count(), 0);
    }

    // 【補足】イベントのペイロードが JSON で camelCase（runtimeId）になることを確認する。
    #[test]
    fn runtime_stopped_payload_uses_camel_case_runtime_id() {
        let payload = RuntimeStopped {
            runtime_id: 7,
            status: "exited".to_string(),
        };

        assert_eq!(
            serde_json::to_value(payload).expect("payload"),
            serde_json::json!({ "runtimeId": 7, "status": "exited" }),
        );
    }

    // 【補足】残り 1 バイトのところへ 3 バイトの "中" を足しても文字の途中で切らず、何も追加しないことを確認する。
    #[test]
    fn failure_output_limit_respects_utf8_boundaries() {
        let output = Mutex::new("a".repeat(FAILURE_OUTPUT_LIMIT - 1));
        append_failure_output(&output, "中");
        assert_eq!(
            output.lock().expect("output").len(),
            FAILURE_OUTPUT_LIMIT - 1
        );
    }

    // 【補足】テスト用に sleep をプロセスグループで起動する（実際のデーモンの代わり）。
    #[cfg(unix)]
    fn spawn_sleep(seconds: &str) -> command_group::GroupChild {
        use command_group::CommandGroup;
        std::process::Command::new("sleep")
            .arg(seconds)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .group_spawn()
            .expect("spawn sleep")
    }

    // A pending stop (app exit / restart while startup is still in flight)
    // must reap the child it took from the shared handle.
    // 起動完了前のアプリ終了や再起動でも、共有ハンドルから引き取った子プロセスが回収されることを確認する。
    #[cfg(unix)]
    #[test]
    fn pending_stop_reaps_a_child_taken_from_the_shared_handle() {
        let handle = Arc::new(Mutex::new(Some(spawn_sleep("30"))));
        let started = std::time::Instant::now();
        stop_runtime_handle(&handle);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(10),
            "stop blocked, so the child was not killed"
        );
        assert!(handle.lock().expect("handle").is_none());
    }

    // 【補足】起動待ち中に別スレッドから stop_runtime_handle が呼ばれると、wait_for_listening が「停止された」エラーで終わることを確認する。
    // _listen_sender を最後まで保持するのは、送信側が破棄されて Disconnected（stdout クローズ）のエラーになるのを防ぐため。
    #[cfg(unix)]
    #[test]
    fn wait_for_listening_reports_a_stop_during_startup() {
        let handle = Arc::new(Mutex::new(Some(spawn_sleep("30"))));
        let failure_output = Mutex::new(String::new());
        let (_listen_sender, listen_receiver) = std::sync::mpsc::channel::<Url>();
        let stopper = Arc::clone(&handle);
        let stopper_thread = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(200));
            stop_runtime_handle(&stopper);
        });

        let error = wait_for_listening(&handle, listen_receiver, "token", &failure_output)
            .expect_err("startup should fail when stopped in flight");
        assert!(
            error.contains("stopped before the daemon was ready"),
            "unexpected startup error: {error}"
        );
        stopper_thread.join().expect("stopper thread joins");
    }
}
