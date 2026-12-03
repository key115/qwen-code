//! Windows installed-app enumeration.
//!
//! Two sources:
//!
//! 1. **Start Menu shortcuts**: walks `[CSIDL_COMMON_PROGRAMS]\` and
//!    `[CSIDL_PROGRAMS]\` recursively, resolves each `.lnk` via
//!    `IShellLinkW::GetPath`, and emits one entry per `.exe` target.
//!
//! 2. **UWP / packaged apps**: queries WinRT
//!    `PackageManager::FindPackagesByUserSecurityIdWithPackageTypes("", Main)` for
//!    every `Main` package installed for the current user. Builds the
//!    `shell:appsFolder\{PackageFamilyName}!{AppId}` launch token so
//!    callers can hand it to `launch_app`; `{AppId}` falls back to `App`
//!    when the package manifest does not surface a specific
//!    Application.Id.
//!
//! Windows のインストール済みアプリを列挙する。
//!
//! 次の2種類の情報を使う。
//!
//! 1. **スタートメニューのショートカット**。`[CSIDL_COMMON_PROGRAMS]\`
//! と `[CSIDL_PROGRAMS]\` を再帰的に走査し、各 `.lnk` を
//! `IShellLinkW::GetPath` で解決して、対象の `.exe` ごとに1件返す。
//!
//! 2. **UWP などのパッケージアプリ**。WinRT の
//! `PackageManager::FindPackagesByUserSecurityIdWithPackageTypes("", Main)` で、
//! 現在のユーザーにインストールされたすべての `Main` パッケージを調べる。`launch_app` に
//! 渡せる起動トークン `shell:appsFolder\{PackageFamilyName}!{AppId}` を組み立てる。
//! マニフェストに個別の Application.Id がなければ、`{AppId}` には `App` を使う。
//!
//! 【補足】このファイルの役割: エージェント向けツール `list_apps` が返す「インストール済みアプリ一覧」
//! の Windows 実装。呼び出し元は `tools/impl_.rs` の list_apps 処理（`crate::win32::list_installed_apps()`）で、
//! 実行中プロセスの一覧と統合してエージェントに返す。エージェントはここで得た `launch_path` を
//! `launch_app` ツールに渡してアプリを起動する。
//! 設計上のポイント:
//! - どちらの情報源も「取れる分だけ取る」（エラーは握りつぶしてログだけ残す）。
//! - WinRT の PackageManager 呼び出しはハングすることがあるため、専用スレッド＋タイムアウト＋
//!   同時実行 1 本（single-flight）＋クールダウンで、ツール呼び出し全体が止まらないよう守っている。
//! - COM（Windows のコンポーネント呼び出し機構）はスレッドごとに初期化が必要なので、
//!   CoInitializeEx / CoUninitialize を対で呼ぶ。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use windows::core::{Interface, PCWSTR};
use windows::Win32::Foundation::MAX_PATH;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED, STGM,
};
use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

/// Parsed metadata for an installed Windows application.
///
/// インストール済み Windows アプリについて読み取ったメタデータ。
#[derive(Debug, Clone)]
pub struct InstalledApp {
    /// Display name. For Start-Menu apps: the `.lnk` basename (sans extension).
    /// For UWP apps: the package `DisplayName` from the manifest, falling back
    /// to the package family name when not surfaced.
    ///
    /// 表示名。スタートメニューのアプリでは `.lnk` の拡張子を
    /// 除いた名前、UWP アプリではマニフェストの `DisplayName` を使う。
    /// マニフェストから取得できなければパッケージファミリ名を使う。
    pub name: String,
    /// Stable identifier. For Start-Menu apps: the resolved `.exe` path.
    /// For UWP apps: the package family name (e.g. `Microsoft.WindowsCalculator_8wekyb3d8bbwe`).
    ///
    /// 安定した識別子。スタートメニューのアプリでは解決済みの `.exe` のパス、UWP アプリでは
    /// パッケージファミリ名（例 `Microsoft.WindowsCalculator_8wekyb3d8bbwe`）。
    pub bundle_id: String,
    /// `"desktop"` for `.lnk`-backed apps, `"uwp"` for packaged apps.
    ///
    /// `.lnk` から得たアプリには `"desktop"`、パッケージアプリには `"uwp"` を設定する。
    pub kind: String,
    /// What `launch_app(path=...)` would consume.
    ///   - Desktop: absolute `.exe` path, plus any commandline arguments the
    ///     source `.lnk` carries (e.g.
    ///     `"C:\\Path\\chrome.exe" --profile-directory="Profile 2"`).
    ///     The exe path is quoted when it contains whitespace.
    ///   - UWP: `shell:appsFolder\{PackageFamilyName}!{AppId}` — `{AppId}`
    ///     falls back to `App` when the package manifest doesn't surface a
    ///     specific `Application.Id`.
    ///
    /// `launch_app(path=...)` にそのまま渡せる値。
    /// - デスクトップアプリでは `.exe` の絶対パスに、元の `.lnk` にあるコマンドライン引数を
    /// 続ける（例 `"C:\\Path\\chrome.exe" --profile-directory="Profile 2"`）。
    /// 実行ファイルのパスに空白を含む場合は引用符で囲む。
    /// - UWP では `shell:appsFolder\{PackageFamilyName}!{AppId}`。マニフェストに
    /// 明示的な `Application.Id` がなければ、`{AppId}` には `App` を使う。
    pub launch_path: String,
    /// RFC3339 mtime of the launcher (`.lnk` for desktop, package install
    /// path for UWP), when readable; `None` otherwise.
    ///
    /// ランチャーの最終更新時刻を RFC3339 形式で返す。デスクトップアプリでは `.lnk`、
    /// UWP ではパッケージのインストール先から取得する。読み取れない場合は `None`。
    pub last_used: Option<String>,
}

