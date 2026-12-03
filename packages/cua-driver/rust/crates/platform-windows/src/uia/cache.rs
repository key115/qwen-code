//! Immutable UIA/MSAA snapshots owned by element-token bindings. The latest
//! target directory contains weak references, so invalidation releases native
//! pointers when the final in-flight action drops its bound snapshot.
//!
//! 要素トークンのバインディングが所有する、不変の UIA または MSAA スナップショット。
//! 対象ごとの最新スナップショットの一覧には弱参照を格納する。無効化後、実行中の最後の
//! 操作がバインド済みスナップショットを手放した時点で、ネイティブポインターを解放できる。

// 【補足】このファイルの役割: get_window_state でアクセシビリティツリーを走査したとき得た
// UI 要素（UIA の IUIAutomationElement / MSAA の IAccessible という COM オブジェクト）への
// ポインターを、element_index（エージェントが「[12] をクリック」のように指定する番号）と対応付けて保存する。
// 後続の click / set_value などは、この番号から COM ポインターを引き当てて UIA 操作を行う。
// 所有関係のポイント:
//   1. update_for_session() がスナップショット（CachedSnapshot）を Arc（参照カウント付き共有ポインター）で作る。
//   2. 強参照は core の element_token レジストリ（要素トークンのバインディング）が持ち、
//      このキャッシュ（ElementCache）は Weak（弱参照。Java の WeakReference に近い）だけを持つ。
//   3. 操作中のツールは BoundElementCache 経由でバインディングを保持するので、その間はスナップショットが生き続ける。
//   4. 最後の Arc が drop されると CachedSnapshot::drop が COM の Release を呼び、ネイティブ側のメモリを解放する。
// これにより「再走査で古いスナップショットが捨てられたのに、実行中の操作がそのポインターを使う」
// という解放後使用（use-after-free）を防ぐ（回帰テストは cache_uaf_repro.rs）。
// COM の参照カウントは Rust の所有権とは別管理なので、from_raw / clone / mem::forget の組み合わせで
// AddRef と Release の回数を手動で合わせている点に注意。

use super::UiaNode;
use cua_driver_core::element_cache::ElementCacheCore;
use cua_driver_core::element_token::{ResolvedElement, SnapshotBinding};
use std::sync::{Arc, Weak};
use windows::core::Interface;
use windows::Win32::UI::Accessibility::{IAccessible, IUIAutomationElement};

/// An extra COM reference for an action that can outlive its snapshot view.
///
/// スナップショットのビューよりも長く続く操作のために、COM の参照を一つ余分に保持する。
pub struct RetainedElement {
    ptr: usize,
    kind: SnapshotKind,
}

impl RetainedElement {
    /// The raw COM vtable pointer, valid for as long as this guard is held.
    ///
    /// このガードを保持している間だけ有効な、生の COM vtable ポインター。
    pub fn as_ptr(&self) -> usize {
        self.ptr
    }

    /// True when the retained pointer is an `IUIAutomationElement` (the UIA
    /// path), not an MSAA `IAccessible`. `ScrollItemPattern::ScrollIntoView`
    /// only applies to UIA elements, so the scroll-into-view recovery gates on
    /// this before casting the pointer as a UIA interface.
    ///
    /// 保持しているポインターが MSAA の `IAccessible` ではなく、UIA 経路の `IUIAutomationElement` なら
    /// 真。`ScrollItemPattern::ScrollIntoView` は UIA 要素にのみ適用できるため、スクロールで
    /// 表示領域に戻す処理は、UIA インターフェースにキャストする前にこの値を確認する。
    pub fn is_uia(&self) -> bool {
        matches!(self.kind, SnapshotKind::Uia)
    }
}

// `ptr` is a `usize` and `kind` is a plain `Copy` enum, so this is already
// `Send`; it's moved into / created inside `spawn_blocking` closures exactly
// like the bare `usize` it replaces. COM refcounting (`AddRef`/`Release`) is
// `InterlockedIncrement`-based and thread-safe, so the guard is safe to carry.
// `ptr` は `usize` で、`kind` は単純な `Copy` 列挙型なので、この型はすでに `Send` である。
// 置き換え前の素の `usize` と同様に、`spawn_blocking` のクロージャーに移すか、その内部で
// 作成する。COM の参照カウント（`AddRef` と `Release`）は `InterlockedIncrement` に
// 基づきスレッドセーフなので、ガードを安全にスレッド間で受け渡せる。

