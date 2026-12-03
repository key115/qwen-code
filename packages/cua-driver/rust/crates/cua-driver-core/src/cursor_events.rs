// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Cua AI, Inc.

//! Best-effort semantic cursor-event fanout.
//!
//! The dispatch boundary emits these events after authorization and scope
//! validation. Platform overlays may subscribe, but failures and missing
//! subscribers are intentionally invisible to the tool result.
//!
//! 意味付きカーソルイベントを各購読先にベストエフォートで配信する。
//!
//! ディスパッチ境界で認可とスコープの検証が済んだ後にこれらのイベントを
//! 送る。プラットフォームのオーバーレイは任意で購読できる。購読先が
//! ない場合や通知に失敗した場合も、ツールの結果には影響させない。

use cua_driver_contract::{
    classify_cursor_semantics, CursorAction, CursorSemantics, CursorThemeSelection,
};
use serde_json::Value;
use std::sync::{Arc, OnceLock, RwLock};

// 【補足】このファイルの役割:
// ツール（click, type_text など）の実行開始・終了時に「エージェントのカーソルがいま何をしているか」
// というイベントを、画面上のカーソル表示オーバーレイへ通知する仕組み。
// - 送信側: crates/cua-driver-core/src/tool.rs のツール実行処理が begin_tool() / end_tool() を呼ぶ。
// - 受信側: crates/platform-macos/src/cursor/overlay.rs が install_cursor_event_sink() で受け口を登録する。
// 受け口はプロセス全体で 1 つだけ（グローバル変数）で、未登録なら何もしない。通知の成否は
// ツールの結果に一切影響しない（見た目の演出のための付随機能なので、失敗しても操作は続行する）。

// 【補足】ツール実行の開始（Begin）か終了（End）かを表す。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CursorEventPhase {
    Begin,
    End,
}

// 【補足】オーバーレイへ送るイベントの種類。Rust の enum は各バリアントがフィールドを持てる
// （Java の sealed interface + record に近い）。
// - SetSessionLabel: セッションに表示用ラベル（例: "Research run"）を付ける。
// - Action: カーソル動作（クリック等の意味付け CursorSemantics）の開始/終了。
// - SelectTheme: start_session で指定されたカーソルの見た目テーマを選ぶ。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CursorEvent {
    SetSessionLabel {
        session: String,
        label: String,
    },
    Action {
        session: String,
        phase: CursorEventPhase,
        semantics: CursorSemantics,
    },
    SelectTheme {
        session: String,
        selection: CursorThemeSelection,
    },
}

// 【補足】イベントの受け口（sink）を表すトレイト（Java のインターフェース相当）。
// Send + Sync はスレッド間で共有できることを要求する制約。
// 下の汎用 impl により、`Fn(CursorEvent)` を満たすクロージャはそのまま sink として渡せる
// （Java でラムダを関数型インターフェースに渡すのと同様）。
pub trait CursorEventSink: Send + Sync + 'static {
    fn emit(&self, event: CursorEvent);
}

impl<F> CursorEventSink for F
where
    F: Fn(CursorEvent) + Send + Sync + 'static,
{
    fn emit(&self, event: CursorEvent) {
        self(event);
    }
}

// 【補足】登録済み sink を保持するプロセス全体のグローバル領域。OnceLock で初回アクセス時に
// 一度だけ初期化し（遅延初期化シングルトン）、RwLock で読み書きを排他する。
fn sink_slot() -> &'static RwLock<Option<Arc<dyn CursorEventSink>>> {
    static SLOT: OnceLock<RwLock<Option<Arc<dyn CursorEventSink>>>> = OnceLock::new();
    SLOT.get_or_init(|| RwLock::new(None))
}

/// Install the process-owned overlay sink. Reinstalling replaces a stale sink
/// from an embedded runtime that has already shut down.
///
/// プロセスが所有するオーバーレイの送信先を登録する。再登録すると、
/// すでに終了した埋め込みランタイムの古い送信先を置き換える。
// 【補足】`unwrap_or_else(|poisoned| poisoned.into_inner())` は、ロック保持中に別スレッドが
// panic してロックが「毒化（poisoned）」していても中身を取り出して処理を続ける書き方。
// 演出用の機能のためにプロセス全体を落とさないための配慮。
pub fn install_cursor_event_sink(sink: Arc<dyn CursorEventSink>) {
    *sink_slot()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(sink);
}

