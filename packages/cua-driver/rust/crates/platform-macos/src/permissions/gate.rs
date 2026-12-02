//! First-launch permissions gate — CLI flow.
//!
//! Rust port of Swift's `PermissionsGate` (SwiftUI panel + polling).  The
//! Rust port intentionally drops the SwiftUI window and reimplements the
//! flow as a terminal-only experience:
//!
//!   1. Inspect TCC state on `serve` startup.
//!   2. If any required grant is missing, print a clear explanation
//!      (which grant, why qwen-cua-driver needs it, what to do next).
//!   3. Open the relevant `System Settings` pane(s) via the
//!      `x-apple.systempreferences:` URL scheme.
//!   4. Poll TCC state every second.  Emit a "still waiting" line every
//!      5 seconds so the user knows the daemon is still alive and what
//!      it is waiting for.
//!   5. As soon as everything flips green, print a confirmation and
//!      return — `serve` proceeds normally.
//!
//! Opt-out: `--no-permissions-gate` flag or
//! `CUA_DRIVER_RS_PERMISSIONS_GATE` set to `0` / `false` / `no` / `off`
//! (case-insensitive) skips the entire flow.  Intended for CI / headless
//! automation where blocking on user input would deadlock the runner.
//!
//! Why no GUI window: the Swift gate uses AppKit + SwiftUI which would
//! require a full overlay + NSApplication run loop just to display a
//! dialog.  cua-driver-rs already has a separate AppKit thread for the
//! cursor overlay, and grafting another window onto it is a recipe for
//! main-thread deadlocks.  A terminal-driven flow is uglier but reliable
//! and works headless (with the opt-out flag), which is exactly the
//! audience for the Rust port.
//!
//! A future enhancement could open a native `NSAlert` via objc2 for a
//! more polished look — left as a follow-up; CLI is the MVP.
//!
//! 初回起動時に必要な権限を確認し、端末で設定手順を案内する。
//!
//! Swift 版の PermissionsGate は SwiftUI パネルを表示し、許可状態を定期的に調べる。
//! Rust 版では意図的に SwiftUI ウィンドウを省き、次のように端末だけで完結する形で実装している。
//!
//!
//! 1. serve の起動時に macOS のプライバシー権限（TCC）の状態を確認する。
//! 2. 不足している権限があれば、その名前、qwen-cua-driver が必要とする理由、次の操作を表示する。
//! 3. x-apple.systempreferences: URL スキームで、該当する「システム設定」の画面を開く。
//! 4. TCC の状態を毎秒確認する。
//! 5 秒ごとに待機中の権限を表示し、デーモンが動いていることを伝える。
//! 5. 必要な権限がすべて許可されたら、その旨を表示して呼び出し元に戻る。
//! serve は通常の処理を続ける。
//!
//! --no-permissions-gate を指定するか、CUA_DRIVER_RS_PERMISSIONS_GATE に 0、
//! false、no、off のいずれかを設定すると、この案内と待機を丸ごと省く。
//! 大文字・小文字は区別しない。
//! 人の入力を待つとランナーが停止する CI やヘッドレス環境向け。
//!
//! GUI ウィンドウを使わない理由。
//! Swift 版は AppKit と SwiftUI を使い、ダイアログのために
//! ウィンドウと NSApplication のイベントループが必要になる。
//! Rust 版はすでにカーソルオーバーレイに AppKit を使っており、同じ処理に
//! 別のウィンドウを組み込むとメインスレッドがデッドロックするおそれがある。
//! 端末による案内は安定して動作し、確認を省く設定と合わせればヘッドレスでも使える。
//!
//! 最初の実装は CLI とし、より洗練された表示のために objc2 で
//! ネイティブの NSAlert を開く案は、将来の改善として残している。

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::Result;

use crate::permissions::status::{
    current_status, request_accessibility, request_screen_recording, PermissionsStatus,
};

/// Which TCC grant is missing.  Each variant maps 1:1 to a System Settings
/// pane URL via [`MissingPermission::settings_url`].
///
/// 不足している TCC 権限の種類。
/// 各バリアントは settings_url を介して「システム設定」の該当画面の URL と一対一に対応する。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MissingPermission {
    Accessibility,
    ScreenRecording,
}

impl MissingPermission {
    /// Short human-readable label used in CLI output.
    ///
    /// CLI に表示する短い権限名。
    pub fn label(self) -> &'static str {
        match self {
            Self::Accessibility => "Accessibility",
            Self::ScreenRecording => "Screen Recording",
        }
    }

    /// One-line rationale shown in the missing-permission listing.  Text
    /// adapted from the Swift gate's SwiftUI subtitle copy.
    ///
    /// 不足している権限の一覧に、その権限が必要な理由を 1 行で表示する。
    /// 文言は Swift 版の SwiftUI パネルにある補足説明に基づく。
    pub fn rationale(self) -> &'static str {
        match self {
            Self::Accessibility => {
                "lets qwen-cua-driver read the accessibility tree of running apps and \
                 send clicks / keystrokes via AX RPC."
            }
            Self::ScreenRecording => {
                "lets qwen-cua-driver capture per-window screenshots so agents can see \
                 the current UI state alongside the tree."
            }
        }
    }

    /// `x-apple.systempreferences:` URL that deep-links into the matching
    /// Privacy pane.  Same strings the Swift gate uses.
    ///
    /// x-apple.systempreferences: で始まる URL で、対応するプライバシー設定画面を直接開く。
    /// Swift 版と同じ文字列を使う。
    pub fn settings_url(self) -> &'static str {
        match self {
            Self::Accessibility => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
            }
            Self::ScreenRecording => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            }
        }
    }
}

/// All missing required permissions, derived from a [`PermissionsStatus`]
/// snapshot.  Returns an empty vec when everything is granted.
///
/// PermissionsStatus のスナップショットから、必要な権限のうち未許可のものをすべて返す。
/// すべて許可済みなら空のベクターを返す。
pub fn missing_from_status(status: PermissionsStatus) -> Vec<MissingPermission> {
    let mut out = Vec::new();
    if !status.accessibility {
        out.push(MissingPermission::Accessibility);
    }
    if !status.screen_recording {
        out.push(MissingPermission::ScreenRecording);
    }
    out
}

/// Inspect live TCC state and return whatever is missing.  Convenience
/// wrapper around `missing_from_status(current_status())`.
///
/// 現在の TCC 状態を読み、不足する権限を返す。
/// missing_from_status(current_status()) をまとめた補助関数。
pub fn check_required_permissions() -> Vec<MissingPermission> {
    missing_from_status(current_status())
}

/// Open the System Settings pane for a single permission via `open(1)`.
///
/// macOS routes `x-apple.systempreferences:` URLs through `System Settings`
/// automatically — same mechanism the Swift gate uses via `NSWorkspace.open`.
///
/// open(1) で、一つの権限に対応する「システム設定」の画面を開く。
///
/// macOS は x-apple.systempreferences: URL を自動的に「システム設定」に渡す。
/// Swift 版の NSWorkspace.open と同じ仕組み。
pub fn open_system_settings_for(permission: MissingPermission) -> Result<()> {
    let status = std::process::Command::new("open")
        .arg(permission.settings_url())
        .status()?;
    if !status.success() {
        anyhow::bail!(
            "`open {}` exited with status {:?}",
            permission.settings_url(),
            status.code()
        );
    }
    Ok(())
}