impl Drop for RetainedElement {
    fn drop(&mut self) {
        if self.ptr == 0 {
            return;
        }
        // Balance the AddRef taken in `get_element_retained`, releasing via the
        // same kind-appropriate vtable that `CachedSnapshot::drop` uses.
        // `get_element_retained` で行った AddRef と対応する Release を、
        // `CachedSnapshot::drop` と同じ、種類に合った vtable から呼ぶ。
        unsafe {
            match self.kind {
                SnapshotKind::Uia => {
                    let iface: IUIAutomationElement =
                        IUIAutomationElement::from_raw(self.ptr as *mut _);
                    drop(iface);
                }
                SnapshotKind::Msaa => {
                    let iface: IAccessible = IAccessible::from_raw(self.ptr as *mut _);
                    drop(iface);
                }
            }
        }
    }
}

// 【補足】キャッシュのキー。どのプロセス（pid）のどのウィンドウ（hwnd）のスナップショットかを表す。
// derive(Hash, Eq) により HashMap のキーとして使える（Java の equals/hashCode 自動生成に相当）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CacheKey {
    pub pid: u32,
    pub hwnd: u64,
}

/// Which COM interface the cached pointers reference. Determines the
/// `from_raw` cast `Drop` performs and the dispatch path the click tool
/// takes when an element is invoked.
///
/// キャッシュしたポインターの参照先となる COM インターフェースの種類。`Drop` が
/// 行う `from_raw` のキャストと、クリックツールが要素のアクションを実行するときの経路を決める。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SnapshotKind {
    /// `element_ptr` values are `IUIAutomationElement` pointers; click
    /// tool tries Invoke/Toggle/SelectionItem/ExpandCollapse patterns.
    ///
    /// `element_ptr` の値は `IUIAutomationElement` のポインター。クリックツールは
    /// Invoke、Toggle、SelectionItem、ExpandCollapse の各パターンを試す。
    Uia,
    /// `element_ptr` values are `IAccessible` pointers (MSAA fallback for
    /// SAL/VCL classes); click tool dispatches via `accDoDefaultAction`
    /// for invoke, right-edge SendInput for expand.
    ///
    /// `element_ptr` の値は `IAccessible` のポインターで、SAL や VCL クラスで
    /// の MSAA 代替経路に使う。クリックツールは既定のアクションを
    /// `accDoDefaultAction` で実行し、展開時は右端への SendInput を使う。
    Msaa,
}

// 【補足】1 回のツリー走査結果。各 Vec は同じ添字（element_index）で揃えた並列配列になっている。
// 生成後は変更しない（不変）ので、複数スレッドから読むだけなら安全。
pub struct CachedSnapshot {
    pub kind: SnapshotKind,
    /// element_index → raw COM pointer (retained).
    ///
    /// element_index と保持済みの生の COM ポインターの対応。
    pub elements: Vec<usize>,
    /// element_index → screen-coordinate center (captured at walk time).
    ///
    /// element_index と、ツリー走査時に記録した要素の中心の画面座標との対応。
    pub centers: Vec<(i32, i32)>,
    /// element_index → screen-coordinate rect (l, t, r, b). `None` when
    /// the element didn't report a meaningful bounding box.
    ///
    /// element_index と、画面座標における矩形（左、上、右、
    /// 下）の対応。要素が有効な境界を報告しなかった場合は `None`。
    pub rects: Vec<Option<(i32, i32, i32, i32)>>,
    /// element_index → MSAA role code (`Some` for MSAA-walked entries,
    /// `None` for UIA-walked entries). The click tool reads this to gate
    /// right-edge dispatch on `ROLE_SYSTEM_BUTTONDROPDOWN` etc.
    ///
    /// element_index と MSAA のロールコードの対応。MSAA で走査したエントリは `Some`、
    /// UIA で走査したエントリは `None`。クリックツールはこの値を読み、
    /// `ROLE_SYSTEM_BUTTONDROPDOWN` などの要素にだけ右端への入力を送る。
    pub msaa_roles: Vec<Option<i32>>,
    /// element_index → semantic actions advertised by the captured provider.
    ///
    /// element_index と、取得時にプロバイダーが対応を表明した意味上のアクションの対応。
    pub actions: Vec<Vec<String>>,
}

