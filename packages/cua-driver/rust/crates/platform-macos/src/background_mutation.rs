//! Per-process serialization for exact-target background mutations.
//!
//! macOS keyboard delivery and focus suppression are process-scoped. Two
//! concurrent window-addressed mutations for one pid must not interleave their
//! fresh target proof, focus changes, dispatch, restoration, or verification.
//! Different processes remain independent.
//!
//! 1つのプロセス内で、対象を正確に指定するバックグラウンドの変更操作を直列化する。
//!
//! macOS のキーボード配送とフォーカス移動の抑制はプロセス単位で動く。同じ PID の
//! ウィンドウに対する2つの同時操作が、最新状態による対象確認から、フォーカス変更、配送、
//! 復元、検証までの途中で混在しないようにする。異なるプロセスでは独立して実行できる。

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

// 【補足】このファイルの役割: 「同じプロセス（PID）への背景操作は同時に 1 つだけ」を保証するロック表。
// - 主な呼び出し元: src/tools/mod.rs の acquire_background_mutation()（acquire() でロックを取る）、
//   同ファイルのズーム経由クリックで with_held_lease() を使い、src/tools/click.rs が
//   held_by_current_task() で「呼び出し元がもうロックを持っているか」を確認する。
// - なぜ必要か: macOS ではキー入力の配送先やフォーカス抑制がプロセス単位なので、同じアプリへの
//   2 つの操作が交互に進むと、片方のフォーカス変更がもう片方の入力先を狂わせる。
// - Java でいえば「PID ごとの ReentrantLock を ConcurrentHashMap に持つ」構成に近いが、
//   ここは非同期（tokio）用の Mutex で、待っている間もスレッドをブロックしない。

// 【補足】タスクローカル変数（Java の ThreadLocal の非同期タスク版）。with_held_lease() の
// scope 内で実行される future からだけ値が見える。外部から値を設定する手段がないため、
// 「ロックを持っている」という証明を偽造できない。
tokio::task_local! {
    static HELD_PID: i32;
}

// 【補足】PID → ロックの表を、プロセス全体で 1 つだけ遅延初期化して返す（OnceLock はスレッド安全な
// 一回限りの初期化。Java の static フィールド + 遅延初期化ホルダーに相当）。
// 値を Weak（弱参照）で持つのは、誰も使っていない PID のロックを自動で捨てられるようにするため。
fn process_locks() -> &'static Mutex<HashMap<i32, Weak<AsyncMutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<i32, Weak<AsyncMutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

// 【補足】指定 PID のロックを取得（なければ作成）する。手順:
// 1. 表の同期 Mutex を取る（他スレッドがパニックして毒化していても into_inner() で中身を使い続ける）。
// 2. 強参照が 0 になった（もう誰も保持していない）エントリを掃除する。
// 3. 既存のロックが生きていれば upgrade() で強参照（Arc）にして返す。
// 4. なければ新しいロックを作り、表には弱参照だけ入れて、強参照を呼び出し元に返す。
fn process_lock(pid: i32) -> Arc<AsyncMutex<()>> {
    let mut locks = process_locks()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(&pid).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(AsyncMutex::new(()));
    locks.insert(pid, Arc::downgrade(&lock));
    lock
}

/// Acquire exclusive background-mutation ownership for one process.
///
/// The returned guard must live from immediately before fresh fact gathering
/// until dispatch, focus restoration, and postcondition verification finish.
///
/// 1つのプロセスのバックグラウンド変更操作を排他的に実行する権利を取得する。
///
/// 返すガードは、最新情報の収集を始める直前から、配送、
/// フォーカス復元、事後条件の検証がすべて終わるまで保持する。
pub(crate) async fn acquire(pid: i32) -> OwnedMutexGuard<()> {
    process_lock(pid).lock_owned().await
}

/// Run one nested tool call with non-forgeable proof that its caller already
/// owns this process's mutation lease.
///
/// 呼び出し元がすでにこのプロセスの変更用リースを所有していることを
/// 偽造できない形で伝え、入れ子のツール呼び出しを1回実行する。
pub(crate) async fn with_held_lease<T>(pid: i32, future: impl Future<Output = T>) -> T {
    HELD_PID.scope(pid, future).await
}

// 【補足】現在の非同期タスクが with_held_lease(pid, ...) の内側で実行中なら true。
// click.rs はこれを見て、入れ子呼び出しで同じロックを二重に取ろうとしてデッドロックするのを避ける
// （tokio の Mutex は再入可能ではないため）。try_with は scope 外なら Err になるので false を返す。
pub(crate) fn held_by_current_task(pid: i32) -> bool {
    HELD_PID
        .try_with(|held_pid| *held_pid == pid)
        .unwrap_or(false)
}

// 【補足】単体テスト。実在しない負の PID を使い、実際のアプリに触れずにロックの振る舞いだけを確認する。
#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    // 【補足】同じ PID の 2 回目の acquire() は、1 回目のガードを drop するまで待たされ、
    // drop 後には進めること（直列化の本体）を検証する。
    #[tokio::test]
    async fn same_pid_mutations_serialize_until_the_first_guard_drops() {
        let first = acquire(-91_001).await;
        let mut waiting = tokio::spawn(acquire(-91_001));

        assert!(
            tokio::time::timeout(Duration::from_millis(30), &mut waiting)
                .await
                .is_err(),
            "a second mutation for the same pid must remain queued"
        );
        drop(first);

        let second = tokio::time::timeout(Duration::from_secs(1), waiting)
            .await
            .expect("same-pid waiter must proceed after the first guard drops")
            .expect("same-pid waiter task must not panic");
        drop(second);
    }

    // 【補足】異なる PID 同士は互いにブロックしないこと（別アプリへの操作は並行できる）を検証する。
    #[tokio::test]
    async fn different_pids_do_not_block_each_other() {
        let first = acquire(-91_002).await;
        let second = tokio::time::timeout(Duration::from_millis(100), acquire(-91_003))
            .await
            .expect("independent pids must acquire concurrently");
        drop((first, second));
    }

    // 【補足】「ロック保持中」の証明が scope 内だけで有効で、しかも PID ごとに区別されることを検証する。
    #[tokio::test]
    async fn nested_lease_proof_is_task_local_and_pid_bound() {
        assert!(!held_by_current_task(-91_004));
        with_held_lease(-91_004, async {
            assert!(held_by_current_task(-91_004));
            assert!(!held_by_current_task(-91_005));
        })
        .await;
        assert!(!held_by_current_task(-91_004));
    }
}