/// Knobs for [`run_if_needed`].  Defaults are tuned for an interactive
/// `serve` startup; CI callers should set `opt_out = true` (either via
/// the `--no-permissions-gate` flag or the env-var honored by
/// [`GateOpts::from_env_and_flag`]).
///
/// run_if_needed のオプション。
/// 既定値は対話的に serve を起動する場合に合わせてある。
/// CI では --no-permissions-gate または GateOpts::from_env_and_flag が
/// 読む環境変数から opt_out を true にする。
#[derive(Debug, Clone)]
pub struct GateOpts {
    /// When `true` the gate is a no-op even if permissions are missing.
    ///
    /// true なら、必要な権限が足りなくても案内や待機を行わない。
    pub opt_out: bool,
    /// Cap the polling phase so a forgotten daemon does not hang
    /// forever.  `None` means "wait indefinitely" — matches Swift's
    /// SwiftUI panel which has no built-in timeout.  Default: 10 min.
    ///
    /// 放置したデーモンがいつまでも待たないよう、ポーリング時間に上限を設ける。
    /// None なら無期限で、タイムアウトを設けない SwiftUI パネルと同じ。
    /// 既定は 10 分。
    pub deadline: Option<Duration>,
    /// How often to re-check TCC state.  Default: 1s — same cadence as
    /// the Swift gate's `Timer.scheduledTimer(withTimeInterval: 1.0)`.
    ///
    /// TCC の状態を再確認する間隔。
    /// 既定は 1 秒で、Swift 版の Timer.scheduledTimer(withTimeInterval: 1.0) と同じ周期。
    pub poll_interval: Duration,
    /// How often to print a "still waiting for X" status line.  Default:
    /// 5s — frequent enough to reassure the user the daemon is alive,
    /// rare enough not to spam the terminal.
    ///
    /// 待っている権限を端末に再表示する間隔。
    /// 既定は 5 秒。
    /// デーモンが動いていると伝えつつ、端末が通知で埋まらないようにする。
    pub status_interval: Duration,
    /// When `true` and a required permission is missing, also raise the
    /// macOS TCC prompts (`AXIsProcessTrustedWithOptions` /
    /// `CGRequestScreenCaptureAccess`).  Helpful on first launch when
    /// the process has never asked before.  Default: true.
    ///
    /// true で必要な権限が不足している場合、AXIsProcessTrustedWithOptions または
    /// CGRequestScreenCaptureAccess を通じて macOS の許可ダイアログも要求する。
    /// プロセスがまだ権限を求めたことのない初回起動で使う。
    /// 既定は true。
    pub also_raise_prompts: bool,
    /// When `true` (default), `open` the System Settings pane for the
    /// missing permission(s).  Set false to suppress the auto-open in
    /// tests or scripted scenarios.
    ///
    /// true（既定）なら、必要な権限に対応する「システム設定」を open で開く。
    /// テストやスクリプトで自動表示を止める場合は false。
    pub open_settings: bool,
}

impl Default for GateOpts {
    fn default() -> Self {
        Self {
            opt_out: false,
            deadline: Some(Duration::from_secs(10 * 60)),
            poll_interval: Duration::from_secs(1),
            status_interval: Duration::from_secs(5),
            also_raise_prompts: true,
            open_settings: true,
        }
    }
}

impl GateOpts {
    /// Construct from the standard env-var
    /// (`CUA_DRIVER_RS_PERMISSIONS_GATE` set to `0` / `false` / `no` /
    /// `off`, case-insensitive, disables the gate), an explicit
    /// `--no-permissions-gate` flag, and embedded mode
    /// (`CUA_DRIVER_EMBEDDED=1`).  Any signal is sufficient to opt out.
    /// Embedded mode opts out because the host app owns the grant flow;
    /// the driver must never raise its own prompts.
    ///
    /// 通常の環境変数、明示的な --no-permissions-gate、組み込みモードのどれか一つで案内を省ける。
    /// CUA_DRIVER_RS_PERMISSIONS_GATE は 0、false、no、off を大文字・小文字の区別なく受け付ける。
    /// CUA_DRIVER_EMBEDDED=1 の場合、許可を求める UI はホストアプリが
    /// 担当するので、ドライバー独自のダイアログは出さない。
    pub fn from_env_and_flag(no_gate_flag: bool) -> Self {
        // Match the standard list of "off" sentinels case-insensitively so
        // CI scripts can use any of `0`, `false`, `no`, `off`, `FALSE`,
        // `Off`, etc. without surprises.  Anything not in this set leaves
        // the gate active — fail-safe default for first-launch UX.
        // CI の表記に合わせて、0、false、no、off のほか FALSE や Off といった大小文字の違いも受け付ける。
        // 一覧にない値であれば、初回起動時の案内は既定どおり有効。
        let env_disabled = std::env::var("CUA_DRIVER_RS_PERMISSIONS_GATE")
            .ok()
            .map(|v| {
                let lower = v.to_ascii_lowercase();
                matches!(lower.as_str(), "0" | "false" | "no" | "off")
            })
            .unwrap_or(false);
        Self {
            opt_out: no_gate_flag || env_disabled || cua_driver_core::embedded_mode(),
            ..Self::default()
        }
    }
}

/// Set by `reexec_self` on the restarted process so its `run_if_needed`
/// polls SILENTLY instead of re-raising the TCC prompts on every ~25s
/// re-exec (which otherwise spams the user with "Cua Driver" dialogs).
///
/// reexec_self は再実行するプロセスにこの値を設定する。
/// 以後の run_if_needed は状態の確認だけを続け、約 25 秒ごと
/// の再実行で「Cua Driver」の許可ダイアログを繰り返さない。
const GATE_REEXEC_ENV: &str = "CUA_DRIVER_RS_GATE_REEXEC";

/// Persists the gate's original start time (unix seconds) across re-execs
/// so the `deadline` is cumulative. Without it each re-exec'd process resets
/// `start`, and since a re-exec fires (~25s) well before the deadline
/// (~10min) the deadline never triggers and the daemon re-execs forever.
///
/// 最初に権限確認を開始した UNIX 時刻（秒）を再実行後にも引き継ぎ、deadline を全体の期限にする。
/// 開始時刻が毎回リセットされると、約 10 分の期限に達する前に
/// 約 25 秒で次の再実行が起き、許可されない限り再実行が終わらない。
const GATE_START_ENV: &str = "CUA_DRIVER_RS_GATE_START_UNIX";
const GATE_TELEMETRY_START_MILLIS_ENV: &str = "CUA_DRIVER_RS_GATE_TELEMETRY_START_MILLIS";
const GATE_ENGAGED_ARG: &str = "--cua-internal-gate-engaged";
const GATE_MISSING_ACCESSIBILITY_ARG: &str = "--cua-internal-gate-missing-accessibility";
const GATE_MISSING_SCREEN_RECORDING_ARG: &str = "--cua-internal-gate-missing-screen-recording";
const GATE_PANEL_SHOWN_ARG: &str = "--cua-internal-gate-panel-shown";
const GATE_PANEL_DISMISSED_ARG: &str = "--cua-internal-gate-panel-dismissed";

