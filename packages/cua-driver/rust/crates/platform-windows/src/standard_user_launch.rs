// Portions adapted from trycua/cua 0.35.4, Copyright (c) 2025 Cua AI. MIT license.
//! Standard-user app launches for an elevated Windows Driver (#3607).
//!
//! A process inherits its creator's primary token. An elevated Driver (the
//! default autostart daemon runs at `RunLevel=Highest`) would therefore start
//! every `launch_app` target as an elevated administrator: the user's ordinary
//! tools could not close or automate the app, and it would behave differently
//! from the same app started from Explorer. An elevated Driver instead
//! launches apps with the verified standard-user token that already runs
//! isolated browsers (#4234): the same user and desktop, `BUILTIN\Administrators`
//! deny-only, and Medium integrity. The Driver keeps full control, because a
//! higher-integrity process may send input to and automate a lower one.
//!
//! Direct executable launches use `CreateProcessAsUserW` with that token.
//! `ShellExecuteExW` (PATH and App Paths lookup, file associations,
//! `shell:AppsFolder` registrations, URLs) always creates processes with its
//! caller's primary token, so shell launches run in a short-lived helper that
//! already holds the standard-user token: this Driver executable, started with
//! [`SHELL_LAUNCH_HELPER_FLAG`]. The helper performs one `ShellExecuteExW` call,
//! reports the launched process ID or the shell error on its standard output,
//! and exits. A process that embeds the Driver runtime without the Driver's
//! entry point (for example an SDK host) cannot run the helper, so an elevated
//! host of that kind refuses shell launches instead of starting them elevated.
//!
//! 昇格した Windows Driver からアプリを標準ユーザーとして起動する（#3607）。
//!
//! 作成されたプロセスは作成元のプライマリトークンを引き継ぐ。このため
//! 昇格した Driver（既定の自動起動デーモンは `RunLevel=Highest` で実行する）が普通に
//! 起動すると、`launch_app` の対象はすべて昇格した管理者として始まる。ユーザーの
//! 通常のツールで対象を閉じたり自動操作したりできず、Explorer から同じアプリを
//! 開いたときとも動作が異なる。そこで昇格した Driver は、隔離ブラウザーですでに
//! 使っている検証済みの標準ユーザートークン（#4234）を使う。ユーザーとデスクトップは
//! 同じで、`BUILTIN\Administrators` は拒否専用、整合性レベルは中。高い整合性レベルの
//! プロセスから低い側へ入力を送り、自動操作できるため、Driver は制御を維持できる。
//!
//! 実行ファイルを直接起動するには、このトークンで `CreateProcessAsUserW` を使う。
//! `ShellExecuteExW`（PATH や App Paths の検索、ファイルの関連付け、`shell:AppsFolder` の
//! 登録、URL）は必ず呼び出し元のプライマリトークンでプロセスを作る。そこで
//! シェル経由の起動には、標準ユーザートークンをすでに持つ短命のヘルパーとして、
//! この Driver の実行ファイルを [`SHELL_LAUNCH_HELPER_FLAG`] 付きで起動する。
//! ヘルパーは `ShellExecuteExW` を一度呼び、起動した PID またはシェルのエラーを
//! 標準出力に返して終了する。Driver のエントリーポイントを持たずランタイムだけを
//! 組み込んだプロセス（SDK ホストなど）はヘルパーを実行できない。そのようなホストが
//! 昇格している場合は、昇格状態でアプリを起動せず、シェル経由の要求を拒否する。

