//! Immutable authorization contexts for shared-daemon sessions.
//!
//! Public session strings are lifecycle labels, not credentials. This module
//! therefore binds delegated authority to an opaque, already-authenticated
//! action connection. The current daemon has no such action transport, so its
//! live calls resolve to a process-owned legacy context and delegated session
//! creation remains disabled.
//!
//! 共有デーモンのセッションに対する、変更不能な認可コンテキスト。
//!
//! 公開セッション文字列はライフサイクルのラベルであり、認証情報に
//! は使わない。委譲する権限は、すでに認証された内部構造非公開の
//! アクション接続に結び付ける。この説明時点のデーモンには
//! 該当する通信経路がなく、実際の呼び出しにはプロセス所有の
//! 従来のコンテキストを使う。委譲セッションの作成は無効である。

// 【補足】このファイルの役割: ツール呼び出しを「どの権限モード（standard / bounded / unrestricted）で
// 実行してよいか」を決める認可コンテキスト（EffectiveAuthorizationContext）を作り、管理する。
// 主な登場人物:
// - SessionModeCeiling: このデーモン（ランタイム）が許す権限モードと TTL の上限
// - SessionAuthorizationRegistry: 接続ごとの認可コンテキストを保持するレジストリ
// - TrustedHostLease / AuthenticatedActionConnection: 外部から偽造できない「信頼済みの証明」オブジェクト
// - EffectiveAuthorizationContext: 1 つの接続（またはプロセス全体）の確定した権限。有効期限・取り消しを持つ
// 主な利用箇所: authorization.rs（legacy_context で既定コンテキストを取得、status_json の統合）、
// tool.rs（commit_authorized_dispatch でディスパッチを確定、lifecycle_idle_ttl_override を session.rs へ渡す）、
// computer_use.rs（SDK ホスト向けに for_trusted_sessions / with_ceiling でレジストリを作成）。
// 【注意: 実装との差異】上のモジュール説明は「委譲セッションの作成は無効」としているが、
// for_trusted_sessions で作った上限では delegation_enabled=true となり、直接接続 SDK ホストは
// trusted_in_process_binding + bind_delegated_session で委譲セッションを作れる。無効なのは
// プロセス既定（SessionAuthorizationRegistry::process）の場合。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use uuid::Uuid;

use crate::authorization::PermissionMode;
use crate::session_manifest::SessionManifest;

// 【補足】委譲セッションの TTL 上限の既定値（全体 24 時間、無操作 1 時間）。
// 「無期限（両 TTL=0）」を許す上限でも、内部的な上限値としてはこれらを記録する。
const DEFAULT_MAX_SESSION_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const DEFAULT_MAX_IDLE_TTL: Duration = Duration::from_secs(60 * 60);

// 【補足】認可コンテキストの出どころ。Process=プロセス設定（環境変数など）由来の互換コンテキスト、
// TrustedHost=信頼済みホスト（SDK）が bind_delegated_session で作った委譲コンテキスト。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthorizationContextSource {
    Process,
    TrustedHost,
}

impl AuthorizationContextSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Process => "process",
            Self::TrustedHost => "trusted_host",
        }
    }
}

/// Immutable modes and policy bindings a daemon instance may host.
///
/// Modes are an explicit set rather than an ordering: `standard`, `bounded`,
/// and `unrestricted` have different semantics, so none implicitly contains
/// another.
///
/// デーモンインスタンスがホストできる、変更不能なモードとポリシーの対応関係。
///
/// モードには包含関係を設けず、明示的な集合で表す。
/// `standard`、`bounded`、`unrestricted` はそれぞれ意味が
/// 異なり、いずれかが他を暗黙に包含することはない。
#[derive(Debug, Clone)]
pub struct SessionModeCeiling {
    allowed_modes: HashSet<PermissionMode>,
    unrestricted_acknowledged: bool,
    delegation_enabled: bool,
    owner_lifetime_allowed: bool,
    max_session_ttl: Option<Duration>,
    max_idle_ttl: Option<Duration>,
    user_policy_sha256: Option<String>,
    managed_policy_sha256: Option<String>,
}

// 【補足】フィールドの意味: allowed_modes=許可モードの集合、unrestricted_acknowledged=起動時に
// unrestricted の危険性が承認済みか、delegation_enabled=接続ごとの委譲を許すか、
// owner_lifetime_allowed=TTL 無期限（所有者の存続期間中ずっと有効）を許すか、
// max_*_ttl=委譲時に指定できる TTL の上限、*_policy_sha256=起動時に固定したポリシーファイルのハッシュ。
impl SessionModeCeiling {
    // 【補足】プロセス既定の上限。設定された 1 モードだけを許し、委譲は無効。
    fn process(mode: PermissionMode) -> Result<Self, String> {
        Ok(Self {
            allowed_modes: HashSet::from([mode]),
            unrestricted_acknowledged: mode == PermissionMode::Unrestricted,
            delegation_enabled: false,
            owner_lifetime_allowed: false,
            max_session_ttl: None,
            max_idle_ttl: None,
            user_policy_sha256: crate::policy::user_policy_sha256()?,
            managed_policy_sha256: crate::policy::managed_policy_sha256()?,
        })
    }

    #[cfg(test)]
    fn delegated(
        allowed_modes: impl IntoIterator<Item = PermissionMode>,
        unrestricted_acknowledged: bool,
    ) -> Self {
        Self {
            allowed_modes: allowed_modes.into_iter().collect(),
            unrestricted_acknowledged,
            delegation_enabled: true,
            owner_lifetime_allowed: false,
            max_session_ttl: Some(DEFAULT_MAX_SESSION_TTL),
            max_idle_ttl: Some(DEFAULT_MAX_IDLE_TTL),
            user_policy_sha256: None,
            managed_policy_sha256: None,
        }
    }

    /// Build an immutable ceiling for sessions created by trusted host code.
    ///
    /// This constructor is intentionally absent from the agent tool registry.
    /// A host may call it only before its runtime begins accepting actions.
    ///
    /// 信頼済みホストのコードが作るセッションの、変更不能な権限上限を構築する。
    ///
    /// このコンストラクターは意図的にエージェントのツールレジストリに登録しない。
    /// ホストが呼べるのは、ランタイムがアクションの受付を始める前だけである。
    pub fn for_trusted_sessions(
        allowed_modes: impl IntoIterator<Item = PermissionMode>,
        unrestricted_acknowledged: bool,
        max_session_ttl: Duration,
        max_idle_ttl: Duration,
    ) -> Result<Self, String> {
        // 【補足】検証ルール:
        // 1. 許可モードが空ならエラー。
        // 2. TTL は「両方 0（無期限 = persistent）」か「両方非 0 かつ idle ≦ session」のどちらかでなければならない。
        // 3. unrestricted を含めるなら起動時の承認（unrestricted_acknowledged）が必須。
        // persistent の場合は owner_lifetime_allowed=true とし、上限値には既定値を入れる。
        let allowed_modes = allowed_modes.into_iter().collect::<HashSet<_>>();
        if allowed_modes.is_empty() {
            return Err("runtime authorization ceiling must allow at least one mode".to_owned());
        }
        let persistent = max_session_ttl.is_zero() && max_idle_ttl.is_zero();
        if max_session_ttl.is_zero() != max_idle_ttl.is_zero()
            || (!persistent && max_idle_ttl > max_session_ttl)
        {
            return Err(
                "runtime authorization ceiling TTLs must both be zero or idle TTL cannot exceed session TTL"
                    .to_owned(),
            );
        }
        if allowed_modes.contains(&PermissionMode::Unrestricted) && !unrestricted_acknowledged {
            return Err(
                "unrestricted runtime ceiling requires trusted launch-time acknowledgement"
                    .to_owned(),
            );
        }
        Ok(Self {
            allowed_modes,
            unrestricted_acknowledged,
            delegation_enabled: true,
            owner_lifetime_allowed: persistent,
            max_session_ttl: Some(if persistent {
                DEFAULT_MAX_SESSION_TTL
            } else {
                max_session_ttl
            }),
            max_idle_ttl: Some(if persistent {
                DEFAULT_MAX_IDLE_TTL
            } else {
                max_idle_ttl
            }),
            user_policy_sha256: crate::policy::user_policy_sha256()?,
            managed_policy_sha256: crate::policy::managed_policy_sha256()?,
        })
    }

