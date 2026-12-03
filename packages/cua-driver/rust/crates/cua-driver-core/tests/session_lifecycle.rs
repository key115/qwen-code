//! End-to-end session lifecycle / disposal test (cross-platform; runs on the Mac
//! via `cargo test -p cua-driver-core`).
//!
//! A session is a caller-declared identity that OWNS disposable per-run state:
//! the agent cursor, per-session config overrides, and any recording it started.
//! Those concrete registries live OUTSIDE this core crate:
//! - the agent cursor → `platform-macos::CursorRegistry` + the overlay,
//! - per-session config overrides → `platform-macos::SessionConfigRegistry`,
//! - the owned recording → stopped by `serve.rs`'s recording hook.
//!
//! None of them is reachable from a core-only test. They are ALL wired to
//! disposal through ONE mechanism: each registers a `register_session_end_hook`,
//! and BOTH teardown paths — `end_session` (explicit) and `evict_idle` (the
//! idle-TTL sweep) — dispose by fanning `fire_session_end` out to those hooks.
//!
//! This test therefore asserts disposal at the deepest deterministic layer
//! available in core: it registers its own stand-in hooks — one per real
//! production hook (cursor-remove, config-clear, recording-stop) — and proves
//! that EVERY one of them runs, exactly once, on BOTH `end_session` and
//! `evict_idle`. If the fan-out for either path regressed (e.g. the sweep stopped
//! disposing like `end_session`), these hooks would not fire and the test fails.
//!
//! What is only checkable at the daemon level (NOT asserted here): the actual
//! post-state of `platform-macos::CursorRegistry` / overlay / `SessionConfigRegistry`
//! and the daemon's `RecordingSession` — that requires a `serve`-layer/platform
//! integration test. Here we assert the hooks those registries hang off of fire on
//! both paths, which is the cross-platform half of the contract.
//!
//! セッションのライフサイクルと終了時の後片付けを通して確認する、
//! プラットフォーム共通のテスト。Mac では `cargo test -p cua-driver-core` で実行する。
//!
//! セッションは呼び出し元が宣言する識別単位で、実行ごとに破棄する状態を所有する。
//! エージェントのカーソル、セッション固有の設定上書き、このセッションが開始した
//! 記録がそれに当たる。各状態を実際に管理するのは、このコアクレートの外部。
//! - エージェントのカーソルは `platform-macos::CursorRegistry` とオーバーレイで管理する。
//! - セッション固有の設定上書きは `platform-macos::SessionConfigRegistry` で管理する。
//! - セッションが所有する記録は `serve.rs` の記録フックで停止する。
//!
//! コアだけを対象にしたテストからは、これらの状態に直接アクセスできない。終了時の
//! 後片付けにつなぐ仕組みはすべて共通で、それぞれが `register_session_end_hook` に
//! フックを登録する。明示的な `end_session` と、アイドル状態の TTL を調べる
//! `evict_idle` の両方が、`fire_session_end` を各フックに通知して後片付けを行う。
//!
//! そこでこのテストでは、コア内で確実に検証できる最も深い層で後片付けを確認する。
//! カーソルの削除、設定の消去、記録の停止という本番のフックに対応する代役を
//! 一つずつ登録し、`end_session` と `evict_idle` のいずれの終了経路でも、すべてが
//! それぞれちょうど1回呼ばれることを確かめる。定期回収が `end_session` と同様の後片付けを
//! しなくなるなど、どちらかの経路で通知が途切れれば、フックが呼ばれずテストが失敗する。
//!
//! デーモン層でしか確認できないのは、`platform-macos::CursorRegistry`、
//! オーバーレイ、`SessionConfigRegistry`、デーモンの `RecordingSession` の
//! 実際の終了後の状態。ここでは検証せず、`serve` 層と各プラットフォームの
//! 統合テストで確認する必要がある。ここで検証するのは、それらの管理機構が
//! 依存するフックが両方の終了経路で実行されるという、共通の取り決めまで。