// 【補足】このファイルの役割:
// `launch_app` ツールでアプリを起動するとき、「どのトークン（権限）で起動するか」と
// 「実際にプロセスを作る処理」を担当する。
// - app_launch_token(): 起動用トークンを決める入口。tools/impl_.rs の launch_app 処理から呼ばれる。
// - create_process(): 実行ファイルのパスが分かっている場合の直接起動（CreateProcessAsUserW）。
// - shell_execute(): PATH 検索や URL などシェルの解決が必要な場合。自分自身の exe を
//   標準ユーザー権限のヘルパーとして起動し、その中で ShellExecuteExW を呼ばせる。
// - run_shell_launch_helper_if_requested(): ヘルパー側の入口。crates/cua-driver/src/main.rs の
//   main() の先頭で呼ばれ、ヘルパー用フラグ付きで起動されたときだけ処理して終了コードを返す。
// トークン自体の生成・検証は browser_standard_user.rs / browser_launch_token.rs が行う。
// Windows の「トークン」は Java でいうと「スレッドに紐づいた認証済みの Subject」に近く、
// プロセスの権限（管理者かどうか、整合性レベル）を決めるもの。

use std::ffi::{c_void, OsStr, OsString};
use std::io::Read as _;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::FromRawHandle as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::System::Pipes::CreatePipe;
use windows::Win32::System::Threading::{
    CreateProcessAsUserW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, TerminateProcess, UpdateProcThreadAttribute,
    WaitForSingleObject, CREATE_NO_WINDOW, EXTENDED_STARTUPINFO_PRESENT,
    LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_CREATION_FLAGS, PROCESS_INFORMATION,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTF_USESHOWWINDOW, STARTF_USESTDHANDLES, STARTUPINFOEXW,
    STARTUPINFOW,
};

use crate::browser_launch_token::windows_command_line;
use crate::browser_standard_user::{browser_launch_context, BrowserLaunchContext, OwnedHandle};

/// First argument that turns this Driver executable into the shell launch
/// helper. Never a public command.
///
/// この Driver の実行ファイルをシェル起動用ヘルパーとして
/// 動かす第1引数。公開コマンドではない。
pub const SHELL_LAUNCH_HELPER_FLAG: &str = "--cua-driver-standard-user-shell-launch";

/// Set once the Driver's own entry point has checked for the helper flag,
/// which proves this executable can serve as the helper.
///
/// Driver 自身のエントリーポイントがヘルパーのフラグを確認した時点で設定する。
/// これがあれば、この実行ファイルをヘルパーとして使えることが分かる。
///
/// 【補足】`AtomicBool` はスレッド間で安全に読み書きできる真偽値（Java の `AtomicBoolean` 相当）。
/// SDK ホストのように Driver の `main` を通らずにこのクレートを使うプロセスでは false のままになり、
/// shell_execute() は「自分の exe はヘルパーとして動かない」と判断して起動を拒否する。
/// 値は一度 true になるだけで他のデータとの順序関係が不要なので `Ordering::Relaxed` で十分。
static SHELL_LAUNCH_HELPER_AVAILABLE: AtomicBool = AtomicBool::new(false);

/// The token that runs apps started by `launch_app`.
///
/// `launch_app` が開始するアプリの実行に使うトークン。
#[derive(Clone)]
pub(crate) enum AppLaunchToken {
    /// The Driver is not elevated; apps start with the Driver's own token.
    ///
    /// Driver は昇格していないため、アプリを Driver 自身のトークンで開始する。
    Driver,
    /// A verified standard-user token derived from the elevated Driver token.
    ///
    /// 昇格した Driver のトークンから派生させ、検証を済ませた標準ユーザートークン。
    StandardUser(Arc<OwnedHandle>),
}

/// Choose the launch token. An elevated Driver that cannot derive a verified
/// standard-user token refuses rather than starting the app elevated.
///
/// 起動用トークンを選ぶ。昇格した Driver が検証済みの標準ユーザートークンを
/// 作れない場合は、アプリの昇格起動を避けるため要求を拒否する。
///
/// 【補足】`Result<T, String>` は Rust の「成功値またはエラー」を表す型で、Java の例外の代わりに
/// 戻り値でエラーを返す。ここでは browser_standard_user.rs の browser_launch_context() の結果を
/// そのまま起動用の型に置き換え、エラーだけ launch_app 向けの文言に包み直している。
pub(crate) fn app_launch_token() -> Result<AppLaunchToken, String> {
    match browser_launch_context() {
        Ok(BrowserLaunchContext::Driver) => Ok(AppLaunchToken::Driver),
        Ok(BrowserLaunchContext::StandardUser(token)) => Ok(AppLaunchToken::StandardUser(token)),
        Err(refusal) => Err(format!(
            "The Driver is elevated and could not prepare the standard-user token it uses to \
             launch apps, so no app was started: {}",
            refusal.message
        )),
    }
}

