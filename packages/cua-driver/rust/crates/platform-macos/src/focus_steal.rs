//! Layer-3 focus-steal preventer — Rust port of Swift's
//! `SystemFocusStealPreventer.swift` plus the PR #1521 4-layer hardening
//! (closure scope, RAII lease, 5s monotonic deadline, 1s janitor).
//!
//! ## What this protects against
//!
//! `NSWorkspace.OpenConfiguration.activates = false` tells LaunchServices
//! "don't activate the target on launch". LaunchServices honors that.
//! What it does NOT do is stop the launched app from calling
//! `NSApp.activate(ignoringOtherApps:)` in its own
//! `applicationDidFinishLaunching`. Chrome, Electron, Safari, Calculator
//! all do exactly that — so a "background" launch flashes the target on
//! top of the user's work for a few frames.
//!
//! The preventer subscribes to
//! `NSWorkspace.didActivateApplicationNotification` and, when an activation
//! matches a registered suppression entry, immediately re-activates the
//! prior frontmost app on a background thread. AppKit's
//! `-[NSRunningApplication activateWithOptions:]` is documented thread-safe
//! — no main-thread hop required.
//!
//! ## Layered design (matches PR #1521)
//!
//! 1. **Closure API** — `with_suppression(target, restore_to, origin, f)`
//!    begins an entry, awaits `f`, ends the entry. Use this when the
//!    suppression scope is a single async block.
//! 2. **RAII API** — `begin_suppression(target, restore_to, origin)`
//!    returns a `SuppressionLease`. `Drop` ends the entry synchronously
//!    (no awaiting). Use this when the caller needs to hold the lease
//!    across multiple branches or when async cancellation may interrupt
//!    the closure path.
//! 3. **5s monotonic deadline** — every entry stamps an
//!    `Instant::now() + 5s`. The observer prunes expired entries before
//!    matching, so a leaked lease can't cause a stale entry to keep
//!    re-activating the prior frontmost app forever.
//! 4. **1s janitor** — a tokio interval task wakes up every second
//!    while the dispatcher is non-empty, prunes expired entries, and
//!    stops when the map drains. Re-starts when the next entry is
//!    added. Coordinated via `tokio::sync::watch`.
//!
//! ## Singleton
//!
//! `FocusStealPreventer::shared()` returns a process-wide
//! `Arc<FocusStealPreventer>`. The observer registration happens inside
//! `OnceLock::get_or_init`, so it's safe to call from any thread without
//! racing on observer install.
//!
//! ## Why a fresh background `NSOperationQueue` (not `mainQueue`)
//!
//! NSWorkspace's block-based observer fires on the queue you give it. If
//! the queue is `nil` (Swift default) or `mainQueue`, the block runs on
//! the main thread — which means it requires a live main run loop.
//! `qwen-cua-driver call` (one-shot subcommand) and `--no-overlay` mode don't
//! have one, so the activation observer would never fire. A fresh
//! background `NSOperationQueue` sidesteps that — the block runs on the
//! queue's own thread regardless of run-loop state.
//!
//! 意図しないフォーカス移動を防ぐ第 3 層。
//! Swift の `SystemFocusStealPreventer.swift` を Rust に移植し、PR #1521 の 4 段階の対策（クロージャーによる
//! スコープ、RAII リース、単調時計で測る 5 秒の期限、1 秒ごとの期限切れ項目の回収）を取り込んだ。
//!
//! ## 防ぐ対象
//!
//! `NSWorkspace.OpenConfiguration.activates = false` は、起動時に
//! 対象アプリをアクティブにしないよう LaunchServices に指示する。
//! LaunchServices はこの指示に従うが、起動したアプリ自身が `applicationDidFinishLaunching`
//! で `NSApp.activate(ignoringOtherApps:)` を呼ぶことまでは防げない。
//! Chrome、Electron、Safari、計算機はいずれもこれを行うため、バックグラウンドで
//! 起動したはずのアプリが数フレームだけユーザーの作業中のウィンドウにかぶさる。
//!
//! ## 段階的な設計（PR #1521 に対応）
//!
//! 1. **クロージャー API**。
//! `with_suppression(target, restore_to, origin, f)` が
//! 項目を登録し、`f` の完了を待ってから登録を解除する。
//! 保護範囲が一つの非同期ブロックに収まる場合に使う。
//! 2. **RAII API**。
//! `begin_suppression(target, restore_to, origin)` が `SuppressionLease` を返す。
//! `Drop` は待機せず同期的に登録を解除する。
//! 呼び出し元で複数の分岐にわたってリースを保持するときや、
//! 非同期処理のキャンセルでクロージャーが中断され得るときに使う。
//! 3. **単調時計で測る 5 秒の期限**。
//! 各項目に `Instant::now() + 5s` の期限を設定する。
//! 監視側は照合する前に期限切れの項目を取り除くため、リースが解放されなくても、
//! 古い登録によって元の最前面アプリが何度もアクティブになり続けることはない。
//! 4. **1 秒ごとの回収**。
//! ディスパッチャーに項目がある間、tokio の定期タスクが毎秒起きて期限切れの項目を取り除く。
//! マップが空になると回収を止め、次の追加時に再開する。
//! この切り替えには `tokio::sync::watch` を使う。
//!
//! ## シングルトン
//!
//! `FocusStealPreventer::shared()` はプロセス全体で共用する `Arc<FocusStealPreventer>` を返す。
//! 監視の登録は `OnceLock::get_or_init` の中で行うので、どのスレッドから呼んでも登録が競合しない。
//!
//! ## `mainQueue` を使わず、バックグラウンド用の `NSOperationQueue` を新設する理由
//!
//! NSWorkspace のブロック形式のオブザーバーは指定されたキューで実行される。
//! `nil`（Swift の既定値）または `mainQueue` を渡すとブロックは
//! メインスレッドで動くため、メインの実行ループが動いている必要がある。
//! 単発コマンド `qwen-cua-driver call` や `--no-overlay` モードに
//! はそのループがなく、アクティブ化を検知できない。
//! バックグラウンド用に `NSOperationQueue` を作れば、実行ループの
//! 状態にかかわらずキュー自身のスレッドでブロックを実行できる。

