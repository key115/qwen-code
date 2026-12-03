//! Linux process enumeration via the /proc filesystem.
//!
//! Each /proc/<pid>/status file contains Name:, Pid:, PPid: etc.
//! /proc/<pid>/cmdline is the full command line (NUL-separated).
//!
//! /proc ファイルシステムを使って Linux のプロセスを列挙する。
//!
//! 各 /proc/<pid>/status ファイルには Name:、Pid:、PPid: などが
//! ある。/proc/<pid>/cmdline は NUL 区切りの完全なコマンドラインを保持する。

// 【補足】このファイルの役割: Linux の /proc（カーネルがプロセス情報をファイルとして見せる仮想ファイルシステム）を
// 読んで、プロセス一覧・生存確認・起動時刻を提供する小さなユーティリティ。
// 主な利用箇所:
// - `browser_platform.rs` が `list_processes()` でブラウザのプロセスを探す。
// - `input/mpx_owner.rs` が `process_start_time_from_stat()` で PID 再利用を見分ける。
// - `is_process_live()` は AT-SPI/X11 に問い合わせる前の生存確認に使われる。
// 外部コマンド（ps 等）を起動せず、ファイル読み取りだけで済ませている。

use std::fs;
use std::path::Path;

// 【補足】プロセス 1 件分の情報。`name` は /proc/<pid>/status の Name:（実行ファイル名、最大 15 文字に切り詰め）、
// `cmdline` はコマンドラインの先頭要素（argv[0]、通常は実行ファイルのパス）のみ。
#[derive(Debug, Clone)]
pub struct ProcessInfo {
    pub pid: u32,
    pub name: String,
    pub cmdline: String,
}

// 【補足】status ファイルの `State:` 行の先頭文字で生存を判定する純粋関数（テスト用に分離）。
// Z = ゾンビ（終了済みだが親が未回収）、X = 終了済み。それ以外（R 実行中・S 待機 等）は生存。
// `State:` 行が無い・空の場合も false（判断できないものは生存扱いしない = fail closed）。
fn is_process_live_state(status: &str) -> bool {
    status
        .lines()
        .find_map(|line| {
            line.strip_prefix("State:")
                .and_then(|state| state.trim().chars().next())
        })
        .is_some_and(|state| !matches!(state, 'Z' | 'X'))
}

/// Return whether a PID still represents a live process.
///
/// A zombie remains visible under `/proc` until its parent reaps it, so an
/// existence check alone is not enough for callers that may query AT-SPI or
/// X11 state for the process. Treat zombies and dead processes as gone.
///
/// PID が稼働中のプロセスを指しているかを返す。
///
/// ゾンビプロセスは親が回収するまで `/proc` に残る。プロセスの AT-SPI や X11 の
/// 状態を問い合わせる呼び出し元にとっては、項目が存在するかを調べるだけ
/// では足りない。ゾンビと終了済みのプロセスは消滅したものとして扱う。
pub fn is_process_live(pid: u32) -> bool {
    let status = match fs::read_to_string(format!("/proc/{pid}/status")) {
        Ok(status) => status,
        Err(_) => return false,
    };

    is_process_live_state(&status)
}

