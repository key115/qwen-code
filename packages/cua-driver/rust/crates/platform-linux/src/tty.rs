//! Focus-free keyboard injection into terminals the driver launched, by
//! borrowing the terminal emulator's PTY *master* fd and writing bytes to it.
//! The kernel delivers them to the slave (the shell's stdin) exactly as if
//! typed — no X focus change, and immune to `dev.tty.legacy_tiocsti` (unlike
//! the legacy `TIOCSTI` ioctl this replaces).
//!
//! The master is obtained with `pidfd_getfd(2)`. That call requires
//! ptrace-mode access to the target, which under the default
//! `kernel.yama.ptrace_scope=1` is granted for the caller's own descendants —
//! i.e. terminals the driver itself launched — with **no root and no special
//! capability**. For a terminal the driver did not launch, the borrow is
//! denied and we return `Ok(false)` so the caller can fall back: injecting into
//! someone else's terminal unprivileged is exactly what the kernel is designed
//! to prevent.
//!
//! 日本語
//! ドライバー自身が起動したターミナルに、フォーカスを奪わずにキー入力を注入する。
//! 方法は、ターミナルエミュレーターが持つ PTY の *master* 側ファイル記述子（fd）を借りて
//! バイト列を書き込むこと。カーネルはそれを slave 側（シェルの標準入力）へ、実際に
//! タイプされたのとまったく同じように届ける。X のフォーカス変更は起きず、従来使っていた
//! `TIOCSTI` ioctl と違って `dev.tty.legacy_tiocsti` の設定にも影響されない。
//!
//! master は `pidfd_getfd(2)` で取得する。この呼び出しには対象プロセスへの ptrace 相当の
//! アクセス権が必要で、既定の `kernel.yama.ptrace_scope=1` では呼び出し元の子孫プロセス
//! （つまりドライバー自身が起動したターミナル）に対してだけ、**root も特別な権限
//! （capability）もなしで** 許可される。ドライバーが起動していないターミナルでは借用が
//! 拒否されるので `Ok(false)` を返し、呼び出し元が別の方法へフォールバックできるようにする。
//! 権限のないプロセスが他人のターミナルへ入力を注入することこそ、カーネルが防ごうとしている
//! ことだからである。

use std::io::Write;
use std::os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd};

// 【補足】このファイルの役割: Linux でターミナルへ文字列を「タイプ」するための低レベル処理。
// - 呼び出し元: platform-linux/src/tools/impl_.rs（type_text 系ツールのターミナル向け経路）が
//   `crate::tty::inject_via_master(pid, ptn, text)` を呼ぶ。
// - PTY（擬似端末）は master（ターミナルエミュレーター側）と slave（シェル側 /dev/pts/N）の対で、
//   master に書いたバイトは slave の入力としてシェルに届く。
// - `OwnedFd` は Rust の所有権付きファイル記述子で、スコープを抜けると自動で close される
//   （Java の try-with-resources に近い）。

/// `pidfd_open(2)` — a handle to `pid` usable with `pidfd_getfd`.
/// （`pidfd_open(2)` を呼び、`pidfd_getfd` で使える `pid` のハンドルを得る。）
fn pidfd_open(pid: u32) -> Option<OwnedFd> {
    // SAFETY: thin syscall wrapper; returns a fresh fd or -1 on error.
    // 安全性の前提。システムコールをそのまま包み、
    // 新しいファイル記述子を返す。エラーの場合は -1。
    let ret = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0) };
    (ret >= 0).then(|| unsafe { OwnedFd::from_raw_fd(ret as i32) })
}

/// `pidfd_getfd(2)` — duplicate `remote_fd` out of the target into our process.
/// （`pidfd_getfd(2)` で、対象プロセスの `remote_fd` を自プロセスへ複製する。）
fn pidfd_getfd(pidfd: &OwnedFd, remote_fd: i32) -> Option<OwnedFd> {
    // SAFETY: thin syscall wrapper; returns a fresh fd or -1 on error.
    // 安全性の前提。システムコールをそのまま包み、
    // 新しいファイル記述子を返す。エラーの場合は -1。
    let ret = unsafe { libc::syscall(libc::SYS_pidfd_getfd, pidfd.as_raw_fd(), remote_fd, 0) };
    (ret >= 0).then(|| unsafe { OwnedFd::from_raw_fd(ret as i32) })
}