// 【補足】このファイルの役割: エージェントがバックグラウンドで操作したアプリが勝手に最前面へ
// 出てきた（フォーカスを奪った）とき、直ちに元の最前面アプリへフォーカスを戻す仕組み。
// 利用者が作業中の画面を AI 操作が乱さないための安全装置。主な利用箇所:
// - tools/launch_app.rs（アプリ起動中・起動直後の抑止）
// - tools/paste.rs（CGEvent でペーストする間の抑止）
// - focus_guard.rs / window_change_detector.rs（操作全般をリースで囲む）
// - input/app_focus.rs（利用者自身のクリックと判定できたら allow_user_activation で許可）
// 構成: Dispatcher（登録項目の表）＋ NSWorkspace のアクティブ化通知オブザーバー
// ＋ 期限切れ項目を掃除する tokio タスク（janitor）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use objc2_app_kit::{
    NSApplicationActivationOptions, NSRunningApplication, NSWorkspace, NSWorkspaceApplicationKey,
    NSWorkspaceDidActivateApplicationNotification,
};
use objc2_foundation::NSOperationQueue;
use uuid::Uuid;

/// Per-entry deadline. After this much wall-clock time the dispatcher's
/// observer (and the janitor) treats the entry as leaked and prunes it
/// without firing. Mirrors Swift PR #1521.
///
/// 項目ごとの期限。
/// 実時間でこの長さを過ぎると、ディスパッチャーの監視処理と定期回収処理は
/// その項目が解放されずに残ったものとみなし、発動させずに取り除く。
/// Swift の PR #1521 に合わせている。
const ENTRY_DEADLINE: Duration = Duration::from_secs(5);

/// Janitor tick interval. The task wakes up this often while the
/// dispatcher is non-empty and prunes expired entries.
///
/// 期限切れ項目を回収する間隔。
/// ディスパッチャーが空でない間、タスクはこの間隔で起きて期限切れの項目を取り除く。
const JANITOR_TICK: Duration = Duration::from_secs(1);

/// Identifier for a suppression. `with_suppression` and `begin_suppression`
/// hand one of these back; `end_suppression` consumes it.
///
/// フォーカス移動の抑止を識別するハンドル。
/// `with_suppression` と `begin_suppression` が返し、`end_suppression` が消費する。
#[derive(Copy, Clone, Debug, Hash, Eq, PartialEq)]
pub struct SuppressionHandle(Uuid);

/// Dispatcher-internal entry shape.
///
/// ディスパッチャーが内部で使う登録項目の形式。
#[derive(Debug)]
struct Entry {
    /// `Some(pid)` matches only that pid's activations. `None` is a
    /// wildcard — matches any activation whose pid != `restore_to`.
    /// The wildcard variant is used while a launch is in flight and the
    /// real pid isn't known yet.
    ///
    /// `Some(pid)` はその PID のアクティブ化だけに一致する。
    /// `None` はワイルドカードで、PID が `restore_to` と異なるすべてのアクティブ化に一致する。
    /// アプリがまだ起動中で実際の PID が分からない間は、こちらを使う。
    target_pid: Option<i32>,
    /// One intentional activation that a wildcard entry must allow through.
    ///
    /// Raw background pixel clicks use the focus-without-raise recipe: the
    /// target must become AppKit-active long enough for its event queue to
    /// accept the click, while activations of every *other* app should still
    /// be suppressed as cross-app side effects.
    ///
    /// ワイルドカードの登録でも許可する、意図したアクティブ化が一つある。
    ///
    /// 生のピクセル座標でバックグラウンドクリックする場合は、「前面に出さずにフォーカスする」
    /// 手順を使う。対象アプリはクリックをイベントキューで受け付けられる間だけ AppKit 上で
    /// アクティブになる必要がある一方、*他の* アプリのアクティブ化は副作用として引き続き抑止する。
    allowed_pid: Option<i32>,
    /// Pid to restore focus to when an activation matches this entry.
    ///
    /// アクティブ化がこの項目に一致した場合に、フォーカスを戻す先の PID。
    restore_to: i32,
    /// Monotonic deadline. After this, the entry is pruned without
    /// firing.
    ///
    /// 単調時計で測る期限。
    /// これを過ぎた項目は発動させずに取り除く。
    deadline: Instant,
    /// Provenance for tracing — e.g. `"LaunchAppTool.pre"`.
    ///
    /// トレースに記録する登録元。
    /// 例は `"LaunchAppTool.pre"`。
    #[allow(dead_code)]
    origin: &'static str,
}

/// Singleton focus-steal preventer.
///
/// Constructed lazily on first `shared()` call. Owns the dispatcher state
/// (Sync via the inner Mutex); the NSWorkspace observer + queue are
/// intentionally retained-and-forgotten on install so their lifetime is
/// the whole process and we don't need to thread `!Send` Cocoa handles
/// through this struct.
///
/// 意図しないフォーカス移動を防ぐシングルトン。
///
/// 最初の `shared()` 呼び出し時に生成し、ディスパッチャーの状態を所有する。
/// 内部の Mutex により Sync が成立する。
/// NSWorkspace のオブザーバーとキューは登録時に保持し、プロセス終了まで意図的に
/// 解放しないので、`!Send` の Cocoa ハンドルをこの構造体に持たせずに済む。
pub struct FocusStealPreventer {
    dispatcher: Arc<Dispatcher>,
}

impl FocusStealPreventer {
    /// Return (or initialize on first call) the process-wide singleton.
    ///
    /// プロセス全体で共用するインスタンスを返す。
    /// 初回呼び出し時に初期化する。
    pub fn shared() -> Arc<Self> {
        static SINGLETON: OnceLock<Arc<FocusStealPreventer>> = OnceLock::new();
        SINGLETON
            .get_or_init(|| {
                let dispatcher = Arc::new(Dispatcher::new());
                install_observer(&dispatcher);
                Arc::new(FocusStealPreventer { dispatcher })
            })
            .clone()
    }