static GATE_ENGAGED: AtomicBool = AtomicBool::new(false);
static GATE_MISSING_ACCESSIBILITY: AtomicBool = AtomicBool::new(false);
static GATE_MISSING_SCREEN_RECORDING: AtomicBool = AtomicBool::new(false);
static GATE_PANEL_SHOWN: AtomicBool = AtomicBool::new(false);
static GATE_PANEL_DISMISSED: AtomicBool = AtomicBool::new(false);
static GATE_STARTED_REPORTED: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GateTelemetryContext {
    pub engaged: bool,
    pub missing_accessibility: bool,
    pub missing_screen_recording: bool,
    pub panel_shown: bool,
    pub dismissed: bool,
    pub elapsed: Duration,
}

/// Bounded progress signals emitted while an interactive permissions-gate
/// episode is in flight. The binary owns telemetry delivery; this platform
/// module reports only content-free state transitions plus the existing
/// bounded gate context.
///
/// 対話的な権限確認を開始してから終了するまでの、種類を限定した進捗通知。
/// テレメトリーの送信はバイナリが担当する。
/// このプラットフォームモジュールが伝えるのは、ユーザーのコンテンツを
/// 含まない状態遷移と、あらかじめ定義した権限確認関連の情報だけ。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GateProgress {
    Started,
    Dismissed,
}

pub fn is_gate_reexec() -> bool {
    std::env::var_os(GATE_REEXEC_ENV).is_some()
}

fn has_internal_arg(value: &str) -> bool {
    std::env::args_os().any(|arg| arg == value)
}

/// Return only the bounded state needed by the binary's telemetry layer. The
/// start time plus bounded hidden argv flags survive the TCC cache-clearing
/// re-exec loop, allowing one terminal event for the whole gate episode.
///
/// バイナリのテレメトリーに必要な限られた状態だけを返す。
/// 開始時刻と所定の内部コマンドラインフラグを TCC キャッシュ更新のための再実行後に
/// も保持し、一連の権限確認全体で終了イベントを一度だけ送れるようにする。
pub fn telemetry_context() -> GateTelemetryContext {
    let engaged = GATE_ENGAGED.load(Ordering::Relaxed) || has_internal_arg(GATE_ENGAGED_ARG);
    let missing_accessibility = GATE_MISSING_ACCESSIBILITY.load(Ordering::Relaxed)
        || has_internal_arg(GATE_MISSING_ACCESSIBILITY_ARG);
    let missing_screen_recording = GATE_MISSING_SCREEN_RECORDING.load(Ordering::Relaxed)
        || has_internal_arg(GATE_MISSING_SCREEN_RECORDING_ARG);
    let started = std::env::var(GATE_START_ENV)
        .ok()
        .and_then(|value| value.parse::<u64>().ok());
    let telemetry_started = std::env::var(GATE_TELEMETRY_START_MILLIS_ENV)
        .ok()
        .and_then(|value| value.parse::<u128>().ok());
    let elapsed = telemetry_started
        .and_then(|started| {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()
                .map(|now| Duration::from_millis(now.as_millis().saturating_sub(started) as u64))
        })
        .unwrap_or_default();
    GateTelemetryContext {
        engaged: started.is_some()
            && engaged
            && (missing_accessibility || missing_screen_recording),
        missing_accessibility,
        missing_screen_recording,
        panel_shown: GATE_PANEL_SHOWN.load(Ordering::Relaxed)
            || has_internal_arg(GATE_PANEL_SHOWN_ARG),
        dismissed: GATE_PANEL_DISMISSED.load(Ordering::Relaxed)
            || has_internal_arg(GATE_PANEL_DISMISSED_ARG),
        elapsed,
    }
}

fn begin_gate_episode(initial: PermissionsStatus) {
    let already_engaged =
        GATE_ENGAGED.swap(true, Ordering::Relaxed) || has_internal_arg(GATE_ENGAGED_ARG);
    if !already_engaged {
        GATE_MISSING_ACCESSIBILITY.store(!initial.accessibility, Ordering::Relaxed);
        GATE_MISSING_SCREEN_RECORDING.store(!initial.screen_recording, Ordering::Relaxed);
    }
    if std::env::var_os(GATE_START_ENV).is_none() {
        if let Ok(now) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
            std::env::set_var(GATE_START_ENV, now.as_secs().to_string());
            std::env::set_var(GATE_TELEMETRY_START_MILLIS_ENV, now.as_millis().to_string());
        }
    }
}

/// Initialize the environment-backed gate timestamps before the daemon starts
/// any background threads. Later panel state is held in atomics and copied to
/// bounded hidden argv flags only at re-exec time. A returned `Started`
/// transition belongs to this first probe and should be delivered before the
/// caller performs other startup work.
///
/// デーモンがバックグラウンドスレッドを起動する前に、環境変数に保持する開始時刻を初期化する。
/// その後のパネル状態はアトミック変数に保持し、再実行するときだけ所定の内部引数に写す。
/// Started が返ればこの初回確認に対応する通知なので、呼び出し元はほかの起動処理より先に送る。
pub fn prepare_telemetry_context(opt_out: bool) -> Option<(GateProgress, GateTelemetryContext)> {
    if opt_out || is_gate_reexec() || std::env::var_os(GATE_START_ENV).is_some() {
        return None;
    }
    let initial = current_status();
    if !initial.all_granted() {
        begin_gate_episode(initial);
        GATE_STARTED_REPORTED.store(true, Ordering::Relaxed);
        return Some((GateProgress::Started, telemetry_context()));
    }
    None
}

/// Run the gate if needed.  When called and the process already has both
/// grants, this returns immediately without printing anything — the
/// `serve` happy path is unaffected.
///
/// When grants are missing and `opt_out` is false:
///   - Prints the missing-permissions banner.
///   - Optionally raises the system TCC prompts (`also_raise_prompts`).
///   - Opens the System Settings pane(s) for the user.
///   - Polls TCC every `poll_interval` and re-emits a status line every
///     `status_interval` until everything is green or `deadline` elapses.
///
/// Returns `Ok(())` on success (all green or opt-out).  Returns
/// `Err` only if the deadline elapsed without all permissions granted —
/// callers may choose to continue anyway and let individual tools fail
/// with their existing error messages, mirroring Swift's "user closes
/// the panel" path.
///
/// 必要なときだけ権限を確認して案内する。
/// プロセスに二つの許可が揃っていれば何も表示せずすぐに戻り、通常どおり serve を起動できる。
///
/// 権限が不足し、opt_out が false の場合に行う処理。
/// - 不足している権限を説明するバナーを表示する。
/// - also_raise_prompts に従い、必要であればシステムの TCC 許可ダイアログを要求する。
/// - ユーザーのために、該当する「システム設定」の画面を開く。
/// - 全権限が許可されるか deadline に達するまで、poll_interval ごと
///   に TCC を確認し、status_interval ごとに状況を表示する。
///
/// すべて許可された場合、または確認を省いた場合は Ok(())。
/// 期限を過ぎても必要な許可が揃わない場合だけ Err を返す。
/// Swift 版でユーザーがパネルを閉じた場合と同じく、呼び出し元は処理を
/// 続け、個々のツールが従来のエラーで権限不足を知らせる形にもできる。
pub fn run_if_needed(opts: GateOpts) -> Result<()> {
    run_if_needed_with_observer(opts, |_, _| {})
}