// 【補足】このファイルの役割（要約）: cua_driver_core::session のセッション管理 API
// （touch_session / end_session / evict_idle / register_session_end_hook など）の結合テスト。
// 「明示的な終了」と「アイドル TTL（一定時間操作が無いと自動回収）」のどちらの経路でも、
// セッション終了フックが 1 回ずつ確実に呼ばれ、カーソル・設定・記録が漏れなく片付くことを保証する。
// これが崩れると、エージェントの作業終了後も画面上にカーソルが残ったり、記録が止まらなかったりする。
// 用語: tombstone（墓標）＝終了済みとして記録し、その ID での操作を拒否する印。revive_session で解除できる。
use cua_driver_core::session::{
    active_session_count, end_session, evict_idle, is_session_ended, register_session_end_hook,
    revive_session, touch_session,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

/// `evict_idle` operates on the PROCESS-GLOBAL activity map, and the test binary
/// runs tests in parallel. A concurrent `evict_idle(ZERO)` from another test
/// would otherwise steal (reap) this test's idle session before its own sweep
/// observes it — making "my sweep returned my id" flaky. Serialize every test
/// that runs an eviction so each sweep deterministically owns the sessions it
/// touched. (Poison-tolerant: a panicking test must not wedge the rest.)
///
/// `evict_idle` はプロセス全体で一つの活動マップを操作し、このテストバイナリは
/// 複数のテストを並列実行する。別のテストが並行して `evict_idle(ZERO)` を呼ぶと、
/// このテストで調べる前にアイドルセッションを回収してしまい、「自分の回収処理が
/// 自分の ID を返す」という検証が不安定になる。そこで回収を行うテスト同士を直列化し、
/// 各テストが扱ったセッションを自分で確実に回収できるようにする。いずれかの
/// テストがパニックになっても、ロックの汚染で後続のテストが止まらないようにする。
// 【補足】OnceLock は「初回アクセス時に 1 度だけ初期化される static」（Java の遅延初期化シングルトンに相当）。
// Rust の Mutex は、ロック保持中のスレッドが panic すると「汚染（poisoned）」状態になり以後の lock() が Err を返す。
// into_inner() で中身を取り出して無視することで、1 つのテスト失敗が他のテストを巻き添えにしないようにしている。
// 戻り値の MutexGuard は、テスト関数の `_guard` 変数がスコープを抜けるとき自動でロックを解放する。
fn eviction_lock() -> MutexGuard<'static, ()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Process-global session state is shared across every test in this binary, so
/// each test uses its own unique session id and hooks that filter on it.
///
/// このバイナリ内の全テストがプロセス共通のセッション状態を共有する。
/// 各テストで一意のセッション ID を使い、フックはその ID だけを対象にする。
// 【補足】例: "test-lifecycle-idle-12345-0"。プロセス ID と連番を含めて、並列実行や再実行でも衝突しないようにする。
fn unique_id(tag: &str) -> String {
    static COUNTER: AtomicUsize = AtomicUsize::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("test-lifecycle-{tag}-{}-{n}", std::process::id())
}

/// The three disposal side-effects a session owns, each modelling one real
/// production `register_session_end_hook` registration:
/// - `cursor_removed`   → `platform-macos`: `CursorRegistry::remove` + overlay.
/// - `config_cleared`   → `platform-macos`: `SessionConfigRegistry::clear`.
/// - `recording_stopped`→ `serve.rs`: `RecordingSession::stop_owner(Some(sid))`.
///
/// Each counts fires for ONE specific session id (hooks are process-global, so we
/// filter). A correctly-disposed session shows all three == 1.
///
/// セッションの後片付けで生じる三つの副作用。それぞれが
/// 本番の `register_session_end_hook` への一つの登録を模擬する。
/// - `cursor_removed` は、`platform-macos` の
/// `CursorRegistry::remove` とオーバーレイの処理を表す。
/// - `config_cleared` は、`platform-macos` の `SessionConfigRegistry::clear` を表す。
/// - `recording_stopped` は、`serve.rs` の
/// `RecordingSession::stop_owner(Some(sid))` を表す。
///
/// フックはプロセス全体で共有するため、それぞれ一つのセッション ID に対象を限定して
/// 実行回数を数える。正しく片付けられたセッションでは三つのカウントがすべて 1 になる。
struct Disposal {
    cursor_removed: Arc<AtomicUsize>,
    config_cleared: Arc<AtomicUsize>,
    recording_stopped: Arc<AtomicUsize>,
}

impl Disposal {
    /// Register the three independent cleanup hooks for `sid`, mirroring how the
    /// macOS platform crate and the serve layer each register their own.
    ///
    /// macOS 用クレートと serve 層がそれぞれ登録する仕組みにならい、
    /// `sid` に対して三つの独立した後片付け用フックを登録する。
        // 【補足】Arc<AtomicUsize> はスレッド間で共有できる参照カウント付きの原子的カウンター
        // （Java の AtomicInteger を共有参照で持つイメージ）。フックのクロージャー（move で値を取り込む無名関数）に
        // clone した Arc を渡し、テスト側も同じカウンターを読めるようにしている。
        // フックはプロセス全体で共有されるので、`got == want` で自分のセッション ID の時だけ数える。
    fn wire(sid: &str) -> Self {
        let cursor_removed = Arc::new(AtomicUsize::new(0));
        let config_cleared = Arc::new(AtomicUsize::new(0));
        let recording_stopped = Arc::new(AtomicUsize::new(0));

        for counter in [&cursor_removed, &config_cleared, &recording_stopped] {
            let counter = counter.clone();
            let want = sid.to_owned();
            register_session_end_hook(move |got| {
                if got == want {
                    counter.fetch_add(1, Ordering::Relaxed);
                }
            });
        }

        Disposal {
            cursor_removed,
            config_cleared,
            recording_stopped,
        }
    }

    fn counts(&self) -> (usize, usize, usize) {
        (
            self.cursor_removed.load(Ordering::Relaxed),
            self.config_cleared.load(Ordering::Relaxed),
            self.recording_stopped.load(Ordering::Relaxed),
        )
    }

    /// Assert the session was fully disposed: every cleanup hook fired exactly
    /// once (cursor removed, config cleared, recording stopped).
    ///
    /// セッションの後片付けがすべて行われたことを確認する。各フックがちょうど1回呼ばれ、
    /// カーソルが削除され、設定が消去され、記録が停止したことに相当する。
    fn assert_fully_disposed_once(&self, ctx: &str) {
        assert_eq!(
            self.counts(),
            (1, 1, 1),
            "{ctx}: every disposal hook (cursor-remove, config-clear, recording-stop) \
             must fire exactly once",
        );
    }

    fn assert_not_disposed(&self, ctx: &str) {
        assert_eq!(self.counts(), (0, 0, 0), "{ctx}: nothing disposed yet");
    }
}

/// Full lifecycle: start → activity (alive under long TTL) → explicit end
/// disposes (all three hooks) → a recycled id starts fresh (no leaked/poisoned
/// remnant).
///
/// ライフサイクル全体を試す。開始し、活動後も長い TTL 内では
/// 生存し、明示的な終了で三つのフックが後片付けを行う。同じ ID を
/// 使い直したセッションは、残留状態を引き継がず新しく始まる。
#[test]
fn end_session_disposes_then_id_reuse_starts_fresh() {
    let _guard = eviction_lock();
    let sid = unique_id("explicit");
    let disposal = Disposal::wire(&sid);

    // 1. start_session(id) registers the session (active, trackable). Mirrors
    //    StartSessionTool: revive a recycled id, then touch to begin the idle-TTL
    //    clock. The agent cursor is created on the session's first action; in core
    //    the trackable, not-ended, counted state is the proxy for "registered /
    //    cursor present" (the CursorRegistry is platform-macos, daemon-level only).
    // 1. start_session(id) はセッションを活動中で追跡可能なものとして登録する。
    // StartSessionTool と同様、再利用した ID を復活させ、活動時刻を記録して
    // アイドル TTL の計時を始める。エージェントのカーソルは最初のアクションで作られる。
    // CursorRegistry は macOS 用でデーモン層からしか使えないため、コアでは追跡でき、
    // 未終了で、件数に入っている状態を「登録済みでカーソルあり」の代わりに確認する。
    revive_session(&sid);
    touch_session(&sid);
    assert!(
        !is_session_ended(&sid),
        "freshly started session must be live"
    );
    assert!(
        active_session_count() >= 1,
        "session must be counted as active"
    );
    disposal.assert_not_disposed("just started");

    // 2. After activity, the session is alive and NOT evicted under a long TTL.
    // 2. 活動直後のセッションは、長い TTL で回収対象を調べても回収されず、生存し続ける。
    touch_session(&sid);
    let evicted = evict_idle(Duration::from_secs(3600));
    assert!(
        !evicted.contains(&sid),
        "long-TTL sweep must not evict a just-touched session"
    );
    assert!(!is_session_ended(&sid), "still live after a long-TTL sweep");
    disposal.assert_not_disposed("after long-TTL no-op sweep");

    // 3. end_session disposes: all three cleanup hooks fire (cursor removed,
    //    config cleared, recording stopped).
    // 3. end_session で後片付けする。三つのフックすべてが実行され、
    // カーソルの削除、設定の消去、記録の停止に対応する。
    end_session(&sid);
    assert!(is_session_ended(&sid), "ended session is tombstoned");
    disposal.assert_fully_disposed_once("end_session");
    // The idle-TTL entry is gone, so a later sweep won't re-fire for it
    // (fire_session_end is idempotent regardless).
    // アイドル TTL のエントリーもなくなっているため、後から回収を実行してもこの
    // セッションについて再度通知しない。いずれにしても fire_session_end は冪等。
    assert!(
        !evict_idle(Duration::ZERO).contains(&sid),
        "no leftover TTL entry"
    );
    disposal.assert_fully_disposed_once("end_session is idempotent (no double-dispose)");

    // 4. Reuse the same id: it must start FRESH, not a leaked/poisoned remnant.
    // 4. 同じ ID を再利用する。以前のセッションの残留状態では
    // なく、まっさらな状態から開始しなければならない。
    assert!(
        revive_session(&sid),
        "re-declaring a recycled id revives it"
    );
    touch_session(&sid);
    assert!(
        !is_session_ended(&sid),
        "revived id is live again, actions no longer rejected"
    );
    assert!(
        active_session_count() >= 1,
        "recycled id is counted active again"
    );

    // Clean up so we don't leak the TTL entry past the test.
    // TTL のエントリーをテスト終了後に残さず片付ける。
    end_session(&sid);
}

// 【補足】25ms 待ってから TTL 5ms で回収するので、このセッションは確実に「アイドル」と判定される。
// 自動回収経路でも end_session と同じ後片付け（フック呼び出し）が行われ、2 回目の回収では重複しないことを確認する。
/// Idle-TTL auto-eviction disposes a session the SAME way `end_session` does:
/// every cleanup hook fires — not merely that the id left the activity map.
///
/// アイドル TTL による自動回収は、`end_session` と同じ方法で後片付けする。
/// ID が活動マップから消えることに加え、すべての後片付け用フックが実行される。
#[test]
fn idle_ttl_eviction_disposes_like_end_session() {
    let _guard = eviction_lock();
    let sid = unique_id("idle");
    let disposal = Disposal::wire(&sid);

    // Start, then leave the session UNTOUCHED past a short TTL.
    // セッションを開始してから短い TTL を超えるまで、一切の活動を記録しない。
    touch_session(&sid);
    disposal.assert_not_disposed("before idle window");

    // Age the session well beyond the short TTL we'll sweep with.
    // この後の回収で使う短い TTL を十分超えるまで、セッションを古くする。
    std::thread::sleep(Duration::from_millis(25));
    let evicted = evict_idle(Duration::from_millis(5));

    // (a) the id left the activity map (the shallow signal)...
    // （a）ID が活動マップから消えたことを確認する。これは外から見える最初の指標。
    assert!(
        evicted.contains(&sid),
        "idle session past the short TTL is evicted"
    );
    // (b) ...AND it was disposed exactly like end_session: tombstoned + every
    //     cleanup hook fired once. This is the side-effect assertion, not just
    //     map membership.
    // （b）さらに end_session と同じ後片付けが行われ、終了済みと記録され、すべてのフックが
    // 1回ずつ実行されたことを確認する。マップ内の有無に加え、処理による副作用も確認できる。
    assert!(is_session_ended(&sid), "idle-evicted session is tombstoned");
    disposal.assert_fully_disposed_once("idle-TTL eviction");

    // A second sweep must not re-dispose (idempotent fan-out).
    // 2回目の回収では後片付けを繰り返さない。フックへの通知は冪等。
    let _ = evict_idle(Duration::ZERO);
    disposal.assert_fully_disposed_once("idle-TTL eviction is idempotent");
}

// 【補足】40ms 放置した idle と、回収直前に触った fresh を用意し、TTL 10ms の回収で idle だけが消えることを確認する。
// 時間差を大きく取っているのは、CI の遅延でテストが不安定（flaky）にならないようにするため。
/// A just-touched session survives a short-TTL sweep that evicts an idle sibling:
/// guards against the sweep being over-eager (reaping live sessions).
///
/// 短い TTL でアイドル中の別のセッションを回収しても、直前に活動があったセッションは
/// 生存する。まだ使われているセッションまで誤って回収するのを防ぐ。
#[test]
fn fresh_session_survives_short_ttl_that_evicts_idle_sibling() {
    let _guard = eviction_lock();
    let idle = unique_id("survive-idle");
    let fresh = unique_id("survive-fresh");
    let idle_disposal = Disposal::wire(&idle);
    let fresh_disposal = Disposal::wire(&fresh);

    touch_session(&idle);
    std::thread::sleep(Duration::from_millis(40));
    // Touch `fresh` immediately before the sweep so its age (~0) is far under the
    // 10ms TTL, while `idle` (~40ms) is far over it.
    // 回収の直前に `fresh` の活動時刻を更新し、経過時間（ほぼ 0）が 10 ms の TTL を
    // 十分下回るようにする。一方、`idle` の経過時間（約 40 ms）は TTL を十分上回る。
    touch_session(&fresh);
    let evicted = evict_idle(Duration::from_millis(10));

    assert!(evicted.contains(&idle), "idle sibling evicted");
    idle_disposal.assert_fully_disposed_once("idle sibling disposed");

    assert!(
        !evicted.contains(&fresh),
        "freshly-touched session must survive the sweep"
    );
    assert!(!is_session_ended(&fresh), "fresh session not tombstoned");
    fresh_disposal.assert_not_disposed("fresh session not disposed by the sweep");

    end_session(&fresh); // cleanup
                         // 後片付け。
}
