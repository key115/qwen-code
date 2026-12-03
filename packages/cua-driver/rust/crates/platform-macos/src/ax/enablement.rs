//! Chromium opt-in and readiness are distinct: accepted ManualAccessibility
//! may still expose only a shell. Only explicit AX observations wait for web
//! content, using a caller-owned deadline shared with application selection.
//!
//! Chromium でアクセシビリティを有効にすることと、コンテンツが読める状態に
//! なることは別である。ManualAccessibility の設定が受理されても、
//! 外枠しか取得できない場合がある。Web コンテンツを待つのは AX を明示的に
//! 観測するときだけで、アプリ選択処理と共通の期限を呼び出し元が管理する。

// 【補足】このファイルの役割: Chromium 系アプリ（Chrome、Electron 製アプリなど）は、支援技術
// （スクリーンリーダー等）が来たと分かるまで Web コンテンツの AX ツリーを作らない。
// そこで AX 属性への書き込みでアクセシビリティを有効化（opt-in）し、必要なら Web 領域
// （AXWebArea）が現れるまで待つ。結果はプロセス単位でキャッシュする。
// - 呼び出し元: ax/tree.rs のツリー取得（ensure → 走査 → complete_chromium_observation の順）、
//   ax/bindings.rs のウィンドウ一覧取得、ax/exact_target.rs（待たないモードで呼ぶ）
// - process_start_stamp() は「PID + 起動時刻」でプロセスを一意に識別する汎用関数として、
//   menu.rs、input/app_focus.rs、pip/mod.rs などからも使われる
//   （PID は再利用されるので、PID だけでは別プロセスを同一視してしまう）
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::bindings::{
    copy_children_with_status, copy_string_attr_with_status, enable_chromium_accessibility,
    AXUIElementRef, AXUIElementSetMessagingTimeout, AccessibilityOptIn,
};
use core_foundation::base::{CFRelease, CFTypeRef};

// 【補足】プロセスの起動時刻（秒, マイクロ秒）のタプル。PID と組にしてプロセスの「世代」を区別する。
// RETRY_BACKOFF: 待機がタイムアウトした後、次に待機を試みるまでの冷却期間（30 秒）
// MAX_WAIT_ATTEMPTS: 同一プロセスに対して待機を試みる最大回数（毎回待って遅くならないように）
// POLL_INTERVAL: Web 領域の出現を確認する間隔
type ProcessStartStamp = (u64, u64);
const RETRY_BACKOFF: Duration = Duration::from_secs(30);
const MAX_WAIT_ATTEMPTS: u32 = 3;
const POLL_INTERVAL: Duration = Duration::from_millis(100);

// 【補足】Chromium の準備状態。Rust の enum はデータを持てる（Java の sealed interface + record に近い）。
// - NotApplicable: Chromium ではない（有効化の書き込みを受け付けなかった）
// - Ready: Web コンテンツの AX ツリーが使える
// - Pending(stamp): 有効化は受理されたがまだ揃っていない。stamp は後で結果を記録するのに使う
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ChromiumReadiness {
    NotApplicable,
    Ready,
    Pending(Option<ProcessStartStamp>),
}

// 【補足】プロセスごとのキャッシュ内容: どの世代か（stamp）、準備済みか、待機を試みた回数と最後の時刻。
#[derive(Clone, Copy, Debug)]
struct ProcessEnablement {
    stamp: ProcessStartStamp,
    ready: bool,
    attempts: u32,
    attempted_at: Option<Instant>,
}

// 【補足】PID のプロセス起動時刻を取得する。まず libproc の proc_pidinfo を試し、
// 権限などで失敗したら sysctl（KERN_PROC_PID）にフォールバックする。取得できなければ None。
pub(crate) fn process_start_stamp(pid: i32) -> Option<ProcessStartStamp> {
    if pid <= 0 {
        return None;
    }
    // SAFETY: proc_pidinfo writes at most `size` bytes into `info` and returns
    // the number of bytes filled (<= size) or <= 0 on failure.
    // proc_pidinfo が `info` に書き込むのは最大 `size` バイト。
    // 戻り値は書き込んだバイト数（size 以下）で、失敗時は 0 以下となる。
    unsafe {
        let mut info: libc::proc_bsdinfo = std::mem::zeroed();
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let filled = libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTBSDINFO,
            0,
            &mut info as *mut _ as *mut libc::c_void,
            size,
        );
        if filled == size {
            return Some((info.pbi_start_tvsec, info.pbi_start_tvusec));
        }
    }
    sysctl_process_start_stamp(pid)
}

