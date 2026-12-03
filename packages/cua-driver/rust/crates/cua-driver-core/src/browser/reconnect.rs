//! Per-browser reconnect leadership.
//!
//! A public session is not browser identity. Reconnect callers therefore
//! single-flight on the approved process fingerprint and endpoint while
//! unrelated browsers remain independent.
//!
//! ブラウザー単位で再接続処理の担当を決める。
//!
//! 公開セッションはブラウザーの識別子ではない。再接続の呼び出しが
//! 重なった場合、承認済みのプロセスの識別情報とエンドポイントが同じもの
//! は1回の再接続にまとめ、関係のないブラウザーでは独立に処理を進める。

// 【補足】このファイルの役割: 既存プロファイル（ユーザーが普段使っている Chrome 等）への
// CDP 接続が切れたとき、同じブラウザーへの再接続を「代表 1 件だけが実行する」ための排他ゲートを提供する。
// - 呼び出し元: engine.rs の BrowserEngine（フィールド `reconnect_gates`）が、既存プロファイル接続の
//   再取得処理の中で `self.reconnect_gates.lock(&grant.fingerprint, &grant.endpoint_ws_url)` を呼ぶ。
// - 目的: 複数ツール呼び出しが同時に切断を検知すると、それぞれが再接続（＝ブラウザー側で同意ダイアログ
//   などが出る可能性がある操作）を始めてしまう。それを防ぎ、後続は代表が張り直したソケットを再利用する。
// - キーは「公開セッション ID」ではなく「プロセスの識別情報（pid・起動時刻・実行ファイル）＋ WebSocket URL」。
//   別セッションでも同じブラウザーなら同じゲートを共有し、別ブラウザーなら互いに待たない。
// - Java でいえば `ConcurrentHashMap<Key, ReentrantLock>` によるキー単位ロックに近い（ただし非同期版）。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

use super::types::ProcessFingerprint;

// 【補足】再接続ゲートを引くためのキー。`#[derive(..., Hash, Eq)]` により HashMap のキーとして使える
// （Java の equals/hashCode を自動生成するのに相当）。pid だけだと OS による PID 再利用で別プロセスと
// 混同しうるため、起動時刻と実行ファイルパスも含めて「同一プロセス」を厳密に判定する。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ReconnectKey {
    pid: i64,
    start_time: Option<u64>,
    executable: Option<String>,
    endpoint_ws_url: String,
}

impl ReconnectKey {
    fn new(fingerprint: &ProcessFingerprint, endpoint_ws_url: &str) -> Self {
        Self {
            pid: fingerprint.pid,
            start_time: fingerprint.start_time,
            executable: fingerprint.executable.clone(),
            endpoint_ws_url: endpoint_ws_url.to_owned(),
        }
    }
}

// 【補足】キーごとの非同期ミューテックスを保持する表。
// - 外側の `std::sync::Mutex` は HashMap 自体を守る短時間ロック（await をまたがない）。
// - 内側の `tokio::sync::Mutex`（AsyncMutex）は await をまたいで保持できる非同期ロックで、
//   再接続処理の間ずっと保持される。`Arc` で共有するのは、表のロックを離した後もゲートを使い続けるため。
// - 【推測】エントリは削除されないため、接続したブラウザーの数だけ表が増える（通常は少数なので問題にならない想定）。
#[derive(Default)]
pub(crate) struct ReconnectGates {
    gates: Mutex<HashMap<ReconnectKey, Arc<AsyncMutex<()>>>>,
}

impl ReconnectGates {
    pub fn new() -> Self {
        Self::default()
    }

    // 【補足】指定ブラウザー用のゲートを取得（なければ作成）し、そのロックを await で獲得する。
    // 戻り値の `OwnedMutexGuard` が drop されるまで、同じキーの他の呼び出しは待たされる。
    // 手順:
    //   1. 表を同期ロックし、キーに対応する `Arc<AsyncMutex>` を取り出す（`entry().or_insert_with` で初回作成）。
    //   2. `.clone()` で Arc の参照を複製し、この文の終わりで表のロックを解放する（await 中に表を握らないため）。
    //   3. `lock_owned().await` で非同期ロックを獲得する。Owned 版なので guard が Arc を所有し、`&self` の寿命に縛られない。
    pub async fn lock(
        &self,
        fingerprint: &ProcessFingerprint,
        endpoint_ws_url: &str,
    ) -> OwnedMutexGuard<()> {
        let gate = self
            .gates
            .lock()
            .unwrap()
            .entry(ReconnectKey::new(fingerprint, endpoint_ws_url))
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone();
        gate.lock_owned().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fingerprint(pid: i64) -> ProcessFingerprint {
        ProcessFingerprint {
            pid,
            start_time: Some(11),
            executable: Some("chrome".to_owned()),
        }
    }

    // 【補足】同じブラウザー（同じ識別情報・同じエンドポイント）では、先に取ったロックが drop されるまで
    // 2 件目は獲得できない（20ms のタイムアウトが Err になる）ことを確認する。drop 後は獲得できる。
    // 再接続の重複実行を防ぐ、というこのモジュールの中心的な保証を検証している。
    #[tokio::test]
    async fn same_browser_has_one_reconnect_leader() {
        let gates = ReconnectGates::new();
        let identity = fingerprint(42);
        let endpoint = "ws://127.0.0.1:1/devtools/browser/a";
        let first = gates.lock(&identity, endpoint).await;
        assert!(tokio::time::timeout(
            std::time::Duration::from_millis(20),
            gates.lock(&identity, endpoint),
        )
        .await
        .is_err());
        drop(first);
        let _next = gates.lock(&identity, endpoint).await;
    }

    // 【補足】別のブラウザー（pid とエンドポイントが異なる）は、一方がロック中でも待たされずに獲得できることを確認する。
    // ゲートを全体で 1 つにしてしまうと、あるブラウザーの同意待ちが無関係なブラウザーを止めてしまうため、その回帰を防ぐ。
    #[tokio::test]
    async fn unrelated_browsers_reconnect_independently() {
        let gates = ReconnectGates::new();
        let _first = gates
            .lock(&fingerprint(42), "ws://127.0.0.1:1/devtools/browser/a")
            .await;
        tokio::time::timeout(
            std::time::Duration::from_millis(20),
            gates.lock(&fingerprint(43), "ws://127.0.0.1:2/devtools/browser/b"),
        )
        .await
        .expect("an unrelated browser must not wait on another prompt");
    }
}
