//! Enumerate running processes on Windows.
//!
//! Uses CreateToolhelp32Snapshot / Process32FirstW / Process32NextW (simpler
//! and more portable than NtQuerySystemInformation or EnumProcesses+psapi).
//!
//! Windows で実行中のプロセスを列挙する。
//!
//! CreateToolhelp32Snapshot、Process32FirstW、Process32NextW を使う。
//! NtQuerySystemInformation や EnumProcesses と psapi の組み合わせより単純で、移植性も高い。

use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};

#[derive(Debug, Clone)]
pub struct ProcessInfo {
    pub pid: u32,
    pub parent_pid: u32,
    pub name: String,
}

/// Return all running processes (pid, parent_pid, executable name).
///
/// 実行中の全プロセスについて、PID、親 PID、実行ファイル名を返す。
pub fn list_processes() -> Vec<ProcessInfo> {
    let mut result = Vec::new();
    unsafe {
        let snap = match CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            Ok(h) => h,
            Err(_) => return result,
        };

        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };

        if Process32FirstW(snap, &mut entry).is_ok() {
            loop {
                let name = decode_wstr(&entry.szExeFile);
                result.push(ProcessInfo {
                    pid: entry.th32ProcessID,
                    parent_pid: entry.th32ParentProcessID,
                    name,
                });
                if Process32NextW(snap, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);
    }
    result
}

fn decode_wstr(buf: &[u16]) -> String {
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..len])
}

/// Return all transitive descendants of `root_pid` (BFS through the process
/// tree). Includes processes that may have been spawned *after* `root_pid`
/// itself exited — useful for tracking launcher-stub chains where the
/// originally-launched binary re-execs into another process and exits (GIMP's
/// `gimp-3.exe` → `gimp-3.2.exe`; LibreOffice's `swriter.exe` → `soffice.bin`).
///
/// The result is in arrival order, which on Windows tends to correlate with
/// process-creation order — useful when picking the "main" descendant to
/// query for windows. Always includes `root_pid` itself first (even if it's
/// no longer alive, callers handle the empty-windows case the same way).
///
/// プロセスツリーを幅優先にたどり、`root_pid` の子孫をすべて返す。`root_pid` 自体の
/// 終了後に生成された可能性があるものも含む。起動した実行ファイルが別プロセスを
/// 立ち上げて終了する場合（GIMP の `gimp-3.exe` → `gimp-3.2.exe`、LibreOffice の
/// `swriter.exe` → `soffice.bin` など）でも、ランチャーから先のプロセスを追跡できる。
///
/// 結果は見つけた順で、Windows では概ねプロセスの作成順にも対応する。どの子孫を
/// 主なプロセスとしてウィンドウを調べるか決める際の手掛かりになる。`root_pid` 自体も
/// 必ず先頭に入れる。終了済みでも、呼び出し元はウィンドウがない場合と同様に処理できる。
pub fn list_descendants(root_pid: u32) -> Vec<u32> {
    let all = list_processes();
    descendants_from_processes(root_pid, &all)
}

fn descendants_from_processes(root_pid: u32, all: &[ProcessInfo]) -> Vec<u32> {
    let mut result = vec![root_pid];
    let mut frontier = vec![root_pid];
    while let Some(parent) = frontier.pop() {
        for p in all {
            if p.parent_pid == parent && !result.contains(&p.pid) {
                result.push(p.pid);
                frontier.push(p.pid);
            }
        }
    }
    result
}