/// Aggregate Start-Menu shortcuts and UWP packages into one list.
///
/// Errors from either source are swallowed — the goal is best-effort
/// enumeration, not a guaranteed-complete catalog.
///
/// スタートメニューのショートカットと UWP パッケージを1つの一覧にまとめる。
///
/// 取得できる範囲の列挙を目的にしているため、いずれの情報源の
/// エラーも無視する。一覧が完全であることは保証しない。
pub fn list_installed_apps() -> Vec<InstalledApp> {
    let mut out = Vec::new();
    let t0 = std::time::Instant::now();
    let sm = scan_start_menu();
    tracing::debug!(target: "installed_apps", "scan_start_menu: {} entries ({}ms)", sm.len(), t0.elapsed().as_millis());
    out.extend(sm);
    let t1 = std::time::Instant::now();
    let uwp = scan_uwp_packages();
    tracing::debug!(target: "installed_apps", "scan_uwp_packages: {} entries ({}ms)", uwp.len(), t1.elapsed().as_millis());
    out.extend(uwp);

    // Dedupe by (kind, bundle_id) — Start Menu may list both a per-user and a
    // machine-wide shortcut for the same .exe target.
    // 同じ .exe にシステム共通とユーザー別のショートカットが
    // 存在する場合があるため、(kind, bundle_id) の組で重複を除く。
    let mut seen = std::collections::HashSet::new();
    out.retain(|a| seen.insert((a.kind.clone(), a.bundle_id.clone())));
    out.sort_by(app_sort_key);
    out
}

// 【補足】sort_by に渡す比較関数（Java の Comparator.compare に相当）。
// last_used は RFC3339 文字列なので文字列比較がそのまま時刻順になる。`bx.cmp(ax)` と逆順にして新しい順、
// 時刻ありを時刻なしより前に、同順位は小文字化した名前の昇順にする。
fn app_sort_key(a: &InstalledApp, b: &InstalledApp) -> std::cmp::Ordering {
    // Keep recently-used apps near the top when we can infer usage recency.
    // Interface-Agent's Windows adapter sorts by LastAccessTime; mirror that
    // behavior here, with deterministic name-based fallback.
    // 使用時期を推定できる場合は最近使ったアプリを上位にする。Interface-Agent の Windows
    // アダプターの LastAccessTime 順に合わせ、判定できない場合は名前による一定の順序を使う。
    match (a.last_used.as_deref(), b.last_used.as_deref()) {
        (Some(ax), Some(bx)) => bx
            .cmp(ax)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    }
}

// ── Start Menu (.lnk) scan ───────────────────────────────────────────────────
// ── スタートメニューの .lnk を検索 ──

fn scan_start_menu() -> Vec<InstalledApp> {
    let mut out = Vec::new();
    let roots = start_menu_roots();
    // COM init for IShellLinkW. Best-effort — if Apartment-threaded init
    // fails (already-initialized as MTA on this thread), the calls below
    // still succeed because IShellLinkW is registered for both apartments.
    // IShellLinkW 用に COM を初期化する。このスレッドが MTA として初期化済みで
    // アパートメントスレッド方式の初期化に失敗しても、IShellLinkW は
    // 両方のアパートメントで登録されているので以下の呼び出しは成功する。
    let init = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
    for root in roots {
        let _ = walk_for_lnks(&root, &mut out);
    }
    if init.is_ok() {
        unsafe { CoUninitialize() };
    }
    out
}

fn start_menu_roots() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(p) = std::env::var("ProgramData") {
        // CSIDL_COMMON_PROGRAMS — machine-wide Start Menu.
        // CSIDL_COMMON_PROGRAMS はコンピューター全体のスタートメニュー。
        out.push(PathBuf::from(format!(
            "{p}\\Microsoft\\Windows\\Start Menu\\Programs"
        )));
    }
    if let Ok(p) = std::env::var("APPDATA") {
        // CSIDL_PROGRAMS — per-user Start Menu.
        // CSIDL_PROGRAMS はユーザー別のスタートメニュー。
        out.push(PathBuf::from(format!(
            "{p}\\Microsoft\\Windows\\Start Menu\\Programs"
        )));
    }
    out
}

// 【補足】ディレクトリを再帰的に走査し、拡張子 .lnk のファイルを resolve_lnk で解決して sink に追加する。
// サブディレクトリの読み取りエラーは無視して走査を続ける（アクセス権の無いフォルダーがあっても全体を止めない）。
fn walk_for_lnks(dir: &Path, sink: &mut Vec<InstalledApp>) -> std::io::Result<()> {
    let entries = std::fs::read_dir(dir)?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            let _ = walk_for_lnks(&path, sink);
            continue;
        }
        if path
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.eq_ignore_ascii_case("lnk"))
            != Some(true)
        {
            continue;
        }
        if let Some(app) = resolve_lnk(&path) {
            sink.push(app);
        }
    }
    Ok(())
}