/// Run the gate while reporting bounded progress transitions to `observer`.
/// The first process reports `Started`; TCC cache-refresh re-execs skip it.
/// `Dismissed` is reported as soon as the native panel returns that outcome.
///
/// 権限確認を実行し、定義済みの状態遷移を observer に通知する。
/// 最初のプロセスは Started を通知するが、TCC のキャッシュ更新のために再実行したプロセスは通知しない。
/// ネイティブパネルが Dismissed を返したら、その時点で通知する。
pub fn run_if_needed_with_observer<F>(opts: GateOpts, mut observer: F) -> Result<()>
where
    F: FnMut(GateProgress, GateTelemetryContext),
{
    if opts.opt_out {
        tracing::debug!("permissions gate skipped (opt_out=true)");
        return Ok(());
    }

    let initial = current_status();
    if initial.all_granted() {
        // Fast path: everything already green.  No banner, no polling —
        // the user sees nothing different from before this gate existed.
        // 両方とも許可済みならすぐに戻る。
        // バナーもポーリングもなく、この案内を導入する前と同じように起動する。
        return Ok(());
    }
    begin_gate_episode(initial);

    let gate_reexec = is_gate_reexec();
    if should_report_started(
        initial,
        gate_reexec,
        GATE_STARTED_REPORTED.load(Ordering::Relaxed),
    ) {
        GATE_STARTED_REPORTED.store(true, Ordering::Relaxed);
        observer(GateProgress::Started, telemetry_context());
    }

    // A gate re-exec (`wait_for_grants` restarts the daemon ~every 25s to
    // refresh the per-process TCC trust cache) re-runs this function. The
    // FIRST process already raised the TCC prompts + showed the panel;
    // re-doing that on every re-exec spams a fresh "Cua Driver" dialog at the
    // user (forever, since a stale/never-granted state keeps re-execing). A
    // re-exec'd process polls SILENTLY instead — skip the prompts + panel and
    // go straight to the wait loop, which re-checks the grant and re-execs.
    // wait_for_grants はプロセス内の TCC キャッシュを更新するため、
    // 約 25 秒ごとにデーモンを再実行し、この関数がもう一度呼ばれる。
    // 許可ダイアログやパネルは最初のプロセスですでに扱っている。
    // キャッシュが古い場合や未許可のままの場合に同じダイアログを繰り返さないよう、
    // 再実行後はパネルを表示せず、許可を確認する待機ループに直接入る。
    if gate_reexec {
        return wait_for_grants(&opts);
    }

    let missing = missing_from_status(initial);

    // Raise the TCC system prompts BEFORE showing our panel. The
    // `AXIsProcessTrustedWithOptions` / `CGRequestScreenCaptureAccess`
    // calls have a side effect critical to the user flow: they
    // register the calling process with the TCC daemon, which is what
    // makes the app appear in
    //   System Settings → Privacy & Security → {Accessibility,Screen Recording}
    // with its toggle ready to flip. Without that registration, our
    // "Open System Settings" button takes the user to a pane where
    // CuaDriver simply isn't listed — they see nothing to grant.
    //
    // The Swift gate did the same registration via the matching
    // `Permissions.requestAccessibility()` / `requestScreenRecording()`
    // calls before its panel appeared. Moving them earlier here closes
    // a UX regression the original Phase 1 wiring introduced: prompts
    // used to happen after the panel, racing with the user clicking
    // "Open Settings".
    //
    // These calls are no-ops when the grant is already active so the
    // happy-path (both green) sees no UI from this block.
    // ドライバーのパネルを出す前に、システムの TCC 許可ダイアログを要求する。
    // AXIsProcessTrustedWithOptions と CGRequestScreenCaptureAccess は、
    // 呼び出し元のプロセスを TCC デーモンに登録する役割も持つ。
    // 登録されて初めて「システム設定」の「プライバシーとセキュリティ」に
    // ある「アクセシビリティ」や「画面収録」にアプリと切り替えスイッチが現れる。
    // 未登録では「Open System Settings」で画面を開いても、許可の対象となるアプリが表示されない。
    //
    // Swift 版でも、パネルを表示する前に Permissions.requestAccessibility()
    // と requestScreenRecording() で登録していた。
    // 初期の Rust 版はパネル表示の後に許可ダイアログを出しており、
    // ユーザーが先に「Open Settings」を押してしまう場合があった。
    // この順番の変更でその問題を解消する。
    //
    // すでに許可された権限についてこれらの呼び出しは何もしない。
    // 両方とも許可済みの通常起動で、この処理が画面を表示することはない。
    if opts.also_raise_prompts {
        if missing.contains(&MissingPermission::Accessibility) {
            let _ = request_accessibility();
        }
        if missing.contains(&MissingPermission::ScreenRecording) {
            let _ = request_screen_recording();
        }
    }

    // Try to present a native NSPanel before falling back to the
    // terminal banner. The panel's 1 Hz poll can also auto-resolve
    // before the user touches a button — the trailing
    // `wait_for_grants` loop becomes optional in that case. Outcomes:
    //
    //   * `NotShown` — historical CLI path: print the banner, auto-
    //     open Settings (when `open_settings` is true), wait.
    //   * `ShownOpenSettings` — user clicked the primary button; open
    //     Settings on their behalf, then wait.
    //   * `ShownDismissed` — user clicked "Continue anyway" or the red
    //     dot; skip the auto-open since the user declined the guided
    //     flow, but still wait so a later manual grant unblocks.
    //   * `ShownAllGranted` — the panel's poll loop saw both grants
    //     flip green; skip the wait loop entirely.
    // 端末バナーを出す前に、条件が揃えばネイティブの NSPanel を表示する。
    // 1 秒周期の確認でボタンを押す前にすべての許可が揃うこと
    // もあり、その場合は後続の wait_for_grants を省ける。
    // 表示結果ごとの処理は次のとおり。
    //
    // - NotShown は従来の端末経路。
    // バナーを表示し、open_settings が true なら「システム設定」を開いて待つ。
    // - ShownOpenSettings はユーザーが主ボタンを押した場合。
    // 「システム設定」を開いてから許可を待つ。
    // - ShownDismissed は「Continue anyway」または赤い閉じるボタンを押した場合。
    // 案内を断ったので設定を自動では開かず、その後に手動で許可されれば続行できるよう待機する。
    // - ShownAllGranted はパネルのポーリングで両方の許可を確認できた場合。
    // 以後の待機ループは省く。
    let presentation = present_panel_if_available(initial);
    if presentation != PanelPresentation::NotShown {
        GATE_PANEL_SHOWN.store(true, Ordering::Relaxed);
    }
    if progress_for_presentation(presentation) == Some(GateProgress::Dismissed) {
        GATE_PANEL_DISMISSED.store(true, Ordering::Relaxed);
        observer(GateProgress::Dismissed, telemetry_context());
    }
    let should_auto_open_settings;
    let skip_wait_loop;
    match presentation {
        PanelPresentation::NotShown => {
            print_banner(&missing, opts.open_settings);
            should_auto_open_settings = opts.open_settings;
            skip_wait_loop = false;
        }
        PanelPresentation::ShownOpenSettings => {
            should_auto_open_settings = opts.open_settings;
            skip_wait_loop = false;
        }
        PanelPresentation::ShownDismissed => {
            should_auto_open_settings = false;
            skip_wait_loop = false;
        }
        PanelPresentation::ShownAllGranted => {
            should_auto_open_settings = false;
            skip_wait_loop = true;
        }
    }

    if should_auto_open_settings {
        for m in &missing {
            if let Err(e) = open_system_settings_for(*m) {
                eprintln!("  (could not auto-open Settings for {}: {e})", m.label());
            }
        }
    }

    if skip_wait_loop {
        return Ok(());
    }
    wait_for_grants(&opts)
}

