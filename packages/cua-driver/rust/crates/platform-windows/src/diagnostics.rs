//! Windows-specific environment probes used by `cua-driver doctor`.
//!
//! These are read-only checks against the process environment + Win32 APIs.
//! They never block, never touch the network, and never mutate state — they
//! exist purely so `doctor` can report a structured snapshot of "is this
//! process actually able to drive GUIs on this host".
//!
//! ## Why the session-id probe matters
//!
//! Window-driving tools (`list_windows`, `click`, `type_text`, `screenshot`,
//! `get_window_state`) all bottom out in Win32 APIs that are scoped to the
//! calling process's WindowStation + Desktop. A process that lives in
//! Session 0 (services) — which is where Windows lands all SSH-launched
//! processes by default — has no attached interactive desktop, so
//! `EnumWindows` / `GetForegroundWindow` / `PrintWindow` silently return
//! empty results. That looks like the tools are broken; they aren't. The
//! session probe surfaces this misconfiguration directly so users know to
//! re-run from an interactive logon (RDP, console, or a scheduled task in
//! the user's session) instead of debugging a non-bug.
//!
//! `cua-driver doctor` が使う Windows 固有の環境診断。
//!
//! プロセス環境と Win32 API を調べる読み取り専用の検査。
//! ブロックせず、ネットワークを使わず、状態も変更しない。
//! `doctor` が、このホストで現在のプロセスが実際に GUI を
//! 操作できるかを構造化して報告するために使う。
//!
//! ## セッション ID を調べる理由
//!
//! ウィンドウ操作ツール（`list_windows`、`click`、`type_text`、
//! `screenshot`、`get_window_state`）の基盤である Win32 API が
//! 扱える範囲は、呼び出しプロセスの WindowStation と Desktop に
//! 限られる。既定では SSH から起動する Windows のプロセスも
//! サービス用のセッション 0 に入る。ここには対話用デスクトップが
//! 接続されておらず、`EnumWindows`、`GetForegroundWindow`、
//! `PrintWindow` はエラーを出さずに空の結果を返す。ツールの
//! 故障と見間違えないよう、セッションの検査がこの構成を明示する。
//! 利用者は RDP、コンソール、またはユーザーセッション内の
//! スケジュール済みタスクなど、対話ログオンから実行し直せる。

// 【補足】このファイルの役割:
// - `cua-driver doctor`（packages/cua-driver/rust/crates/cua-driver/src/doctor.rs の
//   `diag::desktop_state()`）が表示する「GUI を操作できる環境か」の診断値を集める。
// - `interactive_desktop_check()` は cua-driver-sdk/src/runtime.rs から呼ばれ、
//   対話デスクトップが無いプロセスがデスクトップ操作ランタイムの所有者になるのを拒否する。
// - `current_session_id()` は serve.rs / launch_uwp.rs などで「セッション 0 なら機能を諦める」判定に使う。
// - `#[cfg(target_os = "windows")]` は Java にはない条件付きコンパイルで、Windows 以外では
//   ファイル末尾のスタブ版関数が代わりにコンパイルされる。
#[cfg(target_os = "windows")]
use windows::Win32::Foundation::HANDLE;
#[cfg(target_os = "windows")]
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
#[cfg(target_os = "windows")]
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetProcessWindowStation, GetThreadDesktop, GetUserObjectInformationW,
    OpenInputDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, HDESK, UOI_NAME,
};
#[cfg(target_os = "windows")]
use windows::Win32::System::Threading::{GetCurrentProcessId, GetCurrentThreadId};
#[cfg(target_os = "windows")]
use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

