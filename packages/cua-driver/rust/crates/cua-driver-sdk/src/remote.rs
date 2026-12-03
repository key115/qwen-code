//! Transport-free remote Driver connection backend.
//!
//! A carrier (gRPC, HTTP/2, Fleet, or another authenticated channel) implements
//! [`DriverEnvelopeChannel`]. The SDK continues to expose the same typed
//! `CuaDriver` methods and never depends on that carrier.
//!
//! 通信方式に依存しないリモート Driver 接続用バックエンド。
//!
//! gRPC、HTTP/2、Fleet、またはほかの認証済み通信路を提供する
//! 側が [`DriverEnvelopeChannel`] を実装する。SDK は共通の型付き
//! `CuaDriver` メソッドを引き続き公開し、特定の通信方式には依存しない。

// 【補足】このファイルの役割: CuaDriver（lib.rs）の 3 つ目のバックエンド「Remote」を実装する。
// lib.rs の CuaDriver::connect_remote() が RemoteDriverClient::connect() を呼び、
// DriverBackend::Remote として保持する。CuaDriver の各メソッド（click、list_tools 等）は
// 最終的にここの exchange() で「要求エンベロープ（DriverRequestEnvelope）」に詰められ、
// 利用側が実装した DriverEnvelopeChannel（gRPC 等の実際の通信）へ渡される。
// つまり SDK は「何を送るか（エンベロープの形式）」と「安全性の検査」だけを担当し、
// 「どう送るか（ネットワーク）」は呼び出し側に委ねる設計。
// Java で言えば、送信処理をインターフェース（trait）として外部注入する Strategy パターンに近い。
use crate::{DriverError, DriverMetadata, TrustedSessionOptions};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

// 【補足】DRIVER_ENVELOPE_VERSION: この SDK が送受信するエンベロープ形式のバージョン。
// negotiate() で通信路の対応範囲（minimum..=maximum）に含まれるか確認する。
// DEFAULT_REMOTE_DEADLINE: 各要求に付ける締め切り（現在時刻 + 120 秒）。
// 受信側はこの時刻を過ぎた要求を実行しない想定【推測】。
pub const DRIVER_ENVELOPE_VERSION: u32 = 1;
const DEFAULT_REMOTE_DEADLINE: Duration = Duration::from_secs(120);

// 【補足】DriverRequestEnvelope: リモートへ送る 1 件の要求。serde で JSON 等にシリアライズされる。
// - request_id: 毎回 UUID v4 で生成。応答との突き合わせとキャンセル指定に使う。
// - operation: "metadata" / "list" / "sessions_list" / "call" のいずれか（下の各メソッド参照）。
// - name / arguments: operation が "call" のときのツール名と引数（JSON）。
// - #[serde(skip_serializing_if = "Option::is_none")] は None のフィールドを出力から省く指定。
//   Java の Jackson でいう @JsonInclude(NON_NULL) に相当する。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DriverRequestEnvelope {
    pub envelope_version: u32,
    pub request_id: String,
    pub operation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arguments: Option<Value>,
    pub deadline_unix_ms: u128,
}

// 【補足】DriverResponseEnvelope: リモートから返る応答。
// ok=true なら result に結果 JSON、ok=false なら error / error_code に失敗内容が入る。
// exchange() は envelope_version と request_id が要求と一致するかを必ず検査する。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DriverResponseEnvelope {
    pub envelope_version: u32,
    pub request_id: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// False means the carrier lost the response after dispatch and cannot
    /// prove whether an external side effect occurred.
    ///
    /// false は、送出後に通信路で応答が失われ、外部に
    /// 副作用が生じたかどうかを確定できないことを示す。
    pub completion_known: bool,
}

/// Version and lifecycle features negotiated with an authenticated remote
/// carrier before any Driver envelope is dispatched.
///
/// Driver エンベロープを送出する前に認証済みの
/// リモート通信路と合意した、バージョンとライフサイクル機能。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DriverChannelCapabilities {
    pub minimum_envelope_version: u32,
    pub maximum_envelope_version: u32,
    pub supports_cancellation: bool,
}