pub fn clear_cursor_event_sink() {
    *sink_slot()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

// 【補足】ツール引数から `session`（なければ `_session_id`）を取り出す。空文字や未指定なら None。
// セッションが明示されていない呼び出しではカーソルイベントを一切送らない。
fn explicit_session(args: &Value) -> Option<String> {
    args.get("session")
        .or_else(|| args.get("_session_id"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|session| !session.is_empty())
        .map(ToOwned::to_owned)
}

// 【補足】ツール実行の直前に呼ばれる。処理の流れ:
// 1. セッション ID が無ければ何もせず None（`?` 演算子で早期 return）。
// 2. `_public_session_label` があれば SetSessionLabel を送る（内部用セッションキーとは別の表示名）。
// 3. start_session で `cursor_theme` が指定されていれば SelectTheme を送る（JSON として不正なら無視）。
// 4. ツール名と引数からカーソル動作を分類し、分類できないツールなら None。
// 5. Action(Begin) を送り、(セッション, 動作) を返す。戻り値は end_tool() にそのまま渡して
//    同じセッション・動作で End を送るために使う。
pub fn begin_tool(name: &str, args: &Value) -> Option<(String, CursorAction)> {
    let session = explicit_session(args)?;
    if let Some(label) = args
        .get("_public_session_label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|label| !label.is_empty())
    {
        emit(CursorEvent::SetSessionLabel {
            session: session.clone(),
            label: label.to_owned(),
        });
    }
    if name == "start_session" {
        if let Some(selection) = args
            .get("cursor_theme")
            .cloned()
            .and_then(|value| serde_json::from_value::<CursorThemeSelection>(value).ok())
        {
            emit(CursorEvent::SelectTheme {
                session: session.clone(),
                selection,
            });
        }
    }
    let semantics = classify_cursor_semantics(name, args)?;
    emit(CursorEvent::Action {
        session: session.clone(),
        phase: CursorEventPhase::Begin,
        semantics,
    });
    Some((session, semantics.action))
}

// 【補足】ツール実行の後に呼ばれ、begin_tool() が Some を返していた場合だけ Action(End) を送る。
// `let Some(..) = .. else { return; };` は「パターンに合わなければ早期 return」する let-else 構文。
pub fn end_tool(active: Option<(String, CursorAction)>) {
    let Some((session, action)) = active else {
        return;
    };
    emit(CursorEvent::Action {
        session,
        phase: CursorEventPhase::End,
        semantics: CursorSemantics::new(action),
    });
}

// 【補足】読み取りロック中に sink（Arc）を clone してすぐロックを解放し、ロック外で emit する。
// sink の処理が遅くても、その間に install/clear がブロックされないようにするため。
fn emit(event: CursorEvent) {
    let sink = sink_slot()
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    if let Some(sink) = sink {
        sink.emit(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    // 【補足】sink はプロセス全体で共有されるグローバル状態なので、並列実行されるテスト同士が
    // 互いのイベントを拾わないよう、このミューテックスでテストを直列化する。
    fn test_sink_guard() -> std::sync::MutexGuard<'static, ()> {
        static TEST_SINK: Mutex<()> = Mutex::new(());
        TEST_SINK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    // 【補足】セッション未指定の click と、分類できない unknown ツールではイベントが出ず、
    // セッション付き click でのみ Begin と End の 2 件が届くことを確認する。
    #[test]
    fn emits_only_for_explicit_session_and_known_tool() {
        let _guard = test_sink_guard();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        install_cursor_event_sink(Arc::new(move |event| {
            captured
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(event);
        }));

        assert!(begin_tool("click", &json!({"x":1,"y":2})).is_none());
        assert!(begin_tool("unknown", &json!({"session":"run"})).is_none());
        let active = begin_tool(
            "click",
            &json!({"session":"run","x":1,"y":2,"delivery_mode":"background"}),
        );
        end_tool(active);

        clear_cursor_event_sink();
        let events = events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert_eq!(events.len(), 2);
        assert!(matches!(
            events[0],
            CursorEvent::Action {
                phase: CursorEventPhase::Begin,
                ..
            }
        ));
        assert!(matches!(
            events[1],
            CursorEvent::Action {
                phase: CursorEventPhase::End,
                ..
            }
        ));
    }

    // 【補足】内部用のセッションキー（"__cua_runtime_private:..."）と表示用ラベルが別々に扱われ、
    // まず SetSessionLabel、続いて同じセッションキーの Action が届くことを確認する。
    #[test]
    fn public_label_metadata_is_emitted_separately_from_private_cursor_key() {
        let _guard = test_sink_guard();
        let events = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&events);
        install_cursor_event_sink(Arc::new(move |event| {
            captured
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(event);
        }));

        let active = begin_tool(
            "click",
            &json!({
                "session":"__cua_runtime_private:research",
                "_public_session_label":"Research run",
                "x":1,
                "y":2
            }),
        );
        end_tool(active);

        clear_cursor_event_sink();
        let events = events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        assert!(matches!(
            &events[0],
            CursorEvent::SetSessionLabel { session, label }
                if session == "__cua_runtime_private:research" && label == "Research run"
        ));
        assert!(matches!(
            &events[1],
            CursorEvent::Action { session, .. }
                if session == "__cua_runtime_private:research"
        ));
    }
}