// Darwin's public kinfo_proc begins with extern_proc, whose first union is
// p_starttime. libc does not expose these structs. Keep only the ABI prefix
// through p_pid; the kernel supplies the full buffer size at runtime.
// Darwin の公開 kinfo_proc 構造体は extern_proc で始まり、その先頭の共用体に p_starttime が
// ある。libc はこれらの構造体を公開していないので、ABI の先頭から p_pid までに
// 必要な定義だけを持つ。バッファ全体のサイズは実行時にカーネルから取得する。
#[repr(C)]
struct ProcessInfoPrefix {
    start: libc::timeval,
    _vmspace: *mut libc::c_void,
    _sigacts: *mut libc::c_void,
    _flag: libc::c_int,
    _stat: libc::c_char,
    pid: libc::pid_t,
}

// 【補足】sysctl で起動時刻を読むフォールバック。1 回目の呼び出しで必要なバッファサイズを聞き、
// 2 回目で実データを受け取る（C API によくある 2 段階呼び出し）。サイズの範囲チェック、
// 読み出した pid の一致、時刻値の妥当性を確認してから返す。
fn sysctl_process_start_stamp(pid: i32) -> Option<ProcessStartStamp> {
    if pid <= 0 {
        return None;
    }
    let mut mib = [libc::CTL_KERN, libc::KERN_PROC, libc::KERN_PROC_PID, pid];
    let mut size = 0;
    // PROC_PIDTBSDINFO can return EPERM across UIDs even when accessibility
    // input is allowed. KERN_PROC_PID exposes the same birth identity without
    // changing privileges. A successful query can still return zero bytes if
    // the process exits between these calls.
    // アクセシビリティ入力が許可されていても、異なる UID を対象と
    // した PROC_PIDTBSDINFO は EPERM を返す場合がある。KERN_PROC_PID なら、
    // 権限を変更せず同じプロセスの起動情報を取得できる。2回の呼び出しの間に
    // プロセスが終了すると、問い合わせが成功しても0バイトが返ることがある。
    unsafe {
        if libc::sysctl(
            mib.as_mut_ptr(),
            4,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        ) != 0
            || !(std::mem::size_of::<ProcessInfoPrefix>()..=1024 * 1024).contains(&size)
        {
            return None;
        }
        let mut buffer = vec![0u8; size];
        if libc::sysctl(
            mib.as_mut_ptr(),
            4,
            buffer.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        ) != 0
            || size < std::mem::size_of::<ProcessInfoPrefix>()
            || size > buffer.len()
        {
            return None;
        }
        let info = buffer.as_ptr().cast::<ProcessInfoPrefix>().read_unaligned();
        if info.pid != pid
            || info.start.tv_sec <= 0
            || !(0..1_000_000).contains(&info.start.tv_usec)
        {
            return None;
        }
        Some((info.start.tv_sec as u64, info.start.tv_usec as u64))
    }
}

// 【補足】PID → ProcessEnablement のプロセス全体キャッシュ（OnceLock による遅延初期化 static）。
fn enabled_processes() -> &'static Mutex<HashMap<i32, ProcessEnablement>> {
    static ENABLED: OnceLock<Mutex<HashMap<i32, ProcessEnablement>>> = OnceLock::new();
    ENABLED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_lifetime_is_current(
    cached: &ProcessEnablement,
    observed: Option<ProcessStartStamp>,
) -> bool {
    observed == Some(cached.stamp)
}

// 【補足】Web コンテンツの出現を待つべきか。キャッシュがない（初回）なら待つ。
// キャッシュがあれば「未準備」かつ「試行回数が上限未満」かつ「前回試行から冷却期間が過ぎた」場合だけ待つ。
// `is_none_or` は「None なら true、Some なら中身を判定」するヘルパー。
fn should_wait(cached: Option<ProcessEnablement>, now: Instant) -> bool {
    cached.is_none_or(|cached| {
        !cached.ready
            && cached.attempts < MAX_WAIT_ATTEMPTS
            && cached
                .attempted_at
                .is_none_or(|at| now.saturating_duration_since(at) >= RETRY_BACKOFF)
    })
}