/// Like `list_descendants` but ALSO returns processes whose executable name
/// matches a prefix derived from `exe_basename`. This catches the LibreOffice
/// pattern (swriter.exe spawns soffice.bin via a parent-pid relationship we
/// might miss if the spawn happened before our pre-launch snapshot, OR via
/// CreateProcess flags that detach the child from the launcher's tree) as
/// well as the GIMP pattern (gimp-3.exe spawns gimp-3.2.exe whose name starts
/// with the same prefix).
///
/// Heuristic: strip extension and trailing version digits/dots/dashes from
/// the basename to derive a stable prefix. E.g.:
///   `gimp-3.exe`     → prefix `gimp`
///   `gimp-3.2.exe`   → prefix `gimp`
///   `swriter.exe`    → prefix `swriter` (won't match `soffice.bin` — that's
///                      LibreOffice's parent-pid path; usually still reachable
///                      via `list_descendants`)
///   `notepad++.exe`  → prefix `notepad++` (no version stripping needed)
///
/// Returns deduplicated pids; ordering favors descendants over name-matches.
///
/// `list_descendants` に加え、実行ファイル名が `exe_basename` から求めた接頭辞に
/// 一致するプロセスも返す。LibreOffice では swriter.exe が soffice.bin を起動する。
/// 起動前のスナップショットより先に生成された場合や、CreateProcess のフラグにより子が
/// ランチャーのツリーから切り離された場合は、親 PID の関係を見落とすことがある。
/// GIMP の gimp-3.exe と gimp-3.2.exe のように、起動元と同じ接頭辞を持つ場合にも対応する。
///
/// ファイル名から拡張子と、末尾のバージョン番号に使う数字・ピリオド・ハイフンを除き、
/// 安定した接頭辞を得る。`gimp-3.exe` と `gimp-3.2.exe` はそれぞれ `gimp` と `gimp` に
/// なる。`swriter.exe` は `swriter` になり `soffice.bin` とは一致しないが、
/// LibreOffice は通常、親 PID を使う `list_descendants` で追跡できる。
/// `notepad++.exe` はバージョンを除く必要がなく、`notepad++` になる。
///
/// PID の重複を取り除き、名前だけが一致するプロセスよりも子孫のプロセスを先に返す。
pub fn related_processes(root_pid: u32, exe_basename: &str) -> Vec<u32> {
    let mut out = list_descendants(root_pid);
    let prefix = strip_version_suffix(exe_basename);
    if !prefix.is_empty() {
        let all = list_processes();
        for p in &all {
            let p_prefix = strip_version_suffix(&p.name);
            if p_prefix.eq_ignore_ascii_case(&prefix) && !out.contains(&p.pid) {
                out.push(p.pid);
            }
        }
    }
    out
}

/// Strip `.exe` (case-insensitive) and any trailing `-<digits>.<digits>...`
/// or `<digits>.<digits>...` version suffix. Used by `related_processes` to
/// match `gimp-3.exe` and `gimp-3.2.exe` under the common prefix `gimp`.
///
/// 大文字小文字を問わず `.exe` を取り除き、末尾の `-<digits>.<digits>...`
/// または `<digits>.<digits>...` 形式のバージョンを除く。`related_processes` は
/// これを使い、`gimp-3.exe` と `gimp-3.2.exe` を共通の接頭辞 `gimp` で照合する。
fn strip_version_suffix(basename: &str) -> String {
    let mut s = basename.to_ascii_lowercase();
    if let Some(stripped) = s.strip_suffix(".exe") {
        s = stripped.to_owned();
    }
    // Strip trailing version-like tail: `-3`, `-3.2`, `3`, `3.2`, etc.
    // `-3`、`-3.2`、`3`、`3.2` など、末尾のバージョン番号とみなせる部分を除く。
    let bytes = s.as_bytes();
    let mut cut = bytes.len();
    while cut > 0 {
        let c = bytes[cut - 1] as char;
        if c.is_ascii_digit() || c == '.' || c == '-' {
            cut -= 1;
        } else {
            break;
        }
    }
    // Avoid stripping an entire name (e.g. "7z" → "" would lose information).
    // If everything past cut is purely digits/dots/dashes AND cut > 0, accept.
    // 「7z」が空文字列になるように名前全体を取り除くと情報が失われる。切れ目より後が
    // 数字・ピリオド・ハイフンだけで、かつ切れ目が先頭より後にある場合にだけ採用する。
    if cut == 0 {
        return s;
    }
    s[..cut].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn process(pid: u32, parent_pid: u32) -> ProcessInfo {
        ProcessInfo {
            pid,
            parent_pid,
            name: format!("process-{pid}.exe"),
        }
    }

    #[test]
    fn descendants_include_root_and_only_its_transitive_process_tree() {
        let processes = vec![
            process(42, 1),
            process(43, 42),
            process(44, 43),
            process(45, 42),
            process(99, 1),
            process(100, 99),
        ];

        let descendants = descendants_from_processes(42, &processes);

        assert_eq!(descendants, vec![42, 43, 45, 44]);
        assert!(!descendants.contains(&99));
        assert!(!descendants.contains(&100));
    }
}