/// Resolve a `.lnk` to its target via IShellLinkW. Returns `None` if the
/// target isn't a `.exe` or the resolve failed.
///
/// The `launch_path` is the full commandline — the resolved executable path
/// followed by `IShellLinkW::GetArguments` when non-empty. Many real-world
/// shortcuts encode behavior in their arguments (Chrome profile launchers,
/// per-workspace VS Code shortcuts), so dropping the args would break
/// `launch_app(path=...)` round-trips. The `bundle_id` stays as the exe
/// path alone so the by-basename merge logic in list_apps still works.
///
/// IShellLinkW で `.lnk` のリンク先を求める。対象が `.exe` では
/// ない場合や解決に失敗した場合は `None` を返す。
///
/// `launch_path` は解決した実行ファイルのパスに、`IShellLinkW::GetArguments` で
/// 取得した引数があれば続けたコマンドライン全体。Chrome のプロファイル別ランチャーや
/// ワークスペース別の VS Code ショートカットのように、引数が動作を決めるものがある。
/// 引数を捨てると `launch_app(path=...)` で元のとおりに起動できない。一方、`bundle_id` は
/// 実行ファイルのパスだけにして、list_apps でファイル名による統合を維持する。
fn resolve_lnk(lnk_path: &Path) -> Option<InstalledApp> {
    let (target, args) = unsafe { read_lnk_target(lnk_path) }.ok()?;
    if !target.to_ascii_lowercase().ends_with(".exe") {
        return None;
    }
    let name = lnk_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_owned();
    if name.is_empty() {
        return None;
    }

    let last_used = std::fs::metadata(lnk_path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| unix_secs_to_rfc3339(d.as_secs() as i64));

    let launch_path = if args.trim().is_empty() {
        target.clone()
    } else {
        // Quote the exe path if it contains whitespace so a shell-style
        // parse round-trips correctly. Arguments are passed through as
        // received from the shortcut — Windows preserves their own quoting.
        // 実行ファイルのパスに空白があれば引用符で囲み、シェル形式で
        // 再解析しても同じパスになるようにする。引数の引用符は Windows が
        // 保存しているので、ショートカットから取得したとおりに渡す。
        let exe_token = if target.contains(' ') {
            format!("\"{target}\"")
        } else {
            target.clone()
        };
        format!("{exe_token} {}", args.trim())
    };

    Some(InstalledApp {
        name,
        bundle_id: target,
        kind: "desktop".to_owned(),
        launch_path,
        last_used,
    })
}

/// COM-call into IShellLinkW / IPersistFile to read the target `.exe` path and
/// any commandline arguments encoded in the shortcut. Returns `(target, args)`
/// — `args` is the empty string when the shortcut carries no arguments.
///
/// COM の IShellLinkW と IPersistFile を呼び、対象の `.exe` のパスと
/// 記録済みのコマンドライン引数を読み取る。返す値は `(target, args)`。
/// ショートカットに引数がなければ `args` は空文字列。
///
/// 【補足】手順: (1) CoCreateInstance で ShellLink COM オブジェクトを生成 → (2) `cast()` で
/// IPersistFile インターフェースを取得（Java のインターフェースへのキャストに相当、COM では QueryInterface）
/// → (3) Load で .lnk ファイルを読み込む → (4) GetPath / GetArguments で値を取り出す。
/// flags=0 の GetPath は `%windir%` などの環境変数を展開済みのパスを返す（テスト
/// `shortcut_environment_target_resolves_without_changing_arguments` で検証）。
unsafe fn read_lnk_target(lnk_path: &Path) -> windows::core::Result<(String, String)> {
    let shell_link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
    let persist: IPersistFile = shell_link.cast()?;

    let wide_path = to_wide_nul(lnk_path.to_string_lossy().as_ref());
    persist.Load(PCWSTR(wide_path.as_ptr()), STGM(0))?;

    let mut path_buf = vec![0u16; MAX_PATH as usize + 1];
    shell_link.GetPath(&mut path_buf, std::ptr::null_mut(), 0)?;

    // INFOTIPSIZE (1024) is the documented upper bound for the LNK
    // arguments field; allocate one extra slot for the NUL terminator.
    // LNK の引数フィールドの仕様上の上限は INFOTIPSIZE
    // （1024）。終端の NUL のためにもう1要素確保する。
    let mut args_buf = vec![0u16; 1025];
    // GetArguments succeeds with an empty string when no args are set —
    // we don't need to special-case that case.
    // 引数が設定されていないと GetArguments は空文字列を
    // 返して成功するので、特別な処理は要らない。
    let args_res = shell_link.GetArguments(&mut args_buf);
    let args = if args_res.is_ok() {
        decode_wstr(&args_buf)
    } else {
        String::new()
    };

    Ok((decode_wstr(&path_buf), args))
}

fn to_wide_nul(s: &str) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_utf16().collect();
    v.push(0);
    v
}

fn decode_wstr(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

// ── UWP / packaged-app enumeration via WinRT PackageManager ──────────────────
// ── WinRT PackageManager による UWP・パッケージアプリの列挙 ──

// 【補足】UWP 検索の待ち時間上限（4 秒）と、タイムアウト後に再試行を控える時間（30 秒）。
// 上限を超えたら UWP 分を諦め、スタートメニュー分だけで list_apps を返す。
const UWP_SCAN_TIMEOUT: Duration = Duration::from_secs(4);
const UWP_SCAN_RECOVERY_COOLDOWN: Duration = Duration::from_secs(30);

// 【補足】UwpScanSingleFlight::run の失敗理由。Timeout=期限内に結果が来なかった、
// Busy=前回の検索がまだ実行中かクールダウン中で今回は実行しなかった、
// Unavailable=ワーカースレッドを起動できなかった／結果を返さずに終了した。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum UwpScanDeadlineError {
    Timeout,
    Busy,
    Unavailable,
}

/// Process-wide bound for the optional WinRT package scan.
///
/// PackageManager calls cannot be safely cancelled after they enter WinRT. A
/// timed-out worker therefore retains this gate until it actually returns;
/// retries fail fast instead of accumulating one blocked thread per
/// `list_apps` call. Once a late worker returns, a short cooldown prevents a
/// hot retry loop against a broken package repository or token context.
///
/// 任意で実行する WinRT パッケージ検索の同時実行数を、プロセス全体で制限する。
///
/// PackageManager の呼び出しは WinRT に入ると安全にキャンセルできない。タイムアウトした
/// ワーカーも実際に戻るまで実行枠を保持し、後続要求は直ちに失敗するため、
/// `list_apps` を呼ぶたびに待機スレッドが増えることはない。遅れて返った後も少し
/// 待ち、パッケージリポジトリやトークンの状態に問題がある場合の連続再試行を防ぐ。
///
/// 【補足】フィールドの意味: `in_flight`=ワーカー実行中フラグ、`cooldown_until_ms`=この時刻（プロセス起動からの
/// ミリ秒）までは新規実行を拒否する、`cooldown_ms`=クールダウンの長さ。複数スレッドから同時に触るため、
/// Mutex ではなくアトミック変数（Java の AtomicBoolean / AtomicLong に相当）で管理している。
struct UwpScanSingleFlight {
    in_flight: AtomicBool,
    cooldown_until_ms: AtomicU64,
    cooldown_ms: u64,
}

