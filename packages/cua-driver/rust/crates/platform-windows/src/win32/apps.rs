//! Enumerate running processes on Windows.
//!
//! Uses CreateToolhelp32Snapshot / Process32FirstW / Process32NextW (simpler
//! and more portable than NtQuerySystemInformation or EnumProcesses+psapi).
//!
//! Windows で実行中のプロセスを列挙する。
//!
//! CreateToolhelp32Snapshot、Process32FirstW、Process32NextW を使う。
//! NtQuerySystemInformation や EnumProcesses と psapi の組み合わせより単純で、移植性も高い。
//!
//! 【補足】このファイルの役割: Windows 版 cua-driver（PC 操作エージェントのドライバー）が
//! 「起動したアプリのプロセスがどれか」を突き止めるための、プロセス列挙ユーティリティ。
//! - `win32/mod.rs` で `list_processes` / `list_descendants` / `related_processes` が再公開される。
//! - `tools/impl_.rs` のアプリ起動処理が `related_processes` を呼び、起動後に実体の
//!   プロセス（ランチャーが別プロセスへ引き継ぐケースを含む）のウィンドウを探す。
//! - `browser_platform.rs` は `list_descendants` でブラウザの子プロセスを集める。
//! Java でいう `ProcessHandle.allProcesses()` + `descendants()` に近い処理を Win32 API で自前実装している。

use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
};

// 【補足】1 プロセス分のスナップショット情報。Win32 の PROCESSENTRY32W から必要な項目だけを
// Rust の所有型（String など）にコピーしたもの。`#[derive(Debug, Clone)]` は Java でいう
// toString() 相当とコピー機能を自動生成する指定。
#[derive(Debug, Clone)]
pub struct ProcessInfo {
    pub pid: u32,
    pub parent_pid: u32,
    pub name: String,
}

/// Return all running processes (pid, parent_pid, executable name).
///
/// 実行中の全プロセスについて、PID、親 PID、実行ファイル名を返す。
///
/// 【補足】処理の流れ:
/// 1. CreateToolhelp32Snapshot でその瞬間の全プロセス一覧のスナップショットを取る（失敗時は空 Vec）。
/// 2. Process32FirstW で先頭、Process32NextW で次を読み、末尾（エラー）まで繰り返す。
/// 3. 最後にスナップショットのハンドルを CloseHandle で閉じる（閉じないとハンドルリーク）。
/// Win32 API 呼び出しは Rust から見て安全性を保証できないため `unsafe` ブロックで囲む。
pub fn list_processes() -> Vec<ProcessInfo> {
    let mut result = Vec::new();
    unsafe {
        let snap = match CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            Ok(h) => h,
            Err(_) => return result,
        };

        // 【補足】Win32 の慣習として、構造体のサイズを dwSize に入れてから API に渡す必要がある
        // （API 側がバージョン判定に使う）。残りのフィールドは `..Default::default()` でゼロ初期化。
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

// 【補足】Windows の「ワイド文字列」（UTF-16、NUL 終端の固定長配列）を Rust の String に変換する。
// 最初の 0 までを有効な文字列とみなし、不正なサロゲートは置換文字にする（lossy）。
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

// 【補足】`list_descendants` の本体。プロセス一覧を引数で受け取る形に分けてあるのは、
// 実際の OS に依存せず単体テスト（下の tests モジュール）で検証できるようにするため。
// 【注意: 実装との差異】上の doc コメントは「BFS（幅優先）」と書いているが、`frontier.pop()` は
// Vec の末尾から取り出す（スタック）ため、実際の走査順は深さ優先に近い。テストの期待値
// `[42, 43, 45, 44]` もこの順序（42 の子 43,45 を追加 → 45 を先に展開 → 43 の子 44）になっている。
// 子孫の集合としては同じなので、順序に依存しない呼び出し元には影響しない。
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
///
/// 【補足】呼び出し元: `tools/impl_.rs` のアプリ起動処理（起動直後と再スキャン時）。
/// 名前一致は無関係な同名プロセス（既に起動していた別インスタンスなど）も拾い得るヒューリスティックなので、
/// 呼び出し側はこの結果を「ウィンドウ探索の候補 PID」として使う。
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

    // 【補足】疑似プロセスツリー（42→43→44、42→45、無関係な 99→100）を与え、
    // root 自身と推移的な子孫だけが返り、別ツリーのプロセスが混ざらないことを検証する。
    // 実 OS のプロセスに依存しないよう descendants_from_processes を直接呼んでいる。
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
