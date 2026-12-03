//! Daemon-memory grants for user-owned browser profile attachment.
//!
//! Grant identifiers never cross the public tool boundary. The store itself is
//! the daemon-instance boundary: dropping/restarting the engine drops every
//! grant, connection generation, and reconnect budget.
//!
//! 利用者が所有するブラウザープロファイルへの接続について、デーモンのメモリ内で扱う許可。
//!
//! 許可の識別子を公開ツールの境界を越えて渡すことはない。
//! ストア自体がデーモンインスタンスの境界となり、エンジンを破棄または
//! 再起動すると、すべての許可、接続の世代、再接続の試行枠が消える。

// 【補足】このファイルの役割: ユーザーが普段使っている既存ブラウザープロファイル（ログイン状態などを持つ
// 本人の Chrome 等）へエージェントが接続することを、ユーザーが同意した結果（grant＝許可）をメモリ上で管理する。
// - 発行: prepare.rs の準備処理（既存プロファイルへのアタッチに同意が得られた時）で `mint()` が呼ばれる。
// - 参照: engine.rs の BrowserEngine が操作のたびに `lookup()` で有効性を確認し、期限切れなら接続を片付ける。
// - 再接続: engine.rs が CDP 接続が切れた際に `bump_generation()` で世代を進め、再接続回数を消費する。
// - セッション終了: engine.rs の後片付けで `remove_session()` が呼ばれ、そのセッションの許可を全て破棄する。
// 許可はディスクに保存しないので、デーモン再起動で必ず消える（本人のブラウザーへの権限を長く残さない安全策）。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use super::refusal::{BrowserRefusal, BrowserRefusalCode};
use super::types::ProcessFingerprint;

// 【補足】許可の寿命。最後の利用から 30 分使われない（アイドル）か、発行から 8 時間経つと失効する。
// 再接続は 1 つの許可につき最大 3 回まで（無制限の再接続で本人のブラウザーに居座らないため）。
const GRANT_IDLE_TTL: Duration = Duration::from_secs(30 * 60);
const GRANT_ABSOLUTE_TTL: Duration = Duration::from_secs(8 * 60 * 60);
pub const MAX_RECONNECT_ATTEMPTS: u8 = 3;

// 【補足】許可の検索キー。公開セッション（エージェントが指定するラベル）、トランスポートセッション
// （MCP 接続などの実際の通信セッション）、ブラウザーの pid の 3 つ組で一意にする。
// 別セッションや別接続から同じブラウザーの許可を流用できないようにするため。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct GrantKey {
    public_session: String,
    transport_session: String,
    pid: i64,
}

// 【補足】1 件の許可の中身。
// - window_id / fingerprint / browser / endpoint_ws_url: 許可した時点のブラウザーの識別情報と CDP 接続先。
// - generation: 接続の世代番号。再接続のたびに増え、古い接続からの応答を区別するのに使う。
// - protected_consent: OS 側の保護された同意（consent.rs）。それが失効すれば許可も失効する。
// - permission_mode / *_policy_sha256: 発行時の権限モードとポリシーファイルのハッシュ。
//   後でこれらが変わった（例: ポリシー更新）場合、古い前提で出した許可を無効扱いにするために記録する。
#[derive(Debug, Clone)]
pub(crate) struct ExistingProfileGrant {
    pub public_session: String,
    pub transport_session: String,
    pub pid: i64,
    pub window_id: u64,
    pub fingerprint: ProcessFingerprint,
    pub browser: String,
    pub endpoint_ws_url: String,
    pub generation: u64,
    pub reconnect_attempts_remaining: u8,
    pub protected_consent: Option<crate::consent::ProtectedGrant>,
    pub permission_mode: crate::authorization::PermissionMode,
    pub managed_policy_sha256: Option<String>,
    pub user_policy_sha256: Option<String>,
    created_at: Instant,
    last_used_at: Instant,
}

// 【補足】lookup() の結果。Rust の enum はデータを持てる（Java の sealed interface + record に近い）。
// Expired は削除した許可を返すので、呼び出し側（engine.rs）がその CDP 接続を閉じる後片付けに使える。
pub(crate) enum GrantLookup {
    Missing,
    Live(ExistingProfileGrant),
    Expired(ExistingProfileGrant),
}

impl ExistingProfileGrant {
    // 【補足】アイドル TTL 超過、絶対 TTL 超過、保護された同意の失効、のいずれかで期限切れとみなす。
    // `is_some_and` は Option が Some かつ条件を満たすときだけ true（None なら false）。
    fn expired(&self, now: Instant) -> bool {
        now.duration_since(self.last_used_at) > GRANT_IDLE_TTL
            || now.duration_since(self.created_at) > GRANT_ABSOLUTE_TTL
            || self
                .protected_consent
                .as_ref()
                .is_some_and(|grant| !grant.is_live())
    }

