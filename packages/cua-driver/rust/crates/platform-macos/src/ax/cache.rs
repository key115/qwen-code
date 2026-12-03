//! Native AX snapshots owned by element-token bindings. The per-target directory
//! holds weak references; only current tokens and resolved actions keep payloads
//! alive. Walked pointers transfer their extra CFRetain into CachedSnapshot.
//!
//! 要素トークンのバインディングが所有するネイティブ AX スナップショット。対象ごとの
//! 一覧は弱参照を保持し、現在のトークンと解決済みのアクションだけが実体の寿命を延ばす。
//! ツリーの走査時にポインターへ追加した CFRetain の所有権は CachedSnapshot に移る。

// 【補足】このファイルの役割: get_window_state で走査した AX 要素（element_index → AXUIElementRef）を保持し、
// 後続の click / set_value / type_text などのツールが「トークン」から実際の AX 要素を取り出せるようにする。
// - 生成側: tools/get_window_state.rs が ElementCache::prepare() → publish_for_session() で登録する
// - 利用側: tools/set_value.rs や tools/perform_secondary_action.rs が BoundElementCache 経由で
//   get_element_retained() を呼び、要素を参照保持（CFRetain）したまま操作する
// 実体の所有権は cua-driver-core の element_token レジストリ（トークン→スナップショット）が持ち、
// このキャッシュは Weak（弱参照）だけを持つ。Weak は Java の WeakReference に近く、
// 他に強い参照（Arc）が残っていなければ実体は解放される。
// CF オブジェクトの参照カウントを手動で管理するため、解放漏れ・解放済み参照（use-after-free）を
// 防ぐ設計が中心になっている。
use super::bindings::AXUIElementRef;
use super::tree::AXNode;
use core_foundation::base::{CFRelease, CFRetain, CFTypeRef};
use cua_driver_core::element_cache::ElementCacheCore;
use cua_driver_core::element_token::{ResolvedElement, SnapshotBinding};
use std::sync::{Arc, Weak};

/// An extra retain for an action that can outlive its resolved snapshot view.
///
/// 解決済みのスナップショットのビューよりも長く続く操作のために、参照をもう一つ保持する。
pub struct RetainedElement(usize);

impl RetainedElement {
    /// The raw pointer, valid for as long as this guard is held.
    ///
    /// このガードが保持されている間だけ有効な生ポインター。
    pub fn as_ptr(&self) -> usize {
        self.0
    }
}

// The raw AXUIElementRef is already shuttled across threads as a `usize` into
// `spawn_blocking`; wrapping it in a retain guard doesn't change that, and CF
// reference counting is thread-safe, so the guard is safe to Send.
// 生の AXUIElementRef はすでに `usize` としてスレッドをまたいで `spawn_blocking` に
// 渡している。参照を保持するガードで包んでもその性質は変わらず、CF の
// 参照カウントはスレッドセーフなので、ガードを安全に Send として扱える。
// 【補足】Send は「別スレッドへ移動してよい」ことを示す Rust のマーカートレイト。コンパイラが自動で
// 判断できない場合に `unsafe impl` で開発者が安全性を宣言する。
unsafe impl Send for RetainedElement {}

impl Drop for RetainedElement {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe { CFRelease(self.0 as AXUIElementRef as CFTypeRef) };
        }
    }
}

/// Key for the element cache.
///
/// 要素キャッシュのキー。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CacheKey {
    pub pid: i32,
    pub window_id: u32,
}

/// Cached snapshot for one (pid, window_id) pair.
///
/// 一つの (pid, window_id) の組に対応するキャッシュ済みスナップショット。
pub struct CachedSnapshot {
    /// element_index → raw AXUIElementRef pointer (retained, as usize for Send).
    ///
    /// element_index と、保持済みの生の AXUIElementRef ポインターの
    /// 対応。スレッド間で渡せるよう usize で格納する。
    pub elements: Vec<usize>,
}

impl Drop for CachedSnapshot {
    fn drop(&mut self) {
        // Release the extra CFRetain that walk_element added for each cached ptr.
        // キャッシュした各ポインターについて、
        // walk_element が追加した CFRetain の参照を解放する。
        for ptr in &self.elements {
            if *ptr != 0 {
                unsafe { CFRelease(*ptr as AXUIElementRef as CFTypeRef) };
            }
        }
    }
}