    // 【補足】モードが許可集合に含まれ、unrestricted なら承認済みでもある場合に true。
    // allowed_mode_names は状態表示用に、許可モード名を並べ替えて返す。
    pub fn allows(&self, mode: PermissionMode) -> bool {
        self.allowed_modes.contains(&mode)
            && (mode != PermissionMode::Unrestricted || self.unrestricted_acknowledged)
    }

    pub fn delegation_enabled(&self) -> bool {
        self.delegation_enabled
    }

    pub fn allowed_mode_names(&self) -> Vec<&'static str> {
        let mut modes = [
            PermissionMode::Standard,
            PermissionMode::Bounded,
            PermissionMode::Unrestricted,
        ]
        .into_iter()
        .filter(|mode| self.allows(*mode))
        .map(PermissionMode::as_str)
        .collect::<Vec<_>>();
        modes.sort_unstable();
        modes
    }
}

// 【補足】UUID を包んだだけの「ニュータイプ（newtype）」。型を分けることで、デーモン世代 ID・接続 ID・
// ホストリース ID を取り違えるとコンパイルエラーになる。フィールドが非公開なので外部モジュールからは作れない。
// DaemonGeneration はレジストリ生成ごとに新しく採番され、古いランタイムの証明を新しいランタイムで使い回すのを防ぐ。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct DaemonGeneration(Uuid);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct ConnectionAuthorityId(Uuid);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct HostLeaseId(Uuid);

/// Proof that an action arrived on a connection accepted from a trusted host.
///
/// This value is intentionally opaque, non-serializable, and has no public
/// constructor. The future authenticated action transport will own its
/// creation. A path-addressed socket or caller-supplied session string must
/// never manufacture one.
///
/// 信頼済みホストから受け入れた接続を通って操作が届いたことの証明。
///
/// この値はシリアライズできず、内部構造もコンストラクターも
/// 公開しない。将来の認証済みアクション通信が
/// 生成を担う。パスで指定したソケットや呼び出し元が
/// 渡したセッション文字列から生成してはならない。
pub struct AuthenticatedActionConnection {
    id: ConnectionAuthorityId,
    daemon_generation: DaemonGeneration,
    host_lease: HostLeaseId,
}

/// Process-local proof that a certified host-control lease is live.
///
/// The current liveness-only embedded pipe cannot create this proof. It will
/// become constructible only from the versioned protected control channel.
///
/// 検証済みホストの制御リースが有効であることを示す、プロセス内の証明。
///
/// 現在の組み込みパイプで確認できるのは生存状態だけなので、この証明は作れない。
/// バージョン付きの保護された制御チャネルに限り生成できるようにする予定である。
pub struct TrustedHostLease {
    id: HostLeaseId,
    daemon_generation: DaemonGeneration,
}

// 【補足】1 接続（委譲）またはプロセス全体（互換）について確定した、変更不能な認可情報。
// - mode / capability_manifest: 実行可能な権限モードと、許可するツール等を列挙したマニフェスト
// - public_session / transport_session: 利用者向けセッション名と通信路側のセッション名（委譲時のみ）
// - expires_at / idle_ttl / last_authorized_dispatch / idle_expired: 絶対期限と無操作期限の管理
// - revoked: 取り消しフラグ。Arc<AtomicBool> なので、既に配られたコンテキストの複製にも即座に反映される
// Arc<...> で共有され、tool.rs のディスパッチ処理から参照される。
#[derive(Clone)]
pub struct EffectiveAuthorizationContext {
    daemon_generation: DaemonGeneration,
    source: AuthorizationContextSource,
    mode: PermissionMode,
    public_session: Option<String>,
    transport_session: Option<String>,
    host_lease: Option<HostLeaseId>,
    capability_manifest: Option<Arc<SessionManifest>>,
    user_policy_sha256: Option<String>,
    managed_policy_sha256: Option<String>,
    expires_unix_ms: Option<u128>,
    expires_at: Option<Instant>,
    idle_ttl: Option<Duration>,
    last_authorized_dispatch: Option<Arc<Mutex<Instant>>>,
    idle_expired: Option<Arc<AtomicBool>>,
    revoked: Arc<AtomicBool>,
}

impl EffectiveAuthorizationContext {
    /// Opaque process-local generation used to bind mutable runtime resources.
    ///
    /// This value is never serialized or accepted from caller input. Core
    /// dispatch uses it to keep session state, replay registries, element
    /// handles, browser bindings, and teardown scoped to their owning runtime.
    ///
    /// 変更可能なランタイムリソースを結び付ける、プロセス内だけで有効な不透明な世代識別子。
    ///
    /// この値はシリアライズせず、呼び出し元の入力からも受け取らない。
    /// コアのディスパッチ処理はこれを使い、セッション状態、再生レジストリ、
    /// 要素ハンドル、ブラウザーとの紐付け、終了処理を所有元ランタイムに限定する。
    #[doc(hidden)]
    pub fn runtime_scope_key(&self) -> String {
        self.daemon_generation.0.simple().to_string()
    }

    // 【補足】公開セッション名をランタイム専用の内部キーに変換する。
    // 例: 世代が "0123...cdef" で公開名が "task" なら "__cua_runtime_0123...cdef:task"。
    // 別ランタイムの同名セッションと衝突しないための名前空間付け。逆変換は session.rs の public_session_label。
    // browser/tools.rs や consent.rs から呼ばれる。
    #[doc(hidden)]
    pub fn runtime_session_key(&self, public_session: &str) -> String {
        format!(
            "__cua_runtime_{}:{public_session}",
            self.runtime_scope_key()
        )
    }

    pub fn mode(&self) -> PermissionMode {
        self.mode
    }

    pub fn source(&self) -> AuthorizationContextSource {
        self.source
    }

    // 【補足】bounded_manifest と capability_manifest（*_sha256 も同様）は同じ値を返す。
    // 以前は bounded モード専用だったマニフェストが全モードで使えるようになった名残の別名。
    pub fn bounded_manifest(&self) -> Option<&SessionManifest> {
        self.capability_manifest.as_deref()
    }

    pub fn capability_manifest(&self) -> Option<&SessionManifest> {
        self.capability_manifest.as_deref()
    }

    pub fn bounded_manifest_sha256(&self) -> Option<&str> {
        self.capability_manifest
            .as_deref()
            .map(SessionManifest::sha256)
    }

    pub fn capability_manifest_sha256(&self) -> Option<&str> {
        self.bounded_manifest_sha256()
    }

    pub fn public_session(&self) -> Option<&str> {
        self.public_session.as_deref()
    }

    pub fn is_revoked(&self) -> bool {
        self.revoked.load(Ordering::Acquire)
    }

    #[doc(hidden)]
    pub fn transport_session(&self) -> Option<&str> {
        self.transport_session.as_deref()
    }

    /// Lifecycle idle TTL selected by a trusted delegated-session host. An
    /// ordinary compatibility context uses the product default instead.
    ///
    /// 信頼済みの委譲セッションのホストが選んだ、ライフサイクルの
    /// アイドル TTL。通常の互換コンテキストは製品の既定値を使う。
    // 【補足】tool.rs がこの値を session.rs の begin_session_dispatch_with_ttl に渡す。
    // 委譲コンテキストで idle_ttl が無い（無期限）場合は Duration::MAX となり、アイドル回収されない。
    // 互換コンテキストでは None で、session.rs 側の既定 TTL が使われる。
    #[doc(hidden)]
    pub fn lifecycle_idle_ttl_override(&self) -> Option<Duration> {
        (self.source == AuthorizationContextSource::TrustedHost)
            .then_some(self.idle_ttl.unwrap_or(Duration::MAX))
    }

    #[doc(hidden)]
    pub fn user_policy_sha256(&self) -> Option<&str> {
        self.user_policy_sha256.as_deref()
    }