/// Snapshot of the desktop context visible to the calling process.
///
/// 呼び出しプロセスから見えるデスクトップ環境のスナップショット。
///
/// 【補足】各フィールドは「値」と「取得失敗時のエラー文字列」の組で持つ
/// （例: `thread_desktop_name` / `thread_desktop_error`）。Rust の `Option<T>` は
/// Java の `Optional<T>` に近く、`None` は「取得できなかった」を表す。
/// `foreground_hwnd` は前面ウィンドウのハンドル（HWND）を数値化したもので、無ければ `None`。
#[derive(Debug, Clone)]
pub struct DesktopState {
    pub session_id: Option<u32>,
    pub has_process_window_station: bool,
    pub process_window_station_error: Option<String>,
    pub thread_desktop_name: Option<String>,
    pub thread_desktop_error: Option<String>,
    pub input_desktop_name: Option<String>,
    pub input_desktop_error: Option<String>,
    pub foreground_hwnd: Option<usize>,
}

impl DesktopState {
    /// True when the session input desktop is the normal user desktop.
    ///
    /// セッションの入力デスクトップが通常のユーザーデスクトップなら真。
    pub fn input_desktop_is_default(&self) -> bool {
        self.input_desktop_name
            .as_deref()
            .map(|name| name.eq_ignore_ascii_case("Default"))
            .unwrap_or(false)
    }

    /// 【補足】前面ウィンドウが取れたか。null ならロック画面や非対話環境の可能性がある。
    pub fn has_foreground_window(&self) -> bool {
        self.foreground_hwnd.is_some()
    }

    /// 【補足】doctor 出力用に 1 行の要約文字列を作る。
    /// 例: `session=2; window_station=attached; thread_desktop=Default; input_desktop=Default; foreground_hwnd=0x1a2b`。
    /// 内部関数 `describe` は「名前があれば名前、無ければ error(...)、どちらも無ければ unknown」を返す。
    pub fn summary(&self) -> String {
        fn describe(name: &Option<String>, error: &Option<String>) -> String {
            match (name, error) {
                (Some(name), _) => name.clone(),
                (None, Some(error)) => format!("error({error})"),
                (None, None) => "unknown".to_owned(),
            }
        }

        let session = self
            .session_id
            .map(|sid| sid.to_string())
            .unwrap_or_else(|| "unknown".to_owned());
        let window_station = if self.has_process_window_station {
            "attached".to_owned()
        } else {
            describe(&None, &self.process_window_station_error)
        };
        let thread_desktop = describe(&self.thread_desktop_name, &self.thread_desktop_error);
        let input_desktop = describe(&self.input_desktop_name, &self.input_desktop_error);
        let foreground = self
            .foreground_hwnd
            .map(|hwnd| format!("0x{hwnd:x}"))
            .unwrap_or_else(|| "0".to_owned());

        format!(
            "session={session}; window_station={window_station}; \
             thread_desktop={thread_desktop}; input_desktop={input_desktop}; \
             foreground_hwnd={foreground}"
        )
    }
}

/// Session ID of the calling process via `ProcessIdToSessionId`.
///
/// Returns `None` only when the API call itself fails — a healthy process
/// always has a session id, even if it's `0` (services session).
///
/// `ProcessIdToSessionId` で取得した、呼び出しプロセスのセッション ID。
///
/// API 呼び出し自体が失敗した場合だけ `None` を返す。正常なプロセスに
/// は、サービス用セッションの `0` を含め必ずセッション ID がある。
#[cfg(target_os = "windows")]
pub fn current_session_id() -> Option<u32> {
    unsafe {
        let pid = GetCurrentProcessId();
        let mut sid: u32 = 0;
        if ProcessIdToSessionId(pid, &mut sid).is_ok() {
            Some(sid)
        } else {
            None
        }
    }
}

// 【補足】デスクトップハンドル（HDESK）から名前（通常は "Default"、ロック中/UAC 時は
// "Winlogon" など）を取得する。Win32 は UTF-16 の文字列を返すので、u16 配列に受け取り、
// 最初の NUL 文字までを `String::from_utf16_lossy` で Rust の文字列に変換する。
// `unsafe` は Win32 API（FFI）を直接呼ぶため Rust の安全性検査の外にあることを示す。
#[cfg(target_os = "windows")]
unsafe fn desktop_name(handle: HDESK) -> Result<String, String> {
    let mut buf = vec![0u16; 256];
    let mut needed = 0u32;
    GetUserObjectInformationW(
        HANDLE(handle.0),
        UOI_NAME,
        Some(buf.as_mut_ptr() as *mut std::ffi::c_void),
        (buf.len() * std::mem::size_of::<u16>()) as u32,
        Some(&mut needed),
    )
    .map_err(|e| format!("{e}"))?;

    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Ok(String::from_utf16_lossy(&buf[..end]))
}