/// Global element cache.
///
/// グローバルな要素キャッシュ。
pub struct ElementCache {
    core: ElementCacheCore<CacheKey, Weak<CachedSnapshot>>,
}

impl ElementCache {
    pub fn new() -> Self {
        Self {
            core: ElementCacheCore::new(),
        }
    }

    /// Replace the snapshot for (pid, window_id) with the nodes from a fresh walk.
    ///
    /// (pid, window_id) のスナップショットを、直近の走査で得たノードで置き換える。
    pub fn update(&self, pid: i32, window_id: u32, nodes: &[AXNode]) -> u32 {
        self.publish(pid, window_id, Self::prepare(nodes))
    }

    // 【補足】走査結果のうち element_index を持つ（操作可能な）ノードのポインタだけを、インデックス順に
    // 並べたスナップショットを作る。まだ登録はしないので、後で publish するか破棄（drop）するかを選べる。
    pub fn prepare(nodes: &[AXNode]) -> Arc<CachedSnapshot> {
        let elements: Vec<usize> = nodes
            .iter()
            .filter(|n| n.element_index.is_some())
            .map(|n| n.element_ptr)
            .collect();
        Arc::new(CachedSnapshot { elements })
    }

    pub fn publish(&self, pid: i32, window_id: u32, snapshot: Arc<CachedSnapshot>) -> u32 {
        self.publish_for_session(pid, window_id, snapshot, None)
    }

    // 【補足】スナップショットをトークンレジストリに登録し（強参照はレジストリ側が持つ）、
    // このキャッシュには弱参照を入れる。戻り値はスナップショット ID で、token_for(id, index) で
    // 各要素のトークン文字列を作るのに使う。session を渡すとセッション終了時にまとめて破棄される。
    pub fn publish_for_session(
        &self,
        pid: i32,
        window_id: u32,
        snapshot: Arc<CachedSnapshot>,
        session: Option<&str>,
    ) -> u32 {
        let id = cua_driver_core::element_token::global().register_snapshot_payload_for_session(
            pid,
            window_id,
            0..snapshot.elements.len(),
            snapshot.clone(),
            session,
        );
        self.core
            .insert(CacheKey { pid, window_id }, Arc::downgrade(&snapshot));
        id
    }

    /// Number of indexed elements for (pid, window_id), or 0 if not cached.
    ///
    /// (pid, window_id) に対してインデックスが付いた要素の数。キャッシュになければ 0。
    pub fn element_count(&self, pid: i32, window_id: u32) -> usize {
        self.core
            .with_snapshot(&CacheKey { pid, window_id }, |s| {
                s.upgrade().map_or(0, |s| s.elements.len())
            })
            .unwrap_or(0)
    }

    // 【補足】対象ウィンドウのトークンを失効させ、キャッシュからも外す。強参照がなくなれば
    // CachedSnapshot の Drop で AX 要素の参照も解放される。
    pub fn clear_target(&self, pid: i32, window_id: u32) {
        cua_driver_core::element_token::global().clear_current_target(pid, window_id);
        self.core.remove(&CacheKey { pid, window_id });
    }
}

