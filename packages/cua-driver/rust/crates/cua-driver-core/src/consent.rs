//! Trusted host authorization seam.
//!
//! Ordinary MCP elicitation, tool arguments, inherited stdio, files, and
//! environment variables never implement this trait. A provider is installed
//! in-process by a trusted host/platform adapter and returns its decision
//! directly to the daemon, bound to the exact request digest. Out-of-process
//! implementations must authenticate their private channel before adapting it
//! to this interface.
//!
//! 信頼済みホストが認可を提供するためのインターフェース。
//!
//! 通常の MCP の入力要求、ツール引数、継承した標準入出力、
//! ファイル、環境変数がこのトレイトを実装することはない。
//! 信頼済みホストまたはプラットフォームのアダプターがプロバイダーを
//! プロセス内に設定し、要求の正確なダイジェストに結び付いた判断を
//! デーモンへ直接返す。別プロセスで実装する場合は、まず非公開の
//! 通信路を認証してからこのインターフェースに接続する。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::authorization::{ModeBehavior, PermissionMode, RiskClass, ENFORCEMENT_ADAPTERS};

// 【補足】このファイルの役割:
// エージェントが危険度の高い操作（既存ブラウザプロファイルへの接続、他プロセスの制御など
// 「保護対象リソース」）を行う前に、信頼できるホストアプリ（組み込み先の UI 等）から
// 人間の承認（consent）を得て、その承認を「許可（grant）」として一定時間キャッシュする仕組み。
// 主な構成要素:
// - ProtectedConsentProvider: 承認を実際に取得するホスト側の実装（例: crates/cua-driver-sdk/src/authorization_host.rs）。
// - ApprovalBroker: 承認要求（ConsentRequest）を作り、SHA-256 ダイジェストで改ざんを検出しつつ
//   プロバイダーへ問い合わせる仲介役。
// - ProtectedResourceGrants: 権限モード（Standard / Bounded / Unrestricted）とアダプター定義に従い、
//   承認が必要か判定し、得た許可をセッション・リソース単位で保持する。
// - ProtectedResourceOwnershipStore: Cua 自身が起動したプロセスの記録（PID 再利用対策の指紋付き）。
// 主な利用箇所: crates/cua-driver-core/src/tool.rs、crates/cua-driver-core/src/browser/engine.rs。
// セキュリティ上の要点: ツール引数や MCP の入力要求（エージェント側が制御できる経路）から
// 承認を偽装できないよう、承認はプロセス内で登録された信頼済みプロバイダーからのみ受け付ける。

// 【補足】承認要求の有効期限（2 分）。期限を過ぎた承認は使えない（古い承認の流用を防ぐ）。
const DEFAULT_REQUEST_TTL: Duration = Duration::from_secs(2 * 60);

// 【補足】ユーザーの回答: 承認（Accept）/ 拒否（Decline）/ キャンセル（Cancel）。
// MCP の elicitation（入力要求）の応答と同じ 3 種類。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConsentAction {
    Accept,
    Decline,
    Cancel,
}

// 【補足】プロバイダーが返す判断。request_digest には「どの要求に対する回答か」を示すため、
// 受け取った要求のダイジェストをそのまま入れて返す必要がある（別の要求への回答の流用を防ぐ）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderDecision {
    pub action: ConsentAction,
    pub request_digest: String,
}

/// Exact, bounded request rendered by a protected provider. `resource` is
/// typed by the caller and never copied into telemetry or refusal strings.
///
/// 保護されたプロバイダーが表示する、対象と範囲を限定した要求。呼び出し元が
/// 型付きで指定する `resource` は、テレメトリや拒否理由の文字列にコピーしない。
// 【補足】主なフィールド:
// - nonce / generation / daemon_instance: 要求ごと・デーモン起動ごとに一意な値。同じ内容の要求でも
//   ダイジェストが毎回変わるので、過去の承認を再利用（リプレイ）できない。
// - managed_policy_sha256 / user_policy_sha256: 承認時点のポリシーファイルのハッシュ。
// - operation: 対象アダプター ID（例: "browser_prepare.existing_profile"）。
// - resource: 対象リソースの詳細 JSON（例: {"pid":42,"window_id":7}）。
// - human_summary: ホストがユーザーに見せる説明文。
// - request_digest: 上記全体の SHA-256（digest_request() で計算）。
#[derive(Debug, Clone, Serialize)]
pub struct ConsentRequest {
    pub schema: &'static str,
    pub nonce: String,
    pub generation: u64,
    pub daemon_instance: String,
    pub permission_mode: PermissionMode,
    pub managed_policy_sha256: Option<String>,
    pub user_policy_sha256: Option<String>,
    pub operation: String,
    pub risk_class: RiskClass,
    pub public_session: String,
    pub transport_session: String,
    pub resource: Value,
    pub human_summary: String,
    pub expires_unix_ms: u128,
    pub request_digest: String,
}