impl UwpScanSingleFlight {
    const fn new(cooldown_ms: u64) -> Self {
        Self {
            in_flight: AtomicBool::new(false),
            cooldown_until_ms: AtomicU64::new(0),
            cooldown_ms,
        }
    }

    // 【補足】`f` を専用スレッドで実行し、`timeout` 以内に結果が来れば Ok で返す。処理の流れ:
    // 1. クールダウン中、または compare_exchange で in_flight を false→true にできなければ（既に実行中）Busy。
    // 2. ワーカースレッドを起動し、結果を mpsc チャネル（Java の BlockingQueue に近い）で送らせる。
    //    ワーカーは UwpScanInFlightGuard を持ち、終了時（Drop）に必ず in_flight を false に戻す。
    // 3. recv_timeout で待つ。期限切れならワーカーは放置（WinRT 呼び出しは中断できない）し、
    //    timed_out を立ててクールダウンを設定、Timeout を返す。
    // ジェネリクス `T: Send + 'static` は「別スレッドへ安全に渡せ、借用を含まない型」という制約。
    fn run<T, F>(self: &Arc<Self>, timeout: Duration, f: F) -> Result<T, UwpScanDeadlineError>
    where
        T: Send + 'static,
        F: FnOnce() -> T + Send + 'static,
    {
        let now = uwp_scan_now_ms();
        if now < self.cooldown_until_ms.load(Ordering::Acquire)
            || self
                .in_flight
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
        {
            return Err(UwpScanDeadlineError::Busy);
        }

        let (tx, rx) = mpsc::channel();
        let timed_out = Arc::new(AtomicBool::new(false));
        let worker_timed_out = Arc::clone(&timed_out);
        let worker_gate = Arc::clone(self);
        let spawn = thread::Builder::new()
            .name("cua-uwp-package-scan".to_owned())
            .spawn(move || {
                let _guard = UwpScanInFlightGuard {
                    gate: worker_gate,
                    timed_out: worker_timed_out,
                };
                let _ = tx.send(f());
            });

        if let Err(error) = spawn {
            self.in_flight.store(false, Ordering::Release);
            tracing::warn!(
                target: "installed_apps",
                "scan_uwp_packages: failed to start bounded WinRT worker: {error}"
            );
            return Err(UwpScanDeadlineError::Unavailable);
        }

        match rx.recv_timeout(timeout) {
            Ok(result) => Ok(result),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                timed_out.store(true, Ordering::Release);
                // Arm the cooldown here as well as in the worker guard. The
                // worker can return in the narrow interval between
                // `recv_timeout` expiring and observing `timed_out`; recording
                // it on the caller side ensures that race cannot immediately
                // launch another package query.
                // ワーカー側のガードに加えて、ここでも再試行の待機時間を設定する。
                // `recv_timeout` が期限切れになってからワーカーが `timed_out` を見るまでの
                // わずかな間に戻る場合でも、呼び出し側で記録することで次の検索をすぐに開始しない。
                self.cooldown_until_ms.store(
                    uwp_scan_now_ms().saturating_add(self.cooldown_ms),
                    Ordering::Release,
                );
                tracing::warn!(
                    target: "installed_apps",
                    "scan_uwp_packages: current-user WinRT query exceeded {}ms; returning Start Menu apps without UWP results. No additional package worker will start until this query returns",
                    timeout.as_millis()
                );
                Err(UwpScanDeadlineError::Timeout)
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                tracing::warn!(
                    target: "installed_apps",
                    "scan_uwp_packages: bounded WinRT worker exited without a result"
                );
                Err(UwpScanDeadlineError::Unavailable)
            }
        }
    }
}

// 【補足】ワーカースレッド終了時の後始末を担うガード。Rust の Drop は Java の try-finally / AutoCloseable に相当し、
// `f()` がパニックしても必ず実行される。タイムアウト後に遅れて戻った場合はクールダウンを設定し直す。
struct UwpScanInFlightGuard {
    gate: Arc<UwpScanSingleFlight>,
    timed_out: Arc<AtomicBool>,
}

impl Drop for UwpScanInFlightGuard {
    fn drop(&mut self) {
        if self.timed_out.load(Ordering::Acquire) {
            self.gate.cooldown_until_ms.store(
                uwp_scan_now_ms().saturating_add(self.gate.cooldown_ms),
                Ordering::Release,
            );
            tracing::warn!(
                target: "installed_apps",
                "scan_uwp_packages: timed-out WinRT query returned; cooling down for {}ms before retry",
                self.gate.cooldown_ms
            );
        }
        self.gate.in_flight.store(false, Ordering::Release);
    }
}

// 【補足】プロセス全体で 1 つのゲートを遅延初期化して返す（OnceLock は Java のスレッドセーフなシングルトン相当）。
fn uwp_scan_single_flight() -> &'static Arc<UwpScanSingleFlight> {
    static GATE: OnceLock<Arc<UwpScanSingleFlight>> = OnceLock::new();
    GATE.get_or_init(|| {
        Arc::new(UwpScanSingleFlight::new(
            UWP_SCAN_RECOVERY_COOLDOWN.as_millis() as u64,
        ))
    })
}

// 【補足】単調増加する時計（Instant）で「初回呼び出しからの経過ミリ秒」を返す。
// システム時刻の変更に影響されないクールダウン判定用。
fn uwp_scan_now_ms() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

