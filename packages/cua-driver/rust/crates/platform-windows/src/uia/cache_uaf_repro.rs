//! Runtime reproduction + regression guard for the UIA element-cache
//! use-after-free fixed in d95b89a1 (retain-under-lock / `RetainedElement`).
//!
//! THE RACE (what these tests model):
//!   Two concurrent sessions drive the same (pid, hwnd).
//!   - Session A: `get_window_state` → `ElementCache::update` → `core.insert`
//!     replaces the snapshot → old `CachedSnapshot::drop` → COM `Release` on
//!     every cached `IUIAutomationElement`.
//!   - Session B: `click` / `type_text` / `set_value` looked the element up out
//!     of the cache and is mid-action, dereferencing the same COM pointer.
//!   With the PRE-FIX accessor (`get_element_ptr`, a bare `usize` copy with no
//!   AddRef) B's pointer can be `Release`d to zero by A between the lookup and
//!   the dereference → use-after-free → daemon crash. This is the Windows
//!   analogue of the macOS #1796 `AXUIElementCopyActionNames` fault.
//!
//! HOW WE REPRODUCE IT DETERMINISTICALLY WITHOUT A GUI:
//!   The cache only ever calls IUnknown vtable slots on the cached pointers
//!   (`AddRef` via `clone()`, `Release` via `drop`). So we feed it a real,
//!   independently-refcounted COM-ABI object of our own (`FakeObj`) with a
//!   hand-rolled IUnknown vtable. The cache's real `with_snapshot` mutex, real
//!   `CachedSnapshot::drop`, and the real `get_element_retained` AddRef-under-
//!   lock all run unchanged against it.
//!
//!   `FakeObj` is instrumented two ways:
//!     - logical: an AddRef/Release seen while the refcount is already <= 0
//!       bumps a shared `uaf_hits` counter (a use-after-free that a sanitizer
//!       would flag) — memory stays mapped so the assertion is deterministic
//!       and the test process never actually faults.
//!     - poison: on Release-to-zero we overwrite the object's vtable pointer
//!       with garbage, so the *next* AddRef dereferences it and the process
//!       takes a real STATUS_ACCESS_VIOLATION — the dramatic "old code crashes"
//!       demonstration. Gated behind `#[ignore]` so it never aborts the suite.
//!
//! `force_interleave` pins the dangerous ordering (B looks up → A replaces +
//! releases → B dereferences) with channels instead of relying on luck, so
//! BEFORE deterministically trips and AFTER deterministically survives.
//!
//! 日本語
//! コミット d95b89a1（ロック内での参照保持 / `RetainedElement`）で修正した、UIA 要素キャッシュの
//! 解放後使用（use-after-free, UAF）を実行時に再現し、回帰を防ぐテスト。
//!
//! 競合状態（これらのテストがモデル化しているもの）:
//!   2 つのセッションが同じ (pid, hwnd) を同時に操作する。
//!   - セッション A: `get_window_state` → `ElementCache::update` → `core.insert` がスナップショットを
//!     置き換える → 古い `CachedSnapshot::drop` → キャッシュ済みの各 `IUIAutomationElement` に COM の `Release`。
//!   - セッション B: `click` / `type_text` / `set_value` がキャッシュから要素を引き当てて操作中で、
//!     同じ COM ポインターを参照外し（dereference）している。
//!   修正前のアクセサー（`get_element_ptr`。AddRef せず `usize` をコピーするだけ）では、B が引き当ててから
//!   参照外しするまでの間に A の `Release` で参照カウントが 0 になり得る → 解放後使用 → デーモンがクラッシュする。
//!   これは macOS の #1796 `AXUIElementCopyActionNames` 障害の Windows 版にあたる。
//!
//! GUI なしで決定的（deterministic）に再現する方法:
//!   キャッシュがキャッシュ済みポインターに対して呼ぶのは IUnknown の vtable スロット
//!   （`clone()` による `AddRef` と `drop` による `Release`）だけである。そこで、独自に参照カウントを持つ
//!   本物の COM ABI 互換オブジェクト（`FakeObj`、IUnknown の vtable を手書きしたもの）を渡す。
//!   キャッシュの本物の `with_snapshot` のミューテックス、本物の `CachedSnapshot::drop`、
//!   本物の「ロック内で AddRef する `get_element_retained`」は、すべて変更なしでこれに対して動く。
//!
//!   `FakeObj` には 2 種類の計測を仕込んである:
//!     - 論理的検出: 参照カウントがすでに 0 以下のときに AddRef/Release が来たら、共有カウンター
//!       `uaf_hits` を増やす（サニタイザーなら検出する UAF）。メモリはマップされたままなので
//!       アサーションは決定的になり、テストプロセスが実際に落ちることはない。
//!     - 毒化（poison）: 参照カウントが 0 になる Release でオブジェクトの vtable ポインターをゴミ値で
//!       上書きする。*次の* AddRef がそれを参照外しすると、プロセスは本物の STATUS_ACCESS_VIOLATION を起こす。
//!       「旧コードはクラッシュする」ことを派手に示すデモで、テストスイートを中断しないよう `#[ignore]` にしてある。
//!
//! `force_interleave` は危険な順序（B が引き当て → A が置換して解放 → B が参照外し）を運任せでなく
//! チャネルで固定するので、BEFORE（修正前）は必ず検出され、AFTER（修正後）は必ず無事に通る。

