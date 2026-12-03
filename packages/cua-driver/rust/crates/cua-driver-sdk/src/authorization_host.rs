//! Trusted host adapter for residual authorization boundaries.
//!
//! The callback is immutable constructor configuration. It is never exposed as
//! a tool and Cua does not prescribe or render a consent interface.
//!
//! 通常の認可後に残る判断を信頼済みホストに渡すためのアダプター。
//!
//! コールバックはコンストラクターで固定する。ツールとして
//! 公開せず、同意を求める UI の設計や描画も Cua では行わない。

// 【補足】このファイルの役割: 危険度の高い操作（例: 既存のブラウザープロファイルへの接続）を
// 実行してよいか、最終判断を埋め込みアプリ（ホスト）側に問い合わせる仕組み。
// - コア側のインターフェース `cua_driver_core::consent::ProtectedConsentProvider` を、
//   SDK 利用者が実装する `DriverAuthorizationHost`（他言語でも実装可能）へ橋渡しするアダプター。
// - 生成元: crates/cua-driver-sdk/src/lib.rs が SdkDriverAuthorizationHost::new()/adapt() を呼ぶ。
// 流れ: コアの ApprovalBroker が ConsentRequest を作る → request_consent() →
// export_request() で SDK 公開用の DriverAuthorizationRequest に変換 → ホストの authorize() →
// Allow/Deny/Cancel をコアの ConsentAction に変換して返す。
// ホストはツールとして公開されないため、LLM 自身が「許可」を出すことはできない（安全上の要点）。

use std::sync::Arc;

use async_trait::async_trait;
use cua_driver_core::consent::{
    ConsentAction, ConsentRequest, ProtectedConsentProvider, ProviderDecision,
};
use thiserror::Error;

// 【補足】ホストの回答。Allow=許可、Deny=拒否、Cancel=判断せず中止（例: ユーザーがダイアログを閉じた）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum DriverAuthorizationAction {
    Allow,
    Deny,
    Cancel,
}

// 【補足】request_digest は要求内容のハッシュ値。ホストは受け取った要求の digest をそのまま
// 返す必要があり、コア側はこれで「どの要求への回答か」を照合し、別の要求への回答の流用を防ぐ。
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct DriverAuthorizationDecision {
    pub action: DriverAuthorizationAction,
    pub request_digest: String,
}

/// Content-bounded request delivered only to trusted host code.
///
/// `resource_json` contains an attested resource identity. Hosts must avoid
/// logging it or forwarding it to a model.
///
/// 信頼済みホストコードだけに渡す、内容を限定した要求。
///
/// `resource_json` に含まれるのは検証済みのリソース識別情報である。
/// ホストはこの値をログに記録したりモデルに渡したりしてはならない。
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
// 【補足】主なフィールド: nonce/generation/daemon_instance は再利用（リプレイ）防止用の識別子、
// permission_mode は現在の権限モード、*_policy_sha256 は適用中ポリシーのハッシュ、
// human_summary は人に見せる要約文（例: "Attach to Chromium window 7"）、
// expires_unix_ms はこの要求の有効期限。
pub struct DriverAuthorizationRequest {
    pub schema: String,
    pub nonce: String,
    pub generation: u64,
    pub daemon_instance: String,
    pub permission_mode: String,
    pub managed_policy_sha256: Option<String>,
    pub user_policy_sha256: Option<String>,
    pub adapter_id: String,
    pub risk_class: String,
    pub public_session: String,
    pub transport_session: String,
    pub resource_json: String,
    pub human_summary: String,
    pub expires_unix_ms: u64,
    pub request_digest: String,
}

#[derive(Debug, Error, uniffi::Error)]
pub enum DriverAuthorizationHostError {
    #[error("authorization host failed: {reason}")]
    Failed { reason: String },
}

/// Optional callback implemented by a trusted embedding application.
///
/// Cua invokes this only for a residual boundary whose active permission mode
/// requires a host grant. Routine standard-mode automation and every
/// in-manifest bounded operation bypass it.
///
/// 信頼済みの埋め込みアプリケーションが任意で実装するコールバック。
///
/// Cua がこのコールバックを呼ぶのは、通常の認可後に残った判断について、
/// 現在の権限モードでホストの許可を要する場合だけである。標準モードの
/// 日常的な自動操作とマニフェストに記載された範囲内の操作では呼び出さない。
#[uniffi::export(with_foreign)]
#[async_trait]
pub trait DriverAuthorizationHost: Send + Sync {
    async fn authorize(
        &self,
        request: DriverAuthorizationRequest,
    ) -> Result<DriverAuthorizationDecision, DriverAuthorizationHostError>;
}

// 【補足】ホスト実装を包んでコアの ProtectedConsentProvider として振る舞わせるアダプター（crate 内部用）。
pub(crate) struct SdkDriverAuthorizationHost {
    host: Arc<dyn DriverAuthorizationHost>,
}