/// Return all running processes by reading /proc/<pid>/status.
///
/// /proc/<pid>/status を読み、実行中のプロセスをすべて返す。
pub fn list_processes() -> Vec<ProcessInfo> {
    let mut result = Vec::new();
    let proc_dir = Path::new("/proc");
    let entries = match fs::read_dir(proc_dir) {
        Ok(e) => e,
        Err(_) => return result,
    };

    for entry in entries.flatten() {
        let name = entry.file_name();
        let pid_str = name.to_string_lossy();
        let pid: u32 = match pid_str.parse() {
            Ok(p) => p,
            Err(_) => continue, // Skip non-numeric entries.
                                // 数字以外の項目は読み飛ばす。
        };

        let status_path = proc_dir.join(&*pid_str).join("status");
        let status = match fs::read_to_string(&status_path) {
            Ok(s) => s,
            Err(_) => continue,
        };

        if !is_process_live_state(&status) {
            continue;
        }

        let proc_name = status
            .lines()
            .find(|l| l.starts_with("Name:"))
            .map(|l| l[5..].trim().to_owned())
            .unwrap_or_default();

        let cmdline_path = proc_dir.join(&*pid_str).join("cmdline");
        let cmdline = fs::read(cmdline_path)
            .ok()
            .map(|b| {
                // cmdline is NUL-separated; first entry is argv[0].
                // cmdline は NUL 区切りで、先頭の項目は argv[0]。
                let s = String::from_utf8_lossy(&b);
                s.split('\0').next().unwrap_or("").trim().to_owned()
            })
            .unwrap_or_default();

        result.push(ProcessInfo {
            pid,
            name: proc_name,
            cmdline,
        });
    }

    result.sort_by_key(|p| p.pid);
    result
}

// 【補足】生存判定のテスト。ゾンビを生存と誤判定すると、既に応答しないプロセスに AT-SPI 等で
// 問い合わせて待たされたり誤った結果を返したりするため、その境界を検証している。
#[cfg(test)]
mod tests {
    // 【補足】State 行の各パターン（実行中・待機中・ゾンビ・終了・行なし・空）に対する判定を確認する。
    #[test]
    fn process_states_fail_closed() {
        assert!(super::is_process_live_state(
            "Name:\ttest\nState:\tR (running)\n"
        ));
        assert!(super::is_process_live_state("State:\tS (sleeping)"));
        assert!(!super::is_process_live_state("State:\tZ (zombie)"));
        assert!(!super::is_process_live_state("State:\tX (dead)"));
        assert!(!super::is_process_live_state("Name:\ttest\n"));
        assert!(!super::is_process_live_state("State:\t"));
    }

    // 【補足】実際に fork() で子プロセスを作り即終了させてゾンビ状態を作る（モックなしの実機テスト）。
    // 1. 子は `_exit(0)` で即終了し、親が waitpid するまでゾンビとして残る。
    // 2. 最大 2 秒、/proc/<pid>/status が Z になるのを待つ。
    // 3. ゾンビ中に `is_process_live` が false であること、waitpid で回収した後も false であることを確認する。
    #[test]
    fn real_zombie_is_not_live_and_disappears_after_reaping() {
        let child = unsafe { libc::fork() };
        assert!(
            child >= 0,
            "fork failed: {}",
            std::io::Error::last_os_error()
        );
        if child == 0 {
            unsafe { libc::_exit(0) };
        }

        let pid = child as u32;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let mut observed_zombie = false;
        while std::time::Instant::now() < deadline {
            if std::fs::read_to_string(format!("/proc/{pid}/status"))
                .ok()
                .is_some_and(|status| status.contains("State:\tZ"))
            {
                observed_zombie = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let live_while_zombie = super::is_process_live(pid);
        let mut status = 0;
        let reaped = unsafe { libc::waitpid(child, &mut status, 0) };

        assert!(observed_zombie, "child never entered zombie state");
        assert!(!live_while_zombie, "zombie pid was reported live");
        assert_eq!(reaped, child, "failed to reap child");
        assert!(!super::is_process_live(pid), "reaped pid was reported live");
    }
}

// 【補足】/proc/<pid>/stat からプロセス起動時刻（starttime、22 番目のフィールド）を取り出す。
// 2 番目のフィールド comm は `(名前)` 形式で、名前に空白や ')' を含み得るため、最後の ')' で分割してから
// 数える。')' の後は 3 番目のフィールド（state）から始まるので、そこから数えて 20 個目（nth(19)）が starttime。
pub(crate) fn process_start_time_from_stat(stat: &str) -> Option<u64> {
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(19)?
        .parse()
        .ok()
}
