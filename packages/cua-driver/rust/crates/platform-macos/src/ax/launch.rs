use std::time::{Duration, Instant};
// 【補足】このファイルの役割: 起動直後でまだ AX ツリーが揃っていないアプリに対して、
// 「どれくらいの期限まで、どの間隔で読み直すか」を決める小さなヘルパー群。
// 呼び出し元: ax/tree.rs のツリー取得処理と apps/mod.rs のウィンドウ探索
// （どちらも lookup_deadline → is_still_launching → retry_pause の順に使う）。
// 起動中のアプリはウィンドウや要素を一時的に返さないことがあり、
// 1 回の読み取りで「ウィンドウなし」と判断すると誤検出になるため、この再試行が必要になる。

// 【補足】起動中アプリを待つ時間の上限（1 秒）。全体の準備待ち予算 AX_READINESS_BUDGET より短く、
// 起動待ちだけで全体の時間を使い切らないようにしている。
const LAUNCH_LOOKUP_BUDGET: Duration = Duration::from_secs(1);

// 【補足】readiness_deadline（= 観測開始時刻 + AX_READINESS_BUDGET）から観測開始時刻を逆算し、
// そこに LAUNCH_LOOKUP_BUDGET を足した時刻を「起動待ちの期限」として返す。
// `?` は Option が None なら即 None を返す演算子（Java の Optional.flatMap の連鎖に近い）。
// None（待たないモード）を渡すと None が返り、呼び出し側は再試行しない。
pub(crate) fn lookup_deadline(readiness_deadline: Option<Instant>) -> Option<Instant> {
    // Both App selection and raw AX observations construct readiness from the
    // same observation start. Preserve that anchor across native consumers.
    // アプリの選択処理と直接の AX 観測は、同じ観測開始時刻を基準に
    // 準備状態を組み立てる。ネイティブの利用側でも、この基準時刻を引き継ぐ。
    readiness_deadline?
        .checked_sub(cua_driver_core::tool::AX_READINESS_BUDGET)?
        .checked_add(LAUNCH_LOOKUP_BUDGET)
}

// 【補足】AppKit の NSRunningApplication に問い合わせ、指定 PID のアプリが「起動処理が
// まだ完了していない」状態かを返す。プロセスが見つからない場合は false（起動中ではない）。
// Objective-C の API 呼び出しは Rust 側から安全性を保証できないため `unsafe` ブロックで囲む。
pub(crate) fn is_still_launching(pid: i32) -> bool {
    unsafe {
        objc2_app_kit::NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .is_some_and(|app| !app.isFinishedLaunching())
    }
}

// 【補足】次の再試行までに待つ時間を返す。None なら「もう再試行しない」の意味。
// 1. 期限がない・期限切れ・アプリが起動完了している → None
// 2. 残り時間から今回の試行にかかった時間を引いた余裕（slack）を求める
//    （次の試行も同じくらい時間がかかると見込み、期限を超えないようにする）
// 3. 余裕があれば最大 50ms を待ち時間として返す（細かく待って起動完了をすばやく検知する）
pub(crate) fn retry_pause(
    pid: i32,
    deadline: Option<Instant>,
    attempt_started: Instant,
) -> Option<Duration> {
    let deadline = deadline?;
    if Instant::now() >= deadline || !is_still_launching(pid) {
        return None;
    }
    let now = Instant::now();
    let attempt_duration = now.saturating_duration_since(attempt_started);
    let remaining = deadline.checked_duration_since(now)?;
    let slack = remaining.checked_sub(attempt_duration)?;
    (!slack.is_zero()).then_some(slack.min(Duration::from_millis(50)))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】lookup_deadline が readiness 期限から観測開始時刻を正しく逆算し +1 秒にすること、
    // None（待たないモード）や期限切れでは retry_pause が再試行しないことを確認する。
    #[test]
    fn lookup_keeps_the_original_observation_anchor_and_no_wait_mode() {
        let start = Instant::now();
        let readiness = start + cua_driver_core::tool::AX_READINESS_BUDGET;
        assert_eq!(
            lookup_deadline(Some(readiness)),
            Some(start + Duration::from_secs(1))
        );
        assert_eq!(lookup_deadline(None), None);
        assert_eq!(retry_pause(0, None, start), None);
        assert_eq!(retry_pause(0, Some(start), start), None);
    }
}
