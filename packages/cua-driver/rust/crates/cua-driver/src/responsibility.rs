#[cfg(target_os = "macos")]
use std::ffi::CString;

// 【補足】このファイルの役割: macOS 専用の「責任プロセスの放棄（responsibility disclaim）」再実行。
// macOS の TCC（Transparency, Consent, and Control = アクセシビリティや画面収録などのプライバシー権限）は、
// 権限を「誰が要求したか」を責任プロセス（responsible process）単位で判定する。ターミナルや IDE から
// cua-driver を起動すると、既定では親（ターミナル等）が責任プロセスとなり、権限もその親に紐づいてしまう。
// そこで起動直後に、非公開 API `responsibility_spawnattrs_setdisclaim` を付けて自分自身を
// posix_spawn し直し、子プロセスを自分自身が責任主体となる独立したプロセスにする。
// 呼び出し元: main.rs の `serve`（MCP デーモン起動）系の分岐で、権限モード設定直後に
// `responsibility::reexec_disclaimed_if_needed()` を呼ぶ。macOS 以外では何もしない空関数になる。
// 再実行した子には環境変数 RESPONSIBILITY_DISCLAIMED_ENV を付けて、子が再度再実行して無限ループに
// ならないようにしている（platform-macos の check_permissions.rs もこの変数を参照する）。

#[cfg(target_os = "macos")]
use std::os::unix::ffi::{OsStrExt, OsStringExt};

// 【補足】C 関数の宣言（FFI）。macOS の libSystem に含まれる非公開関数で、posix_spawn の属性に
// 「子は親の責任プロセスを継承しない」設定を付ける。Java の JNI の native 宣言に近い。
#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn responsibility_spawnattrs_setdisclaim(
        attr: *mut libc::posix_spawnattr_t,
        disclaim: libc::c_int,
    ) -> libc::c_int;
}

// 【補足】環境変数の有無で「すでに再実行済みの子プロセスか」を判定する。
#[cfg(target_os = "macos")]
pub fn already_disclaimed() -> bool {
    std::env::var_os(cua_driver_core::RESPONSIBILITY_DISCLAIMED_ENV).is_some()
}

/// Split out from [`reexec_disclaimed_if_needed`] so the decision is
/// testable without spawning. Embedded mode must skip the disclaim:
/// disclaiming would make the driver its own responsible process and
/// break TCC inheritance from the host.
///
/// 日本語
/// 再実行するかどうかの判定だけを [`reexec_disclaimed_if_needed`] から切り出したもの。
/// こうすることで実際にプロセスを起動せずにテストできる。埋め込みモード（embedded mode）では
/// 放棄（disclaim）を必ず省略すること。放棄するとドライバー自身が責任プロセスになり、
/// ホストアプリから TCC 権限を引き継げなくなるため。
/// 【補足】省略条件は 3 つ: 埋め込みモード / すでに再実行済み / `CuaDriver.app` バンドル内の実行ファイル
/// （アプリとして起動されていれば元々自分が責任プロセスなので再実行は不要）。
#[cfg(target_os = "macos")]
fn should_skip_disclaim(embedded: bool, already_disclaimed: bool, inside_bundle: bool) -> bool {
    embedded || already_disclaimed || inside_bundle
}

