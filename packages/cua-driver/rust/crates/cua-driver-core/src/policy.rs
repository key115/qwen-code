//! Optional permission-policy enforcement for MCP tool calls.
//!
//! MCP ツールの呼び出しに、設定された場合だけ権限ポリシーを適用する。

// 【補足】このファイルの役割:
// - 「どの MCP ツールを、どんな引数でなら呼んでよいか」を外部ファイルで制限する権限ポリシー機能。
// - ポリシーは 2 層: 管理者用（環境変数 CUA_DRIVER_MANAGED_POLICY_FILE）と利用者用
//   （CUA_DRIVER_POLICY_FILE）。両方が許可したときだけ実行できる（共通部分 = AND）。
// - 形式は YAML（allow/deny のツール一覧と引数制約）か Rego（OPA のポリシー言語。
//   `data.cua.policy.allow` が true なら許可）。Cargo の feature "yaml" / "rego" で有効化される。
// - 未設定ならポリシーなし（全ツール許可）。設定されているのに読めない場合は失敗側に倒す（fail-closed）。
// - 主な呼び出し元: authorization.rs（デーモンのディスパッチ直前の authorize_tool_call）、
//   computer_use.rs、session_authorization.rs / browser/grant.rs（ポリシーの SHA-256 で
//   「認可時と同じポリシーか」を照合）。
// - `#[cfg(feature = "...")]` はコンパイル時の条件分岐（Java にはない。ビルド設定でコードごと除外される）。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use anyhow::Context;
use anyhow::{bail, Result};
use serde_json::Value;
use sha2::{Digest, Sha256};

// 【補足】利用者ポリシー / 管理者ポリシーのパスを指定する環境変数名と、
// Rego で評価するルール名（このルールが true なら許可）。
pub const POLICY_FILE_ENV: &str = "CUA_DRIVER_POLICY_FILE";
pub const MANAGED_POLICY_FILE_ENV: &str = "CUA_DRIVER_MANAGED_POLICY_FILE";
#[cfg(feature = "rego")]
const REGO_ALLOW_RULE: &str = "data.cua.policy.allow";

// 【補足】1 回の評価結果。Deny は「ポリシーが拒否した（理由付き）」、
// Error は「評価自体に失敗した」。呼び出し側ではどちらも実行不可として扱う。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PolicyDecision {
    Allow,
    Deny(String),
    Error(String),
}

// 【補足】読み込み済みのポリシー本体。有効な feature によって存在するバリアントが変わる。
// どちらの feature も無いビルドでは Disabled だけになる。
// Rego を Box で包んでいるのは、enum のサイズを大きなバリアントに引きずられないようにするため。
#[derive(Debug, Clone)]
pub enum PolicyEngine {
    #[cfg(feature = "yaml")]
    Yaml(YamlPolicy),
    #[cfg(feature = "rego")]
    Rego(Box<RegoPolicy>),
    #[cfg(not(any(feature = "yaml", feature = "rego")))]
    Disabled,
}

impl PolicyEngine {
    /// Load an explicitly configured policy file or Rego policy directory.
    ///
    /// Callers represent an *unset* policy as `None` before invoking this
    /// function. Once a path is supplied, a missing path is a configuration
    /// error rather than an implicit request to disable enforcement.
    ///
    /// 明示的に設定したポリシーファイルまたは Rego のポリシーディレクトリを読み込む。
    ///
    /// 呼び出し元は*未設定*のポリシーを `None` としてこの関数に渡す。
    /// パスが指定されていれば、対象が存在しないのは設定エラーで
    /// あり、ポリシー適用を暗黙に無効化する指示とは扱わない。
    ///
    /// 【補足】形式の判定順:
    /// 1. パスが存在しなければエラー。
    /// 2. ディレクトリなら Rego（中の *.rego をすべて読む）。
    /// 3. 拡張子 .yaml/.yml なら YAML、.rego なら Rego、それ以外はエラー。
    /// 対応 feature が無効なビルドで該当形式を指定した場合もエラー（黙って無効化しない）。
    pub fn load(path: &Path) -> Result<Option<Self>> {
        if !path.exists() {
            bail!(
                "configured permission policy path does not exist: {}",
                path.display()
            );
        }

        if path.is_dir() {
            #[cfg(feature = "rego")]
            {
                return Ok(Some(Self::Rego(Box::new(RegoPolicy::load_directory(
                    path,
                )?))));
            }
            #[cfg(not(feature = "rego"))]
            bail!("Rego policy support is not enabled");
        }

        let extension = path
            .extension()
            .and_then(|extension| extension.to_str())
            .map(str::to_ascii_lowercase)
            .ok_or_else(|| {
                anyhow::anyhow!("policy file has no supported extension: {}", path.display())
            })?;

        match extension.as_str() {
            "yaml" | "yml" => {
                #[cfg(feature = "yaml")]
                {
                    Ok(Some(Self::Yaml(YamlPolicy::load(path)?)))
                }
                #[cfg(not(feature = "yaml"))]
                bail!("YAML policy support is not enabled")
            }
            "rego" => {
                #[cfg(feature = "rego")]
                {
                    Ok(Some(Self::Rego(Box::new(RegoPolicy::load_files(&[
                        path.to_path_buf()
                    ])?))))
                }
                #[cfg(not(feature = "rego"))]
                bail!("Rego policy support is not enabled")
            }
            _ => bail!(
                "unsupported policy format for {}; expected .yaml, .yml, .rego, or a directory",
                path.display()
            ),
        }
    }

