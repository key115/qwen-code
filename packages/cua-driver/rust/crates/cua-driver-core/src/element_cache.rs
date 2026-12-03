//! Generic locked target directory for per-platform element caches.
//!
//! Platform caches store weak references here. Native snapshots are owned by
//! the token registry and resolved actions, so replacing a directory entry
//! cannot change the native object or metadata bound to an in-flight action.
//!
//! プラットフォーム別の要素キャッシュが共用する、ロック付きの対象一覧。
//!
//! ここにはプラットフォームのキャッシュが弱参照を格納する。ネイティブのスナップショットを
//! 所有するのはトークンレジストリと、すでに対象を解決したアクションである。そのため一覧の項目を
//! 差し替えても、進行中のアクションに結び付いたネイティブオブジェクトやメタデータは変わらない。

// 【補足】このファイルの役割:
// 各プラットフォーム（macOS の AXUIElement、Windows の UI Automation 要素など）の要素キャッシュが
// 共通で使う「キー → スナップショット」のスレッドセーフな入れ物 `ElementCacheCore` を定義する。
// 実際の利用箇所は crates/platform-{macos,windows,linux} の cache.rs で、
// キーは (pid, window_id) 等の CacheKey、値は `Weak<CachedSnapshot>`（弱参照）。
// 本体（Arc）はトークンレジストリ側が持つので、ここで差し替えても実行中の操作は影響を受けない。Java でいえば `Collections.synchronizedMap(new HashMap<>())` を
// ジェネリクスで包んだクラスに近い。
// 値を置き換え・削除した時点で古い値の Drop（Java の close に相当、ここではネイティブ参照の解放）が走る。

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::Mutex;

/// Generic locked-HashMap holding one snapshot of type `S` per key.
///
/// The `K: Clone` bound lets the wrapper build a key value on the
/// stack and pass `&K` in for lookups without forcing callers to
/// hand out owned keys on every read.
///
/// キーごとに `S` 型のスナップショットを一つ保持する、汎用のロック付き HashMap。
///
/// `K: Clone` の制約によって、ラッパーはスタック上に
/// キーを作って `&K` で検索できる。呼び出し元は
/// 読み取るたびにキーの所有権を渡す必要がない。
// 【補足】`K: Eq + Hash` は「キーとして HashMap に入れられる型」という制約（Java の equals/hashCode 相当）。
// 中身は Mutex で守られた HashMap なので、&self（共有参照）のままでも insert できる
// （Rust の「内部可変性」パターン）。複数スレッドから同時に呼ばれても安全。
pub struct ElementCacheCore<K: Eq + Hash, S> {
    inner: Mutex<HashMap<K, S>>,
}

impl<K: Eq + Hash, S> ElementCacheCore<K, S> {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    /// Replace the entry for `key`, dropping the previous stored value.
    ///
    /// `key` の項目を置き換え、保持していた値を破棄する。
    pub fn insert(&self, key: K, snapshot: S) {
        let mut inner = self.inner.lock().unwrap();
        inner.insert(key, snapshot);
    }

    /// Run `f` against the snapshot for `key` while the lock is
    /// held. Returns `None` if there is no entry.
    ///
    /// ロックを保持した状態で、`key` のスナップショットに `f` を
    /// 適用する。項目がなければ `None` を返す。
    // 【補足】スナップショットへの参照を外へ返さず、クロージャ `f` を中で実行させる設計。
    // 参照を返すとロック解放後も参照が残ってしまうため、ロック中に必要な値だけを取り出して
    // 戻り値 R として返させる。`.lock().unwrap()` はロックが毒化（他スレッドが保持中に panic）
    // していたら panic する。
    pub fn with_snapshot<R>(&self, key: &K, f: impl FnOnce(&S) -> R) -> Option<R> {
        let inner = self.inner.lock().unwrap();
        inner.get(key).map(f)
    }

    /// Drop the snapshot for `key` if present.
    ///
    /// `key` のスナップショットがあれば破棄する。
    #[allow(dead_code)]
    pub fn remove(&self, key: &K) {
        let mut inner = self.inner.lock().unwrap();
        inner.remove(key);
    }
}

impl<K: Eq + Hash, S> Default for ElementCacheCore<K, S> {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】テスト: 挿入・取得・未登録時の None・置換時/削除時に古い値が Drop されることを確認する。
// Drop の検証には、Drop されるたびにカウンタを増やすダミー型 DropCounter を使う。
#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
    struct TestKey {
        pid: u32,
        window_id: u64,
    }

    struct TestSnapshot {
        elements: Vec<usize>,
    }

    #[test]
    fn insert_then_get_returns_projection() {
        let cache: ElementCacheCore<TestKey, TestSnapshot> = ElementCacheCore::new();
        let key = TestKey {
            pid: 42,
            window_id: 7,
        };
        cache.insert(
            key,
            TestSnapshot {
                elements: vec![10, 20, 30],
            },
        );

        let third = cache.with_snapshot(&key, |s| s.elements.get(2).copied());
        assert_eq!(third, Some(Some(30)));
    }

    #[test]
    fn miss_returns_none() {
        let cache: ElementCacheCore<TestKey, TestSnapshot> = ElementCacheCore::new();
        let key = TestKey {
            pid: 1,
            window_id: 1,
        };
        let v = cache.with_snapshot(&key, |s| s.elements.len());
        assert_eq!(v, None);
    }

    #[test]
    fn count_via_with_snapshot() {
        let cache: ElementCacheCore<TestKey, TestSnapshot> = ElementCacheCore::new();
        let key = TestKey {
            pid: 9,
            window_id: 99,
        };

        // Before insert: None.
        // 挿入前の値は None。
        assert_eq!(cache.with_snapshot(&key, |s| s.elements.len()), None);

        cache.insert(
            key,
            TestSnapshot {
                elements: vec![1, 2, 3, 4, 5],
            },
        );
        assert_eq!(cache.with_snapshot(&key, |s| s.elements.len()), Some(5));
    }

    #[test]
    fn insert_replaces_existing_and_runs_drop() {
        // Smoke test that re-inserting under the same key replaces
        // the prior stored value — its Drop fires here in this
        // code (CFRelease/COM Release). We can't exercise FFI in a
        // unit test, but we can confirm the value was replaced.
        // 同じキーで再挿入すると既存値が置き換わることを
        // 確かめる。実際のコードではこの時点で古い値の Drop が
        // 呼ばれる（CFRelease または COM Release）。単体テスト
        // では FFI を動かせないが、値を置換したことは確認できる。
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        struct DropCounter {
            counter: Arc<AtomicUsize>,
        }
        impl Drop for DropCounter {
            fn drop(&mut self) {
                self.counter.fetch_add(1, Ordering::SeqCst);
            }
        }

        let drops = Arc::new(AtomicUsize::new(0));
        let cache: ElementCacheCore<u32, DropCounter> = ElementCacheCore::new();

        cache.insert(
            1,
            DropCounter {
                counter: drops.clone(),
            },
        );
        assert_eq!(drops.load(Ordering::SeqCst), 0);

        cache.insert(
            1,
            DropCounter {
                counter: drops.clone(),
            },
        );
        assert_eq!(
            drops.load(Ordering::SeqCst),
            1,
            "replacement should drop the prior snapshot"
        );

        cache.remove(&1);
        assert_eq!(
            drops.load(Ordering::SeqCst),
            2,
            "remove should drop the snapshot"
        );
    }

    #[test]
    fn default_impl_matches_new() {
        let _cache: ElementCacheCore<TestKey, TestSnapshot> = ElementCacheCore::default();
    }
}
