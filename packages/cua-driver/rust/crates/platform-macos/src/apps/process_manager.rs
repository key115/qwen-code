//! Live process queries for hosts that do not drive AppKit's main run loop.
//!
//! NSWorkspace.runningApplications and NSRunningApplication's active/terminated
//! properties only refresh on a main-run-loop turn. Embedded Node hosts can
//! therefore retain the initial app list indefinitely. These Process Manager
//! APIs are deprecated, but query live state without taking over the host loop.
//!
//! AppKit のメインイベントループを駆動しないホストから、プロセスの現在の状態を調べる。
//!
//! NSWorkspace.runningApplications と NSRunningApplication のアクティブ・終了状態は、
//! メインイベントループが一巡するまで更新されない。Node に組み込んだホストでは
//! 初回のアプリ一覧がいつまでも残り得る。ここで使う Process Manager API は
//! 非推奨だが、ホストのイベントループを引き取らずに現在の状態を取得できる。

// 【補足】このファイルの役割: 古い Carbon の Process Manager API（C 関数）を FFI で呼び、
// 「今動いている GUI アプリの PID 一覧」と「最前面アプリの PID」を取得する。
// - 呼び出し元: 同じディレクトリの apps/mod.rs（`super` から見える `pub(super)` 関数）。
// - なぜ必要か: Node.js に組み込まれた cua-driver では AppKit のメインループが回らず、
//   NSWorkspace の情報が古いまま更新されないため、ループに依存しないこの API で補う。
// - `extern "C"` ブロックは C 関数の宣言（Java の JNI の native メソッド宣言に近い）。
//   呼び出しはコンパイラーが安全性を保証できないので `unsafe` が必要。

// 【補足】Process Manager がプロセスを識別する番号（PSN）。`#[repr(C)]` で C と同じメモリ配置にする。
// 全ゼロ（Default）は「列挙の開始位置」を意味する（kNoProcess）。
#[repr(C)]
#[derive(Default)]
struct ProcessSerialNumber {
    high: u32,
    low: u32,
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    // Processes.h declares OSErr as a signed 16-bit value, OSStatus as 32-bit.
    // Processes.h は OSErr を符号付き 16 ビット、OSStatus を 32 ビットの値として宣言する。
    fn GetNextProcess(process: *mut ProcessSerialNumber) -> i16;
    fn GetFrontProcess(process: *mut ProcessSerialNumber) -> i16;
    fn GetProcessPID(process: *const ProcessSerialNumber, pid: *mut libc::pid_t) -> i32;
}

// 【補足】PSN を UNIX の PID に変換する。失敗（非 0 の戻り値）や不正な PID なら None。
fn pid_for_process(process: &ProcessSerialNumber) -> Option<i32> {
    let mut pid = 0;
    let status = unsafe { GetProcessPID(process, &mut pid) };
    (status == 0 && pid > 0).then_some(pid)
}

// 【補足】GetNextProcess を繰り返し呼び、PSN を 1 つずつ進めながら全 GUI プロセスの PID を集める。
// 戻り値 0 は成功、-600（procNotFound）は「もう次がない」＝正常終了、それ以外は異常として警告して打ち切る。
pub(super) fn running_pids() -> Vec<i32> {
    let mut process = ProcessSerialNumber::default();
    let mut pids = Vec::new();
    loop {
        match unsafe { GetNextProcess(&mut process) } {
            0 => {
                // An application can exit between enumeration and PID lookup.
                // アプリケーションは、列挙してから PID を問い合わせるまでの間に終了する場合がある。
                if let Some(pid) = pid_for_process(&process) {
                    pids.push(pid);
                }
            }
            -600 => break, // procNotFound: normal end of enumeration.
            // procNotFound は列挙の正常な終了を示す。
            status => {
                tracing::warn!(status, "Process Manager app enumeration failed");
                break;
            }
        }
    }
    pids
}

// 【補足】最前面（フォアグラウンド）アプリの PID を返す。取得に失敗すれば None。
pub(super) fn frontmost_pid() -> Option<i32> {
    let mut process = ProcessSerialNumber::default();
    if unsafe { GetFrontProcess(&mut process) } != 0 {
        return None;
    }
    pid_for_process(&process)
}