    // 【補足】1 回のツール呼び出しを評価する。前処理として
    // 1. ツール名を正規名へそろえる（別名でポリシーをすり抜けられないように）。
    // 2. 引数から `_session_id` 等の内部用予約引数を取り除く（tool_args.rs）。
    //    ポリシーが見るのはモデル由来の引数だけで、転送層の内部値には依存させない。
    // `let _ = (tool, args);` は feature 無効ビルドでの「未使用変数」警告を消すためのもの。
    pub fn evaluate(&self, tool: &str, args: &Value) -> PolicyDecision {
        let tool = canonical_tool_name(tool);
        let mut sanitized_args = args.clone();
        crate::tool_args::sanitize_reserved_args(&mut sanitized_args);
        let args = &sanitized_args;

        #[cfg(not(any(feature = "yaml", feature = "rego")))]
        let _ = (tool, args);
        match self {
            #[cfg(feature = "yaml")]
            Self::Yaml(policy) => policy.evaluate(tool, args),
            #[cfg(feature = "rego")]
            Self::Rego(policy) => policy.evaluate(tool, args),
            #[cfg(not(any(feature = "yaml", feature = "rego")))]
            Self::Disabled => PolicyDecision::Error("policy support is not enabled".to_owned()),
        }
    }

    /// Returns `true` when the tool should appear in `tools/list`.
    ///
    /// For YAML policies a tool is potentially listable when it is not
    /// explicitly denied and has at least one allow path (unconditional or
    /// rule-constrained).  For Rego, the policy is evaluated with empty
    /// arguments as an approximation; Rego rules can implement their own
    /// "no-args" sentinel if finer control is needed.
    ///
    /// ツールを `tools/list` に掲載すべき場合は `true` を返す。
    ///
    /// YAML ポリシーでは、ツールが明示的な拒否対象でなく、
    /// 無条件か規則付きの許可経路が一つ以上あれば一覧に
    /// 掲載できる。Rego は空の引数で評価して
    /// 近似する。より細かく区別したい場合は、
    /// Rego 規則側で引数なしを表す専用値を導入できる。
    pub fn is_potentially_listable(&self, tool: &str) -> bool {
        let tool = canonical_tool_name(tool);
        match self {
            #[cfg(feature = "yaml")]
            Self::Yaml(policy) => policy.is_potentially_listable(tool),
            #[cfg(feature = "rego")]
            Self::Rego(policy) => {
                let empty_args = Value::Object(serde_json::Map::new());
                matches!(policy.evaluate(tool, &empty_args), PolicyDecision::Allow)
            }
            #[cfg(not(any(feature = "yaml", feature = "rego")))]
            Self::Disabled => false,
        }
    }
}

// 【補足】別名ツールを正規名に寄せる。type_text_chars は type_text と同じ操作
// （文字入力）なので、ポリシー上は type_text として判定する。
fn canonical_tool_name(tool: &str) -> &str {
    match tool {
        "type_text_chars" => "type_text",
        other => other,
    }
}

// 【補足】読み込み済みの 1 層分のポリシーと、その内容の SHA-256（来歴の照合用）。
#[derive(Debug, Clone)]
struct ConfiguredPolicyLayer {
    engine: PolicyEngine,
    sha256: String,
}

// 【補足】プロセス全体で 1 回だけ読み込むためのキャッシュ。OnceLock は
// 「初回アクセス時に 1 度だけ初期化される、スレッド安全な遅延初期化の箱」
// （Java の Holder イディオムや `AtomicReference` + 初回計算に近い）。
// 読み込み失敗も Err(String) としてキャッシュされるので、再試行はされない。
static CONFIGURED_POLICY: OnceLock<Result<Option<ConfiguredPolicyLayer>, String>> = OnceLock::new();
static CONFIGURED_MANAGED_POLICY: OnceLock<Result<Option<ConfiguredPolicyLayer>, String>> =
    OnceLock::new();

// 【補足】ハッシュ計算の対象ファイル一覧。ファイルならそれ自体、ディレクトリなら
// 直下の *.rego を名前順に並べる（順序を固定してハッシュを安定させる）。
fn policy_files(path: &Path) -> Result<Vec<PathBuf>> {
    if path.is_file() {
        return Ok(vec![path.to_path_buf()]);
    }
    let mut files = Vec::new();
    for entry in std::fs::read_dir(path)
        .with_context(|| format!("failed to read policy directory {}", path.display()))?
    {
        let entry = entry.with_context(|| {
            format!(
                "failed to read an entry in policy directory {}",
                path.display()
            )
        })?;
        let entry_path = entry.path();
        if entry_path.is_file()
            && entry_path
                .extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("rego"))
        {
            files.push(entry_path);
        }
    }
    files.sort();
    Ok(files)
}

// 【補足】ポリシー内容の指紋（SHA-256 の 16 進文字列）を計算する。
// 版を示す固定の接頭辞に続けて、各ファイルの「名前の長さ・名前・内容の長さ・内容」を順に混ぜる。
// 長さを前置するのは、名前と内容の境界をずらした別の入力が同じハッシュにならないようにするため。
// ファイル名も含めるので、内容が同じでも別名のファイルは別のハッシュになる（テストで確認）。
fn policy_sha256(path: &Path) -> Result<String> {
    let files = policy_files(path)?;
    let mut digest = Sha256::new();
    digest.update(b"cua-driver-policy-v1\0");
    for file in files {
        let name = file
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("policy");
        let bytes = std::fs::read(&file)
            .with_context(|| format!("failed to hash policy {}", file.display()))?;
        digest.update((name.len() as u64).to_be_bytes());
        digest.update(name.as_bytes());
        digest.update((bytes.len() as u64).to_be_bytes());
        digest.update(bytes);
    }
    Ok(format!("{:x}", digest.finalize()))
}