// 【補足】既存キャッシュと新しい観測結果を合成する。
// - 世代（stamp）が違う古いキャッシュは無視する（再起動したアプリの状態を引き継がない）
// - ready は一度 true になったら false に戻さない（遅れて届いたタイムアウトで格下げしない）
// - attempts は「実際に待機した（attempted_at が Some）」ときだけ 1 増やす
fn merge_state(
    cached: Option<ProcessEnablement>,
    stamp: ProcessStartStamp,
    ready: bool,
    attempted_at: Option<Instant>,
) -> ProcessEnablement {
    let cached = cached.filter(|cached| cached.stamp == stamp);
    ProcessEnablement {
        stamp,
        ready: ready || cached.is_some_and(|cached| cached.ready),
        attempts: cached.map_or(0, |cached| cached.attempts) + u32::from(attempted_at.is_some()),
        attempted_at: attempted_at.or(cached.and_then(|cached| cached.attempted_at)),
    }
}

// 【補足】観測結果をキャッシュに記録する。stamp がなければ記録しない（プロセスを特定できないため）。
fn remember(
    pid: i32,
    stamp: Option<ProcessStartStamp>,
    ready: bool,
    attempted_at: Option<Instant>,
) {
    let Some(stamp) = stamp else { return };
    if let Ok(mut cache) = enabled_processes().lock() {
        // Serialize the identity check with publication: an old completion
        // must not overwrite a newer lifetime that was already cached.
        // プロセスの同一性確認と結果の公開を直列化する。古い処理の完了が、
        // すでにキャッシュされた新しい世代を上書きしないようにする。
        if process_start_stamp(pid) != Some(stamp) {
            return;
        }
        let state = merge_state(cache.get(&pid).copied(), stamp, ready, attempted_at);
        cache.insert(pid, state);
    }
}

// Every borrowed root and retained child gets its own remaining AX timeout.
// 借用したルートと参照を保持した子要素それぞれに、
// 残り時間に応じた AX タイムアウトを設定する。
unsafe fn probe_web_area(
    element: AXUIElementRef,
    depth: usize,
    visits: &mut usize,
    deadline: Instant,
) -> bool {
    if depth == 0 || *visits == 0 || Instant::now() >= deadline {
        return false;
    }
    *visits -= 1;
    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .as_secs_f32();
    let _ = AXUIElementSetMessagingTimeout(element, remaining.min(0.1).max(0.001));
    if copy_string_attr_with_status(element, "AXRole")
        .value
        .as_deref()
        == Some("AXWebArea")
    {
        return true;
    }
    if Instant::now() >= deadline {
        return false;
    }
    let remaining = deadline
        .saturating_duration_since(Instant::now())
        .as_secs_f32();
    let _ = AXUIElementSetMessagingTimeout(element, remaining.min(0.1).max(0.001));
    let children = copy_children_with_status(element);
    let mut found = false;
    for child in children.elements {
        if !found {
            found = probe_web_area(child, depth - 1, visits, deadline);
        }
        CFRelease(child as CFTypeRef);
    }
    found
}