// 【補足】Win32 の `W` 付き API は UTF-16 文字列を受け取るため、OS 文字列を u16 の配列に変換する。
// C の文字列として渡すには末尾に NUL（0）が必要なので、nul_terminated() で付け足す。
fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().collect()
}

fn nul_terminated(mut value: Vec<u16>) -> Vec<u16> {
    value.push(0);
    value
}

/// Create `application` with `command_line` under `token`, showing its first
/// window with `n_show`. The child inherits no handles.
///
/// `token` の下で `application` を `command_line` 付きで作成し、最初の
/// ウィンドウを `n_show` で表示する。子プロセスはハンドルを一切継承しない。
///
/// 【補足】戻り値は起動したプロセスの PID。CreateProcessAsUserW が返すプロセス／スレッドの
/// ハンドルは使わないので、すぐ OwnedHandle に包んで drop（= CloseHandle）し、ハンドルの
/// リークを防ぐ。ハンドルを閉じても子プロセス自体は動き続ける。
/// `n_show` は SW_SHOWMINNOACTIVE などの ShowWindow 定数で、最小化起動などを指定する。
pub(crate) fn create_process(
    token: &OwnedHandle,
    application: &str,
    command_line: &str,
    n_show: i32,
) -> Result<u32, String> {
    let application = nul_terminated(wide(OsStr::new(application)));
    let mut command_line = nul_terminated(wide(OsStr::new(command_line)));
    let startup = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        dwFlags: STARTF_USESHOWWINDOW,
        wShowWindow: n_show as u16,
        ..Default::default()
    };
    let mut process = PROCESS_INFORMATION::default();
    unsafe {
        CreateProcessAsUserW(
            token.raw(),
            PCWSTR(application.as_ptr()),
            PWSTR(command_line.as_mut_ptr()),
            None,
            None,
            false,
            PROCESS_CREATION_FLAGS(0),
            None,
            PCWSTR::null(),
            &startup,
            &mut process,
        )
    }
    .map_err(|error| format!("CreateProcessAsUserW failed: {error}"))?;
    drop(OwnedHandle::new(process.hThread));
    drop(OwnedHandle::new(process.hProcess));
    Ok(process.dwProcessId)
}

