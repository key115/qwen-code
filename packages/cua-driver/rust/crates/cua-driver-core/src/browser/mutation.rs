//! Canonical browser-target mutation gates.
//!
//! Public session ids are capability namespaces, not browser identity. Gates
//! therefore key on process identity plus the real CDP target so two sessions
//! addressing one tab serialize while independently proven tabs can proceed.
//!
//! ブラウザーで対象の状態を変更する際の共通の判定処理。
//!
//! 公開セッション ID は権限の名前空間であって、ブラウザーそのものを識別する
//! ものではない。判定のキーはプロセスの識別情報と実際の CDP ターゲットの
//! 組にする。同じタブを指定した二つのセッションは順に実行され、
//! 別のタブであることを個別に確認できた場合は並行して処理できる。

// 【補足】このファイルの役割: 「同じ実タブへの変更操作（クリック・入力・ナビゲーション等）を直列化する」ための
// 非同期ロック（ゲート）を、キーごとに管理する。
// - 呼び出し元: engine.rs の BrowserEngine が `mutation_gates` フィールドとして保持し、変更操作の直前に
//   `lock(MutationKey::new(&record.fingerprint, &tab.cdp_target_id))` でロックを取る。
// - これがないと、別々のセッションから同じタブへ同時に入力が送られ、操作が混ざって予期しない結果になる。
// - キーはセッション ID ではなく「プロセス（pid + 起動時刻 + 実行ファイル）＋ CDP ターゲット ID」。
//   pid だけだとプロセス再利用で別ブラウザーと取り違えるため、起動時刻なども含める。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

use super::types::ProcessFingerprint;

// 【補足】ロックのキー。`#[derive(... Eq, Hash)]` は Java の equals()/hashCode() 自動実装に相当し、
// HashMap のキーとして使えるようにする。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct MutationKey {
    pid: i64,
    start_time: Option<u64>,
    executable: Option<String>,
    cdp_target_id: String,
}

impl MutationKey {
    pub fn new(fingerprint: &ProcessFingerprint, cdp_target_id: &str) -> Self {
        Self {
            pid: fingerprint.pid,
            start_time: fingerprint.start_time,
            executable: fingerprint.executable.clone(),
            cdp_target_id: cdp_target_id.to_owned(),
        }
    }
}

// 【補足】キー → 非同期ミューテックスの表。
// - 外側の `std::sync::Mutex` は HashMap 自体を守る短時間ロック（await をまたがない）。
// - 内側の `tokio::sync::Mutex`（AsyncMutex）は、変更操作の間ずっと保持する非同期ロック。
//   await 中に保持してもスレッドをブロックしないため、tokio 版を使う。
// - `Arc` は参照カウント付き共有ポインタ。ゲートを表から取り出して共有するために使う。
// 【補足】エントリは削除されないため、操作したタブの数だけ表が増える（デーモンの寿命の間）。
#[derive(Default)]
pub(crate) struct MutationGates {
    gates: Mutex<HashMap<MutationKey, Arc<AsyncMutex<()>>>>,
}

impl MutationGates {
    pub fn new() -> Self {
        Self::default()
    }

    // 【補足】キーに対応するゲートを取得（無ければ作成）し、そのロックを待って取得する。
    // 手順: 1) 表のロックを取り、エントリを取得 or 挿入して Arc を clone
    //       2) 文の終わりで表のロックは解放される（await 前に解放されるのが重要）
    //       3) `lock_owned().await` でゲートを待つ。戻り値のガード（OwnedMutexGuard）が drop されると解放される。
    // 呼び出し側はガードを変数に持っている間だけ排他になる（Java の try/finally での unlock に相当する RAII）。
    pub async fn lock(&self, key: MutationKey) -> OwnedMutexGuard<()> {
        let gate = self
            .gates
            .lock()
            .unwrap()
            .entry(key)
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone();
        gate.lock_owned().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fingerprint() -> ProcessFingerprint {
        ProcessFingerprint {
            pid: 42,
            start_time: Some(1),
            executable: Some("chrome".to_owned()),
        }
    }

    // 【補足】同じキー（同じ実タブ）なら 2 つ目のロック取得は 1 つ目が解放されるまで待たされることを確認する。
    // 20ms のタイムアウトで「待たされている」ことを検出し、first を drop した後は取得できることも確かめる。
    #[tokio::test]
    async fn same_real_tab_serializes_across_callers() {
        let gates = MutationGates::new();
        let key = MutationKey::new(&fingerprint(), "target-a");
        let first = gates.lock(key.clone()).await;
        let second = tokio::time::timeout(
            std::time::Duration::from_millis(20),
            gates.lock(key.clone()),
        )
        .await;
        assert!(
            second.is_err(),
            "same target must wait for the live mutation"
        );
        drop(first);
        let _next = gates.lock(key).await;
    }

    // 【補足】同じプロセスでも CDP ターゲットが違えば互いにブロックしない（並行実行できる）ことを確認する。
    #[tokio::test]
    async fn independent_tabs_do_not_block_each_other() {
        let gates = MutationGates::new();
        let _first = gates
            .lock(MutationKey::new(&fingerprint(), "target-a"))
            .await;
        tokio::time::timeout(
            std::time::Duration::from_millis(20),
            gates.lock(MutationKey::new(&fingerprint(), "target-b")),
        )
        .await
        .expect("independent target should not block");
    }
}
