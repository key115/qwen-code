//! The real recording API with a controlled native provider; no desktop is opened.
//!
//! 制御可能なネイティブプロバイダーで実際の
//! 記録 API を試す。デスクトップを開く操作は行わない。
// 【補足】このファイルの役割: 操作記録（recording）機能の「状態キャプチャの同時実行数上限（budget）」を検証する。
// recording は、エージェントがツールを実行するたびに 1 ターン（turn-00001/ など）として、操作前後の画面状態
// （アクセシビリティツリーのスナップショット＝AX snapshot）や証拠ファイル evidence.json をディレクトリに保存する機能。
// ネイティブ API（OS のアクセシビリティ API）は応答が遅かったり固まったりし得るので、
//   - キャプチャは同時に 4 つまで（枠が埋まっていれば即座に "state_capture_busy" として諦める）
//   - 各キャプチャは約 2 秒でタイムアウトし、呼び出し元は待たされ続けない（"state_capture_timeout"）
//   - タイムアウトしても実処理（ワーカースレッド）が終わるまで枠は解放されない
//   - 遅れて返ってきた結果は、既に停止・再開されたセッション（古い世代 generation）には書き込まれない
// ことを確認する。set_ax_snapshot_fn で本物の OS API を差し替え、Gate で応答のタイミングを制御する。
use cua_driver_core::recording::{
    now_ms, set_ax_snapshot_fn, PendingTurn, RecordingCaller, RecordingSession,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

// 【補足】Gate はテスト用の「止められるキャプチャ提供者」。state は (呼ばれた回数, 解放済みフラグ)。
// block_call 回目の呼び出しだけ、release() されるまで（最大 10 秒）ブロックする。block_call=0 なら決してブロックしない。
// Mutex + Condvar（条件変数）は Java の synchronized + wait()/notifyAll() に相当する。
#[derive(Default)]
struct Gate {
    state: Mutex<(usize, bool)>,
    changed: Condvar,
    block_call: usize,
}

impl Gate {
    fn new(block_call: usize) -> Arc<Self> {
        Arc::new(Self {
            block_call,
            ..Self::default()
        })
    }

        // 【補足】呼び出し回数を数えて待機中のスレッドへ通知し、ブロック対象の回なら解放されるまで待つ。
        // 戻り値は呼び出し番号を入れた JSON バイト列（スナップショットの代わり）。
    fn capture(&self) -> Option<Vec<u8>> {
        let mut state = self.state.lock().unwrap();
        state.0 += 1;
        let call = state.0;
        self.changed.notify_all();
        if call == self.block_call {
            let (next, timeout) = self
                .changed
                .wait_timeout_while(state, Duration::from_secs(10), |state| !state.1)
                .unwrap();
            state = next;
            assert!(
                !timeout.timed_out(),
                "test failed to release controlled provider"
            );
        }
        drop(state);
        Some(serde_json::to_vec(&json!({"call": call})).unwrap())
    }

        // 【補足】expected 回目の呼び出しが来るまで最大 3 秒待つ（テストが「キャプチャ中」の状態を確実に作るため）。
    fn wait_for_call(&self, expected: usize) {
        let (state, timeout) = self
            .changed
            .wait_timeout_while(
                self.state.lock().unwrap(),
                Duration::from_secs(3),
                |state| state.0 < expected,
            )
            .unwrap();
        assert!(
            !timeout.timed_out(),
            "provider did not receive call {expected}: {}",
            state.0
        );
    }

    fn release(&self) {
        self.state.lock().unwrap().1 = true;
        self.changed.notify_all();
    }
}

// 【補足】Drop（Java の try-finally / AutoCloseable に近い、スコープを抜けるときに自動で呼ばれる後始末）で
// 全 Gate を解放する。テストが途中で panic（失敗）しても、ブロック中のスレッドを置き去りにしないため。
struct ReleaseAll(Vec<Arc<Gate>>);
impl Drop for ReleaseAll {
    fn drop(&mut self) {
        for gate in &self.0 {
            gate.release();
        }
    }
}

// 【補足】ツール "budget_probe" の 1 ターンを開始するヘルパー。begin_turn の中で「操作前」の状態キャプチャが走る。
// owner はセッション所有者（記録を開始したクライアントの識別子）。
fn begin(session: &RecordingSession, pid: i64, owner: Option<&str>) -> Option<PendingTurn> {
    session.begin_turn(
        "budget_probe",
        &json!({"pid": pid}),
        now_ms(),
        RecordingCaller {
            session: owner,
            transport: owner,
        },
    )
}

// 【補足】指定ターンの evidence.json（キャプチャ結果の分類などを含む証拠ファイル）を読み込む。
fn evidence(dir: &std::path::Path, turn: usize) -> Value {
    serde_json::from_slice(
        &std::fs::read(dir.join(format!("turn-{turn:05}/evidence.json"))).unwrap(),
    )
    .unwrap()
}

// 【補足】テストの流れ:
//   1. pid 1〜4 のキャプチャを別スレッドで開始し、すべてブロックさせて枠を 4 つとも埋める
//   2. 5 つ目（spare）は枠が無いので 1 秒以内に "state_capture_busy" で即返り、提供者は呼ばれない
//   3. 1〜4 の呼び出し元は約 2 秒（1.9〜4 秒）でタイムアウトし、ファイルは書かれない
//   4. Gate を解放するとワーカーが終わり枠が空くので、5 つ目のキャプチャが実際に呼ばれるようになる
//   5. 「操作後」のキャプチャ中に所有者が記録を停止・再開しても、停止はブロックされず（1 秒以内）、
//      遅れて届いた結果は古いディレクトリにも新しいディレクトリにも書き込まれない
#[test]
fn bounded_native_capture_releases_locks_and_rejects_late_generations() {
    let gates = Arc::new(Mutex::new(HashMap::<i64, Arc<Gate>>::new()));
    let provider_gates = gates.clone();
        // 【補足】AX スナップショット取得関数を、pid に対応する Gate を呼ぶテスト用関数に差し替える。
        // `pid?` は Option が None なら即 None を返す（? 演算子）。
    set_ax_snapshot_fn(move |_, pid| {
        let gate = provider_gates.lock().unwrap().get(&pid?).cloned()?;
        gate.capture()
    });
    let root = tempfile::tempdir().unwrap();
    let mut releases = ReleaseAll(Vec::new());

    // Four slow providers time out for their callers but retain all four slots.
    // 応答の遅い4つのプロバイダーでは、呼び出し元が
    // タイムアウトしても、4つの実行枠はすべて使用中のままになる。
    let mut captures = Vec::new();
    for pid in 1..=4 {
        let gate = Gate::new(1);
        releases.0.push(gate.clone());
        gates.lock().unwrap().insert(pid, gate.clone());
        let session = Arc::new(RecordingSession::new());
        let dir = root.path().join(format!("timeout-{pid}"));
        session.start(dir.to_str().unwrap(), false, None).unwrap();
        let worker_session = session.clone();
        let worker = std::thread::spawn(move || {
            let start = Instant::now();
            let pending = begin(&worker_session, pid, None).unwrap();
            (pending, start.elapsed())
        });
        gate.wait_for_call(1);
        captures.push((session, dir, worker, gate));
    }
    let fifth = Gate::new(0);
    gates.lock().unwrap().insert(5, fifth.clone());
    let spare = RecordingSession::new();
    let spare_dir = root.path().join("spare");
    spare
        .start(spare_dir.to_str().unwrap(), false, None)
        .unwrap();
    let started = Instant::now();
    let pending = begin(&spare, 5, None).unwrap();
    spare.finish_turn(pending, "busy");
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(fifth.state.lock().unwrap().0, 0);
    assert_eq!(
        evidence(&spare_dir, 1)["before"]["state"]["classification"],
        "state_capture_busy"
    );

    for (session, dir, worker, gate) in captures {
        let (pending, elapsed) = worker.join().unwrap();
        assert!(elapsed >= Duration::from_millis(1900));
        assert!(elapsed < Duration::from_secs(4));
        session.finish_turn(pending, "timeout");
        let result = evidence(&dir, 1);
        assert_eq!(
            result["before"]["state"]["classification"],
            "state_capture_timeout"
        );
        assert_eq!(
            result["after"]["state"]["classification"],
            "state_capture_busy"
        );
        assert_eq!(gate.state.lock().unwrap().0, 1);
        assert!(!dir.join("turn-00001/before_state.json").exists());
        gate.release();
        session.stop_owner(None).unwrap();
    }
    // Wait for a slot to be released by the worker, not by its timed-out caller.
    // タイムアウトした呼び出し元ではなく、ワーカー自身が実行枠を解放するまで待つ。
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        let pending = begin(&spare, 5, None).unwrap();
        spare.finish_turn(pending, "recovered");
        if fifth.state.lock().unwrap().0 > 0 {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "workers did not release their slots"
        );
        std::thread::yield_now();
    }
    spare.stop_owner(None).unwrap();
    for pid in 1..=4 {
        let turn = root.path().join(format!("timeout-{pid}/turn-00001"));
        assert!(!turn.join("before_state.json").exists());
        assert!(!turn.join("after_state.json").exists());
        assert!(!turn.join("app_state.json").exists());
    }

    // An after capture must neither hold the session lock nor outlive its owner/generation.
    // 操作後のキャプチャーは、セッションのロックを保持したり、
    // 所有者やその世代の寿命を超えて存続したりしてはならない。
        // 【補足】replacement_owner が同じ所有者（owner-a）の場合と別の所有者（owner-b）の場合の両方を試す。
        // Gate::new(2) なので、begin_turn の「操作前」キャプチャ（1 回目）は通り、finish_turn の「操作後」（2 回目）で止まる。
    for (pid, replacement_owner) in [(10, "owner-a"), (11, "owner-b")] {
        let gate = Gate::new(2);
        releases.0.push(gate.clone());
        gates.lock().unwrap().insert(pid, gate.clone());
        let session = Arc::new(RecordingSession::new());
        let old_dir = root.path().join(format!("old-{pid}"));
        let new_dir = root.path().join(format!("new-{pid}"));
        session
            .start(old_dir.to_str().unwrap(), false, Some("owner-a"))
            .unwrap();
        let pending = begin(&session, pid, Some("owner-a")).unwrap();
        let worker_session = session.clone();
        let worker = std::thread::spawn(move || worker_session.finish_turn(pending, "old result"));
        gate.wait_for_call(2);
        let started = Instant::now();
        assert!(session.current_state().enabled);
        session.stop_owner(Some("owner-a")).unwrap();
        session
            .start(new_dir.to_str().unwrap(), false, Some(replacement_owner))
            .unwrap();
        assert!(started.elapsed() < Duration::from_secs(1));
        gate.release();
        worker.join().unwrap();
        for dir in [&old_dir, &new_dir] {
            for file in [
                "action.json",
                "after_state.json",
                "app_state.json",
                "evidence.json",
            ] {
                assert!(
                    !dir.join("turn-00001").join(file).exists(),
                    "stale write: {dir:?}/{file}"
                );
            }
        }
        session.stop_owner(Some(replacement_owner)).unwrap();
    }
}
