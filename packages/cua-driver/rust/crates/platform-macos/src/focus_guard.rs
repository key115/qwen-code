//! FocusGuard — Rust port of Swift's `FocusGuard.withFocusSuppressed`
//! (`packages/cua-driver/Sources/CuaDriverCore/Focus/FocusGuard.swift`).
//!
//! ## What this does
//!
//! Wraps an individual AX-action call (the inside of a click / type /
//! set_value / drag dispatch) with a **targeted** focus-steal suppression
//! lease. Catches the case where dispatching an AX attribute write
//! triggers a reflexive self-activation in the target app — Safari /
//! WebKit will sometimes pull itself to the front when an
//! `AXSelectedText` write hits a focused input, even when the AX call
//! itself doesn't go through `NSApp.activate(…)`.
//!
//! ## Layering relative to Swift
//!
//! Swift's `FocusGuard.withFocusSuppressed` does three things:
//!
//! 1. **Enablement** — set `AXManualAccessibility` /
//!    `AXEnhancedUserInterface` on the app root so Chromium/Electron
//!    targets respond to attribute-level dispatch.
//! 2. **Synthetic focus** — write `AXFocused` / `AXMain` on the
//!    enclosing window + element before the action, restore after.
//!    Makes AppKit behave as if the action came from a focused
//!    process, preventing reflex activations.
//! 3. **Reactive** — arm `SystemFocusStealPreventer` with a targeted
//!    entry. If the target self-activates anyway, re-activates the
//!    prior frontmost.
//!
//! This Rust port only ships **layer 3** (the reactive suppressor).
//! Layers 1+2 require AX assertion + AX attribute write/restore machinery
//! that isn't yet ported — and empirically the layer-3 reactive guard
//! catches the majority of side-effects when combined with
//! `WindowChangeDetector`'s wildcard lease at the snapshot→detect
//! boundary. This gap is a known, intentional limitation.
//!
//! ## Why this is a separate module
//!
//! `focus_steal::with_suppression` already exists as a thin closure
//! API around the dispatcher. `focus_guard::with_focus_suppressed`
//! wraps it with:
//!
//! 1. A "is target already frontmost?" check so we don't arm a useless
//!    self→self suppressor (matches Swift's `isTargetFrontmost` guard).
//! 2. A key-focus guard sharing the target's synthetic-focus observer.
//! 3. A static `origin` label for tracing — call sites pass a short
//!    string like `"click.AXPress"` so leaked leases / late-firing
//!    observers can be traced back to the caller.
//!
//! FocusGuard は Swift の `FocusGuard.withFocusSuppressed`
//! （`packages/cua-driver/Sources/CuaDriverCore/Focus/FocusGuard.swift`）の Rust 移植。
//!
//! このモジュールの役割。
//!
//! クリック、入力、set_value、ドラッグの送信中に行う AX アクションの個々の
//! 呼び出しを、対象を限定したフォーカス移動抑制用のリースで囲む。AX 属性を
//! 書き込むと、対象アプリが反射的に自分をアクティブにする場合を捉える。
//! たとえば Safari や WebKit は、フォーカス中の入力欄に `AXSelectedText` を書き込むと、
//! AX 呼び出し自体は `NSApp.activate(…)` を経由しなくても前面に出ることがある。
//!
//! Swift 版との層の対応。
//!
//! Swift の `FocusGuard.withFocusSuppressed` は次の三つを行う。
//!
//! 1. 利用の有効化。アプリのルートに `AXManualAccessibility` と `AXEnhancedUserInterface` を
//! 設定し、Chromium や Electron の対象が属性レベルの操作に応答するようにする。
//! 2. 合成フォーカス。操作前に、要素を含むウィンドウと要素に `AXFocused`
//! と `AXMain` を書き、操作後に復元する。フォーカス中のプロセスから
//! 操作が来たように AppKit を動作させ、反射的なアクティブ化を防ぐ。
//! 3. 事後対応。`SystemFocusStealPreventer` に対象を限定したエントリを設定する。それでも
//! 対象が自分をアクティブにした場合は、直前に最前面だったアプリを再びアクティブにする。
//!
//! この Rust 移植で提供するのは第3層（事後対応の抑制）だけである。第1層と
//! 第2層には AX アサーションと AX 属性の書き込み・復元が必要で、それらは
//! まだ移植していない。実測では、スナップショット取得から変化の検出までを
//! 囲む `WindowChangeDetector` の対象を限定しないリースと組み合わせると、第3層の
//! 事後対応ガードが副作用の大半を捉える。この差は既知の、意図的な制約である。
//!
//! 独立したモジュールにする理由。
//!
//! ディスパッチャーを囲む簡単なクロージャー API として、すでに `focus_steal::with_suppression` が
//! ある。`focus_guard::with_focus_suppressed` はこれを包み、次の機能を加える。
//!
//! 1. 対象がすでに最前面かを確かめ、同じアプリのアクティブ化を同じアプリで
//! 打ち消す無意味な抑制を有効にしない。Swift の `isTargetFrontmost` の判定と同じである。
//! 2. 対象の合成フォーカスの監視機構を共有する、キーフォーカスのガード。
//! 3. トレース用の固定の `origin` ラベル。呼び出し
//! 側で `"click.AXPress"` のような短い文字列を渡し、解放されない
//! リースや遅れて反応した監視処理の呼び出し元を特定できるようにする。