// 【補足】このファイルの役割: uia/cache.rs のテストモジュール（cache.rs 末尾の
// `#[cfg(test)] #[path = "cache_uaf_repro.rs"] mod cache_uaf_repro;` で取り込まれる）。
// 親モジュールの非公開フィールド（ElementCache.core）や #[cfg(test)] の publish() に直接アクセスできる。
// Windows でのみビルドされる（windows クレートの型を使うため）。
// 検証の柱:
//   1. 修正後の経路（BoundElementCache::get_element_retained）は危険な順序でも UAF 0。
//   2. 修正前の経路（ポインターの素のコピー）は同じ順序で UAF を起こす（＝テストが本当にバグを捕まえられる証明）。
//   3. 多数スレッドでの負荷テストでも UAF 0。
//   4. clear_target や再走査の後も、バインド済みスナップショットは一貫した情報を返し、最後に正しく Release される。

use super::{BoundElementCache, CacheKey, CachedSnapshot, ElementCache, SnapshotKind};
use std::ffi::c_void;
use std::sync::atomic::{AtomicIsize, AtomicU32, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::Arc;
use std::thread;
use windows::core::{Interface, GUID, HRESULT};
use windows::Win32::UI::Accessibility::IUIAutomationElement;

// 【補足】COM の IUnknown の vtable（関数ポインター表）と同じメモリレイアウトの構造体。
// #[repr(C)] で C 言語と同じフィールド順・配置を保証する（Rust の既定ではフィールド順が保証されない）。
// extern "system" は Windows の呼び出し規約（stdcall 等）で関数を定義する指定。
#[repr(C)]
struct FakeVtbl {
    query_interface:
        unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT,
    add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
}

// 【補足】テスト用の偽 COM オブジェクト。先頭に vtable ポインターを置くことで、windows クレートの
// IUIAutomationElement::from_raw() がこれを本物の COM オブジェクトとして扱い、clone/drop で
// 下の fake_add_ref / fake_release を呼ぶ。
#[repr(C)]
struct FakeObj {
    /// MUST be first: IUnknown ABI. The cache reads `*ptr` as the vtable. （必ず先頭に置く: IUnknown の ABI 上、キャッシュは `*ptr` を vtable として読む）
    vtbl: *const FakeVtbl,
    refcount: AtomicIsize,
    /// Shared counter: bumped whenever AddRef/Release touches us while our
    /// refcount is already <= 0 — i.e. a use-after-free.
    ///
    /// 共有カウンター: 参照カウントがすでに 0 以下なのに AddRef/Release が触れたとき（＝解放後使用）に増える。
    uaf_hits: *const AtomicUsize,
    /// When true, Release-to-zero poisons `vtbl` so the next vtable call faults. （true なら、参照カウント 0 になる Release で `vtbl` を毒化し、次の vtable 呼び出しを落とす）
    poison_on_zero: bool,
}

// 【補足】QueryInterface は今回のテストでは使われないので、常に「インターフェース無し」を返すだけ。
unsafe extern "system" fn fake_query_interface(
    _this: *mut c_void,
    _riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    if !ppv.is_null() {
        *ppv = std::ptr::null_mut();
    }
    HRESULT(0x8000_4002u32 as i32) // E_NOINTERFACE （要求されたインターフェースは非対応）
}

// 【補足】AddRef の偽実装。増やす前の値が 0 以下なら「解放済みオブジェクトへの AddRef」なので uaf_hits を数える。
unsafe extern "system" fn fake_add_ref(this: *mut c_void) -> u32 {
    let obj = this as *mut FakeObj;
    let prev = (*obj).refcount.load(Ordering::SeqCst);
    if prev <= 0 {
        (*(*obj).uaf_hits).fetch_add(1, Ordering::SeqCst);
    }
    (*obj).refcount.fetch_add(1, Ordering::SeqCst);
    (prev + 1).max(1) as u32
}

// 【補足】Release の偽実装。減らす前の値が 0 以下なら UAF として数える。実際のメモリ解放はしない
// （解放後の操作を観測し続けるため）。poison_on_zero のときだけ 0 到達で vtable を壊す。
unsafe extern "system" fn fake_release(this: *mut c_void) -> u32 {
    let obj = this as *mut FakeObj;
    let prev = (*obj).refcount.fetch_sub(1, Ordering::SeqCst);
    if prev <= 0 {
        (*(*obj).uaf_hits).fetch_add(1, Ordering::SeqCst);
    }
    let now = prev - 1;
    if now == 0 && (*obj).poison_on_zero {
        // Overwrite the vtable pointer in place. The allocation stays mapped,
        // but the next AddRef will read this garbage and call through it.
        // vtable ポインターをその場で上書きする。メモリ自体はマップされたままだが、
        // 次の AddRef はこのゴミ値を読み、それを経由して呼び出す（＝アクセス違反）。
        let vtbl_slot = std::ptr::addr_of_mut!((*obj).vtbl) as *mut usize;
        vtbl_slot.write(0xD15E_A5ED_DEAD_BEEFusize);
    }
    now.max(0) as u32
}

static VTBL: FakeVtbl = FakeVtbl {
    query_interface: fake_query_interface,
    add_ref: fake_add_ref,
    release: fake_release,
};

/// Allocate a fake COM object with refcount 1 (the single ref the cache "owns",
/// matching the walker's clone()+forget() hand-off). Leaked on purpose: the
/// logical tests must keep the memory mapped to observe post-free touches; the
/// poison test crashes before cleanup would matter.
///
/// 日本語
/// 参照カウント 1（キャッシュが「所有する」1 参照。走査処理の clone()+forget() による受け渡しと一致）の
/// 偽 COM オブジェクトを確保する。意図的にリーク（解放しない）させている。論理テストは解放後の操作を
/// 観測するためメモリをマップしたままにする必要があり、毒化テストは後片付けが問題になる前にクラッシュするため。
fn make_fake(uaf_hits: &'static AtomicUsize, poison_on_zero: bool) -> usize {
    let obj = Box::new(FakeObj {
        vtbl: &VTBL as *const FakeVtbl,
        refcount: AtomicIsize::new(1),
        uaf_hits: uaf_hits as *const AtomicUsize,
        poison_on_zero,
    });
    Box::into_raw(obj) as usize
}

// 【補足】指定したポインター列だけを持つ UIA 種別のスナップショットを作るヘルパー。他の並列配列はダミー値で埋める。
fn snapshot_with(ptrs: Vec<usize>) -> CachedSnapshot {
    let n = ptrs.len();
    CachedSnapshot {
        kind: SnapshotKind::Uia,
        elements: ptrs,
        centers: vec![(0, 0); n],
        rects: vec![None; n],
        msaa_roles: vec![None; n],
        actions: vec![Vec::new(); n],
    }
}

/// Pre-fix accessor, restored verbatim: a bare `usize` copy with NO AddRef
/// under the lock. This is exactly the `get_element_ptr` body deleted by
/// d95b89a1 — the vulnerable path.
///
/// 日本語
/// 修正前のアクセサーをそのまま復元したもの: ロック内で AddRef せず `usize` を素でコピーするだけ。
/// d95b89a1 で削除された `get_element_ptr` の本体そのもので、脆弱な経路である。
/// 【補足】ロックを抜けた瞬間から、別スレッドの Release でポインターが無効になり得るのが問題点。
fn old_get_element_ptr(cache: &ElementCache, pid: u32, hwnd: u64, idx: usize) -> Option<usize> {
    cache
        .core
        .with_snapshot(&CacheKey { pid, hwnd }, |s| {
            s.upgrade()?.elements.get(idx).copied()
        })
        .flatten()
}

/// The mid-action dereference a tool performs: reconstruct the interface from
/// the raw pointer and touch its vtable (AddRef then Release). On a live object
/// this is harmless; on a freed/poisoned one it is the use-after-free.
///
/// 日本語
/// ツールが操作中に行う参照外しを模したもの: 生ポインターからインターフェースを再構築し、vtable に触れる
/// （AddRef してから Release）。生きているオブジェクトなら無害だが、解放済み・毒化済みなら解放後使用になる。
unsafe fn touch_vtable(ptr: usize) {
    let elem: IUIAutomationElement = IUIAutomationElement::from_raw(ptr as *mut c_void);
    let dup = elem.clone(); // AddRef — reads the vtable （AddRef。vtable を読む）
    std::mem::forget(elem); // don't Release the borrowed cache ref （借りているキャッシュの参照は Release しない）
    drop(dup); // Release — reads the vtable again （Release。再び vtable を読む）
}

// 【補足】element_token のレジストリはプロセス全体で共有（global()）されるため、テストごとに
// 別の pid を払い出して、並列実行されるテスト同士が干渉しないようにしている。
static NEXT_PID: AtomicU32 = AtomicU32::new(721_520);
const HWND: u64 = 0x1234;

/// Forced interleave: B looks up the element, THEN A replaces+releases the
/// snapshot, THEN B dereferences. `use_retained` selects the fixed path
/// (`get_element_retained`, AddRef under lock) vs the pre-fix bare path.
/// Returns the number of use-after-free touches observed.
///
/// 日本語
/// 順序を強制したインターリーブ: B が要素を引き当て、次に A がスナップショットを置換・解放し、最後に B が参照外しする。
/// `use_retained` で修正後の経路（`get_element_retained`、ロック内 AddRef）か修正前の素の経路かを選ぶ。
/// 観測された解放後使用の回数を返す。
/// 【補足】順序の固定方法: mpsc チャネル（Java の BlockingQueue に近い）を 2 本使い、
///   1. B が引き当てたら b_looked_up を送信 → A はそれを待ってから置換する。
///   2. A が置換したら a_replaced を送信 → B はそれを待ってから参照外しする。
fn run_forced_interleave(use_retained: bool, poison_on_zero: bool) -> usize {
    let uaf_hits: &'static AtomicUsize = Box::leak(Box::new(AtomicUsize::new(0)));
    let cache = Arc::new(ElementCache::new());
    let pid = NEXT_PID.fetch_add(1, Ordering::Relaxed);

    let ptr = make_fake(uaf_hits, poison_on_zero);
    let sid = cache.publish(pid, HWND, Arc::new(snapshot_with(vec![ptr])));

    let (b_looked_up_tx, b_looked_up_rx) = mpsc::channel::<()>();
    let (a_replaced_tx, a_replaced_rx) = mpsc::channel::<()>();

    let cache_b = cache.clone();
    let worker_b = thread::spawn(move || {
        if use_retained {
            // FIXED path: bind the original snapshot, then retain its object.
            // 修正後の経路: 元のスナップショットにバインドしてから、そのオブジェクトの参照を保持する。
            let binding = cua_driver_core::element_token::global()
                .resolve_bound(
                    pid as i32,
                    &cua_driver_core::element_token::token_for(sid, 0),
                )
                .unwrap()
                .2
                .unwrap();
            let bound = BoundElementCache::from_binding(binding);
            let guard = bound
                .get_element_retained(pid, HWND, 0)
                .expect("element present");
            drop(bound);
            b_looked_up_tx.send(()).unwrap();
            a_replaced_rx.recv().unwrap(); // A has now replaced + released （この時点で A は置換・解放済み）
            unsafe { touch_vtable(guard.as_ptr()) }; // safe: guard holds +1 （安全: ガードが +1 を保持している）
            drop(guard);
        } else {
            // PRE-FIX path: bare pointer, no AddRef.
            // 修正前の経路: 素のポインターで、AddRef しない。
            let raw = old_get_element_ptr(&cache_b, pid, HWND, 0).expect("element present");
            b_looked_up_tx.send(()).unwrap();
            a_replaced_rx.recv().unwrap(); // A has now replaced + released → freed （A が置換・解放済み → 解放された）
            unsafe { touch_vtable(raw) }; // USE-AFTER-FREE （ここで解放後使用が起きる）
        }
    });

    let cache_a = cache.clone();
    let worker_a = thread::spawn(move || {
        b_looked_up_rx.recv().unwrap();
        // get_window_state on the same (pid, hwnd): replace the snapshot. The
        // old snapshot's Drop fires COM Release on `ptr`.
        // 同じ (pid, hwnd) への get_window_state を模して、スナップショットを置き換える。
        // 古いスナップショットの Drop が `ptr` に COM の Release を発行する。
        cache_a.publish(pid, HWND, Arc::new(snapshot_with(vec![])));
        a_replaced_tx.send(()).unwrap();
    });

    worker_a.join().unwrap();
    worker_b.join().unwrap();
    cua_driver_core::element_token::global().clear_pid(pid as i32);
    uaf_hits.load(Ordering::SeqCst)
}

// ---- Regression guards (run in the normal suite) ----------------------------
// 回帰防止テスト（通常のテストスイートで実行される）

/// AFTER: the fixed `get_element_retained` path survives the exact dangerous
/// interleave with zero use-after-free touches.
///
/// 日本語
/// 修正後（AFTER）: 修正済みの `get_element_retained` 経路は、まさにその危険なインターリーブでも
/// 解放後使用 0 回で通る。
#[test]
fn fixed_path_survives_concurrent_replace() {
    let uaf = run_forced_interleave(/* use_retained （修正後の経路） */ true, /* poison （毒化なし） */ false);
    assert_eq!(uaf, 0, "retained path must not touch a released element");
}

/// BEFORE: the pre-fix bare-pointer path deterministically commits a
/// use-after-free under the same interleave. Asserting `> 0` documents the bug
/// the fix closes (this test PASSES — it proves the old code was unsafe).
///
/// 日本語
/// 修正前（BEFORE）: 修正前の素のポインター経路は、同じインターリーブで決定的に解放後使用を起こす。
/// `> 0` をアサートすることで、修正が塞いだバグを記録している（このテストは成功する。旧コードが
/// 危険だったことを証明するテストである）。
/// 【補足】このテストがあることで「再現装置自体が UAF を検出できる」ことが保証され、上の修正後テストの 0 が
/// 「検出漏れ」ではないと言える。
#[test]
fn prefix_path_commits_use_after_free() {
    let uaf = run_forced_interleave(/* use_retained （修正前の経路） */ false, /* poison （毒化なし） */ false);
    assert!(
        uaf > 0,
        "pre-fix path must hit the released element (the UAF)"
    );
}

/// AFTER, under real (unforced) concurrency: hammer get_element_retained +
/// snapshot-replace from many threads in a tight loop; assert zero UAF.
///
/// 日本語
/// 修正後、順序を強制しない実際の並行実行で: 多数のスレッドから get_element_retained とスナップショット置換を
/// 短いループで叩き続け、解放後使用が 0 であることを確認する。
/// 【補足】置換スレッド 3 本と操作スレッド 3 本を 4000 回ずつ回す。latest は最新スナップショット ID を共有する
/// アトミック変数（Release/Acquire の順序付けで、書いた ID を他スレッドが確実に読めるようにする）。
#[test]
fn fixed_path_stress_no_uaf() {
    let uaf_hits: &'static AtomicUsize = Box::leak(Box::new(AtomicUsize::new(0)));
    let cache = Arc::new(ElementCache::new());
    let pid = NEXT_PID.fetch_add(1, Ordering::Relaxed);

    // Seed a snapshot of several elements.
    // 複数要素を持つ初期スナップショットを用意する。
    let seed: Vec<usize> = (0..8).map(|_| make_fake(uaf_hits, false)).collect();
    let sid = cache.publish(pid, HWND, Arc::new(snapshot_with(seed)));
    let latest = Arc::new(AtomicU32::new(sid));

    const ITERS: usize = 4000;
    let mut handles = Vec::new();

    // Replacer threads: continuously run `update` (snapshot replace → Release).
    // 置換スレッド: `update` を繰り返し実行する（スナップショット置換 → Release）。
    for _ in 0..3 {
        let cache_r = cache.clone();
        let latest = latest.clone();
        handles.push(thread::spawn(move || {
            for _ in 0..ITERS {
                let fresh: Vec<usize> = (0..8).map(|_| make_fake(uaf_hits, false)).collect();
                let sid = cache_r.publish(pid, HWND, Arc::new(snapshot_with(fresh)));
                latest.store(sid, Ordering::Release);
            }
        }));
    }

    // Actor threads: lookup-retain-deref-release, the click/type/set_value path.
    // 操作スレッド: 引き当て → 参照保持 → 参照外し → 解放。click / type_text / set_value の経路を模す。
    // 【補足】トークンが既に無効（置換済み）なら resolve_bound が失敗するので、その回は何もしない。
    for _ in 0..3 {
        let latest = latest.clone();
        handles.push(thread::spawn(move || {
            for i in 0..ITERS {
                let token = cua_driver_core::element_token::token_for(
                    latest.load(Ordering::Acquire),
                    i % 8,
                );
                if let Ok((_, _, Some(binding))) =
                    cua_driver_core::element_token::global().resolve_bound(pid as i32, &token)
                {
                    let bound = BoundElementCache::from_binding(binding);
                    if let Some(guard) = bound.get_element_retained(pid, HWND, i % 8) {
                        unsafe { touch_vtable(guard.as_ptr()) };
                    }
                }
            }
        }));
    }

    for h in handles {
        h.join().unwrap();
    }
    cua_driver_core::element_token::global().clear_pid(pid as i32);
    assert_eq!(
        uaf_hits.load(Ordering::SeqCst),
        0,
        "no element may be touched after Release under concurrent replace"
    );
}

// ---- Hard-crash demonstrations (run manually, never in the suite) -----------
// 本当にクラッシュさせるデモ（手動でのみ実行し、テストスイートでは実行しない）
// 【注意: 実装との差異】この見出しの直後の 2 テスト（target_clear_... と resolved_snapshot_...）は
// #[ignore] が付いておらず通常のスイートで実行される回帰テスト。手動実行のデモは末尾の 2 つ（#[ignore] 付き）だけ。

// 【補足】clear_target() で対象を無効化しても、すでに取得済みのバインディングが持つ COM 参照は
// 解放されないこと（参照カウント 1 のまま）、そしてバインディングを drop した時点で初めて 0 になることを検証する。
// トークンの解決（resolve）は clear 直後から失敗する＝新しい操作は受け付けないが、実行中の操作は安全に続けられる。

#[test]
fn target_clear_revokes_token_without_releasing_an_in_flight_com_binding() {
    let hits = Box::leak(Box::new(AtomicUsize::new(0)));
    let ptr = make_fake(hits, false);
    let pid = NEXT_PID.fetch_add(1, Ordering::Relaxed);
    let cache = ElementCache::new();
    let sid = cache.publish(pid, HWND, Arc::new(snapshot_with(vec![ptr])));
    let registry = cua_driver_core::element_token::global();
    let token = cua_driver_core::element_token::token_for(sid, 0);
    let binding = registry
        .resolve_bound(pid as i32, &token)
        .unwrap()
        .2
        .unwrap();
    cache.clear_target(pid, HWND);
    assert!(registry.resolve(pid as i32, &token).is_err());
    assert_eq!(cache.element_count(pid, HWND), 0);
    assert_eq!(
        unsafe { (*(ptr as *const FakeObj)).refcount.load(Ordering::SeqCst) },
        1
    );
    drop(binding);
    assert_eq!(
        unsafe { (*(ptr as *const FakeObj)).refcount.load(Ordering::SeqCst) },
        0
    );
    assert_eq!(hits.load(Ordering::SeqCst), 0);
}

// 【補足】バインド後にスナップショットが別内容（MSAA 種別・別座標・別アクション）で置き換えられても、
// バインド済みビューは元のスナップショットのポインター・種類・座標・矩形・アクションを一貫して返すことを検証する。
// 情報が新旧混在すると「古い要素のポインターに新しい座標でクリック」のような誤操作になるため重要。
// 末尾では参照カウントを確認し、retained → bound の順に drop すると最終的に 0 になる（リークも二重解放も無い）ことを見る。
#[test]
fn resolved_snapshot_keeps_pointer_kind_geometry_and_actions_together() {
    let hits = Box::leak(Box::new(AtomicUsize::new(0)));
    let first = make_fake(hits, false);
    let second = make_fake(hits, false);
    let pid = NEXT_PID.fetch_add(1, Ordering::Relaxed);
    let cache = ElementCache::new();
    let mut a = snapshot_with(vec![first]);
    a.centers[0] = (10, 20);
    a.rects[0] = Some((1, 2, 19, 38));
    a.actions[0] = vec!["first-action".into()];
    let sid = cache.publish(pid, HWND, Arc::new(a));
    let registry = cua_driver_core::element_token::global();
    let token = cua_driver_core::element_token::token_for(sid, 0);
    let binding = registry
        .resolve_bound(pid as i32, &token)
        .unwrap()
        .2
        .unwrap();
    let bound = BoundElementCache::from_binding(binding);
    let mut b = snapshot_with(vec![second]);
    b.kind = SnapshotKind::Msaa;
    b.centers[0] = (90, 100);
    b.msaa_roles[0] = Some(0x38);
    b.actions[0] = vec!["replacement-action".into()];
    cache.publish(pid, HWND, Arc::new(b));
    assert!(registry.resolve(pid as i32, &token).is_err());
    let retained = bound.get_element_retained(pid, HWND, 0).unwrap();
    assert_eq!(retained.as_ptr(), first);
    assert!(retained.is_uia());
    assert_eq!(bound.get_element_center(pid, HWND, 0), Some((10, 20)));
    assert_eq!(bound.get_element_rect(pid, HWND, 0), Some((1, 2, 19, 38)));
    assert!(matches!(
        bound.get_element_kind_and_role(pid, HWND, 0),
        Some((SnapshotKind::Uia, None))
    ));
    assert_eq!(
        bound.get_element_actions(pid, HWND, 0),
        Some(vec!["first-action".into()])
    );
    assert!(bound.get_element_center(pid, HWND + 1, 0).is_none());
    registry.clear_pid(pid as i32);
    drop(retained);
    assert_eq!(
        unsafe { (*(first as *const FakeObj)).refcount.load(Ordering::SeqCst) },
        1
    );
    drop(bound);
    assert_eq!(
        unsafe { (*(first as *const FakeObj)).refcount.load(Ordering::SeqCst) },
        0
    );
    assert_eq!(
        unsafe {
            (*(second as *const FakeObj))
                .refcount
                .load(Ordering::SeqCst)
        },
        0
    );
    assert_eq!(hits.load(Ordering::SeqCst), 0);
}

/// BEFORE (real fault): the pre-fix path takes a genuine
/// STATUS_ACCESS_VIOLATION. Poison-on-zero makes the otherwise heap-reuse-
/// dependent UAF deterministic. Run with:
///   cargo test -p platform-windows -- --ignored --exact \
///     uia::cache::cache_uaf_repro::prefix_path_real_access_violation
/// EXPECTED: the test process crashes (exception 0xC0000005); it does NOT
/// print "test result: ok".
///
/// 日本語
/// 修正前（実際の異常終了）: 修正前の経路は本物の STATUS_ACCESS_VIOLATION を起こす。毒化（poison-on-zero）に
/// より、本来ならヒープの再利用状況に依存する UAF を決定的にしている。実行方法:
///   cargo test -p platform-windows -- --ignored --exact \
///     uia::cache::cache_uaf_repro::prefix_path_real_access_violation
/// 期待結果: テストプロセスがクラッシュする（例外 0xC0000005）。"test result: ok" は表示されない。
#[test]
#[ignore]
fn prefix_path_real_access_violation() {
    let uaf = run_forced_interleave(/* use_retained （修正前の経路） */ false, /* poison （毒化あり） */ true);
    // Unreachable in practice — the dereference of the poisoned vtable faults.
    // 実際にはここには到達しない。毒化した vtable の参照外しで異常終了する。
    println!("SURVIVED unexpectedly (uaf_hits={uaf})");
}

/// AFTER (control): the same poison-on-zero setup, but the retained guard keeps
/// the refcount above zero during the dereference, so the vtable is never
/// poisoned while in use. EXPECTED: clean exit, prints the survival line.
///
/// 日本語
/// 修正後（対照実験）: 同じ毒化の設定だが、保持ガードが参照外しの間ずっと参照カウントを 0 より大きく保つので、
/// 使用中に vtable が毒化されることはない。期待結果: 正常終了し、生存を示す行を表示する。
#[test]
#[ignore]
fn fixed_path_no_access_violation() {
    let uaf = run_forced_interleave(/* use_retained （修正後の経路） */ true, /* poison （毒化あり） */ true);
    assert_eq!(uaf, 0);
    println!("SURVIVED as expected (uaf_hits={uaf})");
}