// 【補足】スナップショットが最後に破棄されるとき、保持していた COM ポインターごとに Release する。
// from_raw で windows クレートのインターフェース型に包み直し、その drop で Release が呼ばれる仕組み。
// 種類（UIA/MSAA）を間違えると別の vtable で Release してしまうため kind で分岐している。
impl Drop for CachedSnapshot {
    fn drop(&mut self) {
        for ptr in &self.elements {
            if *ptr == 0 {
                continue;
            }
            unsafe {
                match self.kind {
                    SnapshotKind::Uia => {
                        let iface: IUIAutomationElement =
                            IUIAutomationElement::from_raw(*ptr as *mut _);
                        drop(iface);
                    }
                    SnapshotKind::Msaa => {
                        let iface: IAccessible = IAccessible::from_raw(*ptr as *mut _);
                        drop(iface);
                    }
                }
            }
        }
    }
}

// 【補足】(pid, hwnd) ごとの「最新スナップショット」への弱参照を持つキャッシュ。
// 強参照を持たないので、clear_target や再走査で古いスナップショットへの参照が外れれば、
// 実行中の操作が無くなった時点で COM ポインターが解放される。
pub struct ElementCache {
    core: ElementCacheCore<CacheKey, Weak<CachedSnapshot>>,
}

impl ElementCache {
    pub fn new() -> Self {
        Self {
            core: ElementCacheCore::new(),
        }
    }

    /// Update the snapshot for (pid, hwnd) with the actionable elements
    /// from a UIA walk. Mirrors `update_msaa` for the MSAA path.
    ///
    /// UIA の走査で得た操作可能な要素を使い、(pid, hwnd) の
    /// スナップショットを更新する。MSAA 経路の `update_msaa` に対応する。
    pub fn update(&self, pid: u32, hwnd: u64, nodes: &[UiaNode]) -> u32 {
        self.update_for_session(pid, hwnd, nodes, SnapshotKind::Uia, None)
    }

    /// Same as `update` but tags the snapshot as MSAA so Drop releases the
    /// pointers as `IAccessible` and the click tool routes through the
    /// MSAA dispatch path.
    ///
    /// `update` と同じ処理で、スナップショットの種類を MSAA に設定する。これにより Drop は
    /// `IAccessible` としてポインターを解放し、クリックツールも MSAA の配送経路を使う。
    pub fn update_msaa(&self, pid: u32, hwnd: u64, nodes: &[UiaNode]) -> u32 {
        self.update_for_session(pid, hwnd, nodes, SnapshotKind::Msaa, None)
    }

    // 【補足】UIA/MSAA 共通の更新処理。session はエージェントのセッション ID（無ければ None）。
    // 手順:
    //   1. element_index を持つ（操作可能な）ノードだけを抽出する。
    //   2. ポインター・中心座標・矩形・MSAA ロール・アクションを同じ順序の Vec に詰め替える。
    //   3. Arc で包み、publish_for_session() でトークンレジストリとキャッシュに登録する。
    // 戻り値の u32 はスナップショット ID（snapshot_id）で、ツール結果としてエージェントに返される【推測】。
    pub fn update_for_session(
        &self,
        pid: u32,
        hwnd: u64,
        nodes: &[UiaNode],
        kind: SnapshotKind,
        session: Option<&str>,
    ) -> u32 {
        let actionable: Vec<&UiaNode> =
            nodes.iter().filter(|n| n.element_index.is_some()).collect();
        let elements: Vec<usize> = actionable.iter().map(|n| n.element_ptr).collect();
        let centers: Vec<(i32, i32)> = actionable
            .iter()
            .map(|n| (n.center_x, n.center_y))
            .collect();
        let rects: Vec<Option<(i32, i32, i32, i32)>> = actionable.iter().map(|n| n.rect).collect();
        let msaa_roles: Vec<Option<i32>> = actionable.iter().map(|n| n.msaa_role).collect();
        let actions = actionable.iter().map(|node| node.actions.clone()).collect();
        let snapshot = Arc::new(CachedSnapshot {
            kind,
            elements,
            centers,
            rects,
            msaa_roles,
            actions,
        });
        self.publish_for_session(pid, hwnd, snapshot, session)
    }

    #[cfg(test)]
    fn publish(&self, pid: u32, hwnd: u64, snapshot: Arc<CachedSnapshot>) -> u32 {
        self.publish_for_session(pid, hwnd, snapshot, None)
    }