fn should_report_started(
    initial: PermissionsStatus,
    gate_reexec: bool,
    already_reported: bool,
) -> bool {
    !initial.all_granted() && !gate_reexec && !already_reported
}

fn progress_for_presentation(presentation: PanelPresentation) -> Option<GateProgress> {
    match presentation {
        PanelPresentation::ShownDismissed => Some(GateProgress::Dismissed),
        PanelPresentation::NotShown
        | PanelPresentation::ShownOpenSettings
        | PanelPresentation::ShownAllGranted => None,
    }
}

/// Outcome of a panel-present attempt. Drives the subsequent flow in
/// [`run_if_needed`] — see comments at the call site.
///
/// パネルを表示しようとした結果。
/// これを基に run_if_needed が次の処理を選ぶ。
/// 呼び出し箇所の説明を参照。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PanelPresentation {
    /// Panel could not be shown (opt-out env var, bare-binary launch,
    /// headless, etc.). Caller should fall back to the terminal banner.
    ///
    /// パネルを表示できなかった。
    /// 無効化の指定、バンドル外のバイナリ、ヘッドレス環境などが該当する。
    /// 呼び出し元は端末バナーを使う。
    NotShown,
    /// Panel shown; user clicked "Open System Settings".
    ///
    /// パネルでユーザーがシステム設定を開くボタンを押した。
    ShownOpenSettings,
    /// Panel shown; user clicked "Continue anyway" or closed the window.
    ///
    /// パネルで「Continue anyway」を選んだか、ウィンドウを閉じた。
    ShownDismissed,
    /// Panel shown; its 1 Hz poll loop saw both grants flip green and
    /// dismissed automatically. Caller can skip the trailing wait loop.
    ///
    /// パネルが 1 秒周期の確認で両方の許可を検出し、自動的に閉じた。
    /// 後の待機ループは省ける。
    ShownAllGranted,
}