// 【補足】#[async_trait] は「トレイト（Java のインターフェース相当）に async fn を書けるようにする」マクロ。
// Send + Sync はスレッド間で共有・送信してよい型であることの制約（Arc<dyn ...> で共有するため）。
// 利用側（通信路の実装者）が実装すべきメソッド:
//   1. negotiate: 対応バージョンとキャンセル可否の申告（既定実装はキャンセル非対応 = 送出拒否）
//   2. exchange: 要求エンベロープを送って応答エンベロープを受け取る（本体）
//   3. bind_session: セッションに紐付いた別の通信路を作る
//   4. close / cancel: 終了・個別要求の取り消し
//   5. authenticated_principal / connection_generation: 認証済み主体と接続世代の識別子（空文字は不可）
/// Authenticated asynchronous carrier for generated Driver envelopes.
///
/// `bind_session` returns a new opaque channel already bound to the effective
/// session context. It never returns a serialized lease, token, or session
/// authority for the caller to replay on another connection.
///
/// 生成された Driver エンベロープ用の認証済み非同期通信路。
///
/// `bind_session` は、適用されるセッションコンテキストにすでに
/// 紐付いた新しい不透明な通信路を返す。呼び出し元が別接続で再利用できる形で
/// リース、トークン、セッション権限をシリアライズして返すことはない。
#[async_trait]
pub trait DriverEnvelopeChannel: Send + Sync {
    /// Report the carrier's compatible envelope range and lifecycle support.
    ///
    /// The default preserves source compatibility for carriers compiled
    /// against the first public trait revision, but deliberately reports no
    /// cancellation support so new action dispatch fails closed until that
    /// carrier implements the lifecycle contract.
    ///
    /// 通信路が対応するエンベロープのバージョン範囲と、ライフサイクル機能を返す。
    ///
    /// 既定の実装は最初の公開トレイトに合わせて実装された
    /// 通信路とのソース互換性を保つ。キャンセルへの対応は
    /// 明示的に未対応と報告し、その通信路がライフサイクルの
    /// 契約を実装するまで新たな操作の送出を拒否する。
    async fn negotiate(&self) -> Result<DriverChannelCapabilities, String> {
        Ok(DriverChannelCapabilities {
            minimum_envelope_version: DRIVER_ENVELOPE_VERSION,
            maximum_envelope_version: DRIVER_ENVELOPE_VERSION,
            supports_cancellation: false,
        })
    }

    async fn exchange(
        &self,
        request: DriverRequestEnvelope,
    ) -> Result<DriverResponseEnvelope, String>;

    async fn bind_session(
        &self,
        options: TrustedSessionOptions,
    ) -> Result<Arc<dyn DriverEnvelopeChannel>, String>;

    async fn close(&self) -> Result<(), String>;

    /// Cancel one in-flight request by its opaque request identity. Carriers
    /// must make this idempotent because local future destruction can race a
    /// response already in transit.
    ///
    /// 不透明な要求識別子を指定して処理中の要求を 1 件キャンセルする。
    /// ローカルの future の破棄が返送中の応答と競合し
    /// 得るため、通信路ではこの操作を冪等にする必要がある。
    async fn cancel(&self, _request_id: &str) -> Result<(), String> {
        Err("remote Driver carrier does not implement request cancellation".into())
    }

    fn authenticated_principal(&self) -> &str;
    fn connection_generation(&self) -> &str;
}

// 【補足】RemoteDriverClient: CuaDriver のリモートバックエンド本体（lib.rs の DriverBackend::Remote が保持）。
// pub(crate) はクレート内だけに公開する可視性（Java のパッケージプライベートに近い）。
// closed は shutdown() 済みかどうかのフラグ。AtomicBool なのでロックなしで複数スレッドから安全に読み書きできる。
pub(crate) struct RemoteDriverClient {
    channel: Arc<dyn DriverEnvelopeChannel>,
    closed: AtomicBool,
}

impl RemoteDriverClient {
    // 【補足】通信路の主体（principal）と接続世代（generation）が空なら設定エラーとして拒否する。
    // これらは後の bind_session() で「同じ認証主体・同じ接続のままか」を検証するのに使うため必須。
    pub(crate) fn connect(
        channel: Arc<dyn DriverEnvelopeChannel>,
    ) -> Result<Arc<Self>, DriverError> {
        if channel.authenticated_principal().trim().is_empty()
            || channel.connection_generation().trim().is_empty()
        {
            return Err(DriverError::Configuration {
                reason:
                    "remote Driver channels require an authenticated principal and connection generation"
                        .into(),
            });
        }
        Ok(Arc::new(Self {
            channel,
            closed: AtomicBool::new(false),
        }))
    }

    pub(crate) fn is_available(&self) -> bool {
        !self.closed.load(Ordering::Acquire)
    }

    pub(crate) async fn metadata(&self) -> Result<DriverMetadata, DriverError> {
        let value = exchange(&self.channel, "metadata", None, None).await?;
        serde_json::from_value(value).map_err(|error| DriverError::Protocol {
            reason: format!("remote Driver returned invalid metadata: {error}"),
        })
    }