// 【補足】必要なら自分自身を「責任放棄」付きで再実行し、子の終了を待ってそのまま exit する。
// 処理の流れ:
//   1. 省略条件に当たれば何もせず return（通常の serve 処理が続行する）
//   2. 実行ファイルパス・argv・環境変数（+ 再実行済みの目印）を C 文字列（NUL 終端）の配列に変換
//   3. posix_spawnattr に setdisclaim(1) を設定して posix_spawn で子を起動
//   4. waitpid で子の終了を待ち、子の終了コードで親も exit する（親は serve を実行しない）
// 途中のどこかで失敗した場合は debug ログを出して return し、再実行なしで従来どおり動く
// （権限が親アプリに紐づくだけで、動作自体は継続できるため致命的エラーにはしない）。
// `unsafe` ブロックは C 関数呼び出しや未初期化メモリを扱う箇所で、Rust のメモリ安全性検査の対象外になる。
#[cfg(target_os = "macos")]
pub fn reexec_disclaimed_if_needed() {
    if should_skip_disclaim(
        cua_driver_core::embedded_mode(),
        already_disclaimed(),
        crate::bundle::is_executable_inside_cuadriver_app(),
    ) {
        return;
    }

    let exe = match std::env::current_exe() {
        Ok(exe) => exe,
        Err(e) => {
            tracing::debug!("responsibility disclaim skipped: current_exe failed: {e}");
            return;
        }
    };

    let exe_c = match CString::new(exe.as_os_str().as_bytes()) {
        Ok(exe) => exe,
        Err(e) => {
            tracing::debug!("responsibility disclaim skipped: executable path contains NUL: {e}");
            return;
        }
    };

    let argv: Vec<CString> = match std::env::args_os()
        .map(|arg| CString::new(arg.as_bytes()))
        .collect::<Result<_, _>>()
    {
        Ok(argv) => argv,
        Err(e) => {
            tracing::debug!("responsibility disclaim skipped: argv contains NUL: {e}");
            return;
        }
    };
    // 【補足】C の argv は「文字列ポインタの配列 + 末尾 NULL」という形式なので、
    // CString のポインタを集めて最後に null を追加する。`argv`（CString の Vec）は
    // spawn が終わるまで生存している必要がある（ポインタの参照先なので）。
    let mut argv_ptrs: Vec<*mut libc::c_char> = argv
        .iter()
        .map(|arg| arg.as_ptr() as *mut libc::c_char)
        .collect();
    argv_ptrs.push(std::ptr::null_mut());

    // 【補足】現在の環境変数を "KEY=VALUE" 形式に変換し、末尾に再実行済みの目印
    // "CUA_DRIVER_RS_RESPONSIBILITY_DISCLAIMED=1" を追加する。これで子は手順 1 の省略条件に該当し、再度の再実行をしない。
    let env: Vec<CString> = match std::env::vars_os()
        .map(|(key, value)| {
            let mut entry = key.into_vec();
            entry.push(b'=');
            entry.extend(value.into_vec());
            CString::new(entry)
        })
        .chain(std::iter::once(CString::new(format!(
            "{}=1",
            cua_driver_core::RESPONSIBILITY_DISCLAIMED_ENV
        ))))
        .collect::<Result<_, _>>()
    {
        Ok(env) => env,
        Err(e) => {
            tracing::debug!("responsibility disclaim skipped: environment contains NUL: {e}");
            return;
        }
    };
    let mut env_ptrs: Vec<*mut libc::c_char> = env
        .iter()
        .map(|entry| entry.as_ptr() as *mut libc::c_char)
        .collect();
    env_ptrs.push(std::ptr::null_mut());

    // 【補足】MaybeUninit は「まだ初期化されていないメモリ」を表す型。C の init 関数に初期化を任せ、
    // 成功を確認してから assume_init() で通常の値として扱う。失敗時や使用後は destroy で解放する。
    let mut attr = std::mem::MaybeUninit::<libc::posix_spawnattr_t>::uninit();
    let init_result = unsafe { libc::posix_spawnattr_init(attr.as_mut_ptr()) };
    if init_result != 0 {
        tracing::debug!(
            "responsibility disclaim skipped: posix_spawnattr_init failed: {init_result}"
        );
        return;
    }
    let mut attr = unsafe { attr.assume_init() };

    let disclaim_result = unsafe { responsibility_spawnattrs_setdisclaim(&mut attr, 1) };
    if disclaim_result != 0 {
        tracing::debug!(
            "responsibility disclaim skipped: responsibility_spawnattrs_setdisclaim failed: {disclaim_result}"
        );
        unsafe {
            libc::posix_spawnattr_destroy(&mut attr);
        }
        return;
    }

    let mut child_pid: libc::pid_t = 0;
    let spawn_result = unsafe {
        libc::posix_spawn(
            &mut child_pid,
            exe_c.as_ptr(),
            std::ptr::null(),
            &attr,
            argv_ptrs.as_ptr(),
            env_ptrs.as_ptr(),
        )
    };
    unsafe {
        libc::posix_spawnattr_destroy(&mut attr);
    }

    if spawn_result != 0 {
        tracing::debug!("responsibility disclaim skipped: posix_spawn failed: {spawn_result}");
        return;
    }

    // The disclaimed child is the real `serve` process. Block on it and mirror
    // its exit status so the launch keeps its original foreground semantics:
    // callers that wait on `serve`, forward
    // terminal signals to the foreground process group, or read `$?` still see
    // the same behavior. The child shares our process group (no
    // POSIX_SPAWN_SETPGROUP), so Ctrl-C reaches it directly.
    // 責任プロセスの継承を解除した子が実際に `serve` を実行する。子の終了を待ち、
    // その終了状態を返すことで、前面で起動したときの意味を維持する。`serve` の終了を
    // 待つ呼び出し元、前面のプロセスグループに端末シグナルを転送する呼び出し元、
    // `$?` を読む呼び出し元からは同じ動作に見える。子は親と同じプロセスグループに
    // 属する（POSIX_SPAWN_SETPGROUP を指定しない）ので、Ctrl-C は子に直接届く。
    let mut status: libc::c_int = 0;
    loop {
        let waited = unsafe { libc::waitpid(child_pid, &mut status, 0) };
        if waited == -1 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            // Can't reap the child (already reaped, or ECHILD). The child owns
            // the daemon either way; exit cleanly rather than fall through and
            // double-run `serve` in this process.
            // 子の終了状態を回収できない場合（すでに回収済み、または ECHILD）。
            // どちらでもデーモンの実行は子が引き受けているため、ここでは
            // 正常終了する。親プロセスで `serve` を重ねて実行するのを避ける。
            tracing::debug!("responsibility disclaim: waitpid failed: {err}");
            std::process::exit(0);
        }
        break;
    }

    // 【補足】子の終了状態をシェルと同じ規約の終了コードに変換する:
    // 正常終了ならその終了コード、シグナルで終了したなら 128 + シグナル番号（例: SIGINT=2 → 130）。
    let code = if libc::WIFEXITED(status) {
        libc::WEXITSTATUS(status)
    } else if libc::WIFSIGNALED(status) {
        128 + libc::WTERMSIG(status)
    } else {
        0
    };
    std::process::exit(code);
}