// 【補足】環境変数で指定された 1 層分のポリシーを読み込む。
// 1. 環境変数が未設定なら Ok(None)（ポリシーなし）。
// 2. パスが無ければエラー。
// 3. 読み込み前にハッシュ → 読み込み → 読み込み後に再度ハッシュ。
// 4. 前後でハッシュが違えば「読み込み中に書き換えられた」としてエラー。
//    これにより、記録される SHA-256 と実際に使うポリシーの中身が必ず一致する。
fn load_configured_layer(env_name: &str) -> Result<Option<ConfiguredPolicyLayer>, String> {
    let Some(path_os) = std::env::var_os(env_name) else {
        return Ok(None);
    };
    let path = Path::new(&path_os);
    if !path.exists() {
        return Err(format!(
            "configured permission policy path does not exist: {}",
            path.display()
        ));
    }
    let hash_before_load = policy_sha256(path).map_err(|error| error.to_string())?;
    let engine = PolicyEngine::load(path).map_err(|error| error.to_string())?;
    let Some(engine) = engine else {
        return Ok(None);
    };
    let sha256 = policy_sha256(path).map_err(|error| error.to_string())?;
    if hash_before_load != sha256 {
        return Err(format!(
            "configured permission policy changed while it was being loaded: {}",
            path.display()
        ));
    }
    Ok(Some(ConfiguredPolicyLayer { engine, sha256 }))
}

/// Return the process-wide policy configured through [`POLICY_FILE_ENV`].
/// The file is loaded once so stdio and HTTP requests use the same immutable
/// policy snapshot for the lifetime of the driver process.
///
/// [`POLICY_FILE_ENV`] で設定するプロセス共通のポリシーを返す。
/// ファイルは一度だけ読み込み、標準入出力と HTTP の要求が
/// プロセスの存続中に同じ変更不能なポリシースナップショットを使う。
pub fn configured_policy() -> Result<Option<&'static PolicyEngine>, String> {
    match CONFIGURED_POLICY.get_or_init(|| load_configured_layer(POLICY_FILE_ENV)) {
        Ok(policy) => Ok(policy.as_ref().map(|layer| &layer.engine)),
        Err(error) => Err(error.clone()),
    }
}

/// Return the immutable administrator-owned ceiling. A user policy is always
/// intersected with this layer and can never widen it.
///
/// 管理者が所有する変更不能な上限を返す。利用者のポリシーは常に
/// この層との共通部分に制限され、許可範囲を広げることはできない。
pub fn configured_managed_policy() -> Result<Option<&'static PolicyEngine>, String> {
    match CONFIGURED_MANAGED_POLICY.get_or_init(|| load_configured_layer(MANAGED_POLICY_FILE_ENV)) {
        Ok(policy) => Ok(policy.as_ref().map(|layer| &layer.engine)),
        Err(error) => Err(error.clone()),
    }
}

// 【補足】指定層のポリシーの SHA-256 を返す（未設定なら None）。
// user_policy_sha256 / managed_policy_sha256 経由で session_authorization.rs や
// browser/grant.rs が使い、「認可を与えたときと同じポリシーがまだ有効か」を照合する。
fn layer_sha256(
    layer: &'static OnceLock<Result<Option<ConfiguredPolicyLayer>, String>>,
    env_name: &str,
) -> Result<Option<String>, String> {
    match layer.get_or_init(|| load_configured_layer(env_name)) {
        Ok(policy) => Ok(policy.as_ref().map(|configured| configured.sha256.clone())),
        Err(error) => Err(error.clone()),
    }
}

pub fn user_policy_sha256() -> Result<Option<String>, String> {
    layer_sha256(&CONFIGURED_POLICY, POLICY_FILE_ENV)
}

pub fn managed_policy_sha256() -> Result<Option<String>, String> {
    layer_sha256(&CONFIGURED_MANAGED_POLICY, MANAGED_POLICY_FILE_ENV)
}

// 【補足】認可失敗の種類。thiserror の `#[error("...")]` で Display（エラーメッセージ）を生成する。
// Expired: 認可コンテキストの期限切れ、Denied: ポリシーが拒否、
// Evaluation: 評価時エラー、Loading: ポリシー読み込み失敗。
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AuthorizationError {
    #[error("Authorization context expired: {0}")]
    Expired(String),
    #[error("Permission denied: {0}")]
    Denied(String),
    #[error("Policy evaluation error: {0}")]
    Evaluation(String),
    #[error("Policy loading error: {0}")]
    Loading(String),
}

// 【補足】複数層のポリシーを順に評価し、1 つでも拒否/エラーなら即座に失敗を返す
// （全層が Allow のときだけ Ok）。これが「管理者 ∩ 利用者」の共通部分を実現している。
// エラーメッセージには層の名前（"managed" / "user"）を付け、どちらが拒否したか分かるようにする。
fn authorize_policy_layers<'a>(
    tool: &str,
    args: &Value,
    layers: impl IntoIterator<Item = (&'a str, &'a PolicyEngine)>,
) -> Result<(), AuthorizationError> {
    for (name, policy) in layers {
        match policy.evaluate(tool, args) {
            PolicyDecision::Allow => {}
            PolicyDecision::Deny(reason) => {
                return Err(AuthorizationError::Denied(format!(
                    "{name} policy: {reason}"
                )))
            }
            PolicyDecision::Error(message) => {
                return Err(AuthorizationError::Evaluation(format!(
                    "{name} policy: {message}"
                )))
            }
        }
    }
    Ok(())
}

/// Canonical process-wide capability-policy decision for one tool call.
///
/// Every daemon dispatch path must call this function immediately before
/// registry lookup/invocation. A proxy may also call it as an early denial,
/// but the daemon remains authoritative.
///
/// 一つのツール呼び出しについて、プロセス全体で共通の機能ポリシー判定を行う。
///
/// デーモンのどのディスパッチ経路でも、レジストリの検索・呼び出し
/// の直前にこの関数を呼ぶ必要がある。プロキシが早期の拒否に
/// 使うこともできるが、最終的な権限判断はデーモンが行う。
///
/// 【補足】管理者層 → 利用者層の順に評価する。どちらかの読み込みに失敗していれば
/// Loading エラーで拒否（fail-closed）。呼び出し元: authorization.rs、computer_use.rs。
pub fn authorize_tool_call(tool: &str, args: &Value) -> Result<(), AuthorizationError> {
    let managed = configured_managed_policy()
        .map_err(|message| AuthorizationError::Loading(format!("managed policy: {message}")))?;
    let user = configured_policy()
        .map_err(|message| AuthorizationError::Loading(format!("user policy: {message}")))?;
    let mut layers = Vec::with_capacity(2);
    if let Some(policy) = managed {
        layers.push(("managed", policy));
    }
    if let Some(policy) = user {
        layers.push(("user", policy));
    }
    authorize_policy_layers(tool, args, layers)
}