/// Trusted integration contract. The embedding host decides how to obtain
/// authorization. Cua never requires the host to render a particular UI.
///
/// 信頼済みの統合先との契約。認可を得る方法は組み込みホストが
/// 決める。Cua が特定の UI の表示をホストに要求することはない。
#[async_trait]
pub trait ProtectedConsentProvider: Send + Sync + 'static {
    fn provider_id(&self) -> &'static str;

    async fn request_consent(&self, request: &ConsentRequest) -> Result<ProviderDecision, String>;
}

// 【補足】承認によって得られた許可。revoked フラグは Arc で共有されているため、clone した
// コピーのどれかで revoke() すると全コピーが無効になる（セッション終了時などに一括失効させるため）。
#[derive(Debug, Clone)]
pub struct ProtectedGrant {
    pub id: Uuid,
    pub provider_id: &'static str,
    pub request_digest: String,
    revoked: Arc<AtomicBool>,
}

impl ProtectedGrant {
    pub fn is_live(&self) -> bool {
        !self.revoked.load(Ordering::Acquire)
    }

    pub fn revoke(&self) {
        self.revoked.store(true, Ordering::Release);
    }
}

// 【補足】承認処理の失敗理由。thiserror の `#[error("...")]` で各バリアントの表示メッセージ
// （Java の例外メッセージに相当）を定義している。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ConsentError {
    #[error("no request-bound confirmation provider is available")]
    Unavailable,
    #[error("confirmation was declined")]
    Declined,
    #[error("confirmation was canceled")]
    Canceled,
    #[error("confirmation provider failed: {0}")]
    Provider(String),
    #[error("confirmation response did not match the exact request digest")]
    DigestMismatch,
    #[error("confirmation expired before activation")]
    Expired,
    #[error("protected resource is outside the capability manifest: {0}")]
    BoundedResource(String),
}

// 【補足】承認要求の作成とプロバイダーへの問い合わせを仲介する。provider が None の場合
// （unavailable()）は、承認が必要な操作はすべて Unavailable エラーになる（fail-closed: 安全側に倒す）。
#[derive(Clone)]
pub struct ApprovalBroker {
    daemon_instance: Arc<str>,
    next_generation: Arc<AtomicU64>,
    provider: Option<Arc<dyn ProtectedConsentProvider>>,
}

impl ApprovalBroker {
    pub fn unavailable() -> Self {
        Self::new(None)
    }

    pub fn new(provider: Option<Arc<dyn ProtectedConsentProvider>>) -> Self {
        Self {
            daemon_instance: Arc::from(Uuid::new_v4().to_string()),
            next_generation: Arc::new(AtomicU64::new(1)),
            provider,
        }
    }