    #[doc(hidden)]
    pub fn managed_policy_sha256(&self) -> Option<&str> {
        self.managed_policy_sha256.as_deref()
    }

    // 【補足】期限切れ判定。取り消し済み → 絶対期限超過 → 無操作期限超過 の順に確認する。
    // 無操作期限は一度超えると idle_expired を true にして「以後ずっと期限切れ」に固定する（後から復活しない）。
    // Ordering::Acquire / Release はアトミック変数のメモリ順序指定で、Java の volatile の読み書きに近い。
    pub fn is_expired(&self) -> bool {
        if self.revoked.load(Ordering::Acquire) {
            return true;
        }
        if self
            .expires_at
            .is_some_and(|expires| Instant::now() >= expires)
        {
            return true;
        }
        let (Some(idle_ttl), Some(last), Some(expired)) = (
            self.idle_ttl,
            self.last_authorized_dispatch.as_ref(),
            self.idle_expired.as_ref(),
        ) else {
            return false;
        };
        if expired.load(Ordering::Acquire) {
            return true;
        }
        if Instant::now().duration_since(*last.lock().unwrap()) >= idle_ttl {
            expired.store(true, Ordering::Release);
            return true;
        }
        false
    }

    // 【補足】無操作期限付きのコンテキストで、前回ディスパッチからの経過が idle_ttl 以内なら
    // 最終ディスパッチ時刻を「今」に更新する（＝無操作期限を延長する）。超えていれば期限切れに固定してエラー。
    // 期限の無いコンテキスト（互換・無期限委譲）では何もしない。
    fn commit_context_dispatch(&self) -> Result<(), String> {
        if self.revoked.load(Ordering::Acquire) {
            return Err("authorization context has been revoked".to_owned());
        }
        let (Some(idle_ttl), Some(last), Some(expired)) = (
            self.idle_ttl,
            self.last_authorized_dispatch.as_ref(),
            self.idle_expired.as_ref(),
        ) else {
            return Ok(());
        };
        if expired.load(Ordering::Acquire) {
            return Err("authorization context idle timeout exceeded".to_owned());
        }
        let now = Instant::now();
        let mut previous = last.lock().unwrap();
        if now.duration_since(*previous) > idle_ttl {
            expired.store(true, Ordering::Release);
            return Err("authorization context idle timeout exceeded".to_owned());
        }
        *previous = now;
        Ok(())
    }

    /// Commit one dispatch after tool admission and every typed-resource
    /// check have succeeded. A rejected resource must not refresh either
    /// lifetime lease.
    ///
    /// ツール呼び出しの受付とすべての型付きリソース検査に成功し
    /// てから、ディスパッチ 1 件を確定する。リソースが拒否された
    /// 場合は、どちらの有効期間のリースも更新してはならない。
    pub fn commit_authorized_dispatch(&self) -> Result<(), String> {
        // 【補足】tool.rs のディスパッチ処理から呼ばれる。順序:
        // 1. 期限切れ・取り消しを確認 2. マニフェスト自体の有効期限を確認
        // 3. コンテキストの無操作期限を更新 4. マニフェスト側の利用記録を確定。
        // どれかが失敗すればエラーを返し、ツールは実行されない。
        if self.is_expired() {
            return Err("authorization context expired".to_owned());
        }
        if let Some(manifest) = self.capability_manifest() {
            manifest.check_lifetime()?;
        }
        self.commit_context_dispatch()?;
        if let Some(manifest) = self.capability_manifest() {
            manifest.commit_authorized_dispatch()?;
        }
        Ok(())
    }

    /// Compatibility alias for callers that commit a fully admitted dispatch.
    ///
    /// すべての受付条件を満たしたディスパッチを確定する、従来の呼び出し元向けの別名。
    pub fn authorize_dispatch(&self) -> Result<(), String> {
        self.commit_authorized_dispatch()
    }
}

// 【補足】信頼済みホストが bind_delegated_session に渡す委譲要求。ttl / idle_ttl を両方 0 にすると
// 無期限（上限が owner_lifetime_allowed の場合のみ可）。bounded モードではマニフェストが必須。
pub struct DelegatedSessionRequest {
    pub public_session: String,
    pub transport_session: String,
    pub mode: PermissionMode,
    pub ttl: Duration,
    pub idle_ttl: Duration,
    pub capability_manifest: Option<Arc<SessionManifest>>,
}

// 【補足】以下の Debug 実装（Java の toString() に相当）は、ログに出ても権限 ID やセッション名が
// 漏れないよう "[redacted]" に置き換え、有無やハッシュなどの非機密情報だけを表示する。
impl std::fmt::Debug for AuthenticatedActionConnection {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("AuthenticatedActionConnection")
            .field("authority", &"[redacted]")
            .finish()
    }
}

impl std::fmt::Debug for TrustedHostLease {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("TrustedHostLease")
            .field("authority", &"[redacted]")
            .finish()
    }
}

impl std::fmt::Debug for EffectiveAuthorizationContext {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("EffectiveAuthorizationContext")
            .field("source", &self.source)
            .field("mode", &self.mode)
            .field("sessions", &"[redacted]")
            .field("host_lease", &self.host_lease.is_some())
            .field(
                "capability_manifest_sha256",
                &self.capability_manifest_sha256(),
            )
            .field("user_policy_bound", &self.user_policy_sha256.is_some())
            .field(
                "managed_policy_bound",
                &self.managed_policy_sha256.is_some(),
            )
            .field("expires_unix_ms", &self.expires_unix_ms)
            .finish()
    }
}

impl std::fmt::Debug for DelegatedSessionRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("DelegatedSessionRequest")
            .field("sessions", &"[redacted]")
            .field("mode", &self.mode)
            .field("ttl", &self.ttl)
            .field("idle_ttl", &self.idle_ttl)
            .field(
                "capability_manifest_sha256",
                &self
                    .capability_manifest
                    .as_deref()
                    .map(SessionManifest::sha256),
            )
            .finish()
    }
}

// 【補足】委譲セッションの作成・解決に失敗した理由。thiserror の #[error("...")] で
// Display（エラーメッセージ）を自動実装している（Java で例外クラスごとにメッセージを持たせるのに近い）。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SessionAuthorizationError {
    #[error("the owning runtime is not accepting new sessions")]
    RuntimeUnavailable,
    #[error("trusted per-session mode delegation is not enabled for this daemon")]
    DelegationDisabled,
    #[error("the requested session mode is outside the daemon authorization ceiling")]
    ModeOutsideCeiling,
    #[error("unrestricted session mode lacks trusted launch-time risk acceptance")]
    UnrestrictedNotAcknowledged,
    #[error("the trusted host or action connection belongs to another daemon generation")]
    GenerationMismatch,
    #[error("the action connection is not owned by this trusted host lease")]
    HostLeaseMismatch,
    #[error("the action connection already has an authorization context")]
    ConnectionAlreadyBound,
    #[error("the public or transport session is already bound to a live authorization context")]
    SessionAlreadyBound,
    #[error("the action connection has no live authorization context")]
    UnknownConnection,
    #[error("the public or transport session does not match the bound authorization context")]
    SessionMismatch,
    #[error("the authorization context expired")]
    Expired,
    #[error("session and idle TTLs must be non-zero and within the daemon ceiling")]
    InvalidTtl,
    #[error("bounded mode requires an immutable capability manifest")]
    MissingBoundedManifest,
    #[deprecated(note = "capability manifests are now valid in every permission profile")]
    #[error("the capability manifest is unexpected")]
    UnexpectedBoundedManifest,
    #[error("the capability manifest is invalid for the selected permission mode")]
    InvalidManifest,
}

// 【補足】接続 ID → 委譲コンテキストの対応表。1 接続につき 1 コンテキストまで。
#[derive(Debug, Default)]
struct RegistryState {
    by_connection: HashMap<ConnectionAuthorityId, Arc<EffectiveAuthorizationContext>>,
}

