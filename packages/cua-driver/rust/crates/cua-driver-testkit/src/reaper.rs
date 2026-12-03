//! Cross-platform child reaping. Kills every spawned child tree on drop:
//! Windows uses a kill-on-close Job Object, while Unix gives each test-owned
//! child its own process group and terminates that group explicitly.
//!
//! 複数のプラットフォームで子プロセスを回収する。破棄時に起動した子のプロセスツリーを
//! すべて終了させる。Windows は閉じた時点で全プロセスを終了させる Job Object を使い、
//! Unix はテストが所有する子ごとに独立したプロセスグループを作り、明示的に終了させる。

// 【補足】このファイルの役割: テストが起動したプロセスを「必ず」片付けるための仕組み。
// cua-driver のテストはドライバー本体・デーモン・テスト用 GUI アプリなど多数のプロセスを起動する。
// テストが panic（Java の例外による異常終了に近い）しても後始末されるよう、Rust の Drop
// （スコープを抜けると自動で呼ばれるデストラクタ）で kill する。
// 主な利用元: raw.rs / mcp.rs / daemon.rs / cli.rs / sentinel.rs（同じ testkit クレート内）。
// これが無いと、失敗したテストのプロセスが残り続けて次のテストのウィンドウ操作を妨げたり、
// CI のジョブが終わらなくなったりする。

use std::process::{Child, Command};
use std::time::Duration;

/// Owns spawned children and externally-discovered pids (e.g. a packaged app's
/// broker-launched window process), killing them all on drop. Prompt cleanup
/// between tests; the Windows Job Object is the hard-kill backstop.
///
/// 起動した子プロセスと外部で取得した PID（パッケージアプリのブローカーが
/// 起動したウィンドウプロセスなど）を保持し、破棄時にすべて終了させる。各テストの
/// 終了直後に後始末し、Windows では Job Object が強制終了の最後の備えになる。
pub struct ChildReaper {
    children: Vec<Child>,
    pids: Vec<u32>,
}

impl ChildReaper {
    pub fn new() -> Self {
        ChildReaper {
            children: Vec::new(),
            pids: Vec::new(),
        }
    }

    /// Spawn `cmd` into the kill-on-close job (Windows) and own the child.
    ///
    /// `cmd` を起動して子プロセスを引き受ける。Windows では、閉じた時点で全プロセスを終了させるジョブに登録する。
    pub fn spawn(&mut self, cmd: &mut Command) -> std::io::Result<()> {
        let child = spawn_in_job(cmd)?;
        self.children.push(child);
        Ok(())
    }

    /// Take ownership of an already-spawned child (assigning it to the job on
    /// Windows). Use when you spawned via [`spawn_in_job`] to grab its pipes
    /// first, then hand the remainder here.
    ///
    /// 起動済みの子プロセスを引き取る。Windows では
    /// ジョブにも割り当てる。[`spawn_in_job`] を使って先に
    /// パイプを取得してから、残りをここに渡すときに使う。
    pub fn push(&mut self, child: Child) {
        #[cfg(target_os = "windows")]
        win::assign_child(&child);
        self.children.push(child);
    }

    /// Track an external pid (and its whole tree) for teardown — packaged /
    /// broker-launched window processes that aren't our direct child.
    ///
    /// 直接の子ではない外部の PID とそのプロセスツリーを終了処理の対象として追跡する。
    /// パッケージアプリやブローカーが起動したウィンドウプロセスが該当する。
    pub fn track_pid(&mut self, pid: u32) {
        #[cfg(target_os = "windows")]
        win::assign_pid(pid);
        self.pids.push(pid);
    }
}