/// Returns `true` when the tool should be advertised in `tools/list`.
///
/// Unlike [`authorize_tool_call`], this does not require a full argument set:
/// it checks only whether the tool has any potential allow path (is not
/// unconditionally denied).  Tools that are conditionally allowed via
/// `allow.rules` are still listed so that callers can attempt a constrained
/// invocation.  When no policy is configured, all tools are listable.
///
/// On a policy loading error, this returns `true` (fail-open for listing).
/// The error will surface at invocation time through [`authorize_tool_call`],
/// and [`validate_configured_policy`] is expected to have caught it at startup.
///
/// ツールを `tools/list` で公開すべき場合は `true` を返す。
///
/// [`authorize_tool_call`] と異なり、完全な引数の組は不要。
/// 無条件に拒否されず、許可に至り得る経路があるかだけを
/// 調べる。`allow.rules` で条件付きで許可するツールも、
/// 呼び出し元が条件内の操作を試せるよう一覧に残す。
/// ポリシーが未設定ならすべてのツールを掲載できる。
///
/// ポリシーの読み込みに失敗しても、一覧の表示については `true` を返して
/// 許可する。エラー自体は呼び出し時に [`authorize_tool_call`] で表面化し、
/// 通常は起動時の [`validate_configured_policy`] ですでに検出される。
pub fn is_tool_listable(tool: &str) -> bool {
    let managed = match configured_managed_policy() {
        Ok(policy) => policy,
        Err(_) => return true,
    };
    let user = match configured_policy() {
        Ok(policy) => policy,
        Err(_) => return true,
    };
    for policy in [managed, user].into_iter().flatten() {
        if !policy.is_potentially_listable(tool) {
            return false;
        }
    }
    true
}

/// Eagerly validate the immutable process policy before any action endpoint is
/// exposed. This prevents a configured typo from producing a listening daemon
/// that only discovers the error after clients begin issuing calls.
///
/// アクションのエンドポイントを公開する前に、変更不能なプロセスポリシーを
/// 検証する。設定のタイプミスを見落としたデーモンが待ち受けを
/// 始め、クライアントが呼び出してから初めて失敗することを防ぐ。
pub fn validate_configured_policy() -> Result<(), AuthorizationError> {
    configured_managed_policy()
        .map_err(|message| AuthorizationError::Loading(format!("managed policy: {message}")))?;
    configured_policy()
        .map_err(|message| AuthorizationError::Loading(format!("user policy: {message}")))?;
    Ok(())
}

// 【補足】YAML 形式のポリシー（コンパイル済み）。書式の例:
//   allow:
//     tools: [screenshot, wait]          # 無条件で許可するツール
//     rules:                             # 引数制約付きで許可するツール
//       - tool: click
//         constraints:
//           x: { min: 0, max: 1920 }
//   deny:
//     tools: [shell_execute]             # 明示的に拒否（allow より優先）
// 一覧にないツールは拒否（deny-by-default）。
#[cfg(feature = "yaml")]
#[derive(Debug, Clone)]
pub struct YamlPolicy {
    allowed_tools: Vec<String>,
    rules: Vec<YamlRule>,
    denied_tools: Vec<String>,
}

#[cfg(feature = "yaml")]
impl YamlPolicy {
    fn load(path: &Path) -> Result<Self> {
        let source = std::fs::read_to_string(path)
            .with_context(|| format!("failed to read YAML policy {}", path.display()))?;
        Self::from_str(&source)
            .with_context(|| format!("failed to parse YAML policy {}", path.display()))
    }

    // 【補足】YAML 文字列を解析して YamlPolicy を作る。空のツール名や不正な制約
    // （正規表現の誤り、min > max など）は、実行時ではなく読み込み時にエラーにする。
    fn from_str(source: &str) -> Result<Self> {
        let document: RawYamlPolicy = serde_yaml_ng::from_str(source)?;
        let (allowed_tools, raw_rules) = document.allow.into_parts();
        let denied_tools = document.deny.into_tools();
        for tool in allowed_tools.iter().chain(&denied_tools) {
            if tool.trim().is_empty() {
                bail!("YAML tool lists cannot contain an empty tool name");
            }
        }
        let rules = raw_rules
            .into_iter()
            .map(YamlRule::compile)
            .collect::<Result<Vec<_>>>()?;
        Ok(Self {
            allowed_tools,
            rules,
            denied_tools,
        })
    }

    // 【補足】判定順:
    // 1. deny.tools に含まれる → 拒否（allow にあっても deny が優先）。
    // 2. allow.tools に含まれる → 無条件で許可。
    // 3. そのツールの allow.rules が 1 つも無い → 拒否（既定は拒否）。
    // 4. 該当ルールのどれか 1 つでも引数制約を満たせば許可（ルール同士は OR）。
    //    すべて不成立なら、各ルールの不成立理由を "; " でつないで拒否理由にする。
    fn evaluate(&self, tool: &str, args: &Value) -> PolicyDecision {
        if self.denied_tools.iter().any(|denied| denied == tool) {
            return PolicyDecision::Deny(format!("tool '{tool}' is explicitly denied"));
        }
        if self.allowed_tools.iter().any(|allowed| allowed == tool) {
            return PolicyDecision::Allow;
        }

        let matching_rules: Vec<&YamlRule> =
            self.rules.iter().filter(|rule| rule.tool == tool).collect();
        if matching_rules.is_empty() {
            return PolicyDecision::Deny(format!(
                "tool '{tool}' is not allowed by the YAML policy"
            ));
        }

        let mut failures = Vec::new();
        for rule in matching_rules {
            match rule.matches(args) {
                Ok(()) => return PolicyDecision::Allow,
                Err(reason) => failures.push(reason),
            }
        }
        PolicyDecision::Deny(format!(
            "tool '{tool}' argument constraints were not satisfied: {}",
            failures.join("; ")
        ))
    }