/// Process-owned registry for immutable, connection-bound authorization.
///
/// Released callers use [`Self::legacy_context`]. A trusted direct SDK host
/// may additionally mint opaque in-process bindings; public protocols cannot
/// obtain or reconstruct the host/connection proofs required by
/// [`Self::bind_delegated_session`].
///
/// 接続に紐付く変更不能な認可を管理する、プロセス所有のレジストリ。
///
/// リリース済みの利用側は [`Self::legacy_context`] を使う。信頼済みの
/// 直接接続 SDK ホストは、このほかにプロセス内の不透明な紐付けを
/// 発行できる。公開プロトコルから [`Self::bind_delegated_session`] が
/// 必要とするホストや接続の証明を取得したり復元したりすることはできない。
#[derive(Debug)]
pub struct SessionAuthorizationRegistry {
    daemon_generation: DaemonGeneration,
    ceiling: SessionModeCeiling,
    state: Mutex<RegistryState>,
}

impl SessionAuthorizationRegistry {
    /// Construct the compatibility authorization registry for one runtime.
    ///
    /// The resulting ceiling and default context are frozen from trusted
    /// startup configuration. Runtime owners should retain this registry
    /// instead of repeatedly consulting the process-global compatibility
    /// accessor.
    ///
    /// 一つのランタイム用に、互換性のための認可レジストリを構築する。
    ///
    /// 上限と既定のコンテキストは、信頼済みの
    /// 起動設定から決め、その後は固定する。ランタイムの
    /// 所有者は、プロセス全体の互換アクセサーを
    /// 繰り返し参照せず、このレジストリを保持する。
    pub fn process() -> Result<Self, String> {
        let mode = crate::authorization::configured_permission_mode()?;
        Ok(Self {
            daemon_generation: DaemonGeneration(Uuid::new_v4()),
            ceiling: SessionModeCeiling::process(mode)?,
            state: Mutex::new(RegistryState::default()),
        })
    }

    // 【補足】信頼済みホストが作った上限（for_trusted_sessions の結果）でレジストリを作る。
    // 新しいデーモン世代 ID が採番される。
    pub fn with_ceiling(ceiling: SessionModeCeiling) -> Self {
        Self {
            daemon_generation: DaemonGeneration(Uuid::new_v4()),
            ceiling,
            state: Mutex::new(RegistryState::default()),
        }
    }

    /// Mint process-local authority for a direct SDK host.
    ///
    /// The returned values are opaque and non-serializable. Service adapters
    /// must not use this shortcut; they first authenticate the accepted peer
    /// and then establish an equivalent connection-bound proof.
    ///
    /// 直接接続 SDK のホスト用に、プロセス内でだけ使える権限を発行する。
    ///
    /// 戻り値は内部構造非公開でシリアライズできない。
    /// サービスアダプターはこの簡略経路を使わず、接続を受け
    /// た相手を先に認証してから、同等の証明をその接続に結び付ける。
    pub fn trusted_in_process_binding(&self) -> (TrustedHostLease, AuthenticatedActionConnection) {
        let host = TrustedHostLease {
            id: HostLeaseId(Uuid::new_v4()),
            daemon_generation: self.daemon_generation,
        };
        let connection = AuthenticatedActionConnection {
            id: ConnectionAuthorityId(Uuid::new_v4()),
            daemon_generation: self.daemon_generation,
            host_lease: host.id,
        };
        (host, connection)
    }

    #[cfg(test)]
    fn delegated_for_test(ceiling: SessionModeCeiling) -> Self {
        Self {
            daemon_generation: DaemonGeneration(Uuid::new_v4()),
            ceiling,
            state: Mutex::new(RegistryState::default()),
        }
    }

    pub fn ceiling(&self) -> &SessionModeCeiling {
        &self.ceiling
    }

    // 【補足】プロセスの設定（authorization.rs の configured_permission_mode と
    // session_manifest.rs の configured_capability_manifest）から互換コンテキストを作る。
    // 委譲を使わない通常の呼び出しは、すべてこのコンテキストで認可される（authorization.rs から呼ばれる）。
    pub fn legacy_context(&self) -> Result<Arc<EffectiveAuthorizationContext>, String> {
        let mode = crate::authorization::configured_permission_mode()?;
        let capability_manifest = crate::session_manifest::configured_capability_manifest()?
            .cloned()
            .map(Arc::new);
        self.compatibility_context(mode, capability_manifest)
    }

    /// Construct the compatibility action context from explicit trusted
    /// runtime options without consulting compatibility environment variables.
    ///
    /// 互換性のための環境変数を参照せず、明示された信頼済みの
    /// ランタイムオプションから互換アクションコンテキストを構築する。
    pub fn compatibility_context(
        &self,
        mode: PermissionMode,
        capability_manifest: Option<Arc<SessionManifest>>,
    ) -> Result<Arc<EffectiveAuthorizationContext>, String> {
        if !self.ceiling.allows(mode) {
            return Err("compatibility permission mode is outside the runtime ceiling".to_owned());
        }
        if mode == PermissionMode::Bounded && capability_manifest.is_none() {
            return Err("bounded compatibility mode requires a capability manifest".to_owned());
        }
        if let Some(manifest) = capability_manifest.as_ref() {
            manifest.validate_for_mode(mode)?;
        }
        Ok(Arc::new(EffectiveAuthorizationContext {
            daemon_generation: self.daemon_generation,
            source: AuthorizationContextSource::Process,
            mode,
            public_session: None,
            transport_session: None,
            host_lease: None,
            capability_manifest,
            user_policy_sha256: self.ceiling.user_policy_sha256.clone(),
            managed_policy_sha256: self.ceiling.managed_policy_sha256.clone(),
            expires_unix_ms: None,
            expires_at: None,
            idle_ttl: None,
            last_authorized_dispatch: None,
            idle_expired: None,
            revoked: Arc::new(AtomicBool::new(false)),
        }))
    }

    // 【補足】信頼済みホストが、認証済み接続に委譲セッションの権限を結び付ける。検証の順序:
    // 1. 委譲が有効か 2. ホスト・接続が同じデーモン世代か 3. 接続がこのホストのリースに属するか
    // 4. モードが上限内か（unrestricted は承認済みか） 5. TTL の組み合わせが上限内か
    // 6. bounded ならマニフェストがあり、マニフェストがモードに対して妥当か
    // 7. 期限切れのコンテキストを掃除（取り消し扱い）した後、接続の二重登録と
    //    公開名／通信路名の重複（生存中の他コンテキストとの衝突）を拒否する
    // 8. 期限情報を計算してコンテキストを作り、接続 ID をキーに登録する。
    // 拒否は fail-closed（迷ったら許可しない）で、どれか 1 つでも満たさなければ作成しない。
    pub fn bind_delegated_session(
        &self,
        host: &TrustedHostLease,
        connection: &AuthenticatedActionConnection,
        request: DelegatedSessionRequest,
    ) -> Result<(), SessionAuthorizationError> {
        if !self.ceiling.delegation_enabled {
            return Err(SessionAuthorizationError::DelegationDisabled);
        }
        if host.daemon_generation != self.daemon_generation
            || connection.daemon_generation != self.daemon_generation
        {
            return Err(SessionAuthorizationError::GenerationMismatch);
        }
        if connection.host_lease != host.id {
            return Err(SessionAuthorizationError::HostLeaseMismatch);
        }
        if !self.ceiling.allowed_modes.contains(&request.mode) {
            return Err(SessionAuthorizationError::ModeOutsideCeiling);
        }
        if request.mode == PermissionMode::Unrestricted && !self.ceiling.unrestricted_acknowledged {
            return Err(SessionAuthorizationError::UnrestrictedNotAcknowledged);
        }
        let persistent = request.ttl.is_zero() && request.idle_ttl.is_zero();
        if request.ttl.is_zero() != request.idle_ttl.is_zero()
            || (persistent && !self.ceiling.owner_lifetime_allowed)
            || (!persistent
                && (self
                    .ceiling
                    .max_session_ttl
                    .is_some_and(|maximum| request.ttl > maximum)
                    || self
                        .ceiling
                        .max_idle_ttl
                        .is_some_and(|maximum| request.idle_ttl > maximum)
                    || request.idle_ttl > request.ttl))
        {
            return Err(SessionAuthorizationError::InvalidTtl);
        }
        if request.mode == PermissionMode::Bounded && request.capability_manifest.is_none() {
            return Err(SessionAuthorizationError::MissingBoundedManifest);
        }
        if request
            .capability_manifest
            .as_ref()
            .is_some_and(|manifest| manifest.validate_for_mode(request.mode).is_err())
        {
            return Err(SessionAuthorizationError::InvalidManifest);
        }
        let mut state = self.state.lock().unwrap();
        state.by_connection.retain(|_, context| {
            let retain = !context.is_expired();
            if !retain {
                context.revoked.store(true, Ordering::Release);
            }
            retain
        });
        if state.by_connection.contains_key(&connection.id) {
            return Err(SessionAuthorizationError::ConnectionAlreadyBound);
        }
        if state.by_connection.values().any(|context| {
            context.public_session.as_deref() == Some(request.public_session.as_str())
                || context.transport_session.as_deref() == Some(request.transport_session.as_str())
        }) {
            return Err(SessionAuthorizationError::SessionAlreadyBound);
        }
        let (expires_unix_ms, expires_at, idle_ttl, last_authorized_dispatch, idle_expired) =
            if persistent {
                (None, None, None, None, None)
            } else {
                (
                    Some(now_unix_ms() + request.ttl.as_millis()),
                    Some(Instant::now() + request.ttl),
                    Some(request.idle_ttl),
                    Some(Arc::new(Mutex::new(Instant::now()))),
                    Some(Arc::new(AtomicBool::new(false))),
                )
            };
        let context = Arc::new(EffectiveAuthorizationContext {
            daemon_generation: self.daemon_generation,
            source: AuthorizationContextSource::TrustedHost,
            mode: request.mode,
            public_session: Some(request.public_session),
            transport_session: Some(request.transport_session),
            host_lease: Some(host.id),
            capability_manifest: request.capability_manifest,
            user_policy_sha256: self.ceiling.user_policy_sha256.clone(),
            managed_policy_sha256: self.ceiling.managed_policy_sha256.clone(),
            expires_unix_ms,
            expires_at,
            idle_ttl,
            last_authorized_dispatch,
            idle_expired,
            revoked: Arc::new(AtomicBool::new(false)),
        });
        state.by_connection.insert(connection.id, context);
        Ok(())
    }