// 【補足】期限まで POLL_INTERVAL ごとに AX ツリーを探索し、AXWebArea が見つかれば true。
// 1 回の探索は深さ 10・最大 400 要素までに制限し、重いツリーでも時間を使い切らないようにする。
unsafe fn await_web_content(app_element: AXUIElementRef, deadline: Instant) -> bool {
    while Instant::now() < deadline {
        let mut visits = 400;
        if probe_web_area(app_element, 10, &mut visits, deadline) {
            return true;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        std::thread::sleep(remaining.min(POLL_INTERVAL));
    }
    false
}

/// `app_element` must remain a valid application AX element for `pid`.
/// A missing deadline permits opt-in, but never a materialization wait.
///
/// 呼び出し中、`app_element` は `pid` に対応する有効なアプリケーション AX 要素でなければ
/// ならない。期限を省略した場合も有効化はできるが、コンテンツが現れるまで待つことはない。
pub(crate) unsafe fn ensure_chromium_ax_enabled(
    pid: i32,
    app_element: AXUIElementRef,
    readiness_deadline: Option<Instant>,
) -> ChromiumReadiness {
    // 【補足】処理の流れ:
    // 1. 同じ世代のキャッシュが Ready ならすぐ Ready を返す
    // 2. 初回なら有効化の書き込みを行う。拒否 → NotApplicable、旧方式（EnhancedUserInterface）
    //    で受理 → すぐ Ready、新方式（ManualAccessibility）で受理 → 未準備として記録して続行
    // 3. 期限があり should_wait が真なら Web 領域の出現を待ち、見つかれば Ready として記録
    //    見つからなければ試行時刻を記録（冷却期間に入る）
    // 4. それ以外は Pending を返し、実際のツリー走査の結果で complete_chromium_observation が最終判定する
    let stamp = process_start_stamp(pid);
    let cached = enabled_processes()
        .lock()
        .ok()
        .and_then(|cache| cache.get(&pid).copied())
        .filter(|cached| cached_lifetime_is_current(cached, stamp));
    if cached.is_some_and(|cached| cached.ready) {
        return ChromiumReadiness::Ready;
    }
    if cached.is_none() {
        if let Some(deadline) = readiness_deadline {
            let remaining = deadline
                .saturating_duration_since(Instant::now())
                .as_secs_f32();
            let _ = AXUIElementSetMessagingTimeout(app_element, remaining.min(0.1).max(0.001));
        }
        match enable_chromium_accessibility(app_element) {
            AccessibilityOptIn::NotAccepted => return ChromiumReadiness::NotApplicable,
            AccessibilityOptIn::EnhancedUserInterface => {
                remember(pid, stamp, true, None);
                return ChromiumReadiness::Ready;
            }
            AccessibilityOptIn::ManualAccessibility => remember(pid, stamp, false, None),
        }
    }
    let now = Instant::now();
    if let Some(deadline) = readiness_deadline.filter(|deadline| *deadline > now) {
        if should_wait(cached, now) {
            if await_web_content(app_element, deadline) {
                remember(pid, stamp, true, None);
                return ChromiumReadiness::Ready;
            }
            remember(pid, stamp, false, Some(now));
        }
    }
    ChromiumReadiness::Pending(stamp)
}

// A real walk can discover naturally materialized content during cooldown.
// That positive evidence also prevents a late timeout from downgrading Ready.
// クールダウン中でも、実際に走査すると自然に表示可能になったコンテンツを検出することが
// ある。その観測結果があれば、遅れてタイムアウトが返っても Ready 状態を取り消さない。
// 【補足】tree.rs が実際のツリー走査を終えた後に呼ぶ。戻り値は「この観測を完全とみなしてよいか」。
// Pending でも走査中に AXWebArea を見たなら Ready として記録し true を返す。
pub(crate) fn complete_chromium_observation(
    pid: i32,
    readiness: ChromiumReadiness,
    web_area_seen: bool,
) -> bool {
    match readiness {
        ChromiumReadiness::Pending(stamp) if web_area_seen => {
            remember(pid, stamp, true, None);
            true
        }
        ChromiumReadiness::Pending(_) => false,
        ChromiumReadiness::Ready | ChromiumReadiness::NotApplicable => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】自プロセスの起動時刻は読めること、PID 0・負数・存在しない PID では None になることを確認する。
    #[test]
    fn start_stamp_reads_the_current_process_and_rejects_dead_pids() {
        let own = process_start_stamp(std::process::id() as i32);
        assert!(own.is_some(), "own process start time must be readable");
        // Pid 0 is the kernel idle task, not an application input target.
        // PID 0 はカーネルのアイドルタスクであり、入力先のアプリケーションにはならない。
        assert_eq!(process_start_stamp(0), None);
        assert_eq!(process_start_stamp(-1), None);
        assert_eq!(sysctl_process_start_stamp(0), None);
        assert_eq!(sysctl_process_start_stamp(-1), None);
        assert_eq!(sysctl_process_start_stamp(i32::MAX), None);
    }

    // 【補足】sysctl 経路と libproc 経路が同じ起動時刻を返すこと、終了済みの子プロセスでは None になることを確認する。
    #[test]
    fn sysctl_birth_identity_matches_libproc_and_rejects_an_exited_child() {
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id() as i32;
        let stamp = process_start_stamp(pid).expect("child process birth time");
        let observed = sysctl_process_start_stamp(pid);
        child.kill().unwrap();
        child.wait().unwrap();
        assert_eq!(observed, Some(stamp));
        assert_eq!(sysctl_process_start_stamp(pid), None);
    }

    // 【補足】異なるプロセスがキャッシュ上で同一視されないことを確認する。
    #[test]
    fn distinct_lifetimes_do_not_alias() {
        // Two different processes must not produce identical (pid, stamp)
        // cache keys. Use launchd (pid 1) vs our own process.
        // 異なる2つのプロセスが同じ (pid, stamp) のキャッシュキーを生成し
        // てはならない。launchd（PID 1）と現在のプロセスを比較する。
        let own_pid = std::process::id() as i32;
        let own = process_start_stamp(own_pid);
        let launchd = process_start_stamp(1);
        if let (Some(own), Some(launchd)) = (own, launchd) {
            assert_ne!(
                (own_pid, own),
                (1, launchd),
                "cache keys must differ across processes"
            );
        }
    }

    // 【補足】受理直後は待機対象、タイムアウト後は冷却期間で待たない、その後 Ready に昇格でき、
    // 遅れて届いたタイムアウトでも Ready が取り消されないことを順に確認する。
    #[test]
    fn accepted_is_pending_and_cooldown_does_not_prevent_positive_promotion() {
        let now = Instant::now();
        let pending = merge_state(None, (100, 10), false, None);
        assert!(should_wait(Some(pending), now));
        let timed_out = merge_state(Some(pending), pending.stamp, false, Some(now));
        assert!(!should_wait(
            Some(timed_out),
            now + Duration::from_millis(100)
        ));
        let ready = merge_state(Some(timed_out), timed_out.stamp, true, None);
        assert!(ready.ready);
        assert!(!should_wait(Some(ready), now + RETRY_BACKOFF));
        let late = merge_state(Some(ready), ready.stamp, false, Some(now));
        assert!(
            late.ready,
            "a late timeout must not downgrade positive evidence"
        );
    }

    // 【補足】待たないモードでは試行回数を消費しないこと、別世代の stamp ではキャッシュが使われず
    // 再起動後のプロセスが旧状態（ready / attempts）を引き継がないことを確認する。
    #[test]
    fn no_wait_does_not_consume_attempts_and_new_lifetime_does_not_alias() {
        let now = Instant::now();
        let pending = merge_state(None, (100, 10), false, None);
        let again = merge_state(Some(pending), pending.stamp, false, None);
        assert_eq!(again.attempts, 0);
        assert!(should_wait(Some(again), now));
        assert!(!cached_lifetime_is_current(&again, None));
        assert!(!cached_lifetime_is_current(&again, Some((101, 20))));
        let old_ready = merge_state(Some(again), again.stamp, true, None);
        let relaunched = merge_state(Some(old_ready), (101, 20), false, None);
        assert!(!relaunched.ready);
        assert_eq!(relaunched.attempts, 0);
    }

    // 【補足】stamp が取れなくても、走査で Web 領域を見たなら観測は完全とみなされることを確認する。
    #[test]
    fn a_later_walk_with_web_area_is_complete_even_without_a_cacheable_stamp() {
        assert!(!complete_chromium_observation(
            0,
            ChromiumReadiness::Pending(None),
            false
        ));
        assert!(complete_chromium_observation(
            0,
            ChromiumReadiness::Pending(None),
            true
        ));
    }

    // 【補足】古い世代の結果が、現在の世代のキャッシュ（Ready）を上書きしないことを確認する。
    // 最後にキャッシュから自プロセスのエントリを消し、他のテストに影響を残さない。
    #[test]
    fn stale_completion_does_not_replace_the_live_lifetime_or_its_ready_state() {
        let pid = std::process::id() as i32;
        let stamp = process_start_stamp(pid).expect("own process start time");
        remember(pid, Some(stamp), true, None);
        let stale_stamp = (stamp.0.saturating_sub(1), stamp.1);
        assert_ne!(stale_stamp, stamp);
        remember(pid, Some(stale_stamp), false, Some(Instant::now()));
        let cached = enabled_processes().lock().unwrap()[&pid];
        assert_eq!(cached.stamp, stamp);
        assert!(cached.ready);
        enabled_processes().lock().unwrap().remove(&pid);
    }
}