    /// Begin suppressing focus-steals targeting `target_pid` (or any pid
    /// when `None`, the wildcard). Returns a `SuppressionLease` whose
    /// `Drop` ends the entry synchronously.
    ///
    /// `restore_to` is the pid the preventer re-activates if it matches
    /// a notification. `origin` is a static label for tracing.
    ///
    /// `target_pid` にフォーカスを奪われることを防ぐ。
    /// ワイルドカードの `None` なら、任意の PID が対象となる。
    /// 返された `SuppressionLease` の `Drop` が登録を同期的に解除する。
    ///
    /// 通知が一致した場合にアクティブに戻すプロセスの PID が `restore_to`。
    /// `origin` はトレース用の静的なラベル。
    pub fn begin_suppression(
        target_pid: Option<i32>,
        restore_to: i32,
        origin: &'static str,
    ) -> SuppressionLease {
        let shared = Self::shared();
        let handle = shared.dispatcher.add(target_pid, restore_to, origin);
        SuppressionLease {
            handle,
            dispatcher: Arc::clone(&shared.dispatcher),
            released: false,
        }
    }

    /// Begin wildcard suppression while allowing one intentional activation.
    ///
    /// This is narrower than disabling suppression altogether: activation of
    /// `allowed_pid` is ignored, but any other pid still restores
    /// `restore_to`.
    ///
    /// 意図したアクティブ化を一つ許し、それ以外を対象にワイルドカードで保護を始める。
    ///
    /// 保護をすべて解除するより対象は狭い。
    /// `allowed_pid` のアクティブ化は見送り、それ以外の PID では `restore_to` にフォーカスを戻す。
    pub fn begin_suppression_allowing(
        allowed_pid: i32,
        restore_to: i32,
        origin: &'static str,
    ) -> SuppressionLease {
        let shared = Self::shared();
        let handle = shared
            .dispatcher
            .add_allowing(allowed_pid, restore_to, origin);
        SuppressionLease {
            handle,
            dispatcher: Arc::clone(&shared.dispatcher),
            released: false,
        }
    }

    /// Run `f` with a suppression entry active. Equivalent to
    /// `begin_suppression(...)` + run `f` + drop the lease — but expressed
    /// as a single async call site.
    ///
    /// 抑止の登録が有効な間に `f` を実行する。
    /// `begin_suppression(...)` の呼び出し、`f` の実行、リースの
    /// 破棄という流れを、一つの非同期呼び出しで表している。
    pub async fn with_suppression<R, F, Fut>(
        target_pid: Option<i32>,
        restore_to: i32,
        origin: &'static str,
        f: F,
    ) -> R
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = R>,
    {
        let _lease = Self::begin_suppression(target_pid, restore_to, origin);
        f().await
    }
}

/// Begin-suppression convenience that bounces through the singleton.
///
/// 共用インスタンスを経由して抑止を開始するための補助関数。
pub fn begin_suppression(
    target_pid: Option<i32>,
    restore_to: i32,
    origin: &'static str,
) -> SuppressionLease {
    FocusStealPreventer::begin_suppression(target_pid, restore_to, origin)
}

/// Begin wildcard suppression while permitting `allowed_pid` to activate.
///
/// `allowed_pid` のアクティブ化を許可しつつ、ワイルドカードによる保護を開始する。
pub fn begin_suppression_allowing(
    allowed_pid: i32,
    restore_to: i32,
    origin: &'static str,
) -> SuppressionLease {
    FocusStealPreventer::begin_suppression_allowing(allowed_pid, restore_to, origin)
}

// 【補足】利用者自身が対象アプリをクリックしたと判定されたときに呼ばれる
// （input/app_focus.rs から）。現在有効なリースに allowed_pid を設定し、
// 利用者の意図したフォーカス移動を「乗っ取り」とみなして押し戻さないようにする。
pub(crate) fn allow_user_activation(pid: i32) {
    FocusStealPreventer::shared()
        .dispatcher
        .allow_user_activation(pid);
}

/// RAII lease. `Drop` ends the entry synchronously, so the entry is
/// removed even if a future is cancelled mid-await.
///
/// RAII リース。
/// `Drop` が同期的に登録を解除するため、await の途中で Future がキャンセルされても項目は削除される。
pub struct SuppressionLease {
    handle: SuppressionHandle,
    dispatcher: Arc<Dispatcher>,
    released: bool,
}

impl SuppressionLease {
    /// Explicit release. Useful if the caller wants to drop the lease
    /// before its scope ends without taking the `Drop` path.
    ///
    /// 明示的に解放する。
    /// スコープの終わりを待たず、`Drop` の経路を通らずに登録を解除したい場合に使う。
    pub fn release(mut self) {
        self.dispatcher.remove(self.handle);
        self.released = true;
    }
}

// 【補足】Rust の Drop は Java の try-with-resources の close() に近く、値がスコープを
// 抜けた時点で必ず呼ばれる。async 処理が途中でキャンセルされ Future が破棄された場合も
// 呼ばれるので、登録項目の取り残しを防げる。release() 済みなら二重削除しない。
impl Drop for SuppressionLease {
    fn drop(&mut self) {
        if !self.released {
            self.dispatcher.remove(self.handle);
        }
    }
}

// ── Dispatcher ──────────────────────────────────────────────────────────────
// ディスパッチャー