    // 【補足】ツール呼び出し時に、接続から委譲コンテキストを引き当てる。期限切れなら表から削除して Expired、
    // 呼び出しが名乗る公開名・通信路名が登録時と一致しなければ SessionMismatch（他セッションへのなりすまし防止）。
    pub fn resolve_delegated(
        &self,
        connection: &AuthenticatedActionConnection,
        public_session: &str,
        transport_session: &str,
    ) -> Result<Arc<EffectiveAuthorizationContext>, SessionAuthorizationError> {
        if connection.daemon_generation != self.daemon_generation {
            return Err(SessionAuthorizationError::GenerationMismatch);
        }
        let mut state = self.state.lock().unwrap();
        let context = state
            .by_connection
            .get(&connection.id)
            .cloned()
            .ok_or(SessionAuthorizationError::UnknownConnection)?;
        if context.daemon_generation != self.daemon_generation {
            return Err(SessionAuthorizationError::GenerationMismatch);
        }
        if context.is_expired() {
            state.by_connection.remove(&connection.id);
            return Err(SessionAuthorizationError::Expired);
        }
        if context.public_session.as_deref() != Some(public_session)
            || context.transport_session.as_deref() != Some(transport_session)
        {
            return Err(SessionAuthorizationError::SessionMismatch);
        }
        Ok(context)
    }

    // 【補足】取り消し系。表から外すだけでなく revoked フラグを立てるので、既に resolve 済みで
    // 呼び出し元が保持している Arc<EffectiveAuthorizationContext> も以後は期限切れ扱いになる。
    // revoke_connection は 1 接続、revoke_host はそのホストリース配下の全接続が対象。
    pub fn revoke_connection(&self, connection: &AuthenticatedActionConnection) -> bool {
        if connection.daemon_generation != self.daemon_generation {
            return false;
        }
        self.state
            .lock()
            .unwrap()
            .by_connection
            .remove(&connection.id)
            .is_some_and(|context| {
                context.revoked.store(true, Ordering::Release);
                true
            })
    }

    pub fn revoke_host(&self, host: &TrustedHostLease) -> usize {
        if host.daemon_generation != self.daemon_generation {
            return 0;
        }
        let mut state = self.state.lock().unwrap();
        let before = state.by_connection.len();
        state.by_connection.retain(|_, context| {
            let retain = context.host_lease != Some(host.id);
            if !retain {
                context.revoked.store(true, Ordering::Release);
            }
            retain
        });
        before - state.by_connection.len()
    }

    /// Revoke every delegated context owned by this runtime generation.
    ///
    /// Runtime shutdown calls this before releasing process ownership so any
    /// outstanding bound action surface fails closed even if a language
    /// binding retains it after the runtime object is shut down.
    ///
    /// このランタイム世代が所有する委譲コンテキストをすべて取り消す。
    ///
    /// ランタイムは停止時に、プロセスの所有権を解放する前にこれを呼ぶ。
    /// 言語バインディングが停止済みランタイムのオブジェクトから
    /// 得た操作用の参照を保持していても、それ以降の操作は拒否する。
    pub fn revoke_all(&self) -> usize {
        let mut state = self.state.lock().unwrap();
        let count = state.by_connection.len();
        for context in state.by_connection.values() {
            context.revoked.store(true, Ordering::Release);
        }
        state.by_connection.clear();
        count
    }

    // 【補足】状態表示用の JSON。上限の設定内容と、モード別の有効な委譲セッション数だけを返し、
    // セッション名などの内容は含めない。session_mode_delegation_ready は常に false
    // （認証済みアクション接続がまだ公開経路に無いため）。
    pub fn status_json(&self) -> serde_json::Value {
        let state = self.state.lock().unwrap();
        let mut standard = 0_u64;
        let mut bounded = 0_u64;
        let mut unrestricted = 0_u64;
        for context in state.by_connection.values() {
            if context.is_expired() {
                continue;
            }
            match context.mode {
                PermissionMode::Standard => standard += 1,
                PermissionMode::Bounded => bounded += 1,
                PermissionMode::Unrestricted => unrestricted += 1,
            }
        }
        serde_json::json!({
            "daemon_authorization_ceiling": {
                "allowed_modes": self.ceiling.allowed_mode_names(),
                "unrestricted_acknowledged": self.ceiling.unrestricted_acknowledged,
                "owner_lifetime_allowed": self.ceiling.owner_lifetime_allowed,
                "max_session_ttl_seconds": self.ceiling.max_session_ttl.map(|ttl| ttl.as_secs()),
                "max_idle_ttl_seconds": self.ceiling.max_idle_ttl.map(|ttl| ttl.as_secs()),
                "policy_hashes_bound": {
                    "user": self.ceiling.user_policy_sha256.is_some(),
                    "managed": self.ceiling.managed_policy_sha256.is_some(),
                },
            },
            "effective_session_mode_source": AuthorizationContextSource::Process.as_str(),
            "session_mode_delegation_enabled": self.ceiling.delegation_enabled,
            "session_mode_delegation_ready": false,
            "session_mode_delegation_blocker": "authenticated_action_connection_required",
            "delegated_session_counts": {
                "standard": standard,
                "bounded": bounded,
                "unrestricted": unrestricted,
            },
        })
    }

    #[cfg(test)]
    fn trusted_pair_for_test(
        &self,
        host: Option<&TrustedHostLease>,
    ) -> (TrustedHostLease, AuthenticatedActionConnection) {
        let lease = host.map_or(
            TrustedHostLease {
                id: HostLeaseId(Uuid::new_v4()),
                daemon_generation: self.daemon_generation,
            },
            |host| TrustedHostLease {
                id: host.id,
                daemon_generation: host.daemon_generation,
            },
        );
        let connection = AuthenticatedActionConnection {
            id: ConnectionAuthorityId(Uuid::new_v4()),
            daemon_generation: self.daemon_generation,
            host_lease: lease.id,
        };
        (lease, connection)
    }
}