fn present_panel_if_available(initial: PermissionsStatus) -> PanelPresentation {
    #[cfg(target_os = "macos")]
    {
        use crate::permissions::panel;
        if !panel::panel_enabled() {
            return PanelPresentation::NotShown;
        }
        match panel::show_modal(panel::PanelOpts {
            initial_status: initial,
        }) {
            panel::PanelOutcome::OpenSettings => PanelPresentation::ShownOpenSettings,
            panel::PanelOutcome::Dismissed => PanelPresentation::ShownDismissed,
            panel::PanelOutcome::AllGranted => PanelPresentation::ShownAllGranted,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = initial;
        PanelPresentation::NotShown
    }
}

/// Block until all required permissions are granted or the deadline
/// elapses.  Emits a status line every `opts.status_interval` while
/// waiting so the user has feedback.
///
/// Exposed separately from [`run_if_needed`] for callers that want to
/// drive the wait phase manually (e.g. tests that pre-skip the banner).
///
/// macOS quirk: `AXIsProcessTrusted()` and `CGPreflightScreenCaptureAccess()`
/// cache their results per-process. The cache survives both
/// `tccutil reset` and live `System Settings` toggle flips — once a
/// process has seen `false`, polling will keep returning `false`
/// forever for that process even after the user grants the permission.
///
/// Pumping the AppKit run loop (which we tried first) does not flush
/// the cache. The only reliable fix is to **re-execute the binary**
/// (`execvp` the current image with the same argv): the new process
/// image gets a fresh TCC client and re-queries tccd cleanly.
///
/// Strategy: after every `EXEC_AFTER_POLLS` polls without progress,
/// we exec ourselves. Light enough (process start is fast) that this
/// is invisible to the user — they just see a "rechecking" status
/// line. If the grant has been given the new process picks it up
/// instantly; otherwise it falls back into the same wait loop.
///
/// 全権限が許可されるまで、または期限が来るまで待つ。
/// 待機中は opts.status_interval ごとに状態を出し、進捗を伝える。
///
/// バナーを省いて待機部分だけを検証するテストなど、呼び出し元が
/// 待機を直接制御できるよう run_if_needed と分けて公開している。
///
/// macOS の AXIsProcessTrusted() と CGPreflightScreenCaptureAccess() は
/// 結果をプロセス内にキャッシュする。
/// TCC をリセットしたり「システム設定」で許可を切り替えたりしても古い結果が残る場合
/// があり、一度 false を得たプロセスが許可後も false を返し続けることがある。
///
/// 当初試した AppKit のイベントループ処理だけでは、このキャッシュを確実には更新できなかった。
/// 同じ引数で現在のバイナリを execvp し直すと、新しいプロセスイメージが
/// TCC クライアントを作り直して tccd から状態を取得できる。
///
/// EXEC_AFTER_POLLS 回続けて変化がなかったら、このバイナリを再実行する。
/// 起動は短時間で済み、ユーザーには再確認中という状態が表示される。
/// 許可済みなら新しいプロセスで直ちに検出し、未許可なら同じ待機ループに戻る。
pub fn wait_for_grants(opts: &GateOpts) -> Result<()> {
    // Anchor the deadline to the ORIGINAL gate start, persisted across
    // re-execs via GATE_START_ENV. A re-exec'd process shifts `start` back by
    // the elapsed wall time so `start.elapsed()` keeps growing across
    // restarts and the deadline is cumulative — otherwise each restart resets
    // the clock, re-exec fires before the deadline, and the gate (and the
    // daemon + cursor overlay it restarts) churns forever when ungranted.
    // 期限の起点は最初の権限確認を開始した時刻で、GATE_START_ENV に保持して再実行後に引き継ぐ。
    // 再実行したプロセスは、すでに経過した実時間ぶん start をさかのぼらせる。
    // こうして start.elapsed() が再起動をまたいで増え続けるようにし、許可されない場合でも、期限前の
    // 再実行で時計が毎回リセットされてデーモンとカーソルオーバーレイが永遠に再起動することを防ぐ。
    let start = {
        let now_unix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        match std::env::var(GATE_START_ENV)
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
        {
            Some(orig) => Instant::now()
                .checked_sub(Duration::from_secs(now_unix.saturating_sub(orig)))
                .unwrap_or_else(Instant::now),
            None => {
                std::env::set_var(GATE_START_ENV, now_unix.to_string());
                Instant::now()
            }
        }
    };
    let mut last_status_print = start;
    let mut last_missing: Vec<MissingPermission> = check_required_permissions();
    let mut polls_without_change: u32 = 0;

    loop {
        if last_missing.is_empty() {
            println!("[cua-driver] permissions granted — continuing startup");
            let _ = std::io::stdout().flush();
            return Ok(());
        }

        if let Some(deadline) = opts.deadline {
            if start.elapsed() >= deadline {
                anyhow::bail!(
                    "permissions gate timed out after {:?} — still missing: {}",
                    deadline,
                    fmt_missing(&last_missing)
                );
            }
        }

        // On macOS, when polling has gone several iterations without
        // any change, re-exec the binary to invalidate the per-process
        // TCC cache. See the function-level doc for the rationale.
        //
        // Since #1761 the serve loop runs concurrently with this gate on
        // a background thread, so every `reexec_self()` restarts the whole
        // daemon — including re-binding the Unix socket. A tight re-exec
        // cadence would therefore make the socket flap (clients see brief
        // connection failures on each restart). We trade grant-detection
        // latency (fine for the grant flow — the user is clicking through
        // System Settings on a human timescale) for socket stability:
        // ~25 polls (~25s) between re-execs instead of ~5s.
        // macOS で何度か続けて確認しても状態が変わらないときは、
        // バイナリを再実行してプロセス内の TCC キャッシュを更新する。
        // 理由はこの関数の説明を参照。
        //
        // #1761 以降は serve ループがバックグラウンドスレッドで権限確認と並行する。
        // reexec_self() のたびにデーモン全体が再起動し、Unix ソケットもバインドし直す。
        // 間隔が短いとクライアントが頻繁に一時的な接続失敗を経験するため、
        // 再実行の間隔を約 5 秒から 25 回の確認（約 25 秒）に延ばした。
        // 「システム設定」でのユーザー操作に対する検出が多少遅れても、ソケットの接続を安定させるため。
        #[cfg(target_os = "macos")]
        {
            const EXEC_AFTER_POLLS: u32 = 25;
            if polls_without_change >= EXEC_AFTER_POLLS {
                println!(
                    "[cua-driver] rechecking permissions — restarting daemon \
                     (still missing: {})",
                    fmt_missing(&last_missing)
                );
                let _ = std::io::stdout().flush();
                reexec_self();
                // `reexec_self` only returns on failure; if it does,
                // continue the loop with a reset counter so we don't
                // spin-exec.
                // reexec_self が戻るのは失敗時だけ。
                // その場合はカウンターをリセットしてループを続け、直ちに再実行を繰り返さないようにする。
                polls_without_change = 0;
            }
        }

        std::thread::sleep(opts.poll_interval);

        let new_missing = check_required_permissions();
        if new_missing != last_missing {
            // State changed (red→green, or order-flipped).  Re-emit so the
            // user sees progress without waiting for the next status tick.
            // 権限が未許可から許可に変わった場合や、不足一覧の順番が
            // 変わった場合は、定期表示を待たずに状態を表示し直す。
            if !new_missing.is_empty() {
                println!(
                    "[cua-driver] progress — still waiting on: {}",
                    fmt_missing(&new_missing)
                );
                let _ = std::io::stdout().flush();
            }
            last_status_print = Instant::now();
            last_missing = new_missing;
            polls_without_change = 0;
            continue;
        }
        polls_without_change = polls_without_change.saturating_add(1);

        if last_status_print.elapsed() >= opts.status_interval {
            println!(
                "[cua-driver] still waiting on: {} \
                 (open System Settings → Privacy & Security to grant)",
                fmt_missing(&last_missing)
            );
            let _ = std::io::stdout().flush();
            last_status_print = Instant::now();
        }
    }
}

/// Replace the current process image with a fresh copy of the same
/// binary + argv via `execvp(2)`. Used by [`wait_for_grants`] on
/// macOS to invalidate the per-process TCC trust cache after the
/// user has granted permissions in System Settings — `AXIsProcessTrusted`
/// won't see the grant inside the original process otherwise.
///
/// `execvp` only returns on failure; on success, control transfers to
/// the new process image at the C `main` entry and the rest of this
/// function is never executed. Caller continues if the call fails so
/// the gate keeps polling rather than aborting hard.
///
/// execvp(2) により、現在のプロセスイメージを同じバイナリと引数で置き換える。
/// macOS の wait_for_grants が、「システム設定」で許可された後も元のプロセスの
/// AXIsProcessTrusted が古い結果を返す場合に、プロセス内の TCC キャッシュを取り直すために使う。
///
/// execvp は失敗した場合だけ戻る。
/// 成功すれば新しいプロセスイメージの C の main に制御が移り、この関数の残りは実行されない。
/// 失敗しても呼び出し元は待機を続け、急に終了しないようにする。
#[cfg(target_os = "macos")]
fn reexec_self() {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStringExt;

    // Resolve the path to ourselves. `current_exe` returns the actual
    // binary path (e.g. /Applications/QwenCuaDriver.app/Contents/MacOS/
    // cua-driver) which is what we want — execvp searches PATH for
    // bare names, and we don't want a stale `~/.local/bin/qwen-cua-driver`
    // symlink to win.
    // 実行中のバイナリ自身のパスを求める。
    // current_exe はアプリケーションバンドル内など、実体のバイナリを指す。
    // 裸の名前を execvp に渡して PATH を探索すると、古い ~/.
    // local/bin/qwen-cua-driver のシンボリックリンクを選んでしまうおそれがある。
    let Ok(exe) = std::env::current_exe() else {
        eprintln!("[cua-driver] re-exec failed: cannot resolve current_exe");
        return;
    };
    let mut raw_argv: Vec<std::ffi::OsString> = std::env::args_os().collect();
    for (enabled, flag) in [
        (GATE_ENGAGED.load(Ordering::Relaxed), GATE_ENGAGED_ARG),
        (
            GATE_MISSING_ACCESSIBILITY.load(Ordering::Relaxed),
            GATE_MISSING_ACCESSIBILITY_ARG,
        ),
        (
            GATE_MISSING_SCREEN_RECORDING.load(Ordering::Relaxed),
            GATE_MISSING_SCREEN_RECORDING_ARG,
        ),
        (
            GATE_PANEL_SHOWN.load(Ordering::Relaxed),
            GATE_PANEL_SHOWN_ARG,
        ),
        (
            GATE_PANEL_DISMISSED.load(Ordering::Relaxed),
            GATE_PANEL_DISMISSED_ARG,
        ),
    ] {
        if enabled && !raw_argv.iter().any(|arg| arg == flag) {
            raw_argv.push(flag.into());
        }
    }
    let argv: Vec<CString> = raw_argv
        .into_iter()
        .filter_map(|a| CString::new(a.into_vec()).ok())
        .collect();
    if argv.is_empty() {
        eprintln!("[cua-driver] re-exec failed: empty argv");
        return;
    }

    // execvp takes a NULL-terminated argv. Build pointers + sentinel.
    // execvp に渡す argv のため、各引数へのポインターを並べて最後に NULL を付ける。
    let mut argv_ptrs: Vec<*const libc::c_char> = argv.iter().map(|s| s.as_ptr()).collect();
    argv_ptrs.push(std::ptr::null());

    let exe_c = match CString::new(exe.into_os_string().into_vec()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[cua-driver] re-exec failed: exe path contains NUL ({e})");
            return;
        }
    };

    // Mark the restarted process as a gate re-exec so its `run_if_needed`
    // polls silently (no re-prompt), and anchor the original gate start so
    // the deadline is cumulative across re-execs. execvp inherits the
    // environment, so the new image sees these.
    // 再起動後のプロセスに権限確認中の再実行だと示す。
    // run_if_needed はダイアログを出し直さずに待機し、期限には最初の開始時刻を使う。
    // execvp は環境を引き継ぐので、新しいプロセスイメージからもこの情報を参照できる。
    std::env::set_var(GATE_REEXEC_ENV, "1");
    if std::env::var(GATE_START_ENV).is_err() {
        if let Ok(d) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) {
            std::env::set_var(GATE_START_ENV, d.as_secs().to_string());
        }
    }

    // execvp returns -1 on failure; on success it does not return.
    // SAFETY: argv_ptrs is NULL-terminated; exe_c outlives the call.
    unsafe {
        // execvp は失敗時に -1 を返し、成功時は戻らない。
        // argv_ptrs は NULL 終端であり、呼び出しの間は exe_c の生存期間が続く。
        libc::execvp(exe_c.as_ptr(), argv_ptrs.as_ptr());
    }
    // If we get here the exec failed.
    // ここに到達したら再実行は失敗。
    let err = std::io::Error::last_os_error();
    eprintln!("[cua-driver] re-exec failed: {err}");
}