    /// Returns `true` when the tool is not explicitly denied and has at least
    /// one potential allow path (an unconditional entry in `allow.tools` or an
    /// entry in `allow.rules`).  This is the correct predicate for advertising
    /// a tool in `tools/list`: the tool may be conditionally allowed, so we
    /// must not hide it just because a call with empty arguments would be
    /// denied by unsatisfied constraints.
    ///
    /// ツールが明示的な拒否対象でなく、許可経路が
    /// 一つ以上あれば `true` を返す。許可経路は `allow.tools` の
    /// 無条件の項目か `allow.rules` の項目である。
    /// `tools/list` で公開できるかはこの条件で決める。
    /// 条件付きで許可されたツールであれば、空の引数が制約を
    /// 満たさず拒否されるという理由だけで一覧から隠してはならない。
    fn is_potentially_listable(&self, tool: &str) -> bool {
        if self.denied_tools.iter().any(|denied| denied == tool) {
            return false;
        }
        self.allowed_tools.iter().any(|allowed| allowed == tool)
            || self.rules.iter().any(|rule| rule.tool == tool)
    }
}

// 【補足】ここから下の Raw* 型は、YAML をそのまま受け取るための「生の」構造。
// 解析後に YamlPolicy / YamlRule / Constraint へ変換（コンパイル）する。
// `deny_unknown_fields` により、綴り間違いのキーは無視されずエラーになる（ポリシーの抜け穴防止）。
// `untagged` の enum は「先頭のバリアントから順に当てはまる形を試す」指定で、
// 次の 2 通りの書き方を両方受け付けるために使っている:
//   allow: { tools: [...], rules: [...] }   （Detailed 形式）
//   allow: [screenshot, {tool: click, constraints: ...}]   （Entries 形式: 文字列とルールの混在リスト）
#[cfg(feature = "yaml")]
#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawYamlPolicy {
    #[serde(default)]
    allow: RawAllow,
    #[serde(default)]
    deny: RawDeny,
}

#[cfg(feature = "yaml")]
#[derive(Debug, serde::Deserialize)]
#[serde(untagged)]
enum RawAllow {
    Detailed(RawAllowDetailed),
    Entries(Vec<RawAllowEntry>),
}

#[cfg(feature = "yaml")]
#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawAllowDetailed {
    #[serde(default)]
    tools: Vec<String>,
    #[serde(default)]
    rules: Vec<RawYamlRule>,
}

#[cfg(feature = "yaml")]
impl Default for RawAllow {
    fn default() -> Self {
        Self::Detailed(RawAllowDetailed {
            tools: Vec::new(),
            rules: Vec::new(),
        })
    }
}

// 【補足】どちらの書き方でも「無条件許可ツール一覧」と「ルール一覧」の組に正規化する。
#[cfg(feature = "yaml")]
impl RawAllow {
    fn into_parts(self) -> (Vec<String>, Vec<RawYamlRule>) {
        match self {
            Self::Detailed(section) => (section.tools, section.rules),
            Self::Entries(entries) => {
                let mut tools = Vec::new();
                let mut rules = Vec::new();
                for entry in entries {
                    match entry {
                        RawAllowEntry::Tool(tool) => tools.push(tool),
                        RawAllowEntry::Rule(rule) => rules.push(rule),
                    }
                }
                (tools, rules)
            }
        }
    }
}

#[cfg(feature = "yaml")]
#[derive(Debug, serde::Deserialize)]
#[serde(untagged)]
enum RawAllowEntry {
    Tool(String),
    Rule(RawYamlRule),
}

#[cfg(feature = "yaml")]
#[derive(Debug, serde::Deserialize)]
#[serde(untagged)]
enum RawDeny {
    Detailed(RawDenyDetailed),
    Tools(Vec<String>),
}

#[cfg(feature = "yaml")]
#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawDenyDetailed {
    #[serde(default)]
    tools: Vec<String>,
}

#[cfg(feature = "yaml")]
impl Default for RawDeny {
    fn default() -> Self {
        Self::Detailed(RawDenyDetailed { tools: Vec::new() })
    }
}

#[cfg(feature = "yaml")]
impl RawDeny {
    fn into_tools(self) -> Vec<String> {
        match self {
            Self::Detailed(section) => section.tools,
            Self::Tools(tools) => tools,
        }
    }
}

#[cfg(feature = "yaml")]
#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawYamlRule {
    tool: String,
    #[serde(default)]
    constraints: std::collections::BTreeMap<String, RawConstraint>,
}

// 【補足】1 引数に対する制約。min/max は数値の範囲、max_length は文字数の上限、
// pattern は正規表現、allowed は許可する値の列挙。指定したものすべてを満たす必要がある（AND）。
#[cfg(feature = "yaml")]
#[derive(Debug, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct RawConstraint {
    min: Option<f64>,
    max: Option<f64>,
    max_length: Option<usize>,
    pattern: Option<String>,
    allowed: Option<Vec<Value>>,
}

#[cfg(feature = "yaml")]
#[derive(Debug, Clone)]
struct YamlRule {
    tool: String,
    constraints: std::collections::BTreeMap<String, Constraint>,
}

#[cfg(feature = "yaml")]
impl YamlRule {
    fn compile(raw: RawYamlRule) -> Result<Self> {
        if raw.tool.trim().is_empty() {
            bail!("YAML allow rule has an empty tool name");
        }
        let constraints = raw
            .constraints
            .into_iter()
            .map(|(argument, constraint)| {
                Constraint::compile(constraint)
                    .with_context(|| format!("invalid constraint for '{}.{}'", raw.tool, argument))
                    .map(|constraint| (argument, constraint))
            })
            .collect::<Result<_>>()?;
        Ok(Self {
            tool: raw.tool,
            constraints,
        })
    }