/// pts index of a pty *master* fd, or `None` if `fd` is not a master.
/// （PTY の *master* fd に対応する pts 番号を返す。`fd` が master でなければ `None`。）
fn pts_number(fd: i32) -> Option<u32> {
    let mut n: libc::c_uint = 0;
    // SAFETY: TIOCGPTN writes a c_uint through the pointer; it fails with
    // ENOTTY on anything that isn't a pty master, which we treat as "no match".
    // 安全性の前提。TIOCGPTN はポインター先に c_uint を書き込む。PTY の master 以外に対しては
    // ENOTTY で失敗するので、それを「一致しない」として扱う。
    let ret = unsafe { libc::ioctl(fd, libc::TIOCGPTN, &mut n as *mut libc::c_uint) };
    (ret == 0).then_some(n as u32)
}

/// Inject `text` into the terminal whose slave is `/dev/pts/<target_ptn>` by
/// borrowing the master fd held by `emulator_pid`. Returns `Ok(true)` once the
/// bytes are written, or `Ok(false)` if the master could not be borrowed
/// (unsupported kernel, denied by ptrace policy, or no matching master found)
/// so the caller can fall back to another path.
///
/// 日本語
/// `emulator_pid` が保持する master fd を借りて、slave が `/dev/pts/<target_ptn>` である
/// ターミナルに `text` を注入する。書き込みが済めば `Ok(true)` を返す。master を借りられ
/// なかった場合（カーネルが未対応、ptrace ポリシーで拒否、一致する master がない）は
/// `Ok(false)` を返し、呼び出し元が別経路へフォールバックできるようにする。
///
/// 【補足】処理の流れ:
/// 1. `pidfd_open` でターミナルエミュレーターのプロセスハンドルを得る。
/// 2. `/proc/<pid>/fd` を列挙し、相手が開いている fd 番号を 1 つずつ取り出す。
/// 3. `pidfd_getfd` でその fd を自プロセスに複製し、`TIOCGPTN` で pts 番号を調べる。
/// 4. 番号が `target_ptn` と一致した master に `text` を書き込む。
/// 例: シェルが /dev/pts/3 で動いていれば、pts 番号 3 の master を探して書き込む。
/// 一致しなかった複製 fd は `OwnedFd` のドロップで自動的に閉じられる。
pub fn inject_via_master(emulator_pid: u32, target_ptn: u32, text: &str) -> anyhow::Result<bool> {
    let Some(pidfd) = pidfd_open(emulator_pid) else {
        return Ok(false);
    };

    let entries = match std::fs::read_dir(format!("/proc/{emulator_pid}/fd")) {
        Ok(entries) => entries,
        Err(_) => return Ok(false),
    };

    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(remote_fd) = name.parse::<i32>() else {
            continue;
        };
        let Some(local) = pidfd_getfd(&pidfd, remote_fd) else {
            continue;
        };
        if pts_number(local.as_raw_fd()) == Some(target_ptn) {
            // `local` is our own dup of the emulator's master; writing to it
            // feeds the slave's input queue. Handing it to File transfers
            // ownership so only our dup is closed on drop.
            // `local` はエミュレーターの master を自プロセスに複製したもので、
            // これに書き込むと slave の入力キューに入る。File へ渡して所有権を移すので、
            // ドロップ時に閉じられるのは自分の複製だけ（相手の master は影響を受けない）。
            let mut master = unsafe { std::fs::File::from_raw_fd(local.into_raw_fd()) };
            master.write_all(text.as_bytes())?;
            return Ok(true);
        }
    }
    Ok(false)
}
