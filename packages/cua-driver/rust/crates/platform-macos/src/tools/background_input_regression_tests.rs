use super::*;
use async_trait::async_trait;
use cua_driver_core::{
    protocol::ToolResult,
    tool::{Tool, ToolDef},
};
use serde_json::Value;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

// 【補足】このファイルの役割:
// - tools/mod.rs に `#[cfg(test)] mod background_input_regression_tests;` として取り込まれるテスト専用モジュール。
//   `use super::*` で tools/mod.rs の非公開関数（acquire_background_mutation など）も直接使える。
// - 「バックグラウンド入力」（利用者の作業を邪魔せず、前面にないウィンドウへ操作を送る機能）の
//   排他制御と安全策が、過去の不具合に逆戻り（regression）していないかを確認する。
// - 検証内容:
//   1. 同じ PID への操作は、確認→送信→復元→検証の全工程が終わるまで次の操作を待たせる。
//   2. 異なる PID への操作は互いに待たない。
//   3. pid だけ指定されたキーボード操作で、その PID に複数ウィンドウがあり対象が曖昧なら、
//      キーを送る前に拒否する。
// - 負の PID（-92_101 など）を使うのは、実在のプロセスと衝突させないため。

// 【補足】1 つ目のタスクがロック（lease）を持ったまま途中で止まっている間、同じ PID の
// 2 つ目のタスクは 50ms 待っても進めないことを確認する。1 つ目が復元・検証まで終えてロックを
// 手放した後に 2 つ目が進み、イベントの順序が前後しないことを検証する。
// oneshot チャネル（1 回だけ値を送れる通知路）で 2 つのタスクの進行を制御している。
#[tokio::test]
async fn same_pid_lease_covers_proof_dispatch_restoration_and_verification() {
    const PID: i32 = -92_101;
    let events = Arc::new(Mutex::new(Vec::new()));
    let (first_started_tx, first_started_rx) = tokio::sync::oneshot::channel();
    let (finish_first_tx, finish_first_rx) = tokio::sync::oneshot::channel();

    let first_events = events.clone();
    let first = tokio::spawn(async move {
        let _lease = acquire_background_mutation(PID).await;
        first_events
            .lock()
            .unwrap()
            .extend(["first:proof", "first:dispatch"]);
        first_started_tx.send(()).unwrap();
        finish_first_rx.await.unwrap();
        first_events
            .lock()
            .unwrap()
            .extend(["first:restore", "first:verify"]);
    });
    first_started_rx.await.unwrap();

    let second_events = events.clone();
    let mut second = tokio::spawn(async move {
        let _lease = acquire_background_mutation(PID).await;
        second_events.lock().unwrap().push("second:proof");
    });

    assert!(
        tokio::time::timeout(Duration::from_millis(50), &mut second)
            .await
            .is_err(),
        "the sibling-window mutation must wait through restoration and verification"
    );
    finish_first_tx.send(()).unwrap();
    first.await.unwrap();
    tokio::time::timeout(Duration::from_secs(1), second)
        .await
        .expect("same-pid mutation should proceed after the full lifecycle")
        .unwrap();

    assert_eq!(
        *events.lock().unwrap(),
        [
            "first:proof",
            "first:dispatch",
            "first:restore",
            "first:verify",
            "second:proof",
        ]
    );
}

// 【補足】別 PID のロックは独立しており、1 つ目を保持したままでも 2 つ目がすぐ取得できることを検証する。
// 全 PID 共通のロックにしてしまうと、無関係なアプリへの操作まで直列化されて遅くなる。
#[tokio::test]
async fn different_pid_lease_enters_while_first_mutation_is_in_flight() {
    const FIRST_PID: i32 = -92_102;
    const SECOND_PID: i32 = -92_103;
    let first = acquire_background_mutation(FIRST_PID).await;
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();

    let second = tokio::spawn(async move {
        let _lease = acquire_background_mutation(SECOND_PID).await;
        entered_tx.send(()).unwrap();
    });

    tokio::time::timeout(Duration::from_secs(1), entered_rx)
        .await
        .expect("a different pid must not wait for the in-flight mutation")
        .unwrap();
    drop(first);
    second.await.unwrap();
}

// 【補足】本物のキー送信の代わりに使うテスト用ツール（モック）。invoke() が呼ばれた回数だけを数える。
// これにより「ガードが拒否したとき、実際のキー送信処理まで到達しなかったか」を確認できる。
struct KeyboardProbe {
    calls: Arc<AtomicUsize>,
}

static KEYBOARD_DEF: std::sync::OnceLock<ToolDef> = std::sync::OnceLock::new();

#[async_trait]
impl Tool for KeyboardProbe {
    fn def(&self) -> &ToolDef {
        KEYBOARD_DEF.get_or_init(|| ToolDef {
            name: "press_key".into(),
            description: "keyboard ambiguity regression probe".into(),
            input_schema: serde_json::json!({"type": "object"}),
            read_only: false,
            destructive: true,
            idempotent: false,
            open_world: false,
        })
    }

    async fn invoke(&self, _args: Value) -> ToolResult {
        self.calls.fetch_add(1, Ordering::SeqCst);
        ToolResult::text("keyboard actuator invoked")
    }
}

// 【補足】テスト用のウィンドウ候補（画面上に表示中の "Document N"）を作る補助関数。
fn candidate(window_id: u64) -> WindowTargetCandidate {
    WindowTargetCandidate {
        window_id,
        title: format!("Document {window_id}"),
        app_name: Some("Editor".into()),
        is_on_screen: true,
    }
}

// 【補足】PID 42 に 2 つのウィンドウ（7 と 8）がある状況で、window_id なしの press_key を呼ぶ。
// pid_window_guarded() のガードが、キーを送る前に ambiguous_window_target（対象ウィンドウが曖昧）
// として拒否し、候補一覧を返すことを検証する。誤ったウィンドウへのキー入力（例: Return で意図しない
// 送信）を防ぐための重要な安全策。
#[tokio::test]
async fn pid_only_keyboard_refuses_same_pid_multi_window_ambiguity_before_dispatch() {
    let calls = Arc::new(AtomicUsize::new(0));
    let candidates: WindowTargetCandidates = Arc::new(|pid| {
        (pid == 42)
            .then(|| vec![candidate(7), candidate(8)])
            .unwrap_or_default()
    });
    let keyboard = pid_window_guarded(
        KeyboardProbe {
            calls: calls.clone(),
        },
        &candidates,
    );

    let result = keyboard
        .invoke(serde_json::json!({"pid": 42, "key": "return"}))
        .await;

    assert_eq!(calls.load(Ordering::SeqCst), 0, "no key may be posted");
    assert_eq!(result.is_error, Some(true));
    let refusal = result.structured_content.unwrap();
    assert_eq!(refusal["code"], "ambiguous_window_target");
    assert_eq!(refusal["effect"], "refused");
    assert_eq!(refusal["candidates"][0]["window_id"], 7);
    assert_eq!(refusal["candidates"][1]["window_id"], 8);
}