impl Default for ChildReaper {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】破棄時の処理順:
//   1. track_pid で登録した外部 PID のツリーを kill する
//   2. 自分で起動した子ごとに、Unix ではプロセスグループごと SIGKILL し、
//      さらに個別に kill → wait（ゾンビプロセスを残さないための回収）する
//   3. 最後に 250ms 待つ。OS がウィンドウやソケットを解放し終える前に次のテストが
//      始まって衝突するのを避けるための猶予【推測】
// エラーは `let _ =` で意図的に無視している（既に終了済みのプロセスでも失敗扱いにしないため）。
impl Drop for ChildReaper {
    fn drop(&mut self) {
        for &pid in &self.pids {
            tree_kill(pid);
        }
        for c in &mut self.children {
            #[cfg(unix)]
            process_group_kill(c.id());
            tree_kill(c.id());
            let _ = c.kill();
            let _ = c.wait();
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Spawn a command, assigning it to the kill-on-close job on Windows so it can
/// never outlive the test process. On other platforms a plain spawn (the
/// [`ChildReaper`] still kills it on drop).
///
/// コマンドを起動する。Windows では閉じた時点で終了させるジョブに割り当て、
/// テストプロセスの終了後に残らないようにする。他のプラットフォームでは
/// 通常どおり起動し、[`ChildReaper`] の破棄時に終了させる。
pub fn spawn_in_job(cmd: &mut Command) -> std::io::Result<Child> {
    // 【補足】process_group(0) は「子を新しいプロセスグループのリーダーにする」指定。
    // こうしておくと、子がさらに起動した孫プロセスも同じグループに入るので、
    // Drop 時にグループ単位でまとめて kill できる。
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let child = cmd.spawn()?;
    #[cfg(target_os = "windows")]
    win::assign_child(&child);
    Ok(child)
}

#[cfg(unix)]
fn process_group_kill(pid: u32) {
    let Some(group) = process_group_target(pid) else {
        return;
    };
    // A negative pid targets one process group. Do this directly: some `kill`
    // utilities parse `kill -9 -<pgid>` as `kill(-1, SIGKILL)` unless the
    // negative operand is protected with an implementation-specific `--`.
    // 負の PID は一つのプロセスグループを指す。この処理は直接呼び出す。
    // `kill` コマンドの実装によっては、実装固有の `--` で負の引数を保護しないと、
    // `kill -9 -<pgid>` を `kill(-1, SIGKILL)` と解釈するためである。
    unsafe {
        libc::kill(group, libc::SIGKILL);
    }
}

// 【補足】kill に渡す「負の PID」（= プロセスグループ指定）を安全に作る。
// pid が 0 や 1 だと -0 / -1 になり、kill(-1) は「権限のある全プロセス」を意味してしまう。
// そのような危険な値は None にして kill しない（下の tests モジュールがこれを検証している）。
#[cfg(unix)]
fn process_group_target(pid: u32) -> Option<i32> {
    let pid = i32::try_from(pid).ok()?;
    (pid > 1).then_some(-pid)
}

// 【補足】tree_kill: PID とその子孫をまとめて強制終了する。Windows は taskkill /T（ツリー）/F（強制）、
// それ以外は kill -9（こちらは単一プロセスのみで、子孫はプロセスグループ kill 側で処理する）。
// 失敗しても結果は無視する（既に終了していることが多いため）。
#[cfg(target_os = "windows")]
fn tree_kill(pid: u32) {
    use std::process::Stdio;
    let _ = Command::new("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(not(target_os = "windows"))]
fn tree_kill(pid: u32) {
    use std::process::Stdio;
    let _ = Command::new("kill")
        .args(["-9", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

// 【補足】Windows 専用の Job Object 操作。Job Object は複数プロセスを束ねる OS の仕組みで、
// KILL_ON_JOB_CLOSE を付けると「ジョブのハンドルが閉じられた（= テストプロセスが終了した）瞬間に
// 所属プロセスを全部終了」してくれる。テストプロセスがクラッシュして Drop が走らなくても
// 子が残らない、という最後の安全網になる。
#[cfg(target_os = "windows")]
mod win {
    use core::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::sync::OnceLock;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    /// Process-global job handle (stored as usize so it's Send/Sync in the
    /// OnceLock), created lazily with KILL_ON_JOB_CLOSE.
    ///
    /// プロセス全体で共有するジョブハンドル。KILL_ON_JOB_CLOSE を指定し、初めて必要に
    /// なったときに作成する。OnceLock 内で Send/Sync を満たせるよう usize として保持する。
    static JOB: OnceLock<usize> = OnceLock::new();

    fn job() -> HANDLE {
        let raw = *JOB.get_or_init(|| unsafe {
            let h =
                CreateJobObjectW(None, windows::core::PCWSTR::null()).expect("CreateJobObjectW");
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let _ = SetInformationJobObject(
                h,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            h.0 as usize
        });
        HANDLE(raw as *mut c_void)
    }

    /// Assign one of our spawned children to the kill-on-close job.
    ///
    /// 起動した子プロセスを、閉じた時点で全プロセスを終了させるジョブに割り当てる。
    pub(super) fn assign_child(child: &Child) {
        unsafe {
            let h = HANDLE(child.as_raw_handle() as *mut c_void);
            if let Err(error) = AssignProcessToJobObject(job(), h) {
                eprintln!(
                    "[testkit] could not assign child {} to job: {error}",
                    child.id()
                );
            }
        }
    }

    /// Assign an already-running pid (broker-spawned window process) to the job.
    ///
    /// 実行中の PID（ブローカーが起動したウィンドウプロセス）をジョブに割り当てる。
    pub(super) fn assign_pid(pid: u32) {
        unsafe {
            if let Ok(h) = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, pid) {
                if !h.is_invalid() {
                    if let Err(error) = AssignProcessToJobObject(job(), h) {
                        eprintln!("[testkit] could not assign pid {pid} to job: {error}");
                    }
                    let _ = CloseHandle(h);
                }
            }
        }
    }
}

// 【補足】単体テスト: process_group_target が 0/1/範囲外の PID で None を返し、
// 「全プロセスを kill」する値を絶対に作らないことを確認する（誤って開発機の全プロセスを
// 落とす事故を防ぐ重要な境界条件）。
#[cfg(all(test, unix))]
mod tests {
    use super::process_group_target;

    #[test]
    fn process_group_target_is_exact_and_never_all_processes() {
        assert_eq!(process_group_target(42), Some(-42));
        assert_eq!(process_group_target(0), None);
        assert_eq!(process_group_target(1), None);
        assert_eq!(process_group_target(u32::MAX), None);
    }
}