// 【補足】macOS 以外には TCC の責任プロセスの概念が無いので、呼び出し側を共通化するための空実装。
#[cfg(not(target_os = "macos"))]
pub fn reexec_disclaimed_if_needed() {}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    // 【補足】省略判定の真理値表を確認する。特に埋め込みモードでは必ず省略されること
    // （ホストアプリから TCC 権限を引き継ぐ前提が壊れないこと）を保証する。
    #[test]
    fn embedded_mode_skips_disclaim_reexec() {
        assert!(should_skip_disclaim(true, false, false));
        // A bare standalone binary must still disclaim.
        // 単体で置かれたバイナリ（バンドル外・未再実行・非埋め込み）は放棄の再実行が必要。
        assert!(!should_skip_disclaim(false, false, false));
        assert!(should_skip_disclaim(false, true, false));
        assert!(should_skip_disclaim(false, false, true));
    }

    // 【補足】already_disclaimed() が環境変数の有無をそのまま反映することを確認する。
    // テスト後に元の値へ戻し、他のテストへ影響しないようにしている。
    #[test]
    fn already_disclaimed_reflects_env_var() {
        let name = cua_driver_core::RESPONSIBILITY_DISCLAIMED_ENV;
        let original = std::env::var_os(name);

        std::env::remove_var(name);
        assert!(!already_disclaimed());

        std::env::set_var(name, "1");
        assert!(already_disclaimed());

        match original {
            Some(value) => std::env::set_var(name, value),
            None => std::env::remove_var(name),
        }
    }
}
