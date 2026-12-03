//! Deterministic in-process mock CDP endpoint for tests.
//!
//! A tiny scripted WebSocket server on a loopback port: each incoming
//! command is handed to a caller-supplied handler which returns the
//! events to emit *before* the reply plus the reply itself. Because
//! events precede the response frame on the wire — exactly Chromium's
//! behavior for `Target.setAutoAttach` announcing existing targets —
//! tests of the event demux and the OOPIF attach flow are fully
//! deterministic (no sleeps, no polling).
//!
//! テスト用の、同一プロセス内で決まった動作をする模擬 CDP エンドポイント。
//!
//! 小規模な WebSocket サーバーをループバックポートで動かし、受信したコマンドを
//! 呼び出し元指定のハンドラーに渡す。ハンドラーは応答前に送るイベントと応答自体を返す。
//! 通信上もイベントが応答フレームに先行するのは、既存ターゲットを `Target.setAutoAttach` で
//! 通知する Chromium と同じである。そのため、イベントの振り分けと OOPIF への
//! 接続の流れを、スリープやポーリングなしで決まった順序でテストできる。

// 【補足】このファイルの役割: テスト専用（mod.rs で `#[cfg(test)]` 指定）の偽 CDP サーバー。
// 本物の Chrome を起動せずに、cdp_ws.rs の WebSocket トランスポートや engine.rs のアタッチ処理を検証するために使う。
// 主な利用箇所: v2_tests.rs（OOPIF・iframe を含むスナップショットのテスト）や cdp_ws.rs のテスト。
// 使い方の流れ:
//   1) テストが「コマンド（MockCall）→ 応答（MockReply）」を決めるハンドラー関数を用意する
//   2) `MockCdpServer::start(handler)` でループバックの空きポートにサーバーを立てる
//   3) `ws_url()` で得た URL にテスト対象のコードを接続させる
//   4) サーバーは受信コマンドごとにハンドラーを呼び、イベント → 応答の順で送り返す

use std::net::SocketAddr;
use std::sync::Arc;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

/// One decoded incoming CDP command.
///
/// デコード済みの受信 CDP コマンド1件。
pub(crate) struct MockCall {
    pub method: String,
    pub params: Value,
    pub session_id: Option<String>,
}

/// An event frame the mock emits before a reply.
///
/// 模擬エンドポイントが応答の前に送出するイベントフレーム。
pub(crate) struct MockEvent {
    pub method: String,
    pub params: Value,
    pub session_id: Option<String>,
}

/// The scripted reaction to one command.
///
/// 一つのコマンドに対してあらかじめ決めた応答動作。
pub(crate) struct MockReply {
    pub events: Vec<MockEvent>,
    pub result: Result<Value, (i64, String)>,
}

impl MockReply {
    // 【補足】成功応答（`{"id":..,"result":..}`）を返す場合のヘルパー。
    pub fn ok(result: Value) -> Self {
        Self {
            events: Vec::new(),
            result: Ok(result),
        }
    }

    // 【補足】CDP のエラー応答（`{"id":..,"error":{"code","message"}}`）を返す場合のヘルパー。
    pub fn err(code: i64, message: &str) -> Self {
        Self {
            events: Vec::new(),
            result: Err((code, message.to_owned())),
        }
    }

    /// The exact shape Chromium uses for an unimplemented method.
    ///
    /// 未実装のメソッドに対して Chromium が使うエラーの形式を正確に再現する。
    pub fn method_not_found(method: &str) -> Self {
        Self::err(-32601, &format!("'{method}' wasn't found"))
    }

    // 【補足】応答の前に送るイベントを付け加えるビルダー風メソッド（self を消費して返す）。
    pub fn with_events(mut self, events: Vec<MockEvent>) -> Self {
        self.events = events;
        self
    }
}

// 【補足】ハンドラーの型。`Arc<dyn Fn(...)>` は「スレッド間で共有できる関数オブジェクト」
// （Java の `Function<MockCall, MockReply>` を共有参照で持つイメージ）。Send + Sync は別スレッドから呼べることを示す。
pub(crate) type MockHandler = Arc<dyn Fn(&MockCall) -> MockReply + Send + Sync>;

/// A running mock endpoint. Dropping it aborts the accept loop.
///
/// 稼働中の模擬エンドポイント。破棄すると接続受け付けのループを中断する。
pub(crate) struct MockCdpServer {
    addr: SocketAddr,
    accept_task: tokio::task::JoinHandle<()>,
}

impl MockCdpServer {
    // 【補足】サーバーを起動する。ポート 0 を指定して OS に空きポートを割り当てさせ、テストの並行実行で衝突しないようにする。
    // 処理の流れ:
    //   1) accept ループを tokio タスク（軽量な非同期タスク）として起動
    //   2) 接続ごとに別タスクで WebSocket ハンドシェイクを行う
    //   3) テキストメッセージを JSON として解析し、`id` を持つもの（＝コマンド）だけを処理。それ以外は無視
    //   4) ハンドラーの結果に従い、イベントを先に送ってから、同じ id・同じ sessionId で応答を送る
    // 送信失敗（クライアント切断）時はそのタスクを終了する。
    pub async fn start(handler: MockHandler) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let accept_task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let handler = handler.clone();
                tokio::spawn(async move {
                    let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                        return;
                    };
                    while let Some(Ok(msg)) = ws.next().await {
                        let Message::Text(text) = msg else { continue };
                        let Ok(v) = serde_json::from_str::<Value>(&text) else {
                            continue;
                        };
                        let Some(id) = v.get("id").and_then(Value::as_u64) else {
                            continue;
                        };
                        let call = MockCall {
                            method: v
                                .get("method")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned(),
                            params: v.get("params").cloned().unwrap_or_else(|| json!({})),
                            session_id: v
                                .get("sessionId")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        };
                        let reply = handler(&call);
                        for event in reply.events {
                            let mut frame =
                                json!({ "method": event.method, "params": event.params });
                            if let Some(sid) = event.session_id {
                                frame["sessionId"] = json!(sid);
                            }
                            if ws.send(Message::Text(frame.to_string())).await.is_err() {
                                return;
                            }
                        }
                        let mut response = match reply.result {
                            Ok(result) => json!({ "id": id, "result": result }),
                            Err((code, message)) => {
                                json!({ "id": id, "error": { "code": code, "message": message } })
                            }
                        };
                        if let Some(sid) = &call.session_id {
                            response["sessionId"] = json!(sid);
                        }
                        if ws.send(Message::Text(response.to_string())).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        Self { addr, accept_task }
    }

    // 【補足】接続先 URL を返す。本物の Chrome のブラウザー用エンドポイントと同じ形のパスにしている。
    pub fn ws_url(&self) -> String {
        format!("ws://127.0.0.1:{}/devtools/browser/mock", self.addr.port()) // パス部分は任意（サーバーは見ない）
    }
}

// 【補足】Drop は Java の close()/finalizer に相当するが、スコープを抜けた時点で確実に呼ばれる（RAII）。
// テスト終了時に accept ループのタスクを止め、ポートやタスクが残らないようにする。
impl Drop for MockCdpServer {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}