fn print_banner(missing: &[MissingPermission], open_settings: bool) {
    println!();
    println!("──────────────────────────────────────────────────────────────");
    println!(" qwen-cua-driver needs your permission before `serve` can start");
    println!("──────────────────────────────────────────────────────────────");
    println!();
    println!(" Missing TCC grant(s) for this process:");
    for m in missing {
        println!("   • {}", m.label());
        println!("       {}", m.rationale());
    }
    println!();
    if open_settings {
        println!(" Opening System Settings → Privacy & Security now.");
    } else {
        // open_settings was suppressed by the caller — print the manual
        // command(s) instead so the user still knows where to go.  Listing
        // each pane keeps copy-paste working when only one grant is needed.
        // 呼び出し元が open_settings を無効にしている場合は、
        // ユーザーが手動で設定画面を開けるようコマンドを表示する。
        // 設定画面ごとに分けて示すので、必要な権限が一つだけでもコピーして使える。
        println!(" Open System Settings → Privacy & Security manually, e.g.:");
        for m in missing {
            println!("   open \"{}\"   # {}", m.settings_url(), m.label());
        }
    }
    println!(" Grant each item, then this prompt will auto-continue.");
    println!();
    println!(" Skip this gate (CI / headless): re-run with");
    println!("   qwen-cua-driver serve --no-permissions-gate");
    println!(" or set CUA_DRIVER_RS_PERMISSIONS_GATE to 0/false/no/off");
    println!(" (case-insensitive) in the environment.");
    println!();
    let _ = std::io::stdout().flush();
}