    // 【補足】引数オブジェクトがこのルールの全制約を満たすか。制約に挙げた引数が
    // 欠けていれば不成立（制約を回避するために引数を省略する手を防ぐ）。
    // 不成立なら理由文字列を Err で返す。
    fn matches(&self, args: &Value) -> Result<(), String> {
        let object = args
            .as_object()
            .ok_or_else(|| "arguments must be a JSON object".to_owned())?;
        for (argument, constraint) in &self.constraints {
            let value = object
                .get(argument)
                .ok_or_else(|| format!("missing required argument '{argument}'"))?;
            constraint.matches(argument, value)?;
        }
        Ok(())
    }
}

#[cfg(feature = "yaml")]
#[derive(Debug, Clone)]
struct Constraint {
    min: Option<f64>,
    max: Option<f64>,
    max_length: Option<usize>,
    pattern: Option<regex::Regex>,
    allowed: Option<Vec<Value>>,
}

#[cfg(feature = "yaml")]
impl Constraint {
    // 【補足】生の制約を検証して実行用に変換する。チェックが 1 つも無い制約、
    // min > max、不正な正規表現は読み込み時エラー。`.transpose()` は
    // Option<Result<T>> を Result<Option<T>> に入れ替える関数で、`?` で正規表現の
    // コンパイルエラーだけを伝搬させるために使っている。
    fn compile(raw: RawConstraint) -> Result<Self> {
        if raw.min.is_none()
            && raw.max.is_none()
            && raw.max_length.is_none()
            && raw.pattern.is_none()
            && raw.allowed.is_none()
        {
            bail!("constraint must define at least one check");
        }
        if let (Some(min), Some(max)) = (raw.min, raw.max) {
            if min > max {
                bail!("min cannot be greater than max");
            }
        }
        let pattern = raw
            .pattern
            .map(|pattern| regex::Regex::new(&pattern))
            .transpose()
            .context("invalid regex pattern")?;
        Ok(Self {
            min: raw.min,
            max: raw.max,
            max_length: raw.max_length,
            pattern,
            allowed: raw.allowed,
        })
    }

    // 【補足】値の検査。min/max があれば値は数値でなければならず、max_length/pattern が
    // あれば文字列でなければならない（型が違えばその時点で不成立）。
    // 文字数は chars().count()（Unicode 文字単位）で数える。pattern は部分一致なので、
    // 全体一致を求めるなら YAML 側で ^...$ を書く必要がある。
    fn matches(&self, argument: &str, value: &Value) -> Result<(), String> {
        if self.min.is_some() || self.max.is_some() {
            let number = value
                .as_f64()
                .ok_or_else(|| format!("argument '{argument}' must be a number"))?;
            if let Some(min) = self.min {
                if number < min {
                    return Err(format!("argument '{argument}' must be >= {min}"));
                }
            }
            if let Some(max) = self.max {
                if number > max {
                    return Err(format!("argument '{argument}' must be <= {max}"));
                }
            }
        }
        if self.max_length.is_some() || self.pattern.is_some() {
            let text = value
                .as_str()
                .ok_or_else(|| format!("argument '{argument}' must be a string"))?;
            if let Some(max_length) = self.max_length {
                if text.chars().count() > max_length {
                    return Err(format!(
                        "argument '{argument}' must be at most {max_length} characters"
                    ));
                }
            }
            if let Some(pattern) = &self.pattern {
                if !pattern.is_match(text) {
                    return Err(format!(
                        "argument '{argument}' does not match the required pattern"
                    ));
                }
            }
        }
        if let Some(allowed) = &self.allowed {
            if !allowed.contains(value) {
                return Err(format!(
                    "argument '{argument}' is not in the allowed values"
                ));
            }
        }
        Ok(())
    }
}

// 【補足】Rego（Open Policy Agent のポリシー言語）形式のポリシー。regorus は Rust 製の
// Rego インタプリタ。入力は {"server":"cua-driver","tool":<名前>,"arguments":<引数>}。
#[cfg(feature = "rego")]
#[derive(Debug, Clone)]
pub struct RegoPolicy {
    engine: regorus::Engine,
}