    // 【補足】強参照（snapshot.clone()）を core の element_token グローバルレジストリへ渡し、
    // このキャッシュには Arc::downgrade() で作った弱参照だけを入れる。所有権を一箇所に集めるための設計。
    fn publish_for_session(
        &self,
        pid: u32,
        hwnd: u64,
        snapshot: Arc<CachedSnapshot>,
        session: Option<&str>,
    ) -> u32 {
        let id = cua_driver_core::element_token::global().register_snapshot_payload_for_session(
            pid as i32,
            hwnd as u32,
            0..snapshot.elements.len(),
            snapshot.clone(),
            session,
        );
        self.core
            .insert(CacheKey { pid, hwnd }, Arc::downgrade(&snapshot));
        id
    }

    // 【補足】対象ウィンドウの「現在のスナップショット」を無効化する（トークンレジストリ側とキャッシュ側の両方）。
    // ウィンドウが閉じた・内容が大きく変わったときなどに呼ばれる【推測】。
    pub fn clear_target(&self, pid: u32, hwnd: u64) {
        cua_driver_core::element_token::global().clear_current_target(pid as i32, hwnd as u32);
        self.core.remove(&CacheKey { pid, hwnd });
    }

    pub fn element_count(&self, pid: u32, hwnd: u64) -> usize {
        self.core
            .with_snapshot(&CacheKey { pid, hwnd }, |s| {
                s.upgrade().map_or(0, |s| s.elements.len())
            })
            .unwrap_or(0)
    }
}

// 【補足】特定のスナップショットに「バインド」された読み取り用ビュー。ツールは要素トークンを解決した
// ResolvedElement からこれを作り、操作中ずっとバインディング（＝スナップショットへの強参照）を保持する。
// こうすることで、操作の途中で別の get_window_state が走ってキャッシュが更新されても、
// 古いスナップショットの COM ポインターが解放されずに使い続けられる。
#[derive(Clone)]
pub struct BoundElementCache {
    binding: Option<SnapshotBinding>,
}

impl BoundElementCache {
    pub fn from_resolved(resolved: &ResolvedElement) -> Self {
        Self {
            binding: resolved.binding(),
        }
    }

    pub fn from_binding(binding: SnapshotBinding) -> Self {
        Self {
            binding: Some(binding),
        }
    }

    fn with_snapshot<R>(
        &self,
        key: &CacheKey,
        read: impl FnOnce(&CachedSnapshot) -> R,
    ) -> Option<R> {
        self.binding
            .as_ref()?
            .with_payload(key.pid as i32, key.hwnd as u32, read)
    }

    /// Retain from the bound snapshot, including its original interface kind.
    ///
    /// バインド済みスナップショットから、元の
    /// インターフェースの種類を保ったまま参照を保持する。
    pub fn get_element_retained(
        &self,
        pid: u32,
        hwnd: u64,
        element_index: usize,
    ) -> Option<RetainedElement> {
        self.with_snapshot(&CacheKey { pid, hwnd }, |s| {
            let ptr = s.elements.get(element_index).copied()?;
            if ptr != 0 {
                // The immutable binding owns the original COM reference.
                // 元の COM 参照の所有者は、不変のバインディングである。
                unsafe {
                    match s.kind {
                        SnapshotKind::Uia => {
                            let iface: IUIAutomationElement =
                                IUIAutomationElement::from_raw(ptr as *mut _);
                            let dup = iface.clone(); // AddRef → +1 （AddRef で参照カウント +1）
                            std::mem::forget(iface); // don't Release cache's ref （キャッシュ側の参照を Release しない）
                            std::mem::forget(dup); // guard owns the +1
                                                   // clone による AddRef で参照カウントを1増やす。
                                                   // iface の破棄によってキャッシュ側の参照を解放しないようにする。
                                                   // 追加した1参照はガードが所有する。
                        }
                        SnapshotKind::Msaa => {
                            let iface: IAccessible = IAccessible::from_raw(ptr as *mut _);
                            let dup = iface.clone();
                            std::mem::forget(iface);
                            std::mem::forget(dup);
                        }
                    }
                }
            }
            Some(RetainedElement { ptr, kind: s.kind })
        })
        .flatten()
    }