/// Holds the suppression entries plus the janitor lifecycle.
///
/// `entries` is a `HashMap<Uuid, Entry>` so add/remove are O(1) by handle.
/// Lookups by `(target_pid, restore_to)` during a notification are O(N) —
/// N is at most a handful of in-flight launches at a time so a linear
/// scan is fine.
///
/// 抑止の登録項目と、期限切れ項目を回収するタスクのライフサイクルを管理する。
///
/// `entries` は `HashMap<Uuid, Entry>` なので、ハンドルを使った追加と削除は O(1)。
/// 通知時の `(target_pid, restore_to)` による検索は O(N) だが、
/// 同時に起動中のアプリはせいぜい数個なので、線形探索で足りる。
pub(crate) struct Dispatcher {
    entries: Mutex<HashMap<Uuid, Entry>>,
    /// `true` while the janitor task should keep running. The janitor
    /// loop watches for transitions to detect when to start/stop.
    ///
    /// 定期回収を続ける間は `true`。
    /// 回収ループが値の変化を監視し、いつ開始または停止するかを判断する。
    janitor_active: tokio::sync::watch::Sender<bool>,
    janitor_started: Mutex<bool>,
}

impl Dispatcher {
    // 【補足】watch チャネルは「最新値を 1 つだけ保持し、変化を購読者に通知する」仕組み。
    // ここでは「回収タスクが動くべきか」の bool を janitor タスクへ伝えるのに使う。
    // 受信側 _rx はすぐ捨てるが、タスク側は subscribe() で受信側を作り直す。
    fn new() -> Self {
        let (tx, _rx) = tokio::sync::watch::channel(false);
        Self {
            entries: Mutex::new(HashMap::new()),
            janitor_active: tx,
            janitor_started: Mutex::new(false),
        }
    }

    /// Add an entry, return its handle. Always attempts to start the
    /// janitor task — `kick_janitor()` is idempotent and is the only
    /// reliable path to recover if the very first add happened before
    /// a tokio runtime was ready. Gating the kick on "map was empty"
    /// (as we used to) lost the janitor permanently in that case:
    /// subsequent adds would skip the kick and the janitor never
    /// started, leaving deadline-reaping entirely up to the
    /// `snapshot_matches` reap fallback (only fires on an activation).
    ///
    /// 項目を追加し、そのハンドルを返す。
    /// 追加のたびに定期回収タスクの起動を試みる。
    /// `kick_janitor()` は冪等であり、最初の追加時に tokio ランタイムの
    /// 準備ができていなかった場合も、これで確実に起動し直せる。
    /// 以前はマップが空だったときだけ起動を試みていたので、その場合は後続の追加でもタスクを起動できず、
    /// 期限切れ項目の回収がアクティブ化時にしか動かない `snapshot_matches` に限られていた。
    fn add(
        self: &Arc<Self>,
        target_pid: Option<i32>,
        restore_to: i32,
        origin: &'static str,
    ) -> SuppressionHandle {
        self.add_entry(target_pid, None, restore_to, origin)
    }

    /// Add a wildcard entry that ignores one intentional target activation.
    ///
    /// 対象の意図したアクティブ化を一つ見送るワイルドカード項目を追加する。
    fn add_allowing(
        self: &Arc<Self>,
        allowed_pid: i32,
        restore_to: i32,
        origin: &'static str,
    ) -> SuppressionHandle {
        self.add_entry(None, Some(allowed_pid), restore_to, origin)
    }

    fn add_entry(
        self: &Arc<Self>,
        target_pid: Option<i32>,
        allowed_pid: Option<i32>,
        restore_to: i32,
        origin: &'static str,
    ) -> SuppressionHandle {
        let id = Uuid::new_v4();
        let entry = Entry {
            target_pid,
            allowed_pid,
            restore_to,
            deadline: Instant::now() + ENTRY_DEADLINE,
            origin,
        };
        {
            let mut guard = self.entries.lock().unwrap();
            guard.insert(id, entry);
        }
        // Always kick — idempotent if the task is already running.
        // 必ず起動を試みる。
        // タスクが既に動いている場合も冪等。
        self.kick_janitor();
        // Signal the janitor that there's work to do (it will start a
        // fresh tokio interval on the next tick).
        // 回収対象があることをタスクに知らせる。
        // 次のタイマー通知で tokio の定期タイマーを新しく開始する。
        let _ = self.janitor_active.send(true);
        SuppressionHandle(id)
    }

    /// Remove an entry. When the map drains to empty, signals the janitor
    /// to stop until the next add.
    ///
    /// 項目を削除する。
    /// マップが空になったら、次の追加まで定期回収を止めるようタスクに知らせる。
    fn remove(&self, handle: SuppressionHandle) {
        let now_empty = {
            let mut guard = self.entries.lock().unwrap();
            guard.remove(&handle.0);
            guard.is_empty()
        };
        if now_empty {
            let _ = self.janitor_active.send(false);
        }
    }

    /// Snapshot the entries (cloned to a small Vec) — used by tests
    /// and the activation handler to evaluate matches without holding
    /// the lock across the restore call.
    ///
    /// 登録項目のスナップショットを小さな Vec に複製する。
    /// テストとアクティブ化のハンドラーはこれを使って照合し、
    /// フォーカスを戻す呼び出しの間ロックを保持しないようにする。
    ///
    /// 【補足】戻り値はフォーカスを戻すべき PID の一覧。照合ルール:
    /// 1. allowed_pid と一致するアクティブ化は除外（意図したもの）。
    /// 2. target_pid 指定ありならその PID のときだけ一致。
    /// 3. ワイルドカード（None）なら restore_to 以外のすべてに一致。
    /// 例: 項目 {target=None, restore_to=7} で PID 99 がアクティブ化 → [7] を返し、7 を前面に戻す。
    fn snapshot_matches(&self, activated_pid: i32) -> Vec<i32> {
        let mut guard = self.entries.lock().unwrap();
        // Reap expired entries first — keeps the dispatcher honest even
        // if the janitor hasn't ticked yet.
        // 先に期限切れの項目を取り除く。
        // 定期回収のタイマーがまだ発火していなくても、ディスパッチャーの結果に古い項目が混ざらない。
        let now = Instant::now();
        guard.retain(|_, e| e.deadline > now);
        guard
            .values()
            .filter(|e| {
                if e.allowed_pid == Some(activated_pid) {
                    return false;
                }
                match e.target_pid {
                    Some(p) => p == activated_pid,
                    // Wildcard: match any activation except the restore_to
                    // pid (don't fight ourselves when we re-activate the
                    // prior frontmost).
                    // ワイルドカードは restore_to の PID を除くすべてのアクティブ化に一致する。
                    // 元の最前面アプリをアクティブに戻した際、自分自身の処理に反応しないようにする。
                    None => activated_pid != e.restore_to,
                }
            })
            .map(|e| e.restore_to)
            .collect()
    }