// 【補足】現在のプロセス/スレッドのデスクトップ環境を一通り調べて `DesktopState` を作る。
// 手順:
//   1. セッション ID を取得（0 ならサービス用セッション）。
//   2. GetProcessWindowStation でウィンドウステーションが接続されているか。
//   3. GetThreadDesktop で現在スレッドが属するデスクトップ名を取得。
//   4. OpenInputDesktop で「キーボード/マウス入力を受けている」デスクトップ名を取得し、ハンドルは閉じる。
//   5. GetForegroundWindow で前面ウィンドウの有無を取得。
// どの失敗も panic させず、エラー文字列としてフィールドに残す（doctor で原因を見せるため）。
#[cfg(target_os = "windows")]
pub fn desktop_state() -> DesktopState {
    unsafe {
        let session_id = current_session_id();
        let (has_process_window_station, process_window_station_error) =
            match GetProcessWindowStation() {
                Ok(h) if !h.0.is_null() => (true, None),
                Ok(_) => (
                    false,
                    Some("GetProcessWindowStation returned null".to_owned()),
                ),
                Err(e) => (false, Some(format!("GetProcessWindowStation: {e}"))),
            };

        let (thread_desktop_name, thread_desktop_error) =
            match GetThreadDesktop(GetCurrentThreadId()) {
                Ok(h) => match desktop_name(h) {
                    Ok(name) => (Some(name), None),
                    Err(e) => (None, Some(format!("GetThreadDesktop name: {e}"))),
                },
                Err(e) => (None, Some(format!("GetThreadDesktop: {e}"))),
            };

        let (input_desktop_name, input_desktop_error) =
            match OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) {
                Ok(h) => {
                    let name = desktop_name(h);
                    let _ = CloseDesktop(h);
                    match name {
                        Ok(name) => (Some(name), None),
                        Err(e) => (None, Some(format!("OpenInputDesktop name: {e}"))),
                    }
                }
                Err(e) => (None, Some(format!("OpenInputDesktop: {e}"))),
            };

        let fg = GetForegroundWindow();
        let foreground_hwnd = (!fg.0.is_null()).then_some(fg.0 as usize);

        DesktopState {
            session_id,
            has_process_window_station,
            process_window_station_error,
            thread_desktop_name,
            thread_desktop_error,
            input_desktop_name,
            input_desktop_error,
            foreground_hwnd,
        }
    }
}

/// Whether the calling process has an attached interactive desktop.
///
/// Two-step check:
///   1. Session id is not `0` (services). SSH-launched Windows processes
///      normally land in Session 0 and cannot drive the user's desktop.
///   2. `GetForegroundWindow()` — returns a non-null HWND when a desktop
///      with a foreground window is actually attached (i.e. an
///      interactive logon session is active, not just a locked screen
///      with no foreground app).
///
/// `Ok(true)` only when both succeed. `Ok(false)` when there is a non-service
/// session with an attached window station but `GetForegroundWindow` returned
/// null (locked desktop or transient state). `Err` when the process is in
/// Session 0 or has no attached window station.
///
/// 呼び出しプロセスに対話用デスクトップが接続されているか。
///
/// 次の2段階で調べる。
///   1. セッション ID がサービス用の `0` ではないこと。Windows で SSH から起動した
/// プロセスは通常セッション 0 に入り、ユーザーのデスクトップを操作できない。
///   2. `GetForegroundWindow()` が null 以外の HWND を
/// 返すこと。前面のウィンドウを持つデスクトップが
/// 実際に接続され、対話ログオンが有効であることを示す。
/// ロック画面だけで前面のアプリがなければ該当しない。
///
/// 両方の条件を満たせば `Ok(true)`。サービス以外のセッションで
/// ウィンドウステーションが接続されていても、ロック中または
/// 一時的な状態で `GetForegroundWindow` が null なら `Ok(false)`。
/// セッション 0 にいるかウィンドウステーションが接続されていなければ `Err`。
#[cfg(target_os = "windows")]
pub fn interactive_desktop_check() -> Result<bool, String> {
    let state = desktop_state();
    classify_interactive_desktop(&state)
}