    pub fn get_element_center(
        &self,
        pid: u32,
        hwnd: u64,
        element_index: usize,
    ) -> Option<(i32, i32)> {
        self.with_snapshot(&CacheKey { pid, hwnd }, |s| {
            s.centers.get(element_index).copied()
        })
        .flatten()
    }

    /// Focus a cached UIA element without activating its top-level window.
    /// The caller owns the no-activation guard for background delivery.
    ///
    /// トップレベルウィンドウをアクティブにせず、キャッシュ済みの UIA 要素にフォーカスを
    /// 移す。バックグラウンド配送でのアクティブ化を防ぐガードは呼び出し元が所有する。
    pub fn focus_element(&self, pid: u32, hwnd: u64, element_index: usize) -> anyhow::Result<()> {
        let retained = self
            .get_element_retained(pid, hwnd, element_index)
            .ok_or_else(|| anyhow::anyhow!("element [{element_index}] is not in the UIA cache"))?;
        if !retained.is_uia() {
            anyhow::bail!("element [{element_index}] is an MSAA element, not a UIA element");
        }
        let ptr = retained.as_ptr();
        let element: IUIAutomationElement =
            unsafe { IUIAutomationElement::from_raw(ptr as *mut _) };
        let result = unsafe { element.SetFocus() };
        // `retained` owns the AddRef; `from_raw` borrows that same pointer.
        // `retained` が AddRef した分を所有し、`from_raw` は同じポインターを借用する。
        std::mem::forget(element);
        result.map_err(|e| anyhow::anyhow!("UIA SetFocus failed: {e}"))
    }

    // 【補足】要素が現在キーボードフォーカスを持っているかを UIA に問い合わせる。MSAA 要素や取得失敗時は None。
    // focus_element() と同様、from_raw で借りたポインターは mem::forget して Release しない（所有者は retained）。
    pub fn element_has_keyboard_focus(
        &self,
        pid: u32,
        hwnd: u64,
        element_index: usize,
    ) -> Option<bool> {
        let retained = self.get_element_retained(pid, hwnd, element_index)?;
        if !retained.is_uia() {
            return None;
        }
        let element: IUIAutomationElement =
            unsafe { IUIAutomationElement::from_raw(retained.as_ptr() as *mut _) };
        let focused = unsafe { element.CurrentHasKeyboardFocus() }
            .ok()
            .map(|value| value.as_bool());
        std::mem::forget(element);
        focused
    }

    /// Cached screen rect for the element. Used by the click tool to
    /// compute the right-edge dispatch point for `action:"expand"` on
    /// MSAA BUTTONDROPDOWN.
    ///
    /// キャッシュ済みの要素の画面上の矩形。クリックツールは MSAA の
    /// BUTTONDROPDOWN に対する `action:"expand"` の送信先を右端に決めるために使う。
    pub fn get_element_rect(
        &self,
        pid: u32,
        hwnd: u64,
        element_index: usize,
    ) -> Option<(i32, i32, i32, i32)> {
        self.with_snapshot(&CacheKey { pid, hwnd }, |s| {
            s.rects.get(element_index).copied().flatten()
        })
        .flatten()
    }

    /// Kind + MSAA role for the element. `(Msaa, Some(0x38))` identifies a
    /// MSAA BUTTONDROPDOWN; click tool routes `action:"expand"` to
    /// right-edge SendInput for these.
    ///
    /// 要素の種類と MSAA ロール。`(Msaa, Some(0x38))` は MSAA の BUTTONDROPDOWN を示す。
    /// クリックツールはこうした要素の `action:"expand"` を右端への SendInput に振り分ける。
    pub fn get_element_kind_and_role(
        &self,
        pid: u32,
        hwnd: u64,
        element_index: usize,
    ) -> Option<(SnapshotKind, Option<i32>)> {
        self.with_snapshot(&CacheKey { pid, hwnd }, |s| {
            let role = s.msaa_roles.get(element_index).copied().flatten();
            Some((s.kind, role))
        })
        .flatten()
    }

    pub fn get_element_actions(
        &self,
        pid: u32,
        hwnd: u64,
        element_index: usize,
    ) -> Option<Vec<String>> {
        self.with_snapshot(&CacheKey { pid, hwnd }, |snapshot| {
            snapshot.actions.get(element_index).cloned()
        })
        .flatten()
    }
}

impl Default for ElementCache {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
#[path = "cache_uaf_repro.rs"]
mod cache_uaf_repro;