// 【補足】プロセス全体で 1 つの互換レジストリ。初回アクセス時に process() で作られ、
// 作成に失敗した場合もそのエラーを保持し続ける（以後の呼び出しは毎回同じエラーを返す）。
static CONFIGURED_REGISTRY: OnceLock<Result<SessionAuthorizationRegistry, String>> =
    OnceLock::new();

pub fn configured_registry() -> Result<&'static SessionAuthorizationRegistry, String> {
    match CONFIGURED_REGISTRY.get_or_init(SessionAuthorizationRegistry::process) {
        Ok(registry) => Ok(registry),
        Err(error) => Err(error.clone()),
    }
}

// 【補足】authorization.rs の状態出力にマージされる。レジストリの初期化に失敗していれば、
// その理由を session_authorization_error として返す。
pub fn status_json() -> serde_json::Value {
    match configured_registry() {
        Ok(registry) => registry.status_json(),
        Err(error) => serde_json::json!({
            "daemon_authorization_ceiling": null,
            "effective_session_mode_source": null,
            "session_mode_delegation_enabled": false,
            "session_mode_delegation_ready": false,
            "session_mode_delegation_blocker": "invalid_startup_authorization",
            "session_authorization_error": error,
        }),
    }
}

fn now_unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    // 【補足】テスト用ヘルパー。request は公開名 "public-a"・通信路名 "transport-a"・TTL 60 秒／無操作 30 秒の
    // 標準的な委譲要求を作る。manifest_with_allowed_tool は指定ツールだけを許可する bounded マニフェストを
    // 一時ファイルに書いて読み込む（マニフェストごとに異なるハッシュになる）。
    // delegated_for_test / trusted_pair_for_test はテスト専用（#[cfg(test)]）の生成関数で、
    // 本番コードでは作れない証明オブジェクトをテストから作るために使う。
    fn request(mode: PermissionMode) -> DelegatedSessionRequest {
        DelegatedSessionRequest {
            public_session: "public-a".to_owned(),
            transport_session: "transport-a".to_owned(),
            mode,
            ttl: Duration::from_secs(60),
            idle_ttl: Duration::from_secs(30),
            capability_manifest: None,
        }
    }

    fn manifest_with_allowed_tool(tool: &str) -> Arc<SessionManifest> {
        let mut file = tempfile::NamedTempFile::new().unwrap();
        writeln!(
            file,
            "version: 1\nmode: bounded\nexpires_after: 1h\nidle_timeout: 30m\nallow:\n  tools:\n    - {tool}"
        )
        .unwrap();
        Arc::new(crate::session_manifest::load_manifest(file.path()).unwrap())
    }

    // 【補足】プロセス既定の上限では委譲が無効で、DelegationDisabled になることを検証する。
    #[test]
    fn process_ceiling_disables_delegation() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::process(PermissionMode::Standard).unwrap(),
        );
        let (host, connection) = registry.trusted_pair_for_test(None);
        assert_eq!(
            registry
                .bind_delegated_session(&host, &connection, request(PermissionMode::Standard))
                .unwrap_err(),
            SessionAuthorizationError::DelegationDisabled
        );
    }

    // 【補足】上限が standard のみなら unrestricted は拒否される（モードに包含関係が無い）ことを検証する。
    #[test]
    fn mode_outside_explicit_ceiling_is_denied() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Standard], false),
        );
        let (host, connection) = registry.trusted_pair_for_test(None);
        assert_eq!(
            registry
                .bind_delegated_session(&host, &connection, request(PermissionMode::Unrestricted))
                .unwrap_err(),
            SessionAuthorizationError::ModeOutsideCeiling
        );
    }

    // 【補足】別レジストリ（別デーモン世代）の証明や、別ホストのリースに属する接続では
    // 委譲できない（GenerationMismatch / HostLeaseMismatch）ことを検証する。
    #[test]
    fn daemon_generation_and_host_lease_must_match() {
        let ceiling = SessionModeCeiling::delegated([PermissionMode::Standard], false);
        let registry_a = SessionAuthorizationRegistry::delegated_for_test(ceiling.clone());
        let registry_b = SessionAuthorizationRegistry::delegated_for_test(ceiling);
        let (host_a, connection_a) = registry_a.trusted_pair_for_test(None);
        let (host_b, connection_b) = registry_b.trusted_pair_for_test(None);

        assert_eq!(
            registry_a
                .bind_delegated_session(&host_b, &connection_b, request(PermissionMode::Standard))
                .unwrap_err(),
            SessionAuthorizationError::GenerationMismatch
        );
        assert_eq!(
            registry_a
                .resolve_delegated(&connection_b, "public-a", "transport-a")
                .unwrap_err(),
            SessionAuthorizationError::GenerationMismatch
        );

        let (_, foreign_host_connection) = registry_a.trusted_pair_for_test(None);
        assert_eq!(
            registry_a
                .bind_delegated_session(
                    &host_a,
                    &foreign_host_connection,
                    request(PermissionMode::Standard)
                )
                .unwrap_err(),
            SessionAuthorizationError::HostLeaseMismatch
        );
        assert!(!registry_a.revoke_connection(&connection_b));
        assert_eq!(registry_a.revoke_host(&host_b), 0);

        registry_a
            .bind_delegated_session(&host_a, &connection_a, request(PermissionMode::Standard))
            .unwrap();
    }

    // 【補足】unrestricted が許可集合に含まれていても、起動時の承認が無ければ拒否されることを検証する。
    #[test]
    fn unrestricted_requires_separate_launch_acknowledgement() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Unrestricted], false),
        );
        let (host, connection) = registry.trusted_pair_for_test(None);
        assert_eq!(
            registry
                .bind_delegated_session(&host, &connection, request(PermissionMode::Unrestricted))
                .unwrap_err(),
            SessionAuthorizationError::UnrestrictedNotAcknowledged
        );
    }

    // 【補足】正しい接続でも、公開名や通信路名を別の値にすり替えて解決しようとすると
    // SessionMismatch になる（なりすまし防止）ことを検証する。
    #[test]
    fn public_and_transport_session_substitution_is_denied() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Unrestricted], true),
        );
        let (host, connection) = registry.trusted_pair_for_test(None);
        registry
            .bind_delegated_session(&host, &connection, request(PermissionMode::Unrestricted))
            .unwrap();
        assert_eq!(
            registry
                .resolve_delegated(&connection, "public-b", "transport-a")
                .unwrap_err(),
            SessionAuthorizationError::SessionMismatch
        );
        assert_eq!(
            registry
                .resolve_delegated(&connection, "public-a", "transport-b")
                .unwrap_err(),
            SessionAuthorizationError::SessionMismatch
        );
        assert_eq!(
            registry
                .resolve_delegated(&connection, "public-a", "transport-a")
                .unwrap()
                .mode(),
            PermissionMode::Unrestricted
        );
    }

    // 【補足】1 つの接続に委譲コンテキストを 2 回結び付けることはできない（ConnectionAlreadyBound）ことを検証する。
    #[test]
    fn connection_binding_is_single_use() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Standard], false),
        );
        let (host, connection) = registry.trusted_pair_for_test(None);
        registry
            .bind_delegated_session(&host, &connection, request(PermissionMode::Standard))
            .unwrap();
        assert_eq!(
            registry
                .bind_delegated_session(&host, &connection, request(PermissionMode::Standard))
                .unwrap_err(),
            SessionAuthorizationError::ConnectionAlreadyBound
        );
    }

    // 【補足】生存中のコンテキストが使っている公開名・通信路名は、別の接続から重複登録できない
    // （SessionAlreadyBound）ことを検証する。
    #[test]
    fn live_public_and_transport_session_labels_are_unique() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Standard], false),
        );
        let (host, connection_a) = registry.trusted_pair_for_test(None);
        let (_, connection_b) = registry.trusted_pair_for_test(Some(&host));
        registry
            .bind_delegated_session(&host, &connection_a, request(PermissionMode::Standard))
            .unwrap();

        let mut duplicate_public = request(PermissionMode::Standard);
        duplicate_public.transport_session = "transport-b".to_owned();
        assert_eq!(
            registry
                .bind_delegated_session(&host, &connection_b, duplicate_public)
                .unwrap_err(),
            SessionAuthorizationError::SessionAlreadyBound
        );

        let (_, connection_c) = registry.trusted_pair_for_test(Some(&host));
        let mut duplicate_transport = request(PermissionMode::Standard);
        duplicate_transport.public_session = "public-b".to_owned();
        assert_eq!(
            registry
                .bind_delegated_session(&host, &connection_c, duplicate_transport)
                .unwrap_err(),
            SessionAuthorizationError::SessionAlreadyBound
        );
    }

    // 【補足】期限切れになったコンテキストの名前は、新しい接続で再登録できる
    // （bind 時の期限切れ掃除が効いている）ことを検証する。
    #[test]
    fn expired_session_labels_can_be_rebound_on_a_new_connection() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Standard], false),
        );
        let (host, expired_connection) = registry.trusted_pair_for_test(None);
        let mut short = request(PermissionMode::Standard);
        short.ttl = Duration::from_millis(1);
        short.idle_ttl = Duration::from_millis(1);
        registry
            .bind_delegated_session(&host, &expired_connection, short)
            .unwrap();
        std::thread::sleep(Duration::from_millis(3));

        let (_, replacement_connection) = registry.trusted_pair_for_test(Some(&host));
        registry
            .bind_delegated_session(
                &host,
                &replacement_connection,
                request(PermissionMode::Standard),
            )
            .expect("expired labels must not remain reserved");
        assert_eq!(
            registry
                .resolve_delegated(&replacement_connection, "public-a", "transport-a")
                .unwrap()
                .mode(),
            PermissionMode::Standard
        );
    }

    // 【補足】TTL の不正な組み合わせ（片方だけ 0、上限超過、idle > session など）がすべて
    // InvalidTtl で拒否されることを検証する。
    #[test]
    fn ttl_constraints_fail_closed() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Standard], false),
        );
        let invalid = [
            (Duration::ZERO, Duration::ZERO),
            (Duration::ZERO, Duration::from_secs(1)),
            (Duration::from_secs(1), Duration::ZERO),
            (
                DEFAULT_MAX_SESSION_TTL + Duration::from_secs(1),
                Duration::from_secs(1),
            ),
            (
                Duration::from_secs(60),
                DEFAULT_MAX_IDLE_TTL + Duration::from_secs(1),
            ),
            (Duration::from_secs(1), Duration::from_secs(2)),
        ];
        for (ttl, idle_ttl) in invalid {
            let (host, connection) = registry.trusted_pair_for_test(None);
            let mut request = request(PermissionMode::Standard);
            request.ttl = ttl;
            request.idle_ttl = idle_ttl;
            assert_eq!(
                registry
                    .bind_delegated_session(&host, &connection, request)
                    .unwrap_err(),
                SessionAuthorizationError::InvalidTtl
            );
        }
    }

    // 【補足】両 TTL=0 の上限では無期限の委譲セッションが作れて期限切れにならず、
    // ライフサイクルのアイドル TTL が Duration::MAX になること、一方で有限 TTL の要求は
    // 既定上限（24 時間）を超えると拒否されることを検証する。
    #[test]
    fn owner_lifetime_session_does_not_expire() {
        let ceiling = SessionModeCeiling::for_trusted_sessions(
            [PermissionMode::Standard],
            false,
            Duration::ZERO,
            Duration::ZERO,
        )
        .unwrap();
        let registry = SessionAuthorizationRegistry::delegated_for_test(ceiling);
        let (host, connection) = registry.trusted_pair_for_test(None);
        let mut persistent = request(PermissionMode::Standard);
        persistent.ttl = Duration::ZERO;
        persistent.idle_ttl = Duration::ZERO;
        registry
            .bind_delegated_session(&host, &connection, persistent)
            .unwrap();

        let context = registry
            .resolve_delegated(&connection, "public-a", "transport-a")
            .unwrap();
        std::thread::sleep(Duration::from_millis(3));
        assert!(!context.is_expired());
        context.authorize_dispatch().unwrap();
        assert_eq!(context.lifecycle_idle_ttl_override(), Some(Duration::MAX));
        let ceiling = &registry.status_json()["daemon_authorization_ceiling"];
        assert_eq!(ceiling["owner_lifetime_allowed"], true);
        assert_eq!(
            ceiling["max_session_ttl_seconds"],
            DEFAULT_MAX_SESSION_TTL.as_secs()
        );

        let (_, finite_connection) = registry.trusted_pair_for_test(Some(&host));
        let mut excessive = request(PermissionMode::Standard);
        excessive.public_session = "public-finite".to_owned();
        excessive.transport_session = "transport-finite".to_owned();
        excessive.ttl = DEFAULT_MAX_SESSION_TTL + Duration::from_secs(1);
        assert_eq!(
            registry
                .bind_delegated_session(&host, &finite_connection, excessive)
                .unwrap_err(),
            SessionAuthorizationError::InvalidTtl
        );
    }

    // 【補足】絶対期限を過ぎると resolve が Expired になり、無操作期限を過ぎたコンテキストは
    // 以後ディスパッチできず、状態表示の件数からも除外されることを検証する。
    #[test]
    fn absolute_and_idle_expiry_are_terminal() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Standard], false),
        );
        let (host, absolute_connection) = registry.trusted_pair_for_test(None);
        let mut absolute = request(PermissionMode::Standard);
        absolute.ttl = Duration::from_millis(1);
        absolute.idle_ttl = Duration::from_millis(1);
        registry
            .bind_delegated_session(&host, &absolute_connection, absolute)
            .unwrap();
        std::thread::sleep(Duration::from_millis(3));
        assert_eq!(
            registry
                .resolve_delegated(&absolute_connection, "public-a", "transport-a")
                .unwrap_err(),
            SessionAuthorizationError::Expired
        );

        let (_, idle_connection) = registry.trusted_pair_for_test(Some(&host));
        let mut idle = request(PermissionMode::Standard);
        idle.public_session = "public-idle".to_owned();
        idle.transport_session = "transport-idle".to_owned();
        idle.ttl = Duration::from_secs(1);
        idle.idle_ttl = Duration::from_millis(1);
        registry
            .bind_delegated_session(&host, &idle_connection, idle)
            .unwrap();
        let context = registry
            .resolve_delegated(&idle_connection, "public-idle", "transport-idle")
            .unwrap();
        std::thread::sleep(Duration::from_millis(3));
        assert!(context.is_expired());
        assert!(context.authorize_dispatch().is_err());
        assert_eq!(
            registry.status_json()["delegated_session_counts"]["standard"],
            0
        );
    }

    // 【補足】ある接続に結び付けた権限を、同じホストの別の接続から名前だけ合わせて使い回せない
    // （UnknownConnection）ことを検証する。
    #[test]
    fn connection_authority_cannot_be_replayed_on_another_connection() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Unrestricted], true),
        );
        let (host, connection) = registry.trusted_pair_for_test(None);
        let (_, other_connection) = registry.trusted_pair_for_test(Some(&host));
        registry
            .bind_delegated_session(&host, &connection, request(PermissionMode::Unrestricted))
            .unwrap();
        assert_eq!(
            registry
                .resolve_delegated(&other_connection, "public-a", "transport-a")
                .unwrap_err(),
            SessionAuthorizationError::UnknownConnection
        );
    }

    // 【補足】マニフェストは接続ごとのコンテキストに保持され、別々のマニフェストが混ざらない
    // （ハッシュで確認）ことを検証する。
    #[test]
    fn capability_manifests_are_stored_per_connection_context() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Bounded], false),
        );
        let (host, connection_a) = registry.trusted_pair_for_test(None);
        let (_, connection_b) = registry.trusted_pair_for_test(Some(&host));
        let manifest_a = manifest_with_allowed_tool("click");
        let manifest_b = manifest_with_allowed_tool("scroll");
        let hash_a = manifest_a.sha256().to_owned();
        let hash_b = manifest_b.sha256().to_owned();

        let mut request_a = request(PermissionMode::Bounded);
        request_a.capability_manifest = Some(manifest_a);
        registry
            .bind_delegated_session(&host, &connection_a, request_a)
            .unwrap();

        let mut request_b = request(PermissionMode::Bounded);
        request_b.public_session = "public-b".to_owned();
        request_b.transport_session = "transport-b".to_owned();
        request_b.capability_manifest = Some(manifest_b);
        registry
            .bind_delegated_session(&host, &connection_b, request_b)
            .unwrap();

        assert_ne!(hash_a, hash_b);
        assert_eq!(
            registry
                .resolve_delegated(&connection_a, "public-a", "transport-a")
                .unwrap()
                .capability_manifest_sha256(),
            Some(hash_a.as_str())
        );
        assert_eq!(
            registry
                .resolve_delegated(&connection_b, "public-b", "transport-b")
                .unwrap()
                .capability_manifest_sha256(),
            Some(hash_b.as_str())
        );
    }

    // 【補足】bounded ではマニフェスト必須（無ければ MissingBoundedManifest）、
    // standard / unrestricted では任意だが指定すれば保持されることを検証する。
    #[test]
    fn capability_manifest_is_optional_except_in_bounded_mode() {
        let registry =
            SessionAuthorizationRegistry::delegated_for_test(SessionModeCeiling::delegated(
                [
                    PermissionMode::Standard,
                    PermissionMode::Bounded,
                    PermissionMode::Unrestricted,
                ],
                true,
            ));
        let (host, bounded_connection) = registry.trusted_pair_for_test(None);
        assert_eq!(
            registry
                .bind_delegated_session(
                    &host,
                    &bounded_connection,
                    request(PermissionMode::Bounded)
                )
                .unwrap_err(),
            SessionAuthorizationError::MissingBoundedManifest
        );

        let (_, standard_connection) = registry.trusted_pair_for_test(Some(&host));
        let mut standard = request(PermissionMode::Standard);
        standard.capability_manifest = Some(manifest_with_allowed_tool("click"));
        registry
            .bind_delegated_session(&host, &standard_connection, standard)
            .unwrap();
        assert!(registry
            .resolve_delegated(&standard_connection, "public-a", "transport-a")
            .unwrap()
            .capability_manifest()
            .is_some());

        let (_, unrestricted_connection) = registry.trusted_pair_for_test(Some(&host));
        let mut unrestricted = request(PermissionMode::Unrestricted);
        unrestricted.public_session = "public-unrestricted".to_owned();
        unrestricted.transport_session = "transport-unrestricted".to_owned();
        unrestricted.capability_manifest = Some(manifest_with_allowed_tool("click"));
        registry
            .bind_delegated_session(&host, &unrestricted_connection, unrestricted)
            .unwrap();
        assert!(registry
            .resolve_delegated(
                &unrestricted_connection,
                "public-unrestricted",
                "transport-unrestricted",
            )
            .unwrap()
            .capability_manifest()
            .is_some());
    }

    // 【補足】revoke_host はそのホストの接続だけを取り消し、他ホストの接続には影響しないことを検証する。
    #[test]
    fn host_revocation_is_scoped_to_that_host() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Standard], false),
        );
        let (host_a, connection_a) = registry.trusted_pair_for_test(None);
        let (host_b, connection_b) = registry.trusted_pair_for_test(None);
        registry
            .bind_delegated_session(&host_a, &connection_a, request(PermissionMode::Standard))
            .unwrap();
        let mut request_b = request(PermissionMode::Standard);
        request_b.public_session = "public-b".to_owned();
        request_b.transport_session = "transport-b".to_owned();
        registry
            .bind_delegated_session(&host_b, &connection_b, request_b)
            .unwrap();

        assert_eq!(registry.revoke_host(&host_a), 1);
        assert_eq!(
            registry
                .resolve_delegated(&connection_a, "public-a", "transport-a")
                .unwrap_err(),
            SessionAuthorizationError::UnknownConnection
        );
        assert!(registry
            .resolve_delegated(&connection_b, "public-b", "transport-b")
            .is_ok());
    }

    // 【補足】取り消し前に resolve 済みで呼び出し元が保持しているコンテキストも、
    // 取り消し後は期限切れ扱いになる（共有の revoked フラグが効く）ことを検証する。
    #[test]
    fn revocation_invalidates_already_resolved_contexts() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Standard], false),
        );
        let (host, connection) = registry.trusted_pair_for_test(None);
        registry
            .bind_delegated_session(&host, &connection, request(PermissionMode::Standard))
            .unwrap();
        let context = registry
            .resolve_delegated(&connection, "public-a", "transport-a")
            .unwrap();

        assert!(registry.revoke_connection(&connection));
        assert!(context.authorize_dispatch().is_err());
        assert!(context.is_expired());
    }

    // 【補足】ランタイム停止時の revoke_all で、全ホスト・全接続のコンテキストが無効化されることを検証する。
    #[test]
    fn runtime_revocation_invalidates_every_live_context() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Standard], false),
        );
        let (host, connection_a) = registry.trusted_pair_for_test(None);
        let (_, connection_b) = registry.trusted_pair_for_test(Some(&host));
        registry
            .bind_delegated_session(&host, &connection_a, request(PermissionMode::Standard))
            .unwrap();
        let mut second = request(PermissionMode::Standard);
        second.public_session = "public-b".to_owned();
        second.transport_session = "transport-b".to_owned();
        registry
            .bind_delegated_session(&host, &connection_b, second)
            .unwrap();
        let context_a = registry
            .resolve_delegated(&connection_a, "public-a", "transport-a")
            .unwrap();
        let context_b = registry
            .resolve_delegated(&connection_b, "public-b", "transport-b")
            .unwrap();

        assert_eq!(registry.revoke_all(), 2);
        assert!(context_a.authorize_dispatch().is_err());
        assert!(context_b.authorize_dispatch().is_err());
        assert_eq!(registry.revoke_all(), 0);
    }

    // 【補足】状態 JSON にセッション名などの内容が含まれず、委譲がまだ使えない（ready=false と理由）ことを
    // 正直に報告することを検証する。
    #[test]
    fn status_is_content_free_and_truthful_about_unavailable_binding() {
        let registry =
            SessionAuthorizationRegistry::delegated_for_test(SessionModeCeiling::delegated(
                [PermissionMode::Standard, PermissionMode::Unrestricted],
                true,
            ));
        let status = registry.status_json();
        assert_eq!(status["session_mode_delegation_enabled"], true);
        assert_eq!(status["session_mode_delegation_ready"], false);
        assert_eq!(
            status["session_mode_delegation_blocker"],
            "authenticated_action_connection_required"
        );
        let serialized = serde_json::to_string(&status).unwrap();
        assert!(!serialized.contains("public-a"));
        assert!(!serialized.contains("transport-a"));
    }

    // 【補足】Debug 出力（ログ）に権限 ID やセッション名が出ず、"[redacted]" に置き換わることを検証する。
    #[test]
    fn debug_output_redacts_authority_and_session_labels() {
        let registry = SessionAuthorizationRegistry::delegated_for_test(
            SessionModeCeiling::delegated([PermissionMode::Standard], false),
        );
        let (host, connection) = registry.trusted_pair_for_test(None);
        let request = request(PermissionMode::Standard);
        let request_debug = format!("{request:?}");
        assert!(!request_debug.contains("public-a"));
        assert!(!request_debug.contains("transport-a"));
        registry
            .bind_delegated_session(&host, &connection, request)
            .unwrap();
        let context = registry
            .resolve_delegated(&connection, "public-a", "transport-a")
            .unwrap();
        let combined = format!("{host:?} {connection:?} {context:?}");
        assert!(!combined.contains("public-a"));
        assert!(!combined.contains("transport-a"));
        assert!(!combined.contains(&connection.id.0.to_string()));
        assert!(!combined.contains(&host.id.0.to_string()));
    }
}