// 【補足】判定ロジック本体を純粋関数として切り出したもの。実 API に依存しないため、
// 下のテストで任意の `DesktopState` を組み立てて分類結果を検証できる。
// セッション ID が不明（None）の場合も安全側に倒して Err（所有権を主張させない）にする。
#[cfg(target_os = "windows")]
fn classify_interactive_desktop(state: &DesktopState) -> Result<bool, String> {
    match state.session_id {
        Some(0) => return Err("running in Windows Session 0".to_owned()),
        Some(_) => {}
        None => {
            return Err(
                "could not determine the Windows session id; refusing desktop runtime ownership"
                    .to_owned(),
            );
        }
    }
    if !state.has_process_window_station {
        return Err(state
            .process_window_station_error
            .clone()
            .unwrap_or_else(|| "GetProcessWindowStation returned null".to_owned()));
    }
    Ok(state.has_foreground_window())
}

/// Probe the same bounded desktop child enumeration used by window tools.
///
/// ウィンドウ操作ツールが使うものと同じ、件数を制限したデスクトップの子要素の列挙を試す。
#[cfg(target_os = "windows")]
pub fn ui_automation_available() -> Result<(), String> {
    crate::uia::windows_enum::probe_desktop_availability()
}

// ── Non-Windows stubs so the cua-driver crate can call into us
// unconditionally during compilation on other targets. These never run —
// they exist purely to keep the type-checker happy on macOS / Linux.
// ── Windows 以外で、cua-driver クレートが無条件に
// 参照できるようにするスタブ。他のターゲットをコンパイルするとき、
// macOS と Linux で型検査を通すためだけに定義し、実行はしない。

#[cfg(not(target_os = "windows"))]
pub fn current_session_id() -> Option<u32> {
    None
}

#[cfg(not(target_os = "windows"))]
pub fn desktop_state() -> DesktopState {
    DesktopState {
        session_id: None,
        has_process_window_station: false,
        process_window_station_error: Some("not a Windows host".to_owned()),
        thread_desktop_name: None,
        thread_desktop_error: Some("not a Windows host".to_owned()),
        input_desktop_name: None,
        input_desktop_error: Some("not a Windows host".to_owned()),
        foreground_hwnd: None,
    }
}

#[cfg(not(target_os = "windows"))]
pub fn interactive_desktop_check() -> Result<bool, String> {
    Err("not a Windows host".to_owned())
}

#[cfg(not(target_os = "windows"))]
pub fn ui_automation_available() -> Result<(), String> {
    Err("not a Windows host".to_owned())
}

/// True when `err` is the specific failure shape produced by
/// `CoCreateInstance(CUIAutomation)` running in a non-interactive
/// (Session 0 / service) context where the UI Automation COM server
/// can't be activated. Used by the test below to keep CI matrices that
/// run under SYSTEM from failing on what is an expected outcome.
///
/// We pattern-match on the formatted error string rather than the raw
/// HRESULT because `ui_automation_available` already flattens the COM
/// error to a `String`. The substrings cover the two HRESULTs that
/// surface here in practice — `CO_E_NOTINITIALIZED` (`0x800401F0`) and
/// `REGDB_E_CLASSNOTREG` (`0x80040154`) — plus a generic "not
/// registered" wording the windows crate sometimes emits.
///
/// 非対話環境（セッション 0 やサービス）で UI
/// Automation の COM サーバーを有効化できず、
/// `CoCreateInstance(CUIAutomation)` が返す固有の
/// 失敗に `err` が一致すれば真。下のテストでは、SYSTEM として
/// 実行される CI が想定内の結果で失敗しないように使う。
///
/// `ui_automation_available` は COM エラーをすでに `String` に
/// 変換しているため、元の HRESULT ではなく整形済みの
/// エラー文字列に照合する。実際に現れる2つの HRESULT、
/// `CO_E_NOTINITIALIZED`（`0x800401F0`）と `REGDB_E_CLASSNOTREG`
/// （`0x80040154`）に加え、windows クレートが返すこと
/// のある一般的な「not registered」にも対応する。
#[cfg(target_os = "windows")]
pub fn is_non_interactive_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("0x800401f0")
        || lower.contains("0x80040154")
        || lower.contains("co_e_notinitialized")
        || lower.contains("regdb_e_classnotreg")
        || lower.contains("class not registered")
        || lower.contains("not been initialized")
}