// 【補足】UWP 検索の入口。single-flight ゲート経由で実行し、どの失敗でも空 Vec を返す（list_apps は継続）。
fn scan_uwp_packages() -> Vec<InstalledApp> {
    match uwp_scan_single_flight().run(UWP_SCAN_TIMEOUT, scan_uwp_packages_unbounded) {
        Ok(packages) => packages,
        Err(UwpScanDeadlineError::Busy) => {
            tracing::debug!(
                target: "installed_apps",
                "scan_uwp_packages: skipped while a prior WinRT query is in flight or cooling down"
            );
            Vec::new()
        }
        Err(UwpScanDeadlineError::Timeout | UwpScanDeadlineError::Unavailable) => Vec::new(),
    }
}

// 【補足】実際の UWP パッケージ列挙（時間制限なし版。必ず scan_uwp_packages 経由で呼ぶ）。
// 各パッケージについて: ファミリ名取得 → 表示名の正規化 → 内部コンポーネントの除外 →
// Application.Id を読んで起動トークン `shell:appsFolder\ファミリ名!AppId` を組み立てる。
fn scan_uwp_packages_unbounded() -> Vec<InstalledApp> {
    // Wrapped in catch_unwind because the WinRT activation path can panic on
    // very old Windows builds (pre-1809) that lack PackageManager altogether.
    // PackageManager 自体のない古い Windows（1809 より前）では WinRT の
    // 起動処理がパニックになる場合があるため、catch_unwind で囲む。
    let result = std::panic::catch_unwind(|| -> windows::core::Result<Vec<InstalledApp>> {
        use windows::ApplicationModel::Package;
        use windows::Management::Deployment::{PackageManager, PackageTypes};

        let pm = PackageManager::new()?;
        // The no-user overload queries the machine package repository and can
        // require privileges a normal per-user daemon does not have. Microsoft
        // documents an empty SID here as the current user, which matches both
        // list_apps semantics and Get-AppxPackage's default scope.
        // ユーザーを指定しないオーバーロードはコンピューター全体のパッケージリポジトリを
        // 調べるため、通常のユーザー単位デーモンが持たない権限を必要とする場合
        // がある。Microsoft の仕様ではここに空の SID を渡すと現在のユーザーに
        // なり、list_apps の意味と Get-AppxPackage の既定の対象範囲に一致する。
        let packages = pm.FindPackagesByUserSecurityIdWithPackageTypes(
            &windows::core::HSTRING::new(),
            PackageTypes::Main,
        )?;

        let mut out = Vec::new();
        for pkg in packages {
            // `pkg: Package` — annotate locally to satisfy the type
            // inference paths through `id.FamilyName()` and friends.
            // `pkg: Package` を明示して、`id.FamilyName()` などの
            // 呼び出しで型推論が成立するようにする。
            let pkg: Package = pkg;
            let id = match pkg.Id() {
                Ok(v) => v,
                Err(_) => continue,
            };
            let family_name = match id.FamilyName() {
                Ok(h) => h.to_string(),
                Err(_) => continue,
            };
            if family_name.is_empty() {
                continue;
            }

            // (Frameworks: Visual C++ runtime, .NET shared assemblies,
            // language packs etc.) — we'd ideally filter via
            // `pkg.IsFramework()`, but that WinRT call has been observed
            // to hang in Session 0 on some Win11 SKUs. Skipping for now;
            // the opaque-family-name filter below catches most of the
            // noise these would have contributed.
            // Visual C++ ランタイム、.NET の共有アセンブリ、言語パックなどのフレームワークは、
            // 本来 `pkg.IsFramework()` で絞り込みたい。しかし Windows 11 の一部の
            // エディションでは、セッション 0 でこの WinRT 呼び出しが停止する事例がある。
            // 今は呼ばず、下の判別しにくいファミリ名を除く処理で、大半の不要な項目を除外する。

            let raw_display = pkg.DisplayName().ok().map(|h| h.to_string());
            let display = normalize_uwp_display_name(raw_display, &pkg, &family_name);

            // Filter out packages whose display name ended up identical
            // to the family name (e.g. `1527c705-839a-4832-...!App` for
            // an opaque system Component without a `<Properties><DisplayName>`
            // entry in its manifest). These show up as line noise in
            // list_apps and are typically unactivatable system pieces
            // the agent should never invoke. Real user-facing apps
            // almost always have a meaningful DisplayName.
            // 表示名がそのままファミリ名になったパッケージを除く。たとえばマニフェストに
            // `<Properties><DisplayName>` を持たない内部システムコンポーネントは
            // `1527c705-839a-4832-...!App` のような名前になる。list_apps の一覧で判別し
            // にくく、通常は起動できないため、エージェントが実行すべき項目ではない。
            // 実際にユーザーが使うアプリにはほとんどの場合、意味のある DisplayName がある。
            if display == family_name && looks_like_opaque_system_family(&family_name) {
                continue;
            }

            // Resolve manifest Application.Id when available so launch_path
            // works for multi-entry packages too; fallback to "App" for
            // compatibility with single-entry packages.
            // マニフェストに Application.Id があれば使い、エントリーを
            // 複数持つパッケージでも launch_path から起動できるようにする。
            // なければ従来の単一エントリーのパッケージとの互換性のため「App」を使う。
            let app_id = read_uwp_application_id(&pkg).unwrap_or_else(|| "App".to_owned());
            let launch_path = format!("shell:appsFolder\\{family_name}!{app_id}");
            let last_used = read_install_mtime(&pkg);

            out.push(InstalledApp {
                name: display,
                bundle_id: family_name,
                kind: "uwp".to_owned(),
                launch_path,
                last_used,
            });
        }
        Ok(out)
    });

    match result {
        Ok(Ok(v)) => {
            // #1636: when scan_uwp_packages returns 0 packages, log a warning
            // so users hitting the "Calculator isn't in list_apps" gap see a
            // hint immediately instead of silently empty output. The Windows
            // packaging stack reliably has Microsoft.WindowsCalculator and
            // similar OS-bundled UWP apps registered for every user that's
            // logged in interactively at least once, so a zero result usually
            // means PackageManager.FindPackagesByUserSecurityIdWithPackageTypes failed
            // silently (rare COM hiccup, locale issue, etc.) rather than a
            // truly empty package set. Surfacing this in tracing lets users
            // and triage agents (#1636) diagnose without an extra Win32 round-
            // trip. Set RUST_LOG=installed_apps=warn to see the message.
            // #1636。scan_uwp_packages が 0 件なら警告を記録する。
            // list_apps に電卓が現れない場合、単に空の結果を返さず、原因を
            // 調べる手掛かりをすぐに示す。Windows では一度でも対話ログオンしたユーザーには
            // 通常 Microsoft.WindowsCalculator など OS 同梱の UWP アプリが登録されている。
            // 0 件の場合はパッケージが本当に空なのではなく、一時的な COM の障害やロケールの
            // 問題などで PackageManager.FindPackagesByUserSecurityIdWithPackageTypes が明示的なエラーを
            // 返さず失敗した可能性が高い。tracing に記録すればユーザーや調査担当者は Win32 を余分に
            // 呼ばずに調査できる（#1636）。メッセージは RUST_LOG=installed_apps=warn で表示できる。
            if v.is_empty() {
                tracing::warn!(
                    target: "installed_apps",
                    "scan_uwp_packages: WinRT PackageManager.FindPackagesByUserSecurityIdWithPackageTypes(current user, Main) \
                     returned 0 UWP packages. Expected at least the OS-bundled apps \
                     (Calculator, modern Settings, Photos, ...). See #1636 — usually means \
                     either a COM activation hiccup or a per-user package context the daemon \
                     can't see. Cross-check with PowerShell `Get-AppxPackage`."
                );
            }
            v
        }
        Ok(Err(e)) => {
            tracing::warn!(target: "installed_apps", "scan_uwp_packages: WinRT error: {e}");
            Vec::new()
        }
        Err(_) => {
            tracing::warn!(target: "installed_apps", "scan_uwp_packages: panicked (very old Windows?)");
            Vec::new()
        }
    }
}