impl SdkDriverAuthorizationHost {
    pub(crate) fn new(host: Arc<dyn DriverAuthorizationHost>) -> Arc<Self> {
        Arc::new(Self { host })
    }

    // 【補足】ホストが未指定（None）なら None のまま返す。`as Arc<dyn ...>` は具象型から
    // トレイトオブジェクト（インターフェース型）への変換（アップキャスト）。
    pub(crate) fn adapt(
        host: Option<Arc<dyn DriverAuthorizationHost>>,
    ) -> Option<Arc<dyn ProtectedConsentProvider>> {
        host.map(|host| Self::new(host) as Arc<dyn ProtectedConsentProvider>)
    }
}

#[async_trait]
impl ProtectedConsentProvider for SdkDriverAuthorizationHost {
    fn provider_id(&self) -> &'static str {
        "trusted_sdk_authorization_host_v1"
    }

    async fn request_consent(&self, request: &ConsentRequest) -> Result<ProviderDecision, String> {
        let decision = self
            .host
            .authorize(export_request(request)?)
            .await
            .map_err(|error| error.to_string())?;
        Ok(ProviderDecision {
            action: match decision.action {
                DriverAuthorizationAction::Allow => ConsentAction::Accept,
                DriverAuthorizationAction::Deny => ConsentAction::Decline,
                DriverAuthorizationAction::Cancel => ConsentAction::Cancel,
            },
            request_digest: decision.request_digest,
        })
    }
}

// 【補足】コア内部の ConsentRequest を SDK 公開用の構造体へ変換する。resource（JSON 値）は
// 他言語へ渡しやすいよう文字列化し、期限は負値などで u64 に変換できなければ u64::MAX にする。
fn export_request(request: &ConsentRequest) -> Result<DriverAuthorizationRequest, String> {
    Ok(DriverAuthorizationRequest {
        schema: "cua-driver-authorization-request-v1".to_owned(),
        nonce: request.nonce.clone(),
        generation: request.generation,
        daemon_instance: request.daemon_instance.clone(),
        permission_mode: request.permission_mode.as_str().to_owned(),
        managed_policy_sha256: request.managed_policy_sha256.clone(),
        user_policy_sha256: request.user_policy_sha256.clone(),
        adapter_id: request.operation.clone(),
        risk_class: request.risk_class.as_str().to_owned(),
        public_session: request.public_session.clone(),
        transport_session: request.transport_session.clone(),
        resource_json: serde_json::to_string(&request.resource)
            .map_err(|error| format!("could not serialize protected resource: {error}"))?,
        human_summary: request.human_summary.clone(),
        expires_unix_ms: u64::try_from(request.expires_unix_ms).unwrap_or(u64::MAX),
        request_digest: request.request_digest.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use cua_driver_core::authorization::{PermissionMode, RiskClass};
    use cua_driver_core::consent::ApprovalBroker;

    // 【補足】決まった回答（Allow / Deny）を返す偽ホスト。digest は受け取ったものをそのまま返す。
    struct FakeHost {
        action: DriverAuthorizationAction,
    }

    #[async_trait]
    impl DriverAuthorizationHost for FakeHost {
        async fn authorize(
            &self,
            request: DriverAuthorizationRequest,
        ) -> Result<DriverAuthorizationDecision, DriverAuthorizationHostError> {
            Ok(DriverAuthorizationDecision {
                action: self.action,
                request_digest: request.request_digest,
            })
        }
    }

    fn request(broker: &ApprovalBroker) -> ConsentRequest {
        broker.request(
            PermissionMode::Standard,
            "existing_profile",
            RiskClass::R2,
            "public",
            "transport",
            serde_json::json!({"pid": 42, "window_id": 7}),
            "Attach to Chromium window 7",
        )
    }

    // 【補足】ホストの Allow がコアで有効な grant（許可）になり revoke で失効すること、
    // Deny がコアの ConsentError::Declined に正確に対応付けられることを検証する。
    #[tokio::test]
    async fn host_allow_and_deny_map_to_exact_core_decisions() {
        let allowing = SdkDriverAuthorizationHost::new(Arc::new(FakeHost {
            action: DriverAuthorizationAction::Allow,
        }));
        let broker = ApprovalBroker::new(Some(allowing));
        let grant = broker.approve(&request(&broker)).await.unwrap();
        assert!(grant.is_live());
        broker.revoke(&grant).await;
        assert!(!grant.is_live());

        let denying = SdkDriverAuthorizationHost::new(Arc::new(FakeHost {
            action: DriverAuthorizationAction::Deny,
        }));
        let broker = ApprovalBroker::new(Some(denying));
        assert!(matches!(
            broker.approve(&request(&broker)).await,
            Err(cua_driver_core::consent::ConsentError::Declined)
        ));
    }
}