/// Run `ShellExecuteExW` for `file` and `parameters` in a helper that holds
/// `token`. Returns the launched process ID, or 0 when the shell handed the
/// request to an existing process (for example a URL opened in a running
/// browser). The helper is terminated if it does not finish within `timeout`.
///
/// `token` を持つヘルパーで、`file` と `parameters` に対して `ShellExecuteExW` を
/// 実行する。起動したプロセスの ID を返す。すでに開いているブラウザーに URL を
/// 渡す場合など、既存のプロセスにシェルが要求を渡したときは 0 を
/// 返す。`timeout` 以内に終了しなければヘルパーを終了させる。
///
/// 【補足】処理の流れ:
/// 1. ヘルパーを使える実行環境か（SHELL_LAUNCH_HELPER_AVAILABLE）を確認し、無理なら拒否する。
/// 2. 自分自身の exe に `SHELL_LAUNCH_HELPER_FLAG n_show file parameters` を付けたコマンドラインを作る。
/// 3. 結果を受け取る匿名パイプを作り、書き込み側だけを継承可能にする。
/// 4. PROC_THREAD_ATTRIBUTE_HANDLE_LIST で「継承させるハンドルはこの 1 本だけ」と明示し、
///    標準ユーザートークンでヘルパーを起動する（ウィンドウなし）。
/// 5. ヘルパーの終了を `timeout` まで待ち、時間切れなら強制終了してエラーにする
///    （シェルのダイアログで止まっている可能性が高いため）。
/// 6. パイプから `ok <pid>` / `error <message>` の 1 行を読み、parse_helper_output() で解釈する。
/// 呼び出し元は tools/impl_.rs の launch_app 処理（アプリ本体と追加 URL を開く箇所）で、
/// 待ち時間には 10 秒が渡されている。
pub(crate) fn shell_execute(
    token: &OwnedHandle,
    file: &str,
    parameters: &str,
    n_show: i32,
    timeout: Duration,
) -> Result<u32, String> {
    if !SHELL_LAUNCH_HELPER_AVAILABLE.load(Ordering::Relaxed) {
        return Err(
            "The Driver is elevated and this process cannot start its standard-user shell launch \
             helper, so no app was started. Launch the app by executable path with \
             start_minimized, or run this host without elevation."
                .to_owned(),
        );
    }
    let helper = std::env::current_exe()
        .map_err(|error| format!("could not locate the Driver executable: {error}"))?;
    let program = wide(helper.as_os_str());
    let args = [
        wide(OsStr::new(SHELL_LAUNCH_HELPER_FLAG)),
        wide(OsStr::new(&n_show.to_string())),
        wide(OsStr::new(file)),
        wide(OsStr::new(parameters)),
    ];
    let mut command_line = nul_terminated(windows_command_line(&program, &args)?);
    let application = nul_terminated(program);

    // Only the write end of this pipe crosses into the helper.
    // ヘルパーに引き継ぐのは、このパイプの書き込み側だけ。
    let mut read = HANDLE::default();
    let mut write = HANDLE::default();
    unsafe { CreatePipe(&mut read, &mut write, None, 0) }
        .map_err(|error| format!("could not create the helper result pipe: {error}"))?;
    let read = OwnedHandle::new(read);
    let write = OwnedHandle::new(write);
    unsafe { SetHandleInformation(write.raw(), HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT) }
        .map_err(|error| format!("could not share the helper result pipe: {error}"))?;

    // 【補足】属性リストのサイズは事前に分からないため、1 回目は NULL を渡して必要サイズだけ
    // 取得する（この呼び出しは仕様上エラーを返すので結果は捨てる）。2 回目に確保した領域で初期化する。
    // u64 の Vec で確保しているのは 8 バイト境界に揃えるため。
    // 継承ハンドルを明示しないと、Driver が持つ他の継承可能ハンドルまでヘルパーに渡ってしまう。
    let mut attribute_size = 0usize;
    let _ = unsafe {
        InitializeProcThreadAttributeList(
            LPPROC_THREAD_ATTRIBUTE_LIST(std::ptr::null_mut()),
            1,
            0,
            &mut attribute_size,
        )
    };
    let mut attribute_storage = vec![0u64; attribute_size.div_ceil(8)];
    let attributes = LPPROC_THREAD_ATTRIBUTE_LIST(attribute_storage.as_mut_ptr().cast());
    unsafe { InitializeProcThreadAttributeList(attributes, 1, 0, &mut attribute_size) }
        .map_err(|error| format!("could not prepare the helper handle list: {error}"))?;
    let inherited = [write.raw()];
    let updated = unsafe {
        UpdateProcThreadAttribute(
            attributes,
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            Some(inherited.as_ptr().cast::<c_void>()),
            std::mem::size_of_val(&inherited),
            None,
            None,
        )
    };
    let startup = STARTUPINFOEXW {
        StartupInfo: STARTUPINFOW {
            cb: std::mem::size_of::<STARTUPINFOEXW>() as u32,
            dwFlags: STARTF_USESTDHANDLES,
            hStdOutput: write.raw(),
            hStdError: write.raw(),
            ..Default::default()
        },
        lpAttributeList: attributes,
    };
    let mut process = PROCESS_INFORMATION::default();
    let created = updated.and_then(|()| unsafe {
        CreateProcessAsUserW(
            token.raw(),
            PCWSTR(application.as_ptr()),
            PWSTR(command_line.as_mut_ptr()),
            None,
            None,
            true,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW,
            None,
            PCWSTR::null(),
            &startup.StartupInfo,
            &mut process,
        )
    });
    // 【補足】プロセス作成が失敗しても属性リストは必ず解放したいので、エラー判定（`?`）より前に
    // DeleteProcThreadAttributeList を呼んでいる。その後、親側の書き込みハンドルを閉じる。
    // 親が書き込み側を持ったままだと、ヘルパー終了後もパイプが閉じず読み取りが終わらない。
    unsafe { DeleteProcThreadAttributeList(attributes) };
    created.map_err(|error| format!("could not start the standard-user launch helper: {error}"))?;
    drop(write);
    drop(OwnedHandle::new(process.hThread));
    let helper = OwnedHandle::new(process.hProcess);

    let timeout_ms = u32::try_from(timeout.as_millis()).unwrap_or(u32::MAX);
    let waited = unsafe { WaitForSingleObject(helper.raw(), timeout_ms) };
    if waited == WAIT_TIMEOUT {
        let _ = unsafe { TerminateProcess(helper.raw(), 1) };
        return Err(format!(
            "the standard-user launch helper did not finish within {}s; a blocking shell dialog \
             likely appeared on the session desktop",
            timeout.as_secs()
        ));
    }
    if waited != WAIT_OBJECT_0 {
        return Err(format!(
            "could not wait for the standard-user launch helper: {}",
            std::io::Error::last_os_error()
        ));
    }
    let mut exit_code = 0u32;
    let _ = unsafe { GetExitCodeProcess(helper.raw(), &mut exit_code) };

    // The helper has exited, so its end of the pipe is closed and the read
    // ends at the helper's last write.
    // ヘルパーの終了に伴ってその側のパイプも閉じたので、
    // ヘルパーが最後に書き込んだところで読み取りは終わる。
    let mut output = String::new();
    let mut pipe = unsafe { std::fs::File::from_raw_handle(read.into_raw().0) };
    let _ = pipe.read_to_string(&mut output);
    parse_helper_output(&output, exit_code)
}