fn fmt_missing(missing: &[MissingPermission]) -> String {
    missing
        .iter()
        .map(|m| m.label())
        .collect::<Vec<_>>()
        .join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Crate-wide env-var test lock — `from_env_and_flag` reads
    /// `CUA_DRIVER_EMBEDDED`, which the `check_permissions` tests mutate.
    ///
    /// このクレートの環境変数テストで共有するロック。
    /// from_env_and_flag が読む CUA_DRIVER_EMBEDDED は check_permissions のテストでも書き換えられる。
    fn env_lock() -> std::sync::MutexGuard<'static, ()> {
        crate::permissions::test_env_lock()
    }

    fn clear_telemetry_env() {
        for name in [
            GATE_REEXEC_ENV,
            GATE_START_ENV,
            GATE_TELEMETRY_START_MILLIS_ENV,
        ] {
            std::env::remove_var(name);
        }
        GATE_ENGAGED.store(false, Ordering::Relaxed);
        GATE_MISSING_ACCESSIBILITY.store(false, Ordering::Relaxed);
        GATE_MISSING_SCREEN_RECORDING.store(false, Ordering::Relaxed);
        GATE_PANEL_SHOWN.store(false, Ordering::Relaxed);
        GATE_PANEL_DISMISSED.store(false, Ordering::Relaxed);
        GATE_STARTED_REPORTED.store(false, Ordering::Relaxed);
    }

    #[test]
    fn telemetry_context_is_bounded_and_survives_reexec_state() {
        let _guard = env_lock();
        clear_telemetry_env();
        std::env::set_var(GATE_START_ENV, "1");
        std::env::set_var(GATE_TELEMETRY_START_MILLIS_ENV, "1");
        GATE_ENGAGED.store(true, Ordering::Relaxed);
        GATE_MISSING_ACCESSIBILITY.store(true, Ordering::Relaxed);
        GATE_PANEL_SHOWN.store(true, Ordering::Relaxed);
        GATE_PANEL_DISMISSED.store(true, Ordering::Relaxed);
        std::env::set_var(GATE_REEXEC_ENV, "1");

        let context = telemetry_context();
        assert!(context.engaged);
        assert!(context.missing_accessibility);
        assert!(!context.missing_screen_recording);
        assert!(context.panel_shown);
        assert!(context.dismissed);
        assert!(is_gate_reexec());
        clear_telemetry_env();
    }

    #[test]
    fn opt_out_short_circuits_run_if_needed() {
        // With opt_out=true the gate must return Ok(()) without touching
        // TCC state, opening Settings, or sleeping.  We can't easily assert
        // "didn't sleep" without a clock, but we can assert that an
        // unrealistically short deadline still produces Ok — which proves
        // the wait loop was not entered.
        // opt_out=true なら TCC の状態確認も設定画面の表示も待機も行わず、Ok(()) を返す必要がある。
        // 時計を使わずに待機時間そのものを検証するのは難しいので、極端に
        // 短い期限でも Ok になることを確かめ、待機ループに入らなかったことを検証する。
        let opts = GateOpts {
            opt_out: true,
            deadline: Some(Duration::from_nanos(1)),
            poll_interval: Duration::from_secs(60),
            status_interval: Duration::from_secs(60),
            also_raise_prompts: false,
            open_settings: false,
        };
        let mut observed = Vec::new();
        assert!(run_if_needed_with_observer(opts, |progress, _| {
            observed.push(progress);
        })
        .is_ok());
        assert!(observed.is_empty());
    }

    #[test]
    fn started_progress_covers_each_missing_permission_combination_once() {
        for initial in [
            PermissionsStatus {
                accessibility: false,
                screen_recording: true,
            },
            PermissionsStatus {
                accessibility: true,
                screen_recording: false,
            },
            PermissionsStatus {
                accessibility: false,
                screen_recording: false,
            },
        ] {
            assert!(should_report_started(initial, false, false));
            assert!(
                !should_report_started(initial, true, false),
                "re-exec must not repeat start"
            );
            assert!(
                !should_report_started(initial, false, true),
                "an already reported episode must not repeat start"
            );
        }
        assert!(!should_report_started(
            PermissionsStatus {
                accessibility: true,
                screen_recording: true,
            },
            false,
            false,
        ));
    }

    #[test]
    fn gate_episode_keeps_the_first_missing_permission_snapshot() {
        let _guard = env_lock();
        clear_telemetry_env();
        begin_gate_episode(PermissionsStatus {
            accessibility: false,
            screen_recording: false,
        });
        begin_gate_episode(PermissionsStatus {
            accessibility: true,
            screen_recording: false,
        });

        let context = telemetry_context();
        assert!(context.missing_accessibility);
        assert!(context.missing_screen_recording);
        clear_telemetry_env();
    }

    #[test]
    fn dismissed_progress_is_only_reported_for_explicit_panel_exit() {
        assert_eq!(
            progress_for_presentation(PanelPresentation::ShownDismissed),
            Some(GateProgress::Dismissed)
        );
        for presentation in [
            PanelPresentation::NotShown,
            PanelPresentation::ShownOpenSettings,
            PanelPresentation::ShownAllGranted,
        ] {
            assert_eq!(progress_for_presentation(presentation), None);
        }
    }

    #[test]
    fn env_var_disables_gate() {
        let _guard = env_lock();
        std::env::set_var("CUA_DRIVER_RS_PERMISSIONS_GATE", "0");
        let opts = GateOpts::from_env_and_flag(false);
        assert!(opts.opt_out, "env=0 must opt out");
        std::env::remove_var("CUA_DRIVER_RS_PERMISSIONS_GATE");
    }

    #[test]
    fn flag_disables_gate() {
        let _guard = env_lock();
        std::env::remove_var("CUA_DRIVER_RS_PERMISSIONS_GATE");
        let opts = GateOpts::from_env_and_flag(true);
        assert!(opts.opt_out, "--no-permissions-gate must opt out");
    }

    #[test]
    fn neither_flag_nor_env_does_not_opt_out() {
        let _guard = env_lock();
        std::env::remove_var("CUA_DRIVER_RS_PERMISSIONS_GATE");
        std::env::remove_var(cua_driver_core::EMBEDDED_ENV);
        let opts = GateOpts::from_env_and_flag(false);
        assert!(!opts.opt_out);
    }

    #[test]
    fn embedded_mode_opts_out_of_gate() {
        let _guard = env_lock();
        std::env::remove_var("CUA_DRIVER_RS_PERMISSIONS_GATE");
        std::env::set_var(cua_driver_core::EMBEDDED_ENV, "1");
        assert!(GateOpts::from_env_and_flag(false).opt_out);
        // Only the exact value "1" enables embedded mode.
        // 組み込みモードを有効にするのは、文字列が正確に "1" の場合だけ。
        std::env::set_var(cua_driver_core::EMBEDDED_ENV, "true");
        assert!(!GateOpts::from_env_and_flag(false).opt_out);
        std::env::remove_var(cua_driver_core::EMBEDDED_ENV);
    }

    #[test]
    fn env_var_truthy_values_do_not_opt_out() {
        let _guard = env_lock();
        // Only the explicit "off" sentinels disable the gate.  Anything
        // else (including empty string or unknown garbage) leaves the gate
        // active — fail-safe default for first-launch UX.
        // 明示された無効値だけが権限の案内を止める。
        // 空文字列や認識できない値なら、初回起動に適した既定の案内を続ける。
        for v in &["1", "true", "yes", "on", "garbage", ""] {
            std::env::set_var("CUA_DRIVER_RS_PERMISSIONS_GATE", v);
            let opts = GateOpts::from_env_and_flag(false);
            assert!(
                !opts.opt_out,
                "env={v:?} must not opt out (only 0/false/no/off do)"
            );
        }
        std::env::remove_var("CUA_DRIVER_RS_PERMISSIONS_GATE");
    }

    #[test]
    fn env_var_off_sentinels_are_case_insensitive() {
        let _guard = env_lock();
        // Every documented off-sentinel must opt out regardless of case so
        // CI scripts can use whatever convention they prefer.
        // 無効化の値は、文書にあるものなら大文字・小文字に関係なく有効。
        // CI スクリプトが採用する表記に合わせられるようにする。
        for v in &[
            "0", "false", "FALSE", "False", "no", "NO", "No", "off", "OFF", "Off", "TrUe",
        ] {
            std::env::set_var("CUA_DRIVER_RS_PERMISSIONS_GATE", v);
            let opts = GateOpts::from_env_and_flag(false);
            // "TrUe" is in the list intentionally — it must NOT opt out
            // (it's not in the off-sentinel set), so split the assertion.
            // "TrUe" を意図的に一覧に含めた。
            // 無効値ではないので確認を省いてはならず、この値だけアサーションを分ける。
            let expected_opt_out = matches!(
                v.to_ascii_lowercase().as_str(),
                "0" | "false" | "no" | "off"
            );
            assert_eq!(
                opts.opt_out, expected_opt_out,
                "env={v:?} opt_out mismatch (expected {expected_opt_out})"
            );
        }
        std::env::remove_var("CUA_DRIVER_RS_PERMISSIONS_GATE");
    }

    #[test]
    fn missing_from_status_orders_accessibility_first() {
        let neither = PermissionsStatus {
            accessibility: false,
            screen_recording: false,
        };
        assert_eq!(
            missing_from_status(neither),
            vec![
                MissingPermission::Accessibility,
                MissingPermission::ScreenRecording
            ]
        );

        let only_sr = PermissionsStatus {
            accessibility: false,
            screen_recording: true,
        };
        assert_eq!(
            missing_from_status(only_sr),
            vec![MissingPermission::Accessibility]
        );

        let only_ax = PermissionsStatus {
            accessibility: true,
            screen_recording: false,
        };
        assert_eq!(
            missing_from_status(only_ax),
            vec![MissingPermission::ScreenRecording]
        );

        let all = PermissionsStatus {
            accessibility: true,
            screen_recording: true,
        };
        assert!(missing_from_status(all).is_empty());
    }

    #[test]
    fn settings_urls_match_swift() {
        // Verbatim parity with PermissionsGate.swift's SettingsPane enum so
        // grant-flows opens the exact same panes on both the Swift and
        // Rust binaries.
        // Swift 版の PermissionsGate.swift にある SettingsPane 列挙型と URL の
        // 文字列を完全にそろえ、どちらのバイナリでも同じ設定画面を開くことを確かめる。
        assert_eq!(
            MissingPermission::Accessibility.settings_url(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        );
        assert_eq!(
            MissingPermission::ScreenRecording.settings_url(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        );
    }
}