    pub fn provider_id(&self) -> Option<&'static str> {
        self.provider
            .as_ref()
            .map(|provider| provider.provider_id())
    }

    // 【補足】現在のポリシーファイルのハッシュを読み込んで request_bound() を呼ぶ簡易版。
    #[allow(clippy::too_many_arguments)]
    pub fn request(
        &self,
        permission_mode: PermissionMode,
        operation: impl Into<String>,
        risk_class: RiskClass,
        public_session: impl Into<String>,
        transport_session: impl Into<String>,
        resource: Value,
        human_summary: impl Into<String>,
    ) -> ConsentRequest {
        self.request_bound(
            permission_mode,
            operation,
            risk_class,
            public_session,
            transport_session,
            resource,
            human_summary,
            crate::policy::managed_policy_sha256().ok().flatten(),
            crate::policy::user_policy_sha256().ok().flatten(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn request_bound(
        &self,
        permission_mode: PermissionMode,
        operation: impl Into<String>,
        risk_class: RiskClass,
        public_session: impl Into<String>,
        transport_session: impl Into<String>,
        resource: Value,
        human_summary: impl Into<String>,
        managed_policy_sha256: Option<String>,
        user_policy_sha256: Option<String>,
    ) -> ConsentRequest {
        // 【補足】全フィールドを埋めた後、最後に自分自身のダイジェストを計算して格納する
        // （request_digest は計算対象に含めない。digest_request() 参照）。
        let expires_unix_ms = now_unix_ms() + DEFAULT_REQUEST_TTL.as_millis();
        let mut request = ConsentRequest {
            schema: "cua-protected-consent-request-v1",
            nonce: Uuid::new_v4().to_string(),
            generation: self.next_generation.fetch_add(1, Ordering::Relaxed),
            daemon_instance: self.daemon_instance.to_string(),
            permission_mode,
            managed_policy_sha256,
            user_policy_sha256,
            operation: operation.into(),
            risk_class,
            public_session: public_session.into(),
            transport_session: transport_session.into(),
            resource,
            human_summary: human_summary.into(),
            expires_unix_ms,
            request_digest: String::new(),
        };
        request.request_digest = digest_request(&request);
        request
    }

    // 【補足】承認を求め、得られたら許可（ProtectedGrant）を発行する。手順:
    // 1. プロバイダー未登録なら Unavailable。
    // 2. 期限切れ、または要求内容とダイジェストが一致しない（改ざん）なら拒否。
    // 3. 残り時間をタイムアウトとしてプロバイダーへ問い合わせる（tokio::time::timeout）。
    //    ユーザーが応答しないまま待ち続けることを防ぐ。
    // 4. 回答のダイジェストが要求と一致しなければ DigestMismatch。
    // 5. Accept 以外は Declined / Canceled。
    // 6. 回答待ちの間に期限切れになっていないか再確認してから許可を発行する。
    pub async fn approve(&self, request: &ConsentRequest) -> Result<ProtectedGrant, ConsentError> {
        let provider = self.provider.as_ref().ok_or(ConsentError::Unavailable)?;
        if request.expires_unix_ms < now_unix_ms() {
            return Err(ConsentError::Expired);
        }
        if request.request_digest != digest_request(request) {
            return Err(ConsentError::DigestMismatch);
        }
        let decision = tokio::time::timeout(remaining(request)?, provider.request_consent(request))
            .await
            .map_err(|_| ConsentError::Provider("request timed out".to_owned()))?
            .map_err(ConsentError::Provider)?;
        if decision.request_digest != request.request_digest {
            return Err(ConsentError::DigestMismatch);
        }
        match decision.action {
            ConsentAction::Accept => {}
            ConsentAction::Decline => return Err(ConsentError::Declined),
            ConsentAction::Cancel => return Err(ConsentError::Canceled),
        }
        if request.expires_unix_ms < now_unix_ms() {
            return Err(ConsentError::Expired);
        }
        Ok(ProtectedGrant {
            id: Uuid::new_v4(),
            provider_id: provider.provider_id(),
            request_digest: request.request_digest.clone(),
            revoked: Arc::new(AtomicBool::new(false)),
        })
    }

    pub async fn revoke(&self, grant: &ProtectedGrant) {
        grant.revoke();
    }
}

// 【補足】許可をキャッシュする際のキー。ランタイム・セッション・アダプター・リソースのダイジェストの
// 組が完全一致した場合だけ許可を再利用する（別セッションや別リソースへの流用を防ぐ）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ResourceGrantKey {
    runtime_scope: String,
    public_session: String,
    transport_session: String,
    adapter_id: String,
    resource_digest: String,
}

// 【補足】キャッシュされたリソース単位の許可。有効期限は 2 種類:
// - idle_ttl: 最後に使ってからの経過時間の上限（使うたびに last_used_at が更新される）。
// - absolute_ttl: 作成からの経過時間の上限（使い続けても延長されない）。
// 作成時の権限モードとポリシーのハッシュも保持し、変化したら無効とみなす（lookup() 参照）。
#[derive(Debug, Clone)]
pub struct ResourceGrant {
    pub adapter_id: String,
    pub resource_digest: String,
    pub protected: ProtectedGrant,
    mode: PermissionMode,
    managed_policy_sha256: Option<String>,
    user_policy_sha256: Option<String>,
    created_at: Instant,
    last_used_at: Instant,
    idle_ttl: Duration,
    absolute_ttl: Duration,
}

impl ResourceGrant {
    pub(crate) fn is_current(&self) -> bool {
        !self.expired(Instant::now())
    }

    pub fn is_live(&self) -> bool {
        self.protected.is_live()
    }

    fn expired(&self, now: Instant) -> bool {
        !self.is_live()
            || now.duration_since(self.last_used_at) >= self.idle_ttl
            || now.duration_since(self.created_at) >= self.absolute_ttl
    }
}

/// Per-runtime store and admission coordinator for every protected resource
/// adapter beyond existing-profile attachment.
///
/// Only canonical resource digests become map keys. Raw paths, text, page
/// content, selectors, and typed input are never retained by this store.
///
/// 既存プロファイルへの接続以外のすべての保護対象リソースアダプターについて、
/// ランタイムごとに状態を保管し、要求の受付を調整する。
///
/// マップのキーに使うのは正規化したリソースのダイジェストだけである。
/// 生のパス、テキスト、ページ内容、セレクター、入力内容をここに保持しない。
pub struct ProtectedResourceGrants {
    broker: Arc<ApprovalBroker>,
    grants: Mutex<HashMap<ResourceGrantKey, ResourceGrant>>,
    admission: tokio::sync::Mutex<()>,
}

/// Runtime-owned proof that a process was created and remains managed by Cua.
///
/// Tool arguments can select a PID but can never populate this store. Every
/// record includes an OS-attested fingerprint so PID reuse cannot inherit
/// ownership. The caller must re-attest the process at each use.
///
/// プロセスが Cua によって作成され、現在も管理下にあることを示す、ランタイム所有の証拠。
///
/// ツール引数で PID を選ぶことはできるが、このストアに記録を追加することはできない。
/// 全記録に OS が裏付ける指紋を含め、PID の再利用によって所有権が引き継がれるの
/// を防ぐ。呼び出し元は使用時に毎回プロセスの身元を再確認する必要がある。
#[derive(Default)]
pub struct ProtectedResourceOwnershipStore {
    processes_by_session: Mutex<HashMap<String, HashMap<i64, crate::browser::ProcessFingerprint>>>,
}

impl ProtectedResourceOwnershipStore {
    pub fn mark_driver_owned_process(
        &self,
        session: &str,
        fingerprint: crate::browser::ProcessFingerprint,
    ) {
        self.processes_by_session
            .lock()
            .unwrap()
            .entry(session.to_owned())
            .or_default()
            .insert(fingerprint.pid, fingerprint);
    }

    /// Transitional helper for tests and adapters that have not yet learned a
    /// complete fingerprint. A PID-only record never validates against a
    /// platform fingerprint that contains a start time.
    ///
    /// 完全な指紋をまだ扱えないテストやアダプター向けの
    /// 移行用処理。PID しか持たない記録は、開始時刻を
    /// 含むプラットフォームの指紋とは決して一致しない。
    pub fn mark_driver_owned_pid(&self, session: &str, pid: i64) {
        self.mark_driver_owned_process(
            session,
            crate::browser::ProcessFingerprint {
                pid,
                start_time: None,
                executable: None,
            },
        );
    }

    // 【補足】PID だけで判定する簡易チェック（指紋は確認しない）。厳密な確認は
    // reprove_driver_owned_process() を使う。
    pub fn is_driver_owned_pid(&self, session: &str, pid: i64) -> bool {
        self.processes_by_session
            .lock()
            .unwrap()
            .get(session)
            .is_some_and(|processes| processes.contains_key(&pid))
    }

    /// Re-prove ownership against a fresh platform fingerprint. Identity drift
    /// is terminal for the record and removes it immediately.
    ///
    /// プラットフォームから得た最新の指紋で所有者を再確認する。
    /// 同一性が失われた記録はその時点で無効となり、直ちに削除する。
    pub fn reprove_driver_owned_process(
        &self,
        session: &str,
        current: &crate::browser::ProcessFingerprint,
    ) -> bool {
        let mut sessions = self.processes_by_session.lock().unwrap();
        let Some(processes) = sessions.get_mut(session) else {
            return false;
        };
        let matches = processes
            .get(&current.pid)
            .is_some_and(|recorded| recorded.matches(current));
        if !matches {
            processes.remove(&current.pid);
        }
        if processes.is_empty() {
            sessions.remove(session);
        }
        matches
    }

    pub fn remove_session(&self, session: &str) {
        self.processes_by_session.lock().unwrap().remove(session);
    }
}

impl ProtectedResourceGrants {
    pub fn new(broker: Arc<ApprovalBroker>) -> Self {
        Self {
            broker,
            grants: Mutex::new(HashMap::new()),
            admission: tokio::sync::Mutex::new(()),
        }
    }

    // 【補足】保護対象リソースへの操作を許可してよいか判定する中心処理。
    // 戻り値: Ok(None) = 承認不要で許可 / Ok(Some(grant)) = 承認済みの許可 / Err = 拒否。
    // 手順:
    // 1. adapter_id が ENFORCEMENT_ADAPTERS（authorization.rs）に登録済みか確認する。
    // 2. 能力マニフェスト（capability manifest、セッションで宣言した操作可能範囲）があれば、
    //    resource がその範囲内か確認する。範囲外なら BoundedResource エラー。
    // 3. 権限モードとアダプター定義から振る舞いを決める（Standard で Cua 自身が起動したプロセスの
    //    process_control は特別に Allow）。
    //    Allow → 承認不要 / Deny → 拒否 / AllowWithoutGrant → マニフェストがあれば承認不要 /
    //    RequireGrant → 以降の承認フローへ。
    // 4. キャッシュに有効な許可があれば再利用する。
    // 5. admission ロック（非同期 Mutex）で承認要求を 1 件ずつに直列化し、待機後にもう一度キャッシュを確認する。
    //    ユーザーに同じ確認ダイアログが同時に何度も出るのを防ぐため。
    // 6. 承認要求を作って broker.approve() で承認を得て、許可をキャッシュに保存して返す。
    #[allow(clippy::too_many_arguments)]
    pub async fn authorize(
        &self,
        context: &crate::session_authorization::EffectiveAuthorizationContext,
        adapter_id: &str,
        risk_class: RiskClass,
        lifecycle_session: Option<&str>,
        resource: Value,
        human_summary: &str,
        idle_ttl: Duration,
        absolute_ttl: Duration,
    ) -> Result<Option<ResourceGrant>, ConsentError> {
        let descriptor = ENFORCEMENT_ADAPTERS
            .iter()
            .find(|descriptor| descriptor.id == adapter_id)
            .ok_or_else(|| {
                ConsentError::Provider(format!(
                    "protected resource adapter '{adapter_id}' is not registered"
                ))
            })?;
        if let Some(manifest) = context.capability_manifest() {
            manifest
                .authorize_protected_resource(adapter_id, &resource)
                .map_err(ConsentError::BoundedResource)?;
        }
        let profile_behavior = if adapter_id == "process_control"
            && context.mode() == PermissionMode::Standard
            && resource
                .get("driver_owned")
                .and_then(Value::as_bool)
                .unwrap_or(false)
        {
            // Standard's process-control capability is ownership-dependent:
            // an attested runtime-launched process remains available, while a
            // foreign process is denied before approval. Manifest scope is an
            // additional ceiling and never replaces that ownership proof.
            // 標準モードのプロセス制御は所有権に依存する。ランタイムが
            // 起動したと確認できるプロセスは操作できるが、他の所有者の
            // プロセスは承認を求める前に拒否する。マニフェストの範囲は
            // 追加の上限であり、所有権の証明に代わるものではない。
            ModeBehavior::Allow
        } else {
            descriptor.profile_behavior.for_mode(context.mode())
        };
        match profile_behavior {
            ModeBehavior::Allow => return Ok(None),
            ModeBehavior::Deny => {
                return Err(ConsentError::Provider(format!(
                    "adapter '{adapter_id}' is denied in {} mode",
                    context.mode().as_str()
                )))
            }
            ModeBehavior::AllowWithoutGrant => {
                context.capability_manifest().ok_or_else(|| {
                    ConsentError::BoundedResource(
                        "bounded mode has no approved capability manifest".to_owned(),
                    )
                })?;
                return Ok(None);
            }
            ModeBehavior::RequireGrant => {}
        }
        let resource_digest = digest_resource(adapter_id, &resource);
        let key = resource_grant_key(context, lifecycle_session, adapter_id, &resource_digest);
        if let Some(grant) = self.lookup(&key, context) {
            return Ok(Some(grant));
        }

        // Collapse concurrent requests for the same or different protected
        // resources into a single provider turn. Re-check after waiting so a
        // peer that just approved the same exact scope supplies the grant.
        // 同じリソースでも異なるリソースでも、保護対象への要求が並行した
        // 場合はプロバイダーが一度に一つだけ扱う。待機後に再確認し、
        // 他の要求が同じ範囲で承認を得ていれば、その許可を使う。
        let _admission = self.admission.lock().await;
        if let Some(grant) = self.lookup(&key, context) {
            return Ok(Some(grant));
        }

        let public_session = context
            .public_session()
            .or(lifecycle_session)
            .unwrap_or("compatibility");
        let transport_session = context.transport_session().unwrap_or(public_session);
        let request = self.broker.request_bound(
            context.mode(),
            adapter_id,
            risk_class,
            public_session,
            transport_session,
            resource,
            human_summary,
            context.managed_policy_sha256().map(str::to_owned),
            context.user_policy_sha256().map(str::to_owned),
        );
        let protected = match context.mode() {
            PermissionMode::Standard => self.broker.approve(&request).await?,
            PermissionMode::Bounded | PermissionMode::Unrestricted => {
                unreachable!("handled before protected admission")
            }
        };
        let now = Instant::now();
        let grant = ResourceGrant {
            adapter_id: adapter_id.to_owned(),
            resource_digest,
            protected,
            mode: context.mode(),
            managed_policy_sha256: context.managed_policy_sha256().map(str::to_owned),
            user_policy_sha256: context.user_policy_sha256().map(str::to_owned),
            created_at: now,
            last_used_at: now,
            idle_ttl,
            absolute_ttl,
        };
        self.grants.lock().unwrap().insert(key, grant.clone());
        Ok(Some(grant))
    }

    // 【補足】キャッシュから許可を探す。期限切れ・取り消し済み・権限モード変更・ポリシー変更の
    // いずれかなら、その許可を取り消してキャッシュから消し None を返す。有効なら最終使用時刻を更新する。
    fn lookup(
        &self,
        key: &ResourceGrantKey,
        context: &crate::session_authorization::EffectiveAuthorizationContext,
    ) -> Option<ResourceGrant> {
        let now = Instant::now();
        let mut grants = self.grants.lock().unwrap();
        let grant = grants.get_mut(key)?;
        if grant.expired(now)
            || grant.mode != context.mode()
            || grant.managed_policy_sha256.as_deref() != context.managed_policy_sha256()
            || grant.user_policy_sha256.as_deref() != context.user_policy_sha256()
        {
            if let Some(expired) = grants.remove(key) {
                expired.protected.revoke();
            }
            return None;
        }
        grant.last_used_at = now;
        Some(grant.clone())
    }

    // 【補足】指定セッション（公開セッション名またはトランスポートセッション名が一致）の許可を
    // すべて取り消して削除し、取り消した許可の一覧を返す（セッション終了時に使う想定【推測】）。
    pub fn revoke_session(&self, session: &str) -> Vec<ProtectedGrant> {
        let mut removed = Vec::new();
        self.grants.lock().unwrap().retain(|key, grant| {
            let keep = key.public_session != session && key.transport_session != session;
            if !keep {
                grant.protected.revoke();
                removed.push(grant.protected.clone());
            }
            keep
        });
        removed
    }

    pub fn revoke_resource(
        &self,
        context: &crate::session_authorization::EffectiveAuthorizationContext,
        lifecycle_session: Option<&str>,
        adapter_id: &str,
        resource: &Value,
    ) -> Option<ProtectedGrant> {
        let digest = digest_resource(adapter_id, resource);
        let key = resource_grant_key(context, lifecycle_session, adapter_id, &digest);
        self.grants.lock().unwrap().remove(&key).map(|grant| {
            grant.protected.revoke();
            grant.protected
        })
    }

    pub fn revoke_all(&self) -> Vec<ProtectedGrant> {
        let mut grants = self.grants.lock().unwrap();
        let removed = grants
            .drain()
            .map(|(_, grant)| {
                grant.protected.revoke();
                grant.protected
            })
            .collect();
        removed
    }

    pub fn broker(&self) -> &Arc<ApprovalBroker> {
        &self.broker
    }
}

// 【補足】ストアが破棄されたら（ランタイム終了時など）残っている全許可を取り消す。
// 許可の clone を他所で保持していても、共有フラグにより無効になる。
impl Drop for ProtectedResourceGrants {
    fn drop(&mut self) {
        for (_, grant) in self.grants.get_mut().unwrap().drain() {
            grant.protected.revoke();
        }
    }
}

// 【補足】公開セッションは「認可コンテキストのセッション → lifecycle_session → "compatibility"」の
// 優先順で決める。`.or()` は None のとき代替の Option を使い、`.unwrap_or()` は最後の既定値。
fn resource_grant_key(
    context: &crate::session_authorization::EffectiveAuthorizationContext,
    lifecycle_session: Option<&str>,
    adapter_id: &str,
    resource_digest: &str,
) -> ResourceGrantKey {
    let public_session = context
        .public_session()
        .or(lifecycle_session)
        .unwrap_or("compatibility");
    ResourceGrantKey {
        runtime_scope: context.runtime_scope_key(),
        public_session: context.runtime_session_key(public_session),
        transport_session: context
            .transport_session()
            .unwrap_or(public_session)
            .to_owned(),
        adapter_id: adapter_id.to_owned(),
        resource_digest: resource_digest.to_owned(),
    }
}

// 【補足】アダプター ID とリソース JSON をまとめて SHA-256 にし、16 進文字列で返す。
// キャッシュのキーには生のパスやテキストではなくこのダイジェストだけを使う（機密情報を保持しないため）。
fn digest_resource(adapter_id: &str, resource: &Value) -> String {
    let canonical = serde_json::json!({
        "adapter_id": adapter_id,
        "resource": resource,
    });
    let bytes = serde_json::to_vec(&canonical).expect("serialize protected resource");
    format!("{:x}", Sha256::digest(bytes))
}

fn now_unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

// 【補足】要求の期限までの残り時間。すでに過ぎている（引き算が負になる＝checked_sub が None）
// または 0 なら Expired。
fn remaining(request: &ConsentRequest) -> Result<Duration, ConsentError> {
    let remaining_ms = request
        .expires_unix_ms
        .checked_sub(now_unix_ms())
        .ok_or(ConsentError::Expired)?;
    let remaining_ms = u64::try_from(remaining_ms).unwrap_or(u64::MAX);
    if remaining_ms == 0 {
        return Err(ConsentError::Expired);
    }
    Ok(Duration::from_millis(remaining_ms))
}

// 【補足】request_digest 以外の全フィールドを JSON 化して SHA-256 を取る。
// プロバイダーとデーモンの双方がこの値で「同じ要求について話しているか」を確認する。
fn digest_request(request: &ConsentRequest) -> String {
    let canonical = serde_json::json!({
        "schema": request.schema,
        "nonce": request.nonce,
        "generation": request.generation,
        "daemon_instance": request.daemon_instance,
        "permission_mode": request.permission_mode,
        "managed_policy_sha256": request.managed_policy_sha256,
        "user_policy_sha256": request.user_policy_sha256,
        "operation": request.operation,
        "risk_class": request.risk_class,
        "public_session": request.public_session,
        "transport_session": request.transport_session,
        "resource": request.resource,
        "human_summary": request.human_summary,
        "expires_unix_ms": request.expires_unix_ms,
    });
    let bytes = serde_json::to_vec(&canonical).expect("serialize protected consent request");
    format!("{:x}", Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    // 【補足】テスト用の偽プロバイダー。常に action を返し、replace_digest が true なら
    // 偽のダイジェスト "forged" を返す（改ざん検出のテスト用）。requests は問い合わせ回数で、
    // 「承認ダイアログが出なかった」ことを 0 回で確認するのに使う。
    struct FakeProvider {
        action: ConsentAction,
        replace_digest: bool,
        requests: AtomicU64,
    }

    #[async_trait]
    impl ProtectedConsentProvider for FakeProvider {
        fn provider_id(&self) -> &'static str {
            "test.protected-provider"
        }

        async fn request_consent(
            &self,
            request: &ConsentRequest,
        ) -> Result<ProviderDecision, String> {
            self.requests.fetch_add(1, Ordering::SeqCst);
            Ok(ProviderDecision {
                action: self.action,
                request_digest: if self.replace_digest {
                    "forged".to_owned()
                } else {
                    request.request_digest.clone()
                },
            })
        }
    }

    fn provider(action: ConsentAction) -> Arc<FakeProvider> {
        Arc::new(FakeProvider {
            action,
            replace_digest: false,
            requests: AtomicU64::new(0),
        })
    }

    fn request(broker: &ApprovalBroker) -> ConsentRequest {
        broker.request(
            PermissionMode::Standard,
            "browser_prepare.existing_profile",
            RiskClass::R2,
            "public-session",
            "transport-session",
            serde_json::json!({"pid": 42, "window_id": 7}),
            "Attach to Chromium window 7",
        )
    }

    // 【補足】指定モードの認可コンテキストを作るヘルパー。下の _with_manifest 版は、
    // pid 42 / window 7 のウィンドウだけを操作対象として宣言したマニフェスト（YAML）を一時ファイルに書いて読み込む。
    fn authorization_context(
        mode: PermissionMode,
    ) -> Arc<crate::session_authorization::EffectiveAuthorizationContext> {
        let ceiling = crate::session_authorization::SessionModeCeiling::for_trusted_sessions(
            [mode],
            mode == PermissionMode::Unrestricted,
            Duration::from_secs(60),
            Duration::from_secs(30),
        )
        .unwrap();
        crate::session_authorization::SessionAuthorizationRegistry::with_ceiling(ceiling)
            .compatibility_context(mode, None)
            .unwrap()
    }

    fn authorization_context_with_manifest(
        mode: PermissionMode,
    ) -> Arc<crate::session_authorization::EffectiveAuthorizationContext> {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        writeln!(
            file,
            "version: 1\nmode: bounded\nexpires_after: 1h\nidle_timeout: 30m\nresources:\n  desktop:\n    windows:\n      - pid: 42\n        window_id: 7\nallow:\n  tools: [click]"
        )
        .unwrap();
        let manifest = Arc::new(crate::session_manifest::load_manifest(file.path()).unwrap());
        let ceiling = crate::session_authorization::SessionModeCeiling::for_trusted_sessions(
            [mode],
            mode == PermissionMode::Unrestricted,
            Duration::from_secs(60),
            Duration::from_secs(30),
        )
        .unwrap();
        crate::session_authorization::SessionAuthorizationRegistry::with_ceiling(ceiling)
            .compatibility_context(mode, Some(manifest))
            .unwrap()
    }

    // 【補足】同じ PID でも開始時刻が違う（PID が再利用された別プロセス）なら所有権の再確認に失敗し、
    // 記録も削除されることを確認する。
    #[test]
    fn process_ownership_requires_the_same_attested_process_instance() {
        let store = ProtectedResourceOwnershipStore::default();
        let recorded = crate::browser::ProcessFingerprint {
            pid: 42,
            start_time: Some(100),
            executable: Some("/Applications/Fixture.app/Contents/MacOS/Fixture".to_owned()),
        };
        store.mark_driver_owned_process("runtime:session", recorded.clone());
        assert!(store.reprove_driver_owned_process("runtime:session", &recorded));

        let reused = crate::browser::ProcessFingerprint {
            start_time: Some(101),
            ..recorded.clone()
        };
        assert!(!store.reprove_driver_owned_process("runtime:session", &reused));
        assert!(
            !store.is_driver_owned_pid("runtime:session", 42),
            "identity drift must remove launch provenance"
        );
    }

    // 【補足】プロバイダーはランタイム（ToolRegistry）ごとに設定され、状態 JSON の
    // authorization_host に反映される（未設定なら null）ことを確認する。
    #[test]
    fn provider_identity_is_runtime_scoped() {
        let with_provider = crate::tool::ToolRegistry::new_with_protected_consent_provider(Some(
            provider(ConsentAction::Accept),
        ));
        let without_provider = crate::tool::ToolRegistry::new();

        assert_eq!(
            with_provider.authorization_status_json()["authorization_host"],
            "test.protected-provider"
        );
        assert_eq!(
            without_provider.authorization_status_json()["authorization_host"],
            serde_json::Value::Null
        );
    }

    // 【補足】Standard モードの通常操作（private_observation）では、何度呼んでもホストへの承認要求が
    // 発生しない（requests == 0）ことを確認する。`#[tokio::test]` は非同期テストを tokio 上で実行する属性。
    #[tokio::test]
    async fn standard_routine_resources_never_request_host_authorization() {
        let provider = provider(ConsentAction::Accept);
        let broker = Arc::new(ApprovalBroker::new(Some(provider.clone())));
        let grants = ProtectedResourceGrants::new(broker);
        let context = authorization_context(PermissionMode::Standard);

        assert!(grants
            .authorize(
                &context,
                "private_observation",
                RiskClass::R2,
                Some("public-a"),
                serde_json::json!({"pid": 42, "window_id": 7}),
                "Observe app window 7",
                Duration::from_secs(30),
                Duration::from_secs(60),
            )
            .await
            .unwrap()
            .is_none());
        assert!(grants
            .authorize(
                &context,
                "private_observation",
                RiskClass::R2,
                Some("public-a"),
                serde_json::json!({"pid": 42, "window_id": 7}),
                "Observe app window 7",
                Duration::from_secs(30),
                Duration::from_secs(60),
            )
            .await
            .unwrap()
            .is_none());
        assert_eq!(provider.requests.load(Ordering::SeqCst), 0);
    }

    // 【補足】Standard / Unrestricted での desktop_input は承認不要で、許可がキャッシュされないため
    // セッション取り消し時に取り消す許可も無いことを確認する。
    #[tokio::test]
    async fn standard_and_unrestricted_routine_actions_skip_the_broker() {
        let provider = provider(ConsentAction::Accept);
        let broker = Arc::new(ApprovalBroker::new(Some(provider.clone())));
        let grants = ProtectedResourceGrants::new(broker);
        let standard = authorization_context(PermissionMode::Standard);
        assert!(grants
            .authorize(
                &standard,
                "desktop_input",
                RiskClass::R1,
                Some("public-a"),
                serde_json::json!({"pid": 42, "window_id": 7}),
                "Control app window 7",
                Duration::from_secs(30),
                Duration::from_secs(60),
            )
            .await
            .unwrap()
            .is_none());
        let revoked = grants.revoke_session(&standard.runtime_session_key("public-a"));
        assert!(revoked.is_empty());

        let unrestricted = authorization_context(PermissionMode::Unrestricted);
        assert!(grants
            .authorize(
                &unrestricted,
                "desktop_input",
                RiskClass::R1,
                Some("public-b"),
                serde_json::json!({"pid": 9, "window_id": 2}),
                "Control app window 2",
                Duration::from_secs(30),
                Duration::from_secs(60),
            )
            .await
            .unwrap()
            .is_none());
        assert_eq!(provider.requests.load(Ordering::SeqCst), 0);
    }

    // 【補足】マニフェストがある場合、宣言されたウィンドウ（7）は許可、宣言外（8）は拒否されること、
    // かつどちらも承認ダイアログを出さないことを確認する（マニフェストは範囲を狭めるだけ）。
    #[tokio::test]
    async fn capability_manifest_resources_narrow_standard_and_unrestricted_without_prompting() {
        for mode in [PermissionMode::Standard, PermissionMode::Unrestricted] {
            let provider = provider(ConsentAction::Accept);
            let grants =
                ProtectedResourceGrants::new(Arc::new(ApprovalBroker::new(Some(provider.clone()))));
            let context = authorization_context_with_manifest(mode);

            assert!(grants
                .authorize(
                    &context,
                    "desktop_input",
                    RiskClass::R1,
                    Some("public-a"),
                    serde_json::json!({"kind": "window_input", "pid": 42, "window_id": 7}),
                    "Control the declared window",
                    Duration::from_secs(30),
                    Duration::from_secs(60),
                )
                .await
                .is_ok());
            assert!(grants
                .authorize(
                    &context,
                    "desktop_input",
                    RiskClass::R1,
                    Some("public-a"),
                    serde_json::json!({"kind": "window_input", "pid": 42, "window_id": 8}),
                    "Control an undeclared window",
                    Duration::from_secs(30),
                    Duration::from_secs(60),
                )
                .await
                .is_err());
            assert_eq!(provider.requests.load(Ordering::SeqCst), 0);
        }
    }

    // 【補足】承認されると有効な許可が発行され、revoke 後は無効になることを確認する。
    #[tokio::test]
    async fn exact_accept_creates_a_revocable_grant() {
        let provider = provider(ConsentAction::Accept);
        let broker = ApprovalBroker::new(Some(provider.clone()));
        let grant = broker.approve(&request(&broker)).await.unwrap();
        assert!(grant.is_live());
        broker.revoke(&grant).await;
        assert!(!grant.is_live());
    }

    // 【補足】プロバイダー未登録なら承認不可（Unavailable）となり、勝手に許可しないことを確認する。
    #[tokio::test]
    async fn missing_provider_fails_closed() {
        let broker = ApprovalBroker::unavailable();
        assert_eq!(
            broker.approve(&request(&broker)).await.unwrap_err(),
            ConsentError::Unavailable
        );
    }

    // 【補足】プロバイダーが別のダイジェストで Accept を返しても許可は発行されないことを確認する。
    #[tokio::test]
    async fn forged_digest_never_activates_a_grant() {
        let fake = FakeProvider {
            action: ConsentAction::Accept,
            replace_digest: true,
            requests: AtomicU64::new(0),
        };
        let broker = ApprovalBroker::new(Some(Arc::new(fake)));
        assert_eq!(
            broker.approve(&request(&broker)).await.unwrap_err(),
            ConsentError::DigestMismatch
        );
    }
}