    fn allow_user_activation(&self, pid: i32) {
        // A proven user click takes priority over the action's reactive leases.
        // Permission lasts only for these existing, bounded leases; future
        // background actions establish their own suppression independently.
        // ユーザーのクリックだと確認できた場合は、操作中の
        // リースによるフォーカスの復元よりも、そのクリックを優先する。
        // この許可は、その時点で有効な期限付きリースにだけ適用する。
        // 後続のバックグラウンド操作は別途、独自の保護を開始する。
        for entry in self.entries.lock().unwrap().values_mut() {
            if entry.target_pid.is_none() || entry.target_pid == Some(pid) {
                entry.allowed_pid = Some(pid);
            }
        }
    }

    /// Number of entries (for tests).
    ///
    /// 登録項目数。
    /// テストで使う。
    fn len(&self) -> usize {
        self.entries.lock().unwrap().len()
    }

    /// Reap entries whose deadline is past. Returns the number reaped.
    ///
    /// 期限を過ぎた項目を回収し、その件数を返す。
    fn reap_expired(&self) -> usize {
        let mut guard = self.entries.lock().unwrap();
        let now = Instant::now();
        let before = guard.len();
        guard.retain(|_, e| e.deadline > now);
        let after = guard.len();
        let reaped = before - after;
        if after == 0 && reaped > 0 {
            let _ = self.janitor_active.send(false);
        }
        reaped
    }

    /// Start the janitor task on the current tokio runtime (idempotent).
    ///
    /// Safe to call from `add()` on every entry — returns immediately
    /// when the task is already up. If the spawn cannot proceed (no
    /// tokio runtime available — e.g. the first `add()` raced the
    /// binary's runtime init), the `started` flag is intentionally left
    /// `false` so the next add from a tokio-aware caller retries.
    /// Without that retry path the janitor could go permanently
    /// un-spawned and deadline-reaping would degrade to the
    /// `snapshot_matches` reap fallback (only runs on an activation).
    ///
    /// 現在の tokio ランタイムで定期回収タスクを起動する。
    /// この操作は冪等。
    ///
    /// `add()` から追加のたびに呼んでよい。
    /// タスクが動作中ならすぐに戻る。
    /// 最初の `add()` がランタイムの初期化と重なったときなど、tokio ランタイムが
    /// なくタスクを起動できない場合は、`started` を意図的に `false` のままにする。
    /// 次にランタイム内から項目が追加されたときに再試行できるため。
    /// 再試行がなければ回収タスクが起動しないままとなり、期限切れの項目を
    /// 回収できるのはアクティブ化時の `snapshot_matches` だけになる。
    fn kick_janitor(self: &Arc<Self>) {
        let mut started = self.janitor_started.lock().unwrap();
        if *started {
            return;
        }
        // If there's no tokio runtime available (e.g. the binary is in
        // the middle of an init path that runs before Tokio is up), skip
        // — the next add from a tokio-aware caller will retry. We do NOT
        // set `*started = true` in this branch so the retry actually
        // takes the spawn path.
        // tokio ランタイムが利用できなければ（たとえばバイナリの
        // 初期化が Tokio 起動前の段階であれば）今回は見送る。
        // 次にランタイム内から追加されたときに起動を再試行するため、この分岐では `*started = true` にしない。
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        // Mark started ONLY after a successful `tokio::spawn`. The
        // spawn itself is infallible under the current API but we still
        // sequence the flag update after the spawn so any future
        // panic-from-spawn path would leave `started = false` and the
        // next add would retry.
        // `tokio::spawn` が成功した後でだけ起動済みと記録する。
        // 現在の API では起動自体は失敗しないが、将来起動処理でパニックが起きても `started = false` が
        // 保たれ、次の追加で再試行できるようにするため、フラグ更新を後に置く。
        // 【補足】タスクには Dispatcher の弱参照（Weak、Java の WeakReference 相当）だけを渡す。
        // 強参照を持たせるとタスクが Dispatcher を永久に生かしてしまうため。
        // ループ構造: 外側ループで「項目あり」になるまで待機 → 内側ループで 1 秒ごとに回収、
        // 空になるか稼働フラグが変わったら外側に戻る。tokio::select! は複数の待機を同時に行い、
        // 先に完了した方の分岐を実行する（Java の CompletableFuture.anyOf に近い）。
        let weak = Arc::downgrade(self);
        let mut rx = self.janitor_active.subscribe();
        tokio::spawn(async move {
            loop {
                // Block until the dispatcher is non-empty.
                // ディスパッチャーに項目が入るまで待機する。
                if !*rx.borrow_and_update() {
                    if rx.changed().await.is_err() {
                        break;
                    }
                    continue;
                }
                let mut tick = tokio::time::interval(JANITOR_TICK);
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                tick.tick().await; // immediate first tick
                                   // 最初のタイマー通知はすぐに届く。
                loop {
                    tokio::select! {
                        _ = tick.tick() => {
                            let Some(d) = weak.upgrade() else { return };
                            let _ = d.reap_expired();
                            if d.len() == 0 {
                                // Map drained — break to outer select, wait
                                // for next add.
                                // マップが空になったので外側の待機処理に戻り、次の追加を待つ。
                                break;
                            }
                        }
                        ch = rx.changed() => {
                            if ch.is_err() { return; }
                            // Active flag may have flipped; loop top will
                            // re-check via `borrow_and_update`.
                            // 稼働フラグが変わった可能性があるため、ループの先頭で `borrow_and_update` により確認し直す。
                            break;
                        }
                    }
                }
            }
        });
        *started = true;
    }
}