    pub(crate) async fn list_tools(&self) -> Result<Value, DriverError> {
        exchange(&self.channel, "list", None, None).await
    }

    pub(crate) async fn list_host_sessions(&self) -> Result<Value, DriverError> {
        exchange(&self.channel, "sessions_list", None, None).await
    }

    pub(crate) async fn invoke(&self, name: &str, arguments: Value) -> Result<Value, DriverError> {
        exchange(
            &self.channel,
            "call",
            Some(name.to_owned()),
            Some(arguments),
        )
        .await
    }

    // 【補足】セッション専用の通信路を作る手順:
    //   1. 元の通信路が互換（バージョン・キャンセル対応）か negotiate で確認
    //   2. 通信路実装の bind_session() でセッション紐付き通信路を取得
    //   3. 新しい通信路の principal / generation が元と同じか確認（別の認証主体への
    //      すり替えを防ぐセキュリティ検査）
    //   4. 新しい通信路についても negotiate で互換性を確認
    // 戻り値の RemoteBoundSession は lib.rs のセッションバックエンド（Remote 分岐）で使われる。
    pub(crate) async fn bind_session(
        &self,
        options: TrustedSessionOptions,
    ) -> Result<Arc<RemoteBoundSession>, DriverError> {
        negotiate(&self.channel).await?;
        let channel = self
            .channel
            .bind_session(options)
            .await
            .map_err(|reason| DriverError::Remote { reason })?;
        if channel.authenticated_principal() != self.channel.authenticated_principal()
            || channel.connection_generation() != self.channel.connection_generation()
        {
            return Err(DriverError::Remote {
                reason: "remote bound session changed principal or connection generation".into(),
            });
        }
        negotiate(&channel).await?;
        Ok(Arc::new(RemoteBoundSession {
            channel,
            closed: AtomicBool::new(false),
        }))
    }

    // 【補足】swap(true) は「true を書き込み、直前の値を返す」原子操作。
    // すでに true（閉鎖済み）なら何もしないので、複数回呼ばれても close は 1 度しか走らない（冪等）。
    pub(crate) async fn shutdown(&self) -> Result<(), DriverError> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        self.channel
            .close()
            .await
            .map_err(|reason| DriverError::Remote { reason })
    }
}

// 【補足】RemoteBoundSession: 特定セッションに紐付いたリモート通信路のラッパー。
// 閉じた後の invoke は DriverError::Shutdown を返す。Drop（スコープ外れ）時にも自動で close する。
pub(crate) struct RemoteBoundSession {
    channel: Arc<dyn DriverEnvelopeChannel>,
    closed: AtomicBool,
}

impl RemoteBoundSession {
    pub(crate) async fn invoke(&self, name: &str, arguments: Value) -> Result<Value, DriverError> {
        if self.closed.load(Ordering::Acquire) {
            return Err(DriverError::Shutdown);
        }
        exchange(
            &self.channel,
            "call",
            Some(name.to_owned()),
            Some(arguments),
        )
        .await
    }

    // 【補足】close は同期関数（Drop からも呼ばれる）だが、channel.close() は async。
    // そこで別スレッドを立て、使い捨ての単一スレッド tokio ランタイムで block_on して完了させる。
    // 呼び出し元をブロックせず、既存ランタイムの有無にも依存しないための工夫。結果は無視する（ベストエフォート）。
    pub(crate) fn close(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let channel = self.channel.clone();
        std::thread::spawn(move || {
            if let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                let _ = runtime.block_on(channel.close());
            }
        });
    }
}

impl Drop for RemoteBoundSession {
    fn drop(&mut self) {
        self.close();
    }
}