    // 【補足】現在の権限モードとポリシーのハッシュが、発行時のものと一致するかを確認する。
    // 権限モードは「今処理中のツール呼び出しのコンテキスト」があればそれを、無ければ設定値を使う。
    // 設定読み込みが失敗（Err）した場合は一致しない扱いになり、安全側（許可を無効化）に倒れる。
    fn authorization_context_matches(&self) -> bool {
        crate::tool::current_dispatch_authorization_context()
            .map(|context| context.mode())
            .map(Ok)
            .unwrap_or_else(crate::authorization::configured_permission_mode)
            .is_ok_and(|mode| mode == self.permission_mode)
            && crate::policy::managed_policy_sha256().ok().flatten() == self.managed_policy_sha256
            && crate::policy::user_policy_sha256().ok().flatten() == self.user_policy_sha256
    }
}

#[derive(Default)]
pub(crate) struct ExistingProfileGrants {
    inner: Mutex<HashMap<GrantKey, ExistingProfileGrant>>,
}

impl ExistingProfileGrants {
    pub fn new() -> Self {
        Self::default()
    }

    // 【補足】トランスポートセッションが無い場合は公開セッション名で代用する。
    fn key(public_session: &str, transport_session: Option<&str>, pid: i64) -> GrantKey {
        GrantKey {
            public_session: public_session.to_owned(),
            transport_session: transport_session.unwrap_or(public_session).to_owned(),
            pid,
        }
    }

    // Minting deliberately captures the complete immutable browser grant in
    // one call so partially initialized grants cannot enter the registry.
    // 発行時には一度の呼び出しで、不変のブラウザー許可を完全な形で
    // 取得する。初期化途中の許可がレジストリに入ることを防ぐためである。
    // 【補足】同じキーの許可が既にあれば世代番号を +1 して上書きする（新規なら世代 1）。
    // 再接続回数は上限値にリセットされる。`saturating_add` はオーバーフロー時に最大値で止まる加算。
    // 【注意】世代の読み取りと insert は別々にロックを取っているため厳密にはアトミックではない【推測】が、
    // 同一キーの mint は準備処理から直列に呼ばれる想定と思われる。
    #[allow(clippy::too_many_arguments)]
    pub fn mint(
        &self,
        public_session: &str,
        transport_session: Option<&str>,
        pid: i64,
        window_id: u64,
        fingerprint: ProcessFingerprint,
        browser: String,
        endpoint_ws_url: String,
        protected_consent: Option<crate::consent::ProtectedGrant>,
    ) -> ExistingProfileGrant {
        let now = Instant::now();
        let key = Self::key(public_session, transport_session, pid);
        let generation = self
            .inner
            .lock()
            .unwrap()
            .get(&key)
            .map_or(1, |grant| grant.generation.saturating_add(1));
        let grant = ExistingProfileGrant {
            public_session: public_session.to_owned(),
            transport_session: transport_session.unwrap_or(public_session).to_owned(),
            pid,
            window_id,
            fingerprint,
            browser,
            endpoint_ws_url,
            generation,
            reconnect_attempts_remaining: MAX_RECONNECT_ATTEMPTS,
            protected_consent,
            permission_mode: crate::tool::current_dispatch_authorization_context()
                .map(|context| context.mode())
                .map(Ok)
                .unwrap_or_else(crate::authorization::configured_permission_mode)
                .unwrap_or(crate::authorization::PermissionMode::Standard),
            managed_policy_sha256: crate::policy::managed_policy_sha256().ok().flatten(),
            user_policy_sha256: crate::policy::user_policy_sha256().ok().flatten(),
            created_at: now,
            last_used_at: now,
        };
        self.inner.lock().unwrap().insert(key, grant.clone());
        grant
    }

    // 【補足】許可を検索する。見つからなければ Missing、期限切れや権限前提の変化があれば表から削除して
    // Expired、有効なら最終利用時刻を更新して Live（コピー）を返す。
    // `let Some(x) = ... else { return ... }` は let-else 構文で、パターンに合わなければ早期 return する。
    pub fn lookup(
        &self,
        public_session: &str,
        transport_session: Option<&str>,
        pid: i64,
    ) -> GrantLookup {
        let key = Self::key(public_session, transport_session, pid);
        let now = Instant::now();
        let mut grants = self.inner.lock().unwrap();
        let Some(grant) = grants.get_mut(&key) else {
            return GrantLookup::Missing;
        };
        if grant.expired(now) || !grant.authorization_context_matches() {
            return GrantLookup::Expired(grants.remove(&key).expect("expired grant exists"));
        }
        grant.last_used_at = now;
        GrantLookup::Live(grant.clone())
    }

    // 【補足】指定キーの許可を明示的に取り消す（存在すれば削除した値を返す）。
    pub fn revoke(
        &self,
        public_session: &str,
        transport_session: Option<&str>,
        pid: i64,
    ) -> Option<ExistingProfileGrant> {
        self.inner
            .lock()
            .unwrap()
            .remove(&Self::key(public_session, transport_session, pid))
    }