// 【補足】トークン解決時に得た「特定のスナップショットへの結び付き（SnapshotBinding）」を保持する。
// 解決後に新しい get_window_state でスナップショットが差し替わっても、操作は解決時のスナップショットの
// 要素を対象にできる（別の要素を誤って操作しないため）。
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
            .with_payload(key.pid as i32, key.window_id as u32, read)
    }

    /// Retain from this immutable snapshot, never from a newer window snapshot.
    ///
    /// 参照を保持する対象はこの不変のスナップショットから取得し、
    /// その後のウィンドウスナップショットからは取得しない。
    pub fn get_element_retained(
        &self,
        pid: i32,
        window_id: u32,
        element_index: usize,
    ) -> Option<RetainedElement> {
        self.with_snapshot(&CacheKey { pid, window_id }, |s| {
            let ptr = s.elements.get(element_index).copied()?;
            if ptr != 0 {
                // The binding owns the snapshot throughout this retain.
                // 参照を保持するこの処理の間、バインディングがスナップショットを所有する。
                unsafe { CFRetain(ptr as AXUIElementRef as CFTypeRef) };
            }
            Some(RetainedElement(ptr))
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
mod tests {
    use super::*;
    use core_foundation::base::{CFGetRetainCount, CFRetain, TCFType};
    use core_foundation::string::CFString;

    // An AXNode carrying a raw CFTypeRef pointer as if it were an element.
    // A long, dynamic string is heap-allocated (not a tagged-pointer CFString),
    // so CFGetRetainCount is reliable.
    //
    // 日本語
    // 生の CFTypeRef ポインタを AX 要素の代わりに持たせた AXNode を作る。
    // 長い動的文字列はヒープに確保される（短い文字列のようにポインタ自体に値を埋め込む
    // tagged-pointer の CFString にならない）ので、CFGetRetainCount で参照カウントを正しく測れる。
    // 【補足】実際の AX 要素は macOS の画面がないと作れないため、CFString を代用品にしている。
    fn node_with_ptr(ptr: usize) -> AXNode {
        AXNode {
            element_index: Some(0),
            role: String::new(),
            title: None,
            value: None,
            description: None,
            identifier: None,
            rich_text: None,
            url: None,
            title_ui_element: None,
            selectable: false,
            table_row: false,
            help: None,
            actions: Vec::new(),
            element_ptr: ptr,
            identity: None,
            depth: 0,
            parent_element_index: None,
            frame: None,
            value_state: None,
            value_description: None,
            min_value: None,
            max_value: None,
            enabled: None,
            selected: None,
            in_web_content: false,
            focused: None,
            focusable_or_selectable: false,
        }
    }

    /// The crash this guards against: while a click holds an element pointer,
    /// a concurrent `get_window_state` replaces the snapshot and its `Drop`
    /// `CFRelease`s the element to zero — freeing it under the in-flight click
    /// (use-after-free → `EXC_BREAKPOINT` in `AXUIElementCopyActionNames`).
    /// `get_element_retained` takes an extra retain from the bound snapshot so
    /// the element outlives both snapshot replacement and the binding itself.
    ///
    /// 日本語
    /// このテストが防ぐクラッシュ: click が要素ポインタを使っている最中に、並行する
    /// `get_window_state` がスナップショットを差し替え、その `Drop` が `CFRelease` で要素の参照カウントを
    /// 0 にしてしまう。実行中の click の下で要素が解放され、解放済みメモリの使用（use-after-free）となり
    /// `AXUIElementCopyActionNames` 内で `EXC_BREAKPOINT` が発生する。
    /// `get_element_retained` は結び付いたスナップショットから参照を 1 つ追加で保持するので、
    /// 要素はスナップショットの差し替えよりも、バインディング自体よりも長く生存する。
    #[test]
    fn retained_element_survives_concurrent_snapshot_replace() {
        let s = CFString::new("cua-driver-uaf-test-element-placeholder");
        let ptr = s.as_concrete_TypeRef() as usize;
        let base = unsafe { CFGetRetainCount(ptr as CFTypeRef) };

        // walk_element's contract: the producer retains before handing the ptr
        // to the cache, and CachedSnapshot::drop releases that retain.
        // walk_element の取り決めでは、生成側が参照を保持してからポインターを
        // キャッシュに渡す。その参照は CachedSnapshot::drop が解放する。
        unsafe { CFRetain(ptr as CFTypeRef) };
        let cache = ElementCache::new();
        let sid = cache.update(721_500, 2, &[node_with_ptr(ptr)]);
        assert_eq!(
            unsafe { CFGetRetainCount(ptr as CFTypeRef) },
            base + 1,
            "cache owns one retain"
        );

        // Borrow the element out for an action.
        // アクションのために要素を借用する。
        let (_, _, binding) = cua_driver_core::element_token::global()
            .resolve_bound(721_500, &cua_driver_core::element_token::token_for(sid, 0))
            .unwrap();
        let bound = BoundElementCache::from_binding(binding.unwrap());
        let guard = bound
            .get_element_retained(721_500, 2, 0)
            .expect("element is cached");
        assert_eq!(
            unsafe { CFGetRetainCount(ptr as CFTypeRef) },
            base + 2,
            "guard adds a retain"
        );

        // Concurrent get_window_state replaces the snapshot → old one dropped →
        // CFRelease of the cache's retain. The guard's retain must remain.
        // 並行する get_window_state がスナップショットを差し替えると、
        // 古いスナップショットが破棄され、キャッシュの保持分が CFRelease で
        // 解放される。ガードの保持分は残らなければならない。
        drop(bound);
        cache.update(721_500, 2, &[]);
        assert_eq!(
            unsafe { CFGetRetainCount(ptr as CFTypeRef) },
            base + 1,
            "after the replace, only the guard's retain remains — the element is still ALIVE \
             (pre-fix this would drop to `base` and a real AX element with no other owner would be freed)"
        );

        drop(guard);
        assert_eq!(
            unsafe { CFGetRetainCount(ptr as CFTypeRef) },
            base,
            "guard drop releases its retain"
        );
    }

    // 【補足】prepare 済み（未登録）のスナップショットを後から publish すると、先に登録された別の
    // スナップショットのトークンは無効になり、解決したトークンは prepare 時の要素（a）を指し続けることを確認する。
    // 違うウィンドウ ID では取り出せないこと、各段階での参照カウント（解放漏れがないこと）、
    // publish せずに破棄した prepare 結果も参照を解放することも確かめている。
    #[test]
    fn prepared_and_resolved_snapshots_keep_their_native_identity() {
        let first = CFString::new("first-native-snapshot-object-with-a-heap-allocation");
        let second = CFString::new("second-native-snapshot-object-with-a-heap-allocation");
        let a = first.as_concrete_TypeRef() as usize;
        let b = second.as_concrete_TypeRef() as usize;
        let baseline = unsafe { CFGetRetainCount(a as CFTypeRef) };
        let pid = 721_501;
        let window = 721_502;
        unsafe {
            CFRetain(a as CFTypeRef);
            CFRetain(b as CFTypeRef);
        }
        let pending = ElementCache::prepare(&[node_with_ptr(a)]);
        let cache = ElementCache::new();
        let sid_b = cache.update(pid, window, &[node_with_ptr(b)]);
        let sid_a = cache.publish(pid, window, pending);
        let registry = cua_driver_core::element_token::global();
        assert!(registry
            .resolve(pid, &cua_driver_core::element_token::token_for(sid_b, 0))
            .is_err());
        let (_, _, binding) = registry
            .resolve_bound(pid, &cua_driver_core::element_token::token_for(sid_a, 0))
            .unwrap();
        let bound = BoundElementCache::from_binding(binding.unwrap());
        cache.update(pid, window, &[]);
        let element = bound.get_element_retained(pid, window, 0).unwrap();
        assert_eq!(element.as_ptr(), a);
        assert!(bound.get_element_retained(pid, window + 1, 0).is_none());
        registry.clear_target(pid, window);
        drop(element);
        assert_eq!(unsafe { CFGetRetainCount(a as CFTypeRef) }, baseline + 1);
        drop(bound);
        assert_eq!(unsafe { CFGetRetainCount(a as CFTypeRef) }, baseline);

        unsafe {
            CFRetain(a as CFTypeRef);
        }
        let cancelled = ElementCache::prepare(&[node_with_ptr(a)]);
        drop(cancelled);
        assert_eq!(unsafe { CFGetRetainCount(a as CFTypeRef) }, baseline);
    }

    // 【補足】clear_target でトークンが失効し、要素数が 0 になり、AX 要素の参照も解放されることを確認する。
    #[test]
    fn clearing_unresolved_target_revokes_token_and_releases_native_payload() {
        let value = CFString::new("unresolved-window-owned-native-object-heap-allocation");
        let ptr = value.as_concrete_TypeRef() as usize;
        let baseline = unsafe { CFGetRetainCount(ptr as CFTypeRef) };
        let pid = 721_504;
        let cache = ElementCache::new();
        unsafe { CFRetain(ptr as CFTypeRef) };
        let sid = cache.update(pid, 7, &[node_with_ptr(ptr)]);
        let registry = cua_driver_core::element_token::global();
        let token = cua_driver_core::element_token::token_for(sid, 0);
        assert!(registry.resolve(pid, &token).is_ok());
        cache.clear_target(pid, 7);
        assert!(registry.resolve(pid, &token).is_err());
        assert_eq!(cache.element_count(pid, 7), 0);
        assert_eq!(unsafe { CFGetRetainCount(ptr as CFTypeRef) }, baseline);
    }

    // 【補足】バインディングがない場合や、存在しないインデックスを指定した場合に None が返ることを確認する。
    #[test]
    fn missing_index_returns_none() {
        let cache = ElementCache::new();
        let bound = BoundElementCache::from_resolved(&ResolvedElement::None);
        assert!(bound.get_element_retained(721_503, 2, 0).is_none());
        cache.update(721_503, 2, &[]);
        assert!(bound.get_element_retained(721_503, 2, 5).is_none());
    }
}