// 【補足】全リモート操作の共通処理。手順:
//   1. negotiate で通信路の互換性を確認（キャンセル非対応なら送出前に失敗 = fail closed）
//   2. UUID の request_id を作り、RemoteCancellationGuard を用意する
//      （await 中に future が破棄された＝呼び出し側が中断した場合、Drop で cancel を送るため）
//   3. channel.exchange で送信。通信エラー時、operation が "call"（実際の操作）なら
//      「操作が実行されたか不明」を表す ActionInterrupted(Unknown) に変換する。
//      クリック等の副作用が起きたかもしれないので、単純なリトライを誤って促さないため。
//   4. 応答が返ったら guard を解除（disarm）し、バージョンと request_id の一致を検査
//   5. completion_known=false なら ActionInterrupted(Unknown)、ok=false なら Tool エラー
//   6. 成功時は result（無ければ JSON null）を返す
async fn exchange(
    channel: &Arc<dyn DriverEnvelopeChannel>,
    operation: &str,
    name: Option<String>,
    arguments: Option<Value>,
) -> Result<Value, DriverError> {
    negotiate(channel).await?;
    let request_id = Uuid::new_v4().to_string();
    let mut cancellation = RemoteCancellationGuard::new(channel.clone(), request_id.clone());
    let response = channel
        .exchange(DriverRequestEnvelope {
            envelope_version: DRIVER_ENVELOPE_VERSION,
            request_id: request_id.clone(),
            operation: operation.into(),
            name: name.clone(),
            arguments,
            deadline_unix_ms: now_unix_ms() + DEFAULT_REMOTE_DEADLINE.as_millis(),
        })
        .await
        .map_err(|reason| {
            if operation == "call" {
                DriverError::ActionInterrupted {
                    completion: crate::worker::ActionCompletion::Unknown,
                    reason,
                }
            } else {
                DriverError::Remote { reason }
            }
        })?;
    cancellation.disarm();
    if response.envelope_version != DRIVER_ENVELOPE_VERSION || response.request_id != request_id {
        return Err(DriverError::Protocol {
            reason: "remote Driver response identity mismatch".into(),
        });
    }
    if !response.completion_known {
        return Err(DriverError::ActionInterrupted {
            completion: crate::worker::ActionCompletion::Unknown,
            reason: response
                .error
                .unwrap_or_else(|| "remote completion is unknown".into()),
        });
    }
    if !response.ok {
        return Err(DriverError::Tool {
            tool: name.unwrap_or_else(|| operation.into()),
            message: response
                .error
                .unwrap_or_else(|| "remote Driver request failed".into()),
            error_code: response.error_code.unwrap_or_default(),
        });
    }
    Ok(response.result.unwrap_or(Value::Null))
}

// 【補足】通信路の申告を検査する。この SDK のバージョンが対応範囲外、または
// キャンセル非対応ならプロトコルエラーにする。キャンセルできない通信路だと、
// 呼び出し側が中断しても遠隔の操作が止まらず、状態が不明になるため送出自体を拒否する。
async fn negotiate(channel: &Arc<dyn DriverEnvelopeChannel>) -> Result<(), DriverError> {
    let capabilities = channel
        .negotiate()
        .await
        .map_err(|reason| DriverError::Remote { reason })?;
    if capabilities.minimum_envelope_version > DRIVER_ENVELOPE_VERSION
        || capabilities.maximum_envelope_version < DRIVER_ENVELOPE_VERSION
    {
        return Err(DriverError::Protocol {
            reason: format!(
                "remote Driver envelope version {} is outside carrier range {}..={}",
                DRIVER_ENVELOPE_VERSION,
                capabilities.minimum_envelope_version,
                capabilities.maximum_envelope_version
            ),
        });
    }
    if !capabilities.supports_cancellation {
        return Err(DriverError::Protocol {
            reason: "remote Driver carrier does not support request cancellation".into(),
        });
    }
    Ok(())
}

// 【補足】RemoteCancellationGuard: RAII（スコープを抜けると自動で後始末する仕組み）による取り消し用ガード。
// Rust の async では、呼び出し側が future を破棄すると await の途中で処理が打ち切られる。
// その場合でも Drop が走るので、request_id が残っていれば（= disarm 前なら）リモートへ cancel を送る。
// Java の try-finally で「完了しなかったら取り消し」を書くのに近いが、中断時も確実に実行される点が異なる。
struct RemoteCancellationGuard {
    channel: Arc<dyn DriverEnvelopeChannel>,
    request_id: Option<String>,
}

impl RemoteCancellationGuard {
    fn new(channel: Arc<dyn DriverEnvelopeChannel>, request_id: String) -> Self {
        Self {
            channel,
            request_id: Some(request_id),
        }
    }

    fn disarm(&mut self) {
        self.request_id = None;
    }
}

impl Drop for RemoteCancellationGuard {
    // 【補足】tokio ランタイム上で Drop された場合はそのランタイムに cancel タスクを投入する。
    // ランタイム外の場合は別スレッドで一時ランタイムを作って cancel を実行する。
    // Drop は同期関数なので、ここで直接 await できないための分岐。
    fn drop(&mut self) {
        let Some(request_id) = self.request_id.take() else {
            return;
        };
        let channel = self.channel.clone();
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = channel.cancel(&request_id).await;
            });
        } else {
            std::thread::spawn(move || {
                if let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                {
                    let _ = runtime.block_on(channel.cancel(&request_id));
                }
            });
        }
    }
}

fn now_unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}