// ── Observer registration ────────────────────────────────────────────────────
// オブザーバーの登録

/// Register the NSWorkspace.didActivateApplicationNotification observer.
///
/// The returned token and the queue are intentionally `mem::forget`-leaked
/// — the singleton is process-lifetime, so we never tear the observer
/// down. Forgetting avoids having to thread `!Send` `Retained<...>`
/// handles through `FocusStealPreventer` (which lives in `Arc<...>` /
/// `OnceLock<...>` and therefore needs to be `Send + Sync`).
///
/// NSWorkspace.didActivateApplicationNotification のオブザーバーを登録する。
///
/// 返されたトークンとキューは、意図的に `mem::forget` で解放せずに保持する。
/// シングルトンはプロセス終了まで存続するので、オブザーバーの登録を解除することはない。
/// `FocusStealPreventer` は `Arc<...>` と `OnceLock<...>` 内で
/// 保持され、`Send + Sync` を満たす必要がある。
/// こうすれば `!Send` の `Retained<...>` ハンドルをこの構造体に持たせずに済む。
fn install_observer(dispatcher: &Arc<Dispatcher>) {
    use block2::RcBlock;
    use objc2_foundation::NSNotification;
    use std::ptr::NonNull;

    let ws = unsafe { NSWorkspace::sharedWorkspace() };
    let center = unsafe { ws.notificationCenter() };

    // Fresh background NSOperationQueue. Critical: with `nil` queue,
    // AppKit delivers synchronously on the posting thread (typically main);
    // with `mainQueue`, the block requires a running main run loop. A
    // fresh queue runs the block on a private background thread no matter
    // what run loop the binary has up.
    // バックグラウンド用に NSOperationQueue を新設する。
    // キューが `nil` なら、AppKit は通知を送信したスレッド（通常はメイン）で同期的に配信する。
    // `mainQueue` を指定すると、ブロックの実行には動作中のメイン実行ループが必要になる。
    // 専用のキューを作れば、バイナリでどの実行ループが動いていても、
    // ブロックは専用のバックグラウンドスレッドで動く。
    let queue = unsafe { NSOperationQueue::new() };
    // setMaxConcurrentOperationCount: 1 means activations are processed
    // serially — they're cheap so contention isn't a worry, but serial
    // processing keeps the restore order deterministic if two come in
    // back to back.
    // setMaxConcurrentOperationCount に 1 を指定すると、アクティブ化を順に処理する。
    // どれも軽い処理なので競合は問題にならないが、直列にする
    // ことで、続けて二つの通知が届いても復元順序が一定になる。
    unsafe { queue.setMaxConcurrentOperationCount(1) };

    let dispatcher_clone = Arc::clone(dispatcher);
    let block = RcBlock::new(move |note_ptr: NonNull<NSNotification>| {
        // SAFETY: AppKit gives us a borrowed NSNotification for the
        // duration of the block. We don't escape the reference.
        // AppKit から NSNotification を借用するのはこのブロックの
        // 実行中だけであり、参照をブロックの外に持ち出さない。
        let note = unsafe { note_ptr.as_ref() };
        handle_activation(&dispatcher_clone, note);
    });

    let token = unsafe {
        center.addObserverForName_object_queue_usingBlock(
            Some(NSWorkspaceDidActivateApplicationNotification),
            None,
            Some(&queue),
            &block,
        )
    };

    // Intentionally leak both — the observer needs to outlive any
    // particular `Arc<FocusStealPreventer>` and the singleton has
    // process lifetime.
    // オブザーバーは個々の `Arc<FocusStealPreventer>` より長く存続し、シングルトンは
    // プロセス終了まで存続する必要があるため、両方を意図的に解放せずにおく。
    std::mem::forget(token);
    std::mem::forget(queue);
}

/// Match a single activation notification against the dispatcher and,
/// for each matching entry, re-activate the entry's `restore_to` pid.
///
/// Runs on the observer queue's background thread — safe to call
/// blocking system APIs.
///
/// オブザーバーのキュー専用のバックグラウンドスレッドで
/// 動くため、ブロックを伴うシステム API を安全に呼び出せる。
fn handle_activation(dispatcher: &Arc<Dispatcher>, note: &objc2_foundation::NSNotification) {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;

    let activated_pid: i32 = unsafe {
        let info = match note.userInfo() {
            Some(i) => i,
            None => return,
        };
        // userInfo[NSWorkspaceApplicationKey] -> NSRunningApplication*.
        // We go through a raw msg_send to avoid Retained generic
        // bookkeeping for the cross-cast.
        // 通知の userInfo 辞書から NSWorkspaceApplicationKey で NSRunningApplication を取り出す。
        // 型の相互キャストで Retained の汎用的な参照管理を経由しないよう、生の msg_send を使う。
        // 【補足】msg_send! は Objective-C のメソッド呼び出し（メッセージ送信）を Rust から行うマクロ。
        let app_ptr: *mut AnyObject = msg_send![&*info, objectForKey: NSWorkspaceApplicationKey];
        if app_ptr.is_null() {
            return;
        }
        let pid: libc::pid_t = msg_send![app_ptr, processIdentifier];
        pid as i32
    };

    // 【補足】直前に利用者が自分でアプリを切り替えていた場合は、それを尊重して押し戻さない。
    // そうでなければ一致した項目ごとに restore_to のアプリを再アクティブ化する。
    if crate::key_focus_guard::user_switched_recently() {
        dispatcher.allow_user_activation(activated_pid);
        return;
    }
    let restore_pids = dispatcher.snapshot_matches(activated_pid);
    for pid in restore_pids {
        restore_focus(pid);
    }
}

/// Re-activate `pid` if it's still running. Safe to call from any
/// thread — Apple documents `activateWithOptions:` as thread-safe.
///
/// `pid` がまだ稼働していれば再びアクティブにする。
/// Apple のドキュメントでは `activateWithOptions:` はスレッドセーフであり、どのスレッドからでも呼べる。
fn restore_focus(pid: i32) {
    unsafe {
        if let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid) {
            let _ = app.activateWithOptions(NSApplicationActivationOptions(0));
        }
    }
}