/// Best-effort parse of AppxManifest.xml to extract the first Application Id.
///
/// AppxManifest.xml を可能な範囲で解析し、最初の Application の Id を取り出す。
fn read_uwp_application_id(pkg: &windows::ApplicationModel::Package) -> Option<String> {
    let base = pkg.InstalledPath().ok()?.to_string();
    if base.is_empty() {
        return None;
    }
    let manifest = std::path::Path::new(&base).join("AppxManifest.xml");
    let xml = std::fs::read_to_string(manifest).ok()?;

    // 【補足】XML パーサーを使わず文字列検索で済ませている簡易実装。最初の `<Application` タグの
    // `Id="..."` だけを取り出す（複数 Application を持つパッケージでも先頭のものを使う）。
    // Look for the first <Application ... Id="..."> start tag.
    // Id 属性を持つ最初の Application 開始タグを探す。
    let app_pos = xml.find("<Application")?;
    let tail = &xml[app_pos..];
    let tag_end = tail.find('>')?;
    let start_tag = &tail[..tag_end];

    let id_key = "Id=\"";
    let id_pos = start_tag.find(id_key)? + id_key.len();
    let rest = &start_tag[id_pos..];
    let id_end = rest.find('"')?;
    let app_id = rest[..id_end].trim();
    if app_id.is_empty() {
        None
    } else {
        Some(app_id.to_owned())
    }
}

// 【補足】表示名の決定規則: 空ならファミリ名、`ms-resource:`（リソース参照で未解決）ならマニフェストの
// DisplayName を試し、それも使えなければ元の値（ms-resource: のまま）を返す。
fn normalize_uwp_display_name(
    raw_display: Option<String>,
    pkg: &windows::ApplicationModel::Package,
    family_name: &str,
) -> String {
    let trimmed = raw_display
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("");

    if trimmed.is_empty() {
        return family_name.to_owned();
    }
    // Many packaged apps expose an unresolved "ms-resource:" token via
    // Package.DisplayName(). When that happens, prefer manifest
    // Properties/DisplayName if it is a concrete user-facing string.
    // パッケージアプリの Package.DisplayName() は未解決の「ms-resource:」トークンを
    // 返すことがある。その場合、マニフェストの Properties/DisplayName が
    // ユーザー向けの実際の文字列なら、そちらを優先する。
    if trimmed.starts_with("ms-resource:") {
        if let Some(manifest_name) = read_uwp_manifest_display_name(pkg) {
            return manifest_name;
        }
    }
    trimmed.to_owned()
}

/// True when a UWP family name looks like an opaque system component
/// rather than a real user-facing app — GUID-prefixed packages
/// (`{8-4-4-4-12}_pubid`) or names that begin with `Windows.Internal`.
///
/// These packages routinely ship without a meaningful `DisplayName` /
/// `Properties/DisplayName` (e.g. `CredentialDialogHost`,
/// `CloudExperienceHost`, internal language shims), so they fall through
/// `normalize_uwp_display_name`'s fallbacks to the family name itself.
/// Reporting that in `list_apps` is just noise — agents can't usefully
/// launch them and they crowd out actual installed apps.
///
/// UWP のファミリ名がユーザー向けアプリではなく内部コンポーネントを示す場合に真。GUID で
/// 始まるパッケージ（`{8-4-4-4-12}_pubid`）か、`Windows.Internal` で始まる名前が該当する。
///
/// `CredentialDialogHost`、`CloudExperienceHost`、言語対応の内部部品などでは、意味の
/// ある `DisplayName` や `Properties/DisplayName` がないことが多い。`normalize_uwp_display_name` の
/// 代替値を順にたどってもファミリ名だけが残る。`list_apps` に出してもエージェントが
/// 実用的に起動できず、本当にインストールされているアプリを見つけにくくする。
fn looks_like_opaque_system_family(family_name: &str) -> bool {
    // Strip the publisher suffix (`_pubid`) before testing the
    // package-name half — that's where the GUID lives.
    // 発行者の接尾辞 `_pubid` を先に除き、GUID が現れるパッケージ名の部分を調べる。
    let pkg_name = family_name.split('_').next().unwrap_or(family_name);

    // `Windows.Internal.*` is Microsoft's own conventional namespace
    // for internal-only packages.
    // `Windows.Internal.*` は Microsoft が内部限定のパッケージに使う名前空間。
    if pkg_name.starts_with("Windows.Internal") {
        return true;
    }

    // GUID pattern: 8-4-4-4-12 hex with `-` separators.
    // GUID は `-` で区切った 8-4-4-4-12 桁の16進数の並び。
    let mut parts = pkg_name.splitn(5, '-');
    let segs = [
        parts.next().unwrap_or(""),
        parts.next().unwrap_or(""),
        parts.next().unwrap_or(""),
        parts.next().unwrap_or(""),
        parts.next().unwrap_or(""),
    ];
    let expected_lens = [8, 4, 4, 4, 12];
    let all_hex = segs
        .iter()
        .zip(expected_lens.iter())
        .all(|(s, &n)| s.len() == n && s.chars().all(|c| c.is_ascii_hexdigit()));
    all_hex
}