/// Interpret the helper's single result line.
///
/// ヘルパーが1行で返した結果を解釈する。
///
/// 【補足】ヘルパーとの取り決め（プロトコル）は 1 行目だけを見る:
/// - `ok <pid>`      → Ok(pid)。既存プロセスに処理を渡した場合の pid は 0。
/// - `error <msg>`   → Err(msg)。ShellExecuteExW のエラーメッセージをそのまま返す。
/// - それ以外／空    → ヘルパーがクラッシュした等とみなし、終了コード付きのエラーにする。
fn parse_helper_output(output: &str, exit_code: u32) -> Result<u32, String> {
    let line = output.lines().next().unwrap_or("").trim();
    if let Some(pid) = line.strip_prefix("ok ") {
        return pid
            .trim()
            .parse::<u32>()
            .map_err(|_| format!("the standard-user launch helper reported {line:?}"));
    }
    if let Some(message) = line.strip_prefix("error ") {
        return Err(message.trim().to_owned());
    }
    Err(format!(
        "the standard-user launch helper exited with code {exit_code:#x} without a result"
    ))
}

/// Entry point for the helper. The Driver's `main` calls this first; it
/// returns `None` for every ordinary invocation.
///
/// ヘルパーのエントリーポイント。Driver の `main` は最初に
/// これを呼ぶ。通常の呼び出しではすべて `None` を返す。
///
/// 【補足】先頭で SHELL_LAUNCH_HELPER_AVAILABLE を無条件に true にするのは、「この関数が
/// 呼ばれた = Driver 本体の main を通っている = 自分の exe はヘルパーとして起動できる」ことを
/// 記録するため。ヘルパーとして起動された場合は `Some(終了コード)` を返し、main はそのコードで
/// 即終了する。結果は標準出力（親が用意したパイプ）に `ok`/`error` 形式で 1 行書く。
pub fn run_shell_launch_helper_if_requested() -> Option<i32> {
    SHELL_LAUNCH_HELPER_AVAILABLE.store(true, Ordering::Relaxed);
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(OsStr::new(SHELL_LAUNCH_HELPER_FLAG)) {
        return None;
    }
    let rest: Vec<OsString> = args.collect();
    let result = match rest.as_slice() {
        [n_show, file, parameters] => match n_show.to_str().and_then(|v| v.parse::<i32>().ok()) {
            Some(n_show) => helper_shell_execute(file, parameters, n_show),
            None => Err("the launch helper received an invalid show state".to_owned()),
        },
        _ => Err("the launch helper received malformed arguments".to_owned()),
    };
    match result {
        Ok(pid) => {
            println!("ok {pid}");
            Some(0)
        }
        Err(message) => {
            println!("error {message}");
            Some(1)
        }
    }
}