use crate::apps;
use crate::focus_steal;

/// Wrap an async closure `f` with a targeted focus-steal suppressor.
///
/// - `target_pid` — the pid the action is dispatched to. `Some(pid)` is
///   the standard case; `None` skips the targeted entry entirely
///   (caller relies on the surrounding `WindowChangeDetector` wildcard
///   lease).
/// - `prior_frontmost` — the pid to restore focus to if the target
///   activates. Typically captured from `apps::frontmost_pid()` before
///   the snapshot.
/// - `origin` — short static label for tracing, e.g. `"click.AXPress"`.
/// - `f` — the action to run with suppression armed.
///
/// Returns as soon as `f` completes; key-focus protection keeps its bounded
/// observer tail without delaying the action result.
///
/// If `target_pid` is already the frontmost app (no point fighting
/// ourselves) or `prior_frontmost` is `None` (no app to restore to),
/// the function still runs `f` — just without the lease. This keeps
/// the call sites simple (no per-tool `if frontmost == target` ladders).
///
/// 非同期クロージャー `f` を、対象を限定したフォーカス移動抑制用のガードで囲む。
///
/// `target_pid` は操作の送信先 PID。通常は `Some(pid)` とし、
/// `None` の場合には対象別のエントリを作らず、呼び出し元は
/// 外側の `WindowChangeDetector` の対象を限定しないリースを利用する。
/// `prior_frontmost` は対象がアクティブになった場合にフォーカスを戻す先の PID。
/// 通常はスナップショットの前に `apps::frontmost_pid()` で取得する。
/// `origin` はトレース用の短い固定ラベル。例は `"click.AXPress"`。
/// `f` は、抑制を有効にした状態で実行する操作。
///
/// `f` が完了すればすぐ戻る。キーフォーカスの保護は時間を
/// 制限した監視を続けるが、操作結果の返却を遅らせない。
///
/// `target_pid` がすでに最前面なら同じアプリ同士で対抗する理由はなく、
/// `prior_frontmost` が `None` なら復元先もない。どちらの場合もリースを取らずに `f` を
/// 実行する。このため、それぞれのツールで `if frontmost == target` の分岐を重ねる必要はない。
pub async fn with_focus_suppressed<F, Fut, R>(
    target_pid: Option<i32>,
    prior_frontmost: Option<i32>,
    origin: &'static str,
    f: F,
) -> R
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = R>,
{
    // Decide whether to arm a targeted lease. Three conditions must hold:
    //   1. We have a known target pid (Some).
    //   2. We have a prior frontmost to restore to (Some).
    //   3. The target isn't already frontmost — Swift's
    //      `isTargetFrontmost` short-circuit, mirrored here. Without
    //      it we'd arm an entry that re-activates the prior frontmost
    //      against a no-op activation, fighting our own previous
    //      restore.
    // 次の三条件がすべて成り立つ場合に、対象を限定したリースを有効にする。
    // 1. 対象の PID が分かっている（Some）。
    // 2. 復元すべき直前の最前面のアプリが分かっている（Some）。
    // 3. 対象はまだ最前面にない。Swift の `isTargetFrontmost` による早期終了に
    // 合わせる。この条件がなければ、何も変化しないアクティブ化に対して元の最前面を
    // 再びアクティブにするエントリを作り、自分が直前に行った復元と競合してしまう。
    let should_arm = match (target_pid, prior_frontmost) {
        (Some(tp), Some(pf)) => tp != pf,
        _ => false,
    };

    let _lease = if should_arm {
        // unwrap()s are safe — `should_arm` is true only when both are Some.
        // `should_arm` が真になるのは両方とも Some のときだけなので、unwrap() を呼べる。
        Some(focus_steal::begin_suppression(
            target_pid,
            prior_frontmost.unwrap(),
            origin,
        ))
    } else {
        None
    };

    let _key_focus = target_pid
        .filter(|_| should_arm)
        .and_then(crate::key_focus_guard::protect);
    let result = f().await;

    // _lease drops here (RAII end_suppression).
    // ここで _lease が破棄され、RAII により end_suppression が実行される。
    result
}