/// Best-effort parse of AppxManifest.xml to extract `<Properties><DisplayName>`.
///
/// AppxManifest.xml を可能な範囲で解析し、`<Properties><DisplayName>` を取り出す。
fn read_uwp_manifest_display_name(pkg: &windows::ApplicationModel::Package) -> Option<String> {
    let base = pkg.InstalledPath().ok()?.to_string();
    if base.is_empty() {
        return None;
    }
    let manifest = std::path::Path::new(&base).join("AppxManifest.xml");
    let xml = std::fs::read_to_string(manifest).ok()?;
    let key = "<DisplayName>";
    let start = xml.find(key)? + key.len();
    let rest = &xml[start..];
    let end = rest.find("</DisplayName>")?;
    let value = rest[..end].trim();
    if value.is_empty() || value.starts_with("ms-resource:") {
        None
    } else {
        Some(value.to_owned())
    }
}
/// Resolve a UWP package's install-path mtime to an RFC3339 string.
///
/// UWP パッケージのインストール先の最終更新時刻を RFC3339 形式の文字列にする。
fn read_install_mtime(pkg: &windows::ApplicationModel::Package) -> Option<String> {
    let path_hstring = pkg.InstalledPath().ok()?;
    let path = path_hstring.to_string();
    if path.is_empty() {
        return None;
    }
    let meta = std::fs::metadata(&path).ok()?;
    let modified = meta.modified().ok()?;
    let duration = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(unix_secs_to_rfc3339(duration.as_secs() as i64))
}

// ── Date helper ──────────────────────────────────────────────────────────────
// ── 日付の補助関数 ──