// 【補足】ヘルパープロセス内で実際に ShellExecuteExW を呼ぶ。SEE_MASK_NOCLOSEPROCESS で
// 起動したプロセスのハンドルを受け取り PID を取得する。SEE_MASK_FLAG_NO_UI はエラー時の
// ダイアログ表示を抑止する（ウィンドウなしのヘルパーが UI 待ちで固まらないように）。
// hProcess が無効なら、既存プロセス（起動中のブラウザーなど）に要求が渡されたので 0 を返す。
fn helper_shell_execute(file: &OsStr, parameters: &OsStr, n_show: i32) -> Result<u32, String> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Com::{
        CoInitializeEx, COINIT, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::System::Threading::GetProcessId;
    use windows::Win32::UI::Shell::{
        ShellExecuteExW, SEE_MASK_FLAG_NO_UI, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
    };

    // Shell verbs may be implemented by COM handlers.
    // シェルの verb は COM ハンドラーが実装していることがある。
    let _ = unsafe {
        CoInitializeEx(
            None,
            COINIT(COINIT_APARTMENTTHREADED.0 | COINIT_DISABLE_OLE1DDE.0),
        )
    };
    let verb = nul_terminated(wide(OsStr::new("open")));
    let file = nul_terminated(wide(file));
    let parameters_wide = nul_terminated(wide(parameters));
    let mut info = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_FLAG_NO_UI,
        lpVerb: PCWSTR(verb.as_ptr()),
        lpFile: PCWSTR(file.as_ptr()),
        lpParameters: if parameters.is_empty() {
            PCWSTR::null()
        } else {
            PCWSTR(parameters_wide.as_ptr())
        },
        nShow: n_show,
        ..Default::default()
    };
    unsafe { ShellExecuteExW(&mut info) }.map_err(|error| error.to_string())?;
    if info.hProcess.is_invalid() {
        return Ok(0);
    }
    let pid = unsafe { GetProcessId(info.hProcess) };
    let _ = unsafe { CloseHandle(info.hProcess) };
    Ok(pid)
}

#[cfg(test)]
mod tests {
    use super::parse_helper_output;

    // 【補足】親とヘルパーの間の 1 行プロトコルの解釈を検証する。Windows API を使わない純粋関数なので
    // 単体テストできる。成功（PID あり／既存プロセスへの委譲で 0）、シェルのエラー、出力なし
    // （例: アクセス違反 0xC0000005 でクラッシュ）の 3 パターンを確認している。
    #[test]
    fn helper_output_reports_the_process_id_or_the_shell_error() {
        assert_eq!(parse_helper_output("ok 4242\r\n", 0), Ok(4242));
        assert_eq!(parse_helper_output("ok 0\n", 0), Ok(0));
        assert_eq!(
            parse_helper_output("error The system cannot find the file specified.\n", 1),
            Err("The system cannot find the file specified.".to_owned())
        );
        assert_eq!(
            parse_helper_output("", 0xc000_0005),
            Err(
                "the standard-user launch helper exited with code 0xc0000005 without a result"
                    .to_owned()
            )
        );
    }
}