/// Convenience wrapper that captures the current frontmost via
/// `apps::frontmost_pid()` at call time. Use when the caller doesn't
/// already have a `prior_frontmost` from a surrounding snapshot —
/// e.g. tools that only opt into the layer-3 guard without the
/// snapshot/detect cycle.
///
/// Most action tools should prefer `with_focus_suppressed` with an
/// explicit `prior_frontmost` captured *before* the snapshot, so the
/// wildcard lease + targeted lease both restore to the same pid.
///
/// 呼び出し時の最前面のアプリを `apps::frontmost_pid()` で取得する簡易ラッパー。
/// スナップショットと変化検出の手順を使わず第3層のガードだけを使うツールなど、
/// 外側のスナップショットから `prior_frontmost` をすでに得ていない場合に使用する。
///
/// 大半の操作ツールでは、スナップショットの前に取得した `prior_frontmost` を
/// 明示的に `with_focus_suppressed` に渡す方法が望ましい。対象を
/// 限定しないリースと対象別のリースが同じ PID を復元先にできる。
pub async fn with_focus_suppressed_now<F, Fut, R>(
    target_pid: Option<i32>,
    origin: &'static str,
    f: F,
) -> R
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = R>,
{
    let prior = apps::frontmost_pid();
    with_focus_suppressed(target_pid, prior, origin, f).await
}

// ── Tests ────────────────────────────────────────────────────────────────────
// テスト。

#[cfg(test)]
mod tests {
    use super::*;

    /// `with_focus_suppressed` runs the closure and returns its value.
    /// Skip-arming path (no prior frontmost) still executes f.
    ///
    /// `with_focus_suppressed` はクロージャーを実行して戻り値を返す。
    /// 直前の最前面がないためリースを設定しない経路でも、f が実行される。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn runs_closure_without_prior_frontmost() {
        let n = with_focus_suppressed(
            Some(42),
            None, // no prior → no lease armed
            // 直前の最前面がないので、リースを設定しない。
            "test.no_prior",
            || async { 7 },
        )
        .await;
        assert_eq!(n, 7);
    }

    /// Skip-arming path: target == prior_frontmost (self → self).
    ///
    /// 対象と直前の最前面が同じときは、同じアプリから
    /// 同じアプリへの移動なので、リースの設定を省く。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn runs_closure_when_target_is_prior_frontmost() {
        let n = with_focus_suppressed(
            Some(42),
            Some(42), // self → self → skip
            // 同じアプリから同じアプリへの移動なので省略する。
            "test.self_to_self",
            || async { 11 },
        )
        .await;
        assert_eq!(n, 11);
    }

    /// Arming path: target != prior_frontmost. The lease is armed,
    /// closure runs, lease drops on the way out (we can't directly
    /// observe the dispatcher state through the public API here —
    /// the focus_steal module's own tests cover the lease lifecycle —
    /// but we exercise the codepath to make sure it compiles and the
    /// guard lifetime does not deadlock.
    ///
    /// 対象と直前の最前面が異なる場合の経路。リースを設定してクロージャーを実行し、終了時に
    /// リースを解放する。ここでは公開 API からディスパッチャーの状態を直接観察できず、
    /// リースのライフサイクル自体は focus_steal のテストで確認している。このテストでは
    /// 経路を実行し、コンパイル可能で、ガードの存続中にデッドロックしないことを確かめる。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn arms_lease_when_target_differs_from_prior() {
        let n = with_focus_suppressed(Some(123), Some(456), "test.armed", || async { 99 }).await;
        assert_eq!(n, 99);
    }

    /// `with_focus_suppressed_now` resolves prior_frontmost via the
    /// live NSWorkspace query — exercise the codepath end-to-end.
    /// In a unit-test context (no NSApp main thread) the query may
    /// return None; the closure must still run.
    ///
    /// `with_focus_suppressed_now` は実際の NSWorkspace への問い合わせで
    /// prior_frontmost を解決する。この経路を最初から最後まで実行する。
    /// NSApp のメインスレッドがない単体テスト環境では問い合わせ結果が None の
    /// 場合もあるが、それでもクロージャーは実行されなければならない。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn now_variant_runs_even_when_frontmost_is_none() {
        let n = with_focus_suppressed_now(Some(7), "test.now", || async { 5 }).await;
        assert_eq!(n, 5);
    }
}