// ── Tests ────────────────────────────────────────────────────────────────────
//
// These tests exercise the pure-Rust dispatcher half — no Cocoa
// observers, no real notifications. They run under `cargo test
// -p platform-macos focus_steal::`.
// テスト
//
// ここでは Rust のみで動くディスパッチャー側を検証し、Cocoa のオブザーバーや実際の通知は使わない。
// テストは `cargo test -p platform-macos focus_steal::` で実行する。

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    // 【補足】利用者のクリック（allow_user_activation）は、その時点で有効な指定 PID 項目と
    // ワイルドカード項目の両方に優先されるが、無関係な PID は引き続き押し戻され、
    // 後から追加した新しいリースには許可が引き継がれないことを確認する。
    #[test]
    fn user_click_wins_over_current_targeted_and_wildcard_leases_only() {
        let d = Arc::new(Dispatcher::new());
        let targeted = d.add(Some(42), 7, "test.targeted");
        let wildcard = d.add(None, 7, "test.wildcard");
        d.allow_user_activation(42);
        assert!(d.snapshot_matches(42).is_empty());
        assert_eq!(d.snapshot_matches(99), vec![7]);
        d.remove(targeted);
        d.remove(wildcard);
        d.add(Some(42), 7, "test.later");
        assert_eq!(d.snapshot_matches(42), vec![7]);
    }

    /// Dispatcher::add returns a handle, the entry is reachable by
    /// match, and remove() drops it.
    ///
    /// Dispatcher::add がハンドルを返し、その項目を照合で見つけられ、remove() で削除できる。
    #[test]
    fn dispatcher_add_match_remove() {
        let d = Arc::new(Dispatcher::new());
        let h = d.add(Some(42), 7, "test.add");
        assert_eq!(d.len(), 1);
        let matches = d.snapshot_matches(42);
        assert_eq!(matches, vec![7]);
        // Non-matching pid: no restore candidates.
        // PID が一致しないので、復元先の候補はない。
        assert!(d.snapshot_matches(99).is_empty());
        d.remove(h);
        assert_eq!(d.len(), 0);
    }

    /// Wildcard entries (`target_pid = None`) match every activation
    /// except the entry's own restore_to pid.
    ///
    /// ワイルドカードの項目（`target_pid = None`）は、
    /// 自身の restore_to の PID を除くすべてのアクティブ化に一致する。
    #[test]
    fn wildcard_matches_all_but_restore_to() {
        let d = Arc::new(Dispatcher::new());
        let _h = d.add(None, 7, "test.wild");
        // pid 99 != restore_to 7 → should match.
        // PID 99 は restore_to の 7 と異なるので一致する。
        assert_eq!(d.snapshot_matches(99), vec![7]);
        // pid 7 == restore_to → must NOT match (don't fight ourselves).
        // PID 7 は restore_to と同じなので、一致させてはいけない。
        // 自身による復元に反応するのを防ぐ。
        assert!(d.snapshot_matches(7).is_empty());
    }

    /// A background pixel click intentionally makes its target AppKit-active
    /// without raising it. The wildcard guard must allow that one pid while
    /// continuing to suppress unrelated cross-app activations.
    ///
    /// バックグラウンドのピクセルクリックは、対象を前面に出さずに意図的に AppKit 上で
    /// アクティブにする。ワイルドカードの保護はその PID だけを許可し、無関係な
    /// 他アプリのアクティブ化は引き続き抑止しなければならない。
    #[test]
    fn wildcard_can_allow_intentional_target_activation() {
        let d = Arc::new(Dispatcher::new());
        let _h = d.add_allowing(42, 7, "test.allow");

        assert!(
            d.snapshot_matches(42).is_empty(),
            "intentional target activation must not be restored before the click"
        );
        assert_eq!(
            d.snapshot_matches(99),
            vec![7],
            "unrelated activations must remain suppressed"
        );
        assert!(
            d.snapshot_matches(7).is_empty(),
            "restoring the original foreground must never recurse"
        );
    }

    /// Lease Drop is the standard remove path.
    ///
    /// リースを Drop で破棄するのが通常の登録解除経路。
    #[test]
    fn lease_drop_removes_entry() {
        // Use a private dispatcher to avoid singleton coupling.
        // シングルトンと独立させるため、テスト専用のディスパッチャーを使う。
        let d = Arc::new(Dispatcher::new());
        let h = d.add(Some(1), 2, "test.lease");
        let lease = SuppressionLease {
            handle: h,
            dispatcher: Arc::clone(&d),
            released: false,
        };
        assert_eq!(d.len(), 1);
        drop(lease);
        assert_eq!(d.len(), 0);
    }

    /// Explicit release() short-circuits the Drop path.
    ///
    /// release() で明示的に解放すると、Drop による解除を待たずに済む。
    #[test]
    fn lease_release_removes_entry() {
        let d = Arc::new(Dispatcher::new());
        let h = d.add(Some(1), 2, "test.lease");
        let lease = SuppressionLease {
            handle: h,
            dispatcher: Arc::clone(&d),
            released: false,
        };
        lease.release();
        assert_eq!(d.len(), 0);
    }

    /// Force a leaked entry whose deadline is already past, then call
    /// reap_expired and snapshot_matches — both must purge it.
    ///
    /// 期限切れの項目が回収されず残った状態を作り、reap_expired と snapshot_matches を呼ぶ。
    /// どちらでも項目が削除されることを確認する。
    #[test]
    fn deadline_reaps_leaked_entry() {
        let d = Arc::new(Dispatcher::new());
        // Insert a handle manually with a past deadline.
        // 過去の期限を持つハンドルを手動で挿入する。
        let id = Uuid::new_v4();
        {
            let mut guard = d.entries.lock().unwrap();
            guard.insert(
                id,
                Entry {
                    target_pid: Some(42),
                    allowed_pid: None,
                    restore_to: 7,
                    deadline: Instant::now() - Duration::from_secs(1),
                    origin: "test.leak",
                },
            );
        }
        assert_eq!(d.len(), 1);
        // snapshot_matches reaps expired entries before matching.
        // snapshot_matches は照合前に期限切れの項目を回収する。
        let matches = d.snapshot_matches(42);
        assert!(matches.is_empty(), "expired entry should not fire");
        assert_eq!(d.len(), 0, "snapshot_matches should purge expired");
    }

    /// Janitor lifecycle: starts on first add, stops when empty,
    /// restarts on next add. Spin up a tokio runtime to host the task.
    ///
    /// 定期回収のライフサイクルを確認する。
    /// 最初の追加で開始し、空になると止まり、次の追加で再開する。
    /// タスク実行用に tokio ランタイムを起動する。
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn janitor_starts_stops_restarts() {
        let d = Arc::new(Dispatcher::new());
        // First add → janitor starts.
        // 最初の追加で定期回収が始まる。
        let h1 = d.add(Some(1), 2, "test.j1");
        d.kick_janitor();
        // Give the janitor task time to spin up.
        // 回収タスクが動き始めるまで少し待つ。
        tokio::time::sleep(Duration::from_millis(50)).await;
        // The dispatcher should still hold the entry.
        // 項目はまだディスパッチャーに残っているはず。
        assert_eq!(d.len(), 1);
        // Now remove → janitor goes idle.
        // ここで項目を削除すると回収タスクは待機状態に入る。
        d.remove(h1);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(d.len(), 0);
        // Add again — same kick, same lifecycle. (start_janitor is
        // idempotent — already-started task picks up new adds via watch.)
        // もう一度追加して、同じ起動処理とライフサイクルを確かめる。
        // start_janitor は冪等で、既に動いているタスクが watch を通じて次の追加を拾う。
        let _h2 = d.add(Some(3), 4, "test.j2");
        d.kick_janitor();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(d.len(), 1);
    }

    /// Verifies the CodeRabbit #2 fix: `add()` always calls
    /// `kick_janitor()`, regardless of whether the map was empty.
    ///
    /// Scenario: first `add()` happens outside a tokio runtime —
    /// `kick_janitor()` short-circuits via `Handle::try_current()` and
    /// leaves `started = false`. A second `add()` from a tokio-aware
    /// caller (the more common case in practice) must retry the spawn.
    /// The old code skipped the kick because the map was non-empty,
    /// stranding the janitor forever.
    ///
    /// マップが空だったかにかかわらず、`add()` が必ず `kick_janitor()` を呼ぶことを確認する。
    /// CodeRabbit #2 の修正を検証するテスト。
    ///
    /// 最初の `add()` を tokio ランタイムの外から呼ぶと、`kick_janitor()` は
    /// `Handle::try_current()` の結果を見て終了し、`started = false` のままになる。
    /// 2 回目の `add()` をランタイム内から呼んだ場合（実際に
    /// はこちらが多い）は、タスク起動を再試行する必要がある。
    /// 以前はマップが既に空でなければ起動を見送り、タスクが起動しないままになっていた。
    #[test]
    fn add_always_kicks_janitor_after_initial_runtime_miss() {
        let d = Arc::new(Dispatcher::new());
        // Outside any tokio runtime — kick_janitor's `try_current` guard
        // returns Err, the function returns without setting started.
        // tokio ランタイムがないので、kick_janitor 内の
        // `try_current` が Err を返し、started を設定せずに関数を抜ける。
        let h1 = d.add(Some(1), 2, "test.no_runtime");
        assert_eq!(d.len(), 1);
        assert!(
            !*d.janitor_started.lock().unwrap(),
            "kick without a runtime must leave started=false so the next \
             add retries"
        );

        // Now spin up a tokio runtime and add a second entry. The fix
        // is that this *second* add still calls kick_janitor (the old
        // code skipped because the map was already non-empty). Verify
        // by asserting started flips to true.
        // 今度は tokio ランタイムを起動し、2 件目を追加する。
        // 今回の修正で、この 2 回目の追加でも kick_janitor を呼ぶようになった。
        // 以前はマップが空でないため見送っていた。
        // started が true に変わったことを確認して検証する。
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("build current-thread runtime");
        let d_in = Arc::clone(&d);
        rt.block_on(async move {
            let _h2 = d_in.add(Some(3), 4, "test.with_runtime");
            assert_eq!(d_in.len(), 2);
            assert!(
                *d_in.janitor_started.lock().unwrap(),
                "second add from inside the runtime must retry the spawn \
                 (regression guard for CodeRabbit #2)"
            );
        });

        // Clean up so the dispatcher doesn't outlive the runtime with
        // a still-armed entry — not strictly needed (Dispatcher is
        // `Send + Sync` and the spawned task holds only a Weak ref),
        // but keeps the test self-contained.
        // 有効な項目を保持したままディスパッチャーがランタイムより長く残らないよう、後片付けする。
        // Dispatcher は `Send + Sync` で、起動したタスクが持つのは
        // 弱参照だけなので厳密には不要だが、このテスト内で完結させる。
        d.remove(h1);
    }

    /// Snapshot ordering doesn't matter, but the restore pid set
    /// must contain every match. Multiple concurrent suppressions
    /// targeting the same pid should both fire.
    ///
    /// スナップショットの順序は問わないが、一致したすべての項目の復元先 PID が集合に含まれている必要がある。
    /// 同じ PID を対象とする登録が同時に複数あれば、それぞれが発動する。
    #[test]
    fn multiple_entries_match_independently() {
        let d = Arc::new(Dispatcher::new());
        let _a = d.add(Some(42), 1, "test.m1");
        let _b = d.add(Some(42), 2, "test.m2");
        let matches = d.snapshot_matches(42);
        assert_eq!(matches.len(), 2);
        // Set equality — order is HashMap-dependent.
        // 集合として等しいことを確認する。
        // 順序は HashMap に依存する。
        assert!(matches.contains(&1));
        assert!(matches.contains(&2));
    }
}