/// Format Unix epoch seconds as `YYYY-MM-DDTHH:MM:SSZ` (UTC).
///
/// Unix エポックからの秒数を UTC の `YYYY-MM-DDTHH:MM:SSZ` 形式に変換する。
///
/// 【補足】外部の日付ライブラリ（chrono など）に依存しないため、通算日数から年月日を求める
/// 既知のアルゴリズム（Howard Hinnant の days-from-civil の逆変換）で自前計算している。
/// 719_468 は 0000-03-01 から 1970-01-01 までの日数、146_097 は 400 年分の日数。
fn unix_secs_to_rfc3339(secs: i64) -> String {
    let days = secs.div_euclid(86_400);
    let seconds_of_day = secs.rem_euclid(86_400);
    let hour = seconds_of_day / 3600;
    let minute = (seconds_of_day % 3600) / 60;
    let second = seconds_of_day % 60;

    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        y, m, d, hour, minute, second
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    // 【補足】実際に COM で .lnk を一時ディレクトリに作成し、リンク先が `%windir%` を含む環境変数形式でも
    // resolve_lnk が展開済みの cmd.exe パスを bundle_id に返し、引数（空白・引用符入り）を
    // 変えずに launch_path の末尾へ付けることを検証する。Windows 上でのみ意味のある統合寄りのテスト。
    #[test]
    fn shortcut_environment_target_resolves_without_changing_arguments() {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .expect("initialize COM for shortcut resolution");
        struct Apartment;
        impl Drop for Apartment {
            fn drop(&mut self) {
                unsafe { CoUninitialize() };
            }
        }
        let _apartment = Apartment;
        let directory = tempfile::tempdir().expect("create shortcut fixture directory");
        let link_path = directory.path().join("Environment target.lnk");
        let link_path_wide = to_wide_nul(link_path.to_str().expect("fixture path is UTF-8"));
        let target = to_wide_nul(r"%windir%\system32\cmd.exe");
        let expected = PathBuf::from(std::env::var_os("windir").expect("Windows directory"))
            .join("system32")
            .join("cmd.exe")
            .canonicalize()
            .expect("Windows command processor exists");

        for arguments in ["", r#"/d /c echo "argument with spaces""#] {
            let link: IShellLinkW = unsafe {
                CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).expect("create shell link")
            };
            let arguments_wide = to_wide_nul(arguments);
            let persist: IPersistFile = link.cast().expect("shell link persistence");
            unsafe {
                link.SetPath(PCWSTR(target.as_ptr()))
                    .expect("set environment target");
                link.SetArguments(PCWSTR(arguments_wide.as_ptr()))
                    .expect("set arguments");
                persist
                    .Save(PCWSTR(link_path_wide.as_ptr()), true)
                    .expect("save shortcut");
                let mut raw = vec![0u16; MAX_PATH as usize + 1];
                link.GetPath(
                    &mut raw,
                    std::ptr::null_mut(),
                    windows::Win32::UI::Shell::SLGP_RAWPATH.0 as u32,
                )
                .expect("inspect raw target");
                assert!(
                    decode_wstr(&raw).starts_with('%'),
                    "fixture must preserve its environment token"
                );
            }

            let app = resolve_lnk(&link_path).expect("discover environment shortcut");
            assert_eq!(
                PathBuf::from(&app.bundle_id)
                    .canonicalize()
                    .expect("resolved executable exists"),
                expected
            );
            assert!(!app.launch_path.contains("%windir%"));
            if !arguments.is_empty() {
                assert!(app.launch_path.ends_with(&format!(" {arguments}")));
            }
        }
    }

    // 【補足】WinRT 呼び出しが固まった状況を、チャネルで解放されるまで戻らないワーカーで再現する。
    // 検証内容: (1) 最初の呼び出しは Timeout、(2) その間の 100 回の再試行はすべて Busy でスレッドが増えない
    // （starts=1, max_active=1）、(3) 遅れてワーカーが戻ると in_flight が解除されクールダウンに入る、
    // (4) クールダウン（40ms）経過後は正常に結果を返す。スレッドが際限なく溜まる不具合の回帰防止。
    #[test]
    fn wedged_uwp_scan_has_bounded_worker_growth_and_recovers() {
        let gate = Arc::new(UwpScanSingleFlight::new(40));
        let starts = Arc::new(AtomicUsize::new(0));
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();

        let starts_for_worker = Arc::clone(&starts);
        let active_for_worker = Arc::clone(&active);
        let max_active_for_worker = Arc::clone(&max_active);
        let first = gate.run(Duration::from_millis(20), move || {
            starts_for_worker.fetch_add(1, Ordering::SeqCst);
            let now_active = active_for_worker.fetch_add(1, Ordering::SeqCst) + 1;
            max_active_for_worker.fetch_max(now_active, Ordering::SeqCst);
            started_tx
                .send(())
                .expect("test should observe worker start");
            release_rx.recv().expect("test should release worker");
            active_for_worker.fetch_sub(1, Ordering::SeqCst);
            7
        });

        assert_eq!(first, Err(UwpScanDeadlineError::Timeout));
        started_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("worker should have started");

        for _ in 0..100 {
            assert_eq!(
                gate.run(Duration::from_millis(20), || 99),
                Err(UwpScanDeadlineError::Busy)
            );
        }
        assert_eq!(starts.load(Ordering::SeqCst), 1);
        assert_eq!(max_active.load(Ordering::SeqCst), 1);

        release_tx
            .send(())
            .expect("worker should still be listening");
        let wait_deadline = Instant::now() + Duration::from_secs(1);
        while gate.in_flight.load(Ordering::Acquire) && Instant::now() < wait_deadline {
            thread::yield_now();
        }
        assert!(!gate.in_flight.load(Ordering::Acquire));
        assert_eq!(
            gate.run(Duration::from_millis(20), || 99),
            Err(UwpScanDeadlineError::Busy),
            "a late return should enter cooldown"
        );

        thread::sleep(Duration::from_millis(50));
        assert_eq!(gate.run(Duration::from_secs(1), || 42), Ok(42));
        assert_eq!(max_active.load(Ordering::SeqCst), 1);
    }

    // 【補足】以下 4 つは looks_like_opaque_system_family の判定規則（GUID 形式・Windows.Internal 接頭辞は除外、
    // 一般的なアプリは残す、`_pubid` が無い名前も判定できる）を検証する。
    #[test]
    fn opaque_system_family_matches_guid_prefix() {
        // Both real-world examples seen on a stock Win11 image where
        // Package.DisplayName resolved to an unresolved ms-resource:
        // token and AppxManifest.xml didn't have a Properties/DisplayName.
        // どちらも標準構成の Windows 11 イメージで実際に観測した例。
        // Package.DisplayName は未解決の ms-resource: トークンとなり、
        // AppxManifest.xml に Properties/DisplayName もなかった。
        assert!(looks_like_opaque_system_family(
            "1527c705-839a-4832-9118-54d4Bd6a0c89_cw5n1h2txyewy"
        ));
        assert!(looks_like_opaque_system_family(
            "F46D4000-FD22-4DB4-AC8E-4E1DDDE828FE_cw5n1h2txyewy"
        ));
    }

    #[test]
    fn opaque_system_family_matches_internal_namespace() {
        assert!(looks_like_opaque_system_family(
            "Windows.Internal.ShellExperience_cw5n1h2txyewy"
        ));
        assert!(looks_like_opaque_system_family(
            "Windows.Internal.PrintingFramework_cw5n1h2txyewy"
        ));
    }

    #[test]
    fn opaque_system_family_keeps_real_apps() {
        // Familiar packaged apps must NOT be filtered out — their family
        // names don't look like GUIDs and don't start with the internal
        // prefix.
        // よく使われるパッケージアプリは除外してはならない。これらの
        // ファミリ名は GUID のような形ではなく、内部用の接頭辞でも始まらない。
        assert!(!looks_like_opaque_system_family(
            "Microsoft.WindowsNotepad_8wekyb3d8bbwe"
        ));
        assert!(!looks_like_opaque_system_family(
            "Microsoft.WindowsCalculator_8wekyb3d8bbwe"
        ));
        assert!(!looks_like_opaque_system_family(
            "Microsoft.MicrosoftEdge.Stable_8wekyb3d8bbwe"
        ));
        assert!(!looks_like_opaque_system_family(
            "SpotifyAB.SpotifyMusic_zpdnekdrzrea0"
        ));
    }

    #[test]
    fn opaque_system_family_handles_missing_publisher_suffix() {
        // No underscore = no publisher half. Still examine the whole
        // string for the GUID / internal-namespace shape.
        // アンダースコアがなければ発行者の部分もない。その場合も
        // 文字列全体を調べ、GUID や内部の名前空間に当たるかを判定する。
        assert!(looks_like_opaque_system_family(
            "1527c705-839a-4832-9118-54d4Bd6a0c89"
        ));
        assert!(!looks_like_opaque_system_family("Microsoft.WindowsNotepad"));
        assert!(!looks_like_opaque_system_family(""));
    }
}