// 【補足】テストは Windows 上でのみコンパイル・実行される。
// - session_zero_is_classified_as_runtime_unavailable: 判定関数が
//   セッション 0 / 不明 を拒否し、ロック中（前面ウィンドウ無し）は Ok(false) で許容することを確認。
// - 残り 2 つは実 API を呼ぶスモークテストで、CI（SYSTEM 実行）でも落ちないよう許容条件を持つ。
#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::*;

    fn state(session_id: u32, attached: bool, foreground: bool) -> DesktopState {
        DesktopState {
            session_id: Some(session_id),
            has_process_window_station: attached,
            process_window_station_error: (!attached).then(|| "no station".into()),
            thread_desktop_name: None,
            thread_desktop_error: None,
            input_desktop_name: None,
            input_desktop_error: None,
            foreground_hwnd: foreground.then_some(1),
        }
    }

    #[test]
    fn session_zero_is_classified_as_runtime_unavailable() {
        let error = classify_interactive_desktop(&state(0, true, true)).unwrap_err();
        assert!(error.contains("Session 0"));
        assert_eq!(
            classify_interactive_desktop(&state(2, true, true)),
            Ok(true)
        );
        assert_eq!(
            classify_interactive_desktop(&state(2, true, false)),
            Ok(false),
            "a temporarily locked interactive session remains a valid owner"
        );
        let mut unknown = state(2, true, true);
        unknown.session_id = None;
        assert!(
            classify_interactive_desktop(&unknown)
                .unwrap_err()
                .contains("could not determine"),
            "an unclassified process must not be allowed to claim an interactive runtime"
        );
    }

    #[test]
    fn current_session_id_returns_some_on_windows() {
        // ProcessIdToSessionId on the current process must always succeed.
        // The value depends on the runner: an interactive dev box gives
        // `>0`, CI running as SYSTEM gives `0`.
        // 現在のプロセスへの ProcessIdToSessionId は常に成功しなければ
        // ならない。値は環境により異なり、開発機で対話実行した
        // 場合は `>0`、SYSTEM として実行する CI では `0` になる。
        assert!(current_session_id().is_some());
    }

    #[test]
    fn ui_automation_available_succeeds_in_test_runner() {
        // On an interactive logon session, CoCreateInstance(CUIAutomation)
        // must succeed. On non-interactive sessions (Session 0, SYSTEM-
        // run CI agents, scheduled tasks without a desktop) it fails in
        // a predictable way — we accept that as a valid outcome rather
        // than failing the test, so the same suite runs green on both
        // dev boxes and headless CI runners.
        // 対話ログオンセッションでは CoCreateInstance(CUIAutomation) が
        // 成功する必要がある。非対話環境（セッション 0、
        // SYSTEM として動く CI、デスクトップの
        // ないスケジュール済みタスク）では既知の形で
        // 失敗する。その結果も正当とみなし、同じテストを
        // 開発機でもヘッドレス CI でも実行できるようにする。
        match ui_automation_available() {
            Ok(()) => {}
            Err(e) => {
                let non_interactive =
                    current_session_id() == Some(0) || is_non_interactive_error(&e);
                assert!(
                    non_interactive,
                    "ui_automation_available failed in what looks like an interactive session: {e}",
                );
            }
        }
    }
}