    // 【補足】セッション終了時の後片付け。公開セッション・トランスポートセッションのどちらかが一致する許可を
    // すべて削除して返す（呼び出し側が対応する CDP 接続を閉じるため）。`retain` は条件を満たす要素だけ残す。
    pub fn remove_session(&self, session: &str) -> Vec<ExistingProfileGrant> {
        let mut removed = Vec::new();
        self.inner.lock().unwrap().retain(|_, grant| {
            let keep = grant.public_session != session && grant.transport_session != session;
            if !keep {
                removed.push(grant.clone());
            }
            keep
        });
        removed
    }

    // 【補足】CDP 接続が切れて再接続する際に呼ばれる。再接続の残り回数を 1 減らし世代を進める。
    // 許可が無ければ「同意が必要（BrowserConsentRequired）」、回数を使い切っていれば
    // 「再接続上限（BrowserReconnectExhausted）」の構造化拒否を返す。`?` は Err なら即座に呼び出し元へ返す演算子。
    pub fn bump_generation(
        &self,
        public_session: &str,
        transport_session: Option<&str>,
        pid: i64,
    ) -> Result<u64, BrowserRefusal> {
        let key = Self::key(public_session, transport_session, pid);
        let mut grants = self.inner.lock().unwrap();
        let grant = grants.get_mut(&key).ok_or_else(|| {
            BrowserRefusal::new(
                BrowserRefusalCode::BrowserConsentRequired,
                "no live existing-profile grant remains for reconnect",
            )
        })?;
        if grant.reconnect_attempts_remaining == 0 {
            return Err(BrowserRefusal::new(
                BrowserRefusalCode::BrowserReconnectExhausted,
                "the bounded existing-profile reconnect budget is exhausted",
            ));
        }
        grant.reconnect_attempts_remaining -= 1;
        grant.generation = grant.generation.saturating_add(1);
        grant.last_used_at = Instant::now();
        Ok(grant.generation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fingerprint(pid: i64) -> ProcessFingerprint {
        ProcessFingerprint {
            pid,
            start_time: Some(7),
            executable: Some("chrome".to_owned()),
        }
    }

    // 【補足】許可は公開セッションとトランスポートセッションの両方が一致したときだけ見つかることを確認する。
    // 片方だけ違う別セッションから他人の許可を使えないことが重要。
    #[test]
    fn grants_are_scoped_to_public_and_transport_session() {
        let grants = ExistingProfileGrants::new();
        grants.mint(
            "public-a",
            Some("transport-a"),
            42,
            9,
            fingerprint(42),
            "chromium".to_owned(),
            "ws://127.0.0.1:1/devtools/browser/x".to_owned(), // テスト用のダミー CDP 接続先
            None,
        );
        assert!(matches!(
            grants.lookup("public-a", Some("transport-a"), 42),
            GrantLookup::Live(_)
        ));
        assert!(matches!(
            grants.lookup("public-b", Some("transport-a"), 42),
            GrantLookup::Missing
        ));
        assert!(matches!(
            grants.lookup("public-a", Some("transport-b"), 42),
            GrantLookup::Missing
        ));
    }

    // 【補足】トランスポートセッション名で remove_session しても許可が消えることを確認する
    // （公開・トランスポートどちらのセッション終了でも後片付けされる）。
    #[test]
    fn session_cleanup_revokes_both_owners() {
        let grants = ExistingProfileGrants::new();
        grants.mint(
            "public-a",
            Some("transport-a"),
            42,
            9,
            fingerprint(42),
            "chromium".to_owned(),
            "ws://127.0.0.1:1/devtools/browser/x".to_owned(), // テスト用のダミー CDP 接続先
            None,
        );
        assert_eq!(grants.remove_session("transport-a").len(), 1);
        assert!(matches!(
            grants.lookup("public-a", Some("transport-a"), 42),
            GrantLookup::Missing
        ));
    }

    // 【補足】最終利用時刻を TTL より前に書き換えて期限切れを再現し、lookup が Expired で中身（接続先 URL）を返し、
    // 表から削除されることを確認する。呼び出し側がソケットを閉じるには接続先情報が必要なため。
    #[test]
    fn expired_lookup_returns_the_connection_owner_for_cleanup() {
        let grants = ExistingProfileGrants::new();
        grants.mint(
            "public-a",
            Some("transport-a"),
            42,
            9,
            fingerprint(42),
            "chromium".to_owned(),
            "ws://127.0.0.1:1/devtools/browser/x".to_owned(), // テスト用のダミー CDP 接続先
            None,
        );
        let key = ExistingProfileGrants::key("public-a", Some("transport-a"), 42);
        grants
            .inner
            .lock()
            .unwrap()
            .get_mut(&key)
            .unwrap()
            .last_used_at = Instant::now() - GRANT_IDLE_TTL - Duration::from_secs(1);

        let GrantLookup::Expired(expired) = grants.lookup("public-a", Some("transport-a"), 42)
        else {
            panic!("expired grant must be returned for socket cleanup");
        };
        assert_eq!(expired.generation, 1);
        assert_eq!(
            expired.endpoint_ws_url,
            "ws://127.0.0.1:1/devtools/browser/x" // 発行時の接続先がそのまま返る
        );
        assert!(matches!(
            grants.lookup("public-a", Some("transport-a"), 42),
            GrantLookup::Missing
        ));
    }
}