#[cfg(feature = "rego")]
impl RegoPolicy {
    fn load_directory(path: &Path) -> Result<Self> {
        let mut files = Vec::new();
        for entry in std::fs::read_dir(path)
            .with_context(|| format!("failed to read Rego policy directory {}", path.display()))?
        {
            let entry = entry.with_context(|| {
                format!(
                    "failed to read an entry in Rego policy directory {}",
                    path.display()
                )
            })?;
            let entry_path = entry.path();
            if entry_path.is_file()
                && entry_path
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("rego"))
            {
                files.push(entry_path);
            }
        }
        files.sort();
        if files.is_empty() {
            bail!(
                "Rego policy directory {} contains no .rego files",
                path.display()
            );
        }
        Self::load_files(&files)
    }

    // 【補足】.rego ファイル群をエンジンに読み込み、ダミー入力で allow ルールを 1 度評価して、
    // 結果が真偽値（または未定義）になることを読み込み時に確認する。
    // ルール名の誤りや型の誤りを、実際のツール呼び出しより前に検出するため。
    fn load_files(paths: &[PathBuf]) -> Result<Self> {
        let mut engine = regorus::Engine::new();
        for path in paths {
            engine
                .add_policy_from_file(path)
                .with_context(|| format!("failed to load Rego policy {}", path.display()))?;
        }
        engine.set_input_json(r#"{"server":"cua-driver","tool":"","arguments":{}}"#)?;
        match engine
            .eval_rule(REGO_ALLOW_RULE.to_owned())
            .context("failed to validate data.cua.policy.allow")?
        {
            regorus::Value::Bool(_) | regorus::Value::Undefined => {}
            value => bail!("{REGO_ALLOW_RULE} must evaluate to a boolean, got {value:?}"),
        }
        Ok(Self { engine })
    }

    fn evaluate(&self, tool: &str, args: &Value) -> PolicyDecision {
        let input = serde_json::json!({
            "server": "cua-driver",
            "tool": tool,
            "arguments": args,
        });
        let input_json = match serde_json::to_string(&input) {
            Ok(input) => input,
            Err(error) => return PolicyDecision::Error(error.to_string()),
        };
        // 【補足】エンジンは入力を内部状態として持つため、共有の self.engine を直接
        // 書き換えず、呼び出しごとに複製して評価する（&self のまま並行呼び出し可能にする）。
        // true → 許可、false/未定義 → 拒否、それ以外の値 → 評価エラー。
        let mut engine = self.engine.clone();
        if let Err(error) = engine.set_input_json(&input_json) {
            return PolicyDecision::Error(error.to_string());
        }
        match engine.eval_rule(REGO_ALLOW_RULE.to_owned()) {
            Ok(regorus::Value::Bool(true)) => PolicyDecision::Allow,
            Ok(regorus::Value::Bool(false) | regorus::Value::Undefined) => {
                PolicyDecision::Deny(format!("tool '{tool}' is not allowed by the Rego policy"))
            }
            Ok(value) => PolicyDecision::Error(format!(
                "{REGO_ALLOW_RULE} must evaluate to a boolean, got {value:?}"
            )),
            Err(error) => PolicyDecision::Error(error.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(any(feature = "yaml", feature = "rego"))]
    use std::fs;
    use tempfile::tempdir;

    // 【補足】テスト用: YAML 文字列から直接 PolicyEngine を作る（ファイルを経由しない）。
    #[cfg(feature = "yaml")]
    fn yaml_policy(source: &str) -> PolicyEngine {
        PolicyEngine::Yaml(YamlPolicy::from_str(source).unwrap())
    }

    // 【補足】allow.tools のツールは許可、deny.tools のツールは「explicitly denied」で拒否されること。
    #[cfg(feature = "yaml")]
    #[test]
    fn yaml_parses_and_evaluates_tool_lists() {
        let policy = yaml_policy(
            r#"
allow:
  tools: [screenshot, wait]
deny:
  tools: [shell_execute]
"#,
        );
        assert_eq!(
            policy.evaluate("screenshot", &serde_json::json!({})),
            PolicyDecision::Allow
        );
        assert!(matches!(
            policy.evaluate("shell_execute", &serde_json::json!({})),
            PolicyDecision::Deny(reason) if reason.contains("explicitly denied")
        ));
    }

    // 【補足】どこにも書かれていないツールは拒否される（既定拒否）こと。
    #[cfg(feature = "yaml")]
    #[test]
    fn yaml_is_deny_by_default() {
        let policy = yaml_policy("allow:\n  tools: [screenshot]\n");
        assert!(matches!(
            policy.evaluate("click", &serde_json::json!({"x": 10, "y": 10})),
            PolicyDecision::Deny(_)
        ));
    }

    // 【補足】管理者層が許可していても、利用者層が許可していなければ拒否されること
    // （利用者は範囲を狭められる）。拒否理由に "user policy" が含まれることも確認。
    #[cfg(feature = "yaml")]
    #[test]
    fn managed_and_user_layers_are_intersected() {
        let managed = yaml_policy("allow:\n  tools: [click, wait]\n");
        let user = yaml_policy("allow:\n  tools: [wait]\n");

        authorize_policy_layers(
            "wait",
            &serde_json::json!({}),
            [("managed", &managed), ("user", &user)],
        )
        .unwrap();

        let denied = authorize_policy_layers(
            "click",
            &serde_json::json!({"x": 1, "y": 2}),
            [("managed", &managed), ("user", &user)],
        )
        .expect_err("user layer must be able to narrow managed allow");
        assert!(denied.to_string().contains("user policy"));
    }

    // 【補足】同じファイルのハッシュは毎回同じ、同内容でも別名ファイルなら別ハッシュ、
    // 内容を書き換えればハッシュが変わることを確認する。
    #[cfg(feature = "yaml")]
    #[test]
    fn policy_hash_is_content_bound_and_stable() {
        let dir = tempdir().unwrap();
        let first = dir.path().join("first.yaml");
        let second = dir.path().join("second.yaml");
        fs::write(&first, "allow:\n  tools: [wait]\n").unwrap();
        fs::write(&second, "allow:\n  tools: [wait]\n").unwrap();
        assert_eq!(
            policy_sha256(&first).unwrap(),
            policy_sha256(&first).unwrap()
        );
        assert_ne!(
            policy_sha256(&first).unwrap(),
            policy_sha256(&second).unwrap(),
            "file identity is included so separately managed sources have distinct provenance"
        );
        fs::write(&first, "allow:\n  tools: [click]\n").unwrap();
        assert_ne!(
            policy_sha256(&first).unwrap(),
            policy_sha256(&second).unwrap()
        );
    }

    // 【補足】引数制約の境界値テスト: 数値範囲（1920 は可、1921 は不可）、
    // 文字数上限と正規表現（"hello" は可、"hello!" は不可）、許可値の列挙。
    #[cfg(feature = "yaml")]
    #[test]
    fn yaml_enforces_numeric_string_and_allowed_constraints() {
        let policy = yaml_policy(
            r#"
allow:
  rules:
    - tool: click
      constraints:
        x: { min: 0, max: 1920 }
        y: { min: 0, max: 1080 }
    - tool: type
      constraints:
        text: { max_length: 5, pattern: "^[a-z]+$" }
    - tool: launch_app
      constraints:
        app:
          allowed: [Calculator, TextEdit]
"#,
        );
        assert_eq!(
            policy.evaluate("click", &serde_json::json!({"x": 1920, "y": 0})),
            PolicyDecision::Allow
        );
        assert!(matches!(
            policy.evaluate("click", &serde_json::json!({"x": 1921, "y": 0})),
            PolicyDecision::Deny(_)
        ));
        assert_eq!(
            policy.evaluate("type", &serde_json::json!({"text": "hello"})),
            PolicyDecision::Allow
        );
        assert!(matches!(
            policy.evaluate("type", &serde_json::json!({"text": "hello!"})),
            PolicyDecision::Deny(_)
        ));
        assert_eq!(
            policy.evaluate("launch_app", &serde_json::json!({"app": "Calculator"})),
            PolicyDecision::Allow
        );
        assert!(matches!(
            policy.evaluate("launch_app", &serde_json::json!({"app": "Terminal"})),
            PolicyDecision::Deny(_)
        ));
    }

    // 【補足】同じツールが allow と deny の両方にあれば deny が優先されること。
    #[cfg(feature = "yaml")]
    #[test]
    fn explicit_deny_overrides_allow() {
        let policy = yaml_policy("allow:\n  tools: [screenshot]\ndeny:\n  tools: [screenshot]\n");
        assert!(matches!(
            policy.evaluate("screenshot", &serde_json::json!({})),
            PolicyDecision::Deny(_)
        ));
    }

    // 【補足】空のツール名は評価時ではなく読み込み時にエラーになること。
    #[cfg(feature = "yaml")]
    #[test]
    fn empty_tool_names_fail_at_load_time() {
        let error = YamlPolicy::from_str("allow:\n  tools: ['']\n").unwrap_err();
        assert!(error.to_string().contains("empty tool name"));
    }

    // 【補足】不正な正規表現（"["）は読み込み時に "invalid constraint" エラーになること。
    #[cfg(feature = "yaml")]
    #[test]
    fn invalid_patterns_fail_at_load_time() {
        let error = YamlPolicy::from_str(
            "allow:\n  rules:\n    - tool: type\n      constraints:\n        text: { pattern: '[' }\n",
        )
        .unwrap_err();
        assert!(error.to_string().contains("invalid constraint"));
    }

    // 【補足】Rego ポリシーで、無条件許可・引数条件付き許可・既定拒否が正しく判定されること。
    #[cfg(feature = "rego")]
    #[test]
    fn rego_evaluates_allow_and_constraints() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("policy.rego");
        fs::write(
            &path,
            r#"
package cua.policy

default allow = false

allow if {
    input.server == "cua-driver"
    input.tool == "screenshot"
}

allow if {
    input.tool == "click"
    input.arguments.x >= 0
    input.arguments.x <= 1920
    input.arguments.y >= 0
    input.arguments.y <= 1080
}
"#,
        )
        .unwrap();
        let policy = PolicyEngine::load(&path).unwrap().unwrap();
        assert_eq!(
            policy.evaluate("screenshot", &serde_json::json!({})),
            PolicyDecision::Allow
        );
        assert_eq!(
            policy.evaluate("click", &serde_json::json!({"x": 20, "y": 30})),
            PolicyDecision::Allow
        );
        assert!(matches!(
            policy.evaluate("click", &serde_json::json!({"x": 2000, "y": 30})),
            PolicyDecision::Deny(_)
        ));
        assert!(matches!(
            policy.evaluate("shell_execute", &serde_json::json!({})),
            PolicyDecision::Deny(_)
        ));
    }

    // 【補足】ディレクトリ指定時は中の .rego ファイルがすべて読まれ、
    // 複数ファイルに分けたルールが 1 つのポリシーとして合成されること。
    #[cfg(feature = "rego")]
    #[test]
    fn rego_directory_loads_all_policy_files() {
        let dir = tempdir().unwrap();
        fs::write(
            dir.path().join("base.rego"),
            "package cua.policy\ndefault allow = false\n",
        )
        .unwrap();
        fs::write(
            dir.path().join("screenshot.rego"),
            "package cua.policy\nallow if input.tool == \"screenshot\"\n",
        )
        .unwrap();
        let policy = PolicyEngine::load(dir.path()).unwrap().unwrap();
        assert_eq!(
            policy.evaluate("screenshot", &serde_json::json!({})),
            PolicyDecision::Allow
        );
    }

    // 【補足】別名 type_text_chars が正規名 type_text の許可で判定されること。
    #[cfg(feature = "yaml")]
    #[test]
    fn policy_uses_canonical_tool_names() {
        let policy = yaml_policy("allow:\n  tools: [type_text]\n");
        assert_eq!(
            policy.evaluate("type_text_chars", &serde_json::json!({"text": "hello"})),
            PolicyDecision::Allow
        );
    }

    // 【補足】`_session_id` などの内部予約引数がポリシーへ渡らないこと。
    // Rego 側で「引数のキーが x だけ」を要求しても許可されることで確認している。
    #[cfg(feature = "rego")]
    #[test]
    fn rego_does_not_receive_internal_transport_arguments() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("policy.rego");
        fs::write(
            &path,
            r#"
package cua.policy

default allow = false

allow if {
    input.tool == "click"
    object.keys(input.arguments) == {"x"}
}
"#,
        )
        .unwrap();
        let policy = PolicyEngine::load(&path).unwrap().unwrap();
        assert_eq!(
            policy.evaluate(
                "click",
                &serde_json::json!({
                    "x": 10,
                    "_session_id": "public-session",
                    "_transport_session_id": "transport-session",
                    "_cua_browser_prepare_mcp_host_approved": true,
                })
            ),
            PolicyDecision::Allow
        );
    }

    // 【補足】指定されたポリシーのパスが存在しない場合、無効化ではなくエラーになること（fail-closed）。
    #[test]
    fn explicitly_configured_missing_policy_fails_closed() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("missing.yaml");
        let error = PolicyEngine::load(&missing).unwrap_err();
        assert!(error
            .to_string()
            .contains("configured permission policy path does not exist"));
    }
}
