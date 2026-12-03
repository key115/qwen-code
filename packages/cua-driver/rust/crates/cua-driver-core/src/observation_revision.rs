use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::hash::Hash;
use std::sync::{Mutex, OnceLock};

use serde::Deserialize;
use serde_json::Value;

// 【補足】このファイルの役割:
// - アクセシビリティツリー（画面上の UI 要素の木構造。macOS の AX、Linux の AT-SPI など）を
//   エージェント（LLM）へ返すとき、毎回全体を送らずに「前回からの差分」だけを送る仕組み。
//   ツリー全体は数千行になりうるので、差分化でコンテキストウィンドウ（トークン）を節約する。
// - 用語:
//   - lineage（系列）: 同じウィンドウ/アプリを観測し続けた一連の履歴。ID は "l_..." など。
//   - revision（リビジョン）: 1 回の観測結果。ID は "<lineage_id>:r<番号>"。
//   - element_id: 系列内で同じ UI 要素に振り続ける安定した番号（OS ネイティブの識別子 I で同一性を判定）。
//   - element_token: "rv1:<lineage_id>:<element_id の16進>" 形式の、操作対象を指す文字列。
// - 応答モードは 3 つ: Full（全体）/ Diff（追加・変更・削除だけ）/ NoChange（変化なし）。
//   差分を作れない・差分の方が長い・検証に失敗した等の場合は、理由（FullResyncReason）付きで Full に戻す。
// - 主な利用元: platform-macos/src/ax/revision.rs、platform-linux/src/atspi/revision.rs
//   （ObservationLineage を保持して observe* を呼ぶ）、element_token.rs / computer_use.rs
//   （element_token を実際の要素へ解決する）。

// 【補足】プロトコルの版を表す定数群。クライアント（エージェント側）は要求にこれらの版を
// 入れて送り、サーバー側と一致しなければ差分ではなく全体の再送（Full）になる。
// - REVISION_TOKEN_PREFIX: element_token の先頭に付ける識別子（形式の版も兼ねる）。
// - SERIALIZER_VERSION: 各ノードを 1 行の文字列にする書式の版。
// - PROJECTION_VERSION: ツリーのどの部分を取り出すか（全体ツリー / アプリ単位のツリー）の版。
const REVISION_TOKEN_PREFIX: &str = "rv1:";
pub const OBSERVATION_REVISION_VERSION: u32 = 1;
pub const ACCESSIBILITY_SERIALIZER_VERSION: &str = "accessibility-render-v1";
pub const ACCESSIBILITY_PROJECTION_VERSION: &str = "full-tree-v1";
pub const APP_ACCESSIBILITY_PROJECTION_VERSION: &str = "app-tree-v1";

// 【補足】ツール引数 `observation_revision` の中身。
// - base_revision_id: 「この版からの差分が欲しい」という基点。無ければ Full。
// - force_full: true なら差分を作らず必ず Full を返す。
// deny_unknown_fields により未知のキーはエラー（綴り間違いを黙って無視しない）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ObservationRevisionRequest {
    pub version: u32,
    pub serializer_version: String,
    pub projection_version: String,
    #[serde(default)]
    pub base_revision_id: Option<String>,
    #[serde(default)]
    pub force_full: bool,
}

// 【補足】ツール引数の JSON を検証付きで ObservationRevisionRequest に変換する。
// 引数が無ければ Ok(None)（差分機能を使わない従来の呼び出し）。
// 検証内容: 版が 1 であること、base_revision_id は 1〜256 バイト、
// serializer_version / projection_version は 1〜128 バイト（巨大な入力を弾く）。
pub fn parse_observation_revision_request(
    value: Option<&Value>,
) -> Result<Option<ObservationRevisionRequest>, String> {
    let Some(value) = value else {
        return Ok(None);
    };
    let request: ObservationRevisionRequest = serde_json::from_value(value.clone())
        .map_err(|error| format!("invalid observation_revision request: {error}"))?;
    if request.version != OBSERVATION_REVISION_VERSION {
        return Err(format!(
            "unsupported observation_revision version {}; expected {}",
            request.version, OBSERVATION_REVISION_VERSION
        ));
    }
    if request
        .base_revision_id
        .as_deref()
        .is_some_and(|revision| revision.is_empty() || revision.len() > 256)
    {
        return Err("observation_revision.base_revision_id must contain 1-256 bytes".to_owned());
    }
    for (field, value) in [
        ("serializer_version", request.serializer_version.as_str()),
        ("projection_version", request.projection_version.as_str()),
    ] {
        if value.is_empty() || value.len() > 128 {
            return Err(format!(
                "observation_revision.{field} must contain 1-128 bytes"
            ));
        }
    }
    Ok(Some(request))
}

// 【補足】要求された書式の版がサーバーと合わない場合、Full に戻す理由を返す。
// シリアライザーの版違い → SerializerChanged、射影の版が既知の 2 種のどちらでもない → ProjectionChanged。
// 一致していれば None（差分を作ってよい）。
pub fn requested_format_resync_reason(
    request: &ObservationRevisionRequest,
) -> Option<FullResyncReason> {
    if request.serializer_version != ACCESSIBILITY_SERIALIZER_VERSION {
        Some(FullResyncReason::SerializerChanged)
    } else if request.projection_version != ACCESSIBILITY_PROJECTION_VERSION
        && request.projection_version != APP_ACCESSIBILITY_PROJECTION_VERSION
    {
        Some(FullResyncReason::ProjectionChanged)
    } else {
        None
    }
}

/// Fresh lineage/revision identifier pair for a non-retained full response.
///
/// Backends without an approved stable native identity (the explicit
/// full-only platforms) answer every versioned observation request with a
/// transient full snapshot; nothing is retained, so each response gets a
/// fresh lineage that can never be named as a future base.
///
/// 保持しない完全応答用に新しく発行する、履歴系列とリビジョンの識別子の組。
///
/// 安定したネイティブ識別子を採用できていないバックエンド（完全
/// 応答のみを明示する OS）は、バージョン付き観測要求のたびに
/// 一時的な完全スナップショットを返す。状態を保持しないため、応答ごと
/// に新たな履歴系列を割り当て、今後の差分の基点には指定できない。
pub fn unretained_full_ids() -> (String, String) {
    let lineage_id = format!("l_{}", uuid::Uuid::new_v4().simple());
    let revision_id = format!("{lineage_id}:r0");
    (lineage_id, revision_id)
}

// 【補足】観測を行ったセッションの身元。element_token を「発行したセッション以外では使えない」
// ようにするための照合キーになる。runtime_scope はデーモンのランタイム世代、
// session_id は公開セッション名、transport_session_id は MCP 接続ごとの内部 ID。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ObservationSessionIdentity {
    pub runtime_scope: String,
    pub session_id: String,
    pub transport_session_id: String,
}

// 【補足】現在ディスパッチ中のツール呼び出しのセッション身元を取得する（tool.rs が
// 呼び出しごとに設定している値）。信頼できるセッションに紐付いていなければ None。
#[doc(hidden)]
pub fn current_observation_session_identity() -> Option<ObservationSessionIdentity> {
    let identity = crate::tool::current_dispatch_session_identity()?;
    Some(ObservationSessionIdentity {
        runtime_scope: identity.runtime_scope,
        session_id: identity.session_id,
        transport_session_id: identity.transport_session_id,
    })
}

// 【補足】応答の種類。as_str() は構造化結果に載せる文字列表現。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObservationMode {
    Full,
    Diff,
    NoChange,
}

impl ObservationMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Diff => "diff",
            Self::NoChange => "no_change",
        }
    }
}

// 【補足】差分ではなく全体（Full）を返した理由。エージェントや計測が原因を把握するために返す。
// 例: Requested=force_full 指定、MissingBase=基点の指定なし、BaseEvicted=基点が保持上限で
// 破棄済み、CaptureIncomplete=取得が途中で打ち切られた、ValidationFailed=差分を再適用しても
// 現在の状態に一致しなかった、DiffNotSmaller=差分の方が全体より長かった、など。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FullResyncReason {
    Requested,
    MissingBase,
    BaseEvicted,
    TargetChanged,
    RuntimeChanged,
    SerializerChanged,
    ProjectionChanged,
    CaptureIncomplete,
    IdentityUnavailable,
    ProviderInvalidated,
    UnsupportedBackend,
    ValidationFailed,
    DiffNotSmaller,
}

impl FullResyncReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Requested => "requested",
            Self::MissingBase => "missing_base",
            Self::BaseEvicted => "base_evicted",
            Self::TargetChanged => "target_changed",
            Self::RuntimeChanged => "runtime_changed",
            Self::SerializerChanged => "serializer_changed",
            Self::ProjectionChanged => "projection_changed",
            Self::CaptureIncomplete => "capture_incomplete",
            Self::IdentityUnavailable => "identity_unavailable",
            Self::ProviderInvalidated => "provider_invalidated",
            Self::UnsupportedBackend => "unsupported_backend",
            Self::ValidationFailed => "validation_failed",
            Self::DiffNotSmaller => "diff_not_smaller",
        }
    }
}

// 【補足】OS 側（プラットフォーム層）が取得した 1 ノード分の入力。
// - identity: OS ネイティブの同一性キー（型 I はジェネリクス。macOS なら AXIdentity など）。
// - depth: ツリー上の深さ（ノードは深さ優先の順で並んでいる前提）。
// - body: 表示用に整形済みの 1 行テキスト（役割・名前・値など）。
// - actionable_index: 操作可能な要素なら、その時点のスナップショット内での要素番号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedNode<I> {
    pub identity: I,
    pub depth: usize,
    pub body: String,
    pub actionable_index: Option<usize>,
}

// 【補足】リビジョン内で確定した 1 ノード。element_id（系列内で安定な番号）、
// order（並び順）、parent_id（深さから算出した親の element_id）などを持つ。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevisionNode {
    pub element_id: u64,
    pub order: usize,
    pub depth: usize,
    pub parent_id: Option<u64>,
    pub body: String,
    pub actionable_index: Option<usize>,
}

// 【補足】observe* の戻り値。text はエージェントへ返す本文（Full / Diff / NoChange のいずれか）、
// full_text は常に全体を描画したもの（Diff を Full に差し替える際などに使う）。
// serializer_duration_us / cache_estimate_bytes は性能計測用（処理時間と保持メモリの概算）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservationRevisionResult {
    pub lineage_id: String,
    pub revision_id: String,
    pub base_revision_id: Option<String>,
    pub mode: ObservationMode,
    pub full_resync_reason: Option<FullResyncReason>,
    pub stable_element_ids: bool,
    pub text: String,
    pub full_text: String,
    pub nodes: Vec<RevisionNode>,
    pub serializer_duration_us: u64,
    pub cache_estimate_bytes: usize,
}

impl ObservationRevisionResult {
    // 【補足】全体表示を、操作可能な要素ごとに呼び出し元が作ったトークン（token_for(index)）を
    // 付けて描画し直す。例: " [3] button OK element_token=..."（深さ 1 につき空白 2 つで字下げ）。
    // 保持しない（unretained）Full 応答でも、その場限りのトークンで操作できるようにするため。
    pub fn render_full_with_action_tokens(
        &self,
        mut token_for: impl FnMut(usize) -> String,
    ) -> String {
        if self.nodes.is_empty() {
            return "Full accessibility state: no elements.".to_owned();
        }
        let lines = self
            .nodes
            .iter()
            .map(|node| {
                let mut rendered = format!(
                    " {}[{}] {}",
                    "  ".repeat(node.depth),
                    node.element_id,
                    node.body
                );
                if let Some(index) = node.actionable_index {
                    rendered.push_str(" element_token=");
                    rendered.push_str(&token_for(index));
                }
                rendered
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!("Full accessibility state:\n{lines}")
    }
}

// 【補足】ObservationLineage の生成・観測時のエラー（系列 ID が空、保持数 0、
// 1 回の観測内で同じネイティブ識別子が重複）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ObservationRevisionError {
    EmptyLineageId,
    InvalidRetention,
    DuplicateIdentity,
}

impl fmt::Display for ObservationRevisionError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::EmptyLineageId => "observation lineage id must not be empty",
            Self::InvalidRetention => "observation revision retention must be at least one",
            Self::DuplicateIdentity => {
                "one native identity appeared more than once in an observation"
            }
        };
        formatter.write_str(message)
    }
}

impl std::error::Error for ObservationRevisionError {}

// 【補足】element_token を解決できなかった理由。code() は MCP の結果に載せる機械可読なコード。
// 古い系列・既に存在しない要素はどちらも stale_element_token（再観測を促す）にまとめる。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevisionTokenError {
    InvalidFormat,
    SessionUnavailable,
    SessionMismatch,
    RuntimeMismatch,
    TargetMismatch,
    StaleLineage,
    StaleElement,
}

impl RevisionTokenError {
    pub fn code(self) -> &'static str {
        match self {
            Self::InvalidFormat => "invalid_element_token",
            Self::SessionUnavailable => "session_unavailable",
            Self::SessionMismatch => "session_mismatch",
            Self::RuntimeMismatch => "generation_mismatch",
            Self::TargetMismatch => "conflicting_element_target",
            Self::StaleLineage | Self::StaleElement => "stale_element_token",
        }
    }
}

impl fmt::Display for RevisionTokenError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidFormat => "revision element_token has invalid format",
            Self::SessionUnavailable => {
                "revision element_token requires a bound trusted driver session"
            }
            Self::SessionMismatch => "revision element_token belongs to another driver session",
            Self::RuntimeMismatch => "revision element_token belongs to another runtime generation",
            Self::TargetMismatch => "revision element_token belongs to another target",
            Self::StaleLineage => "revision element_token lineage is stale",
            Self::StaleElement => "revision element_token no longer names a current element",
        })
    }
}

impl std::error::Error for RevisionTokenError {}

// 【補足】系列ごとに登録される「最新の観測」の情報。どのセッションが、どのプロセス/ウィンドウを、
// どのスナップショット番号で観測し、element_id → 操作用の要素番号 がどう対応するか。
struct RevisionTokenEntry {
    session: ObservationSessionIdentity,
    pid: i32,
    window_id: u32,
    snapshot_id: u32,
    actionable_indices: HashMap<u64, usize>,
}

// 【補足】element_token を実際の操作対象（ウィンドウ ID・要素番号・スナップショット番号）へ
// 解決するための、プロセス全体で共有される登録簿。キーは lineage_id。
// Mutex で保護しているので、複数の MCP 接続から同時に使われても安全。
pub struct RevisionTokenRegistry {
    entries: Mutex<HashMap<String, RevisionTokenEntry>>,
}

impl RevisionTokenRegistry {
    fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    // 【補足】現在のセッションで観測した結果を登録する（同じ系列の古い登録は上書き）。
    // 観測ツール（macOS の get_window_state 等）が観測直後に呼ぶ。
    pub fn register_current(
        &self,
        lineage_id: &str,
        pid: i32,
        window_id: u32,
        snapshot_id: u32,
        nodes: &[RevisionNode],
    ) -> Result<(), RevisionTokenError> {
        let session =
            current_observation_session_identity().ok_or(RevisionTokenError::SessionUnavailable)?;
        let actionable_indices = nodes
            .iter()
            .filter_map(|node| node.actionable_index.map(|index| (node.element_id, index)))
            .collect();
        self.register_for_session(
            session,
            lineage_id,
            pid,
            window_id,
            snapshot_id,
            actionable_indices,
        )
    }

    // 【補足】操作ツールが受け取った element_token を、現在のセッションで解決する。
    // 戻り値は (window_id, 要素番号, snapshot_id)。
    pub fn resolve_current(
        &self,
        pid: i32,
        token: &str,
    ) -> Result<(u32, usize, u32), RevisionTokenError> {
        let session =
            current_observation_session_identity().ok_or(RevisionTokenError::SessionUnavailable)?;
        self.resolve_for_session(&session, pid, token)
    }

    // 【補足】セッション終了・ランタイム終了・系列破棄のときに登録を消す。
    // macOS の platform-macos/src/tools/mod.rs のセッション/ランタイム終了処理から呼ばれる。
    pub fn clear_session(&self, session_id: &str) {
        self.entries
            .lock()
            .unwrap()
            .retain(|_, entry| entry.session.session_id != session_id);
    }

    pub fn clear_runtime(&self, runtime_scope: &str) {
        self.entries
            .lock()
            .unwrap()
            .retain(|_, entry| entry.session.runtime_scope != runtime_scope);
    }

    pub fn clear_lineage(&self, lineage_id: &str) {
        self.entries.lock().unwrap().remove(lineage_id);
    }

    // 【補足】既に同じ系列が登録されている場合は、ランタイム・セッション・対象（pid/window）が
    // 一致するときだけ上書きを許す。別セッションが他人の系列 ID を乗っ取るのを防ぐため。
    fn register_for_session(
        &self,
        session: ObservationSessionIdentity,
        lineage_id: &str,
        pid: i32,
        window_id: u32,
        snapshot_id: u32,
        actionable_indices: HashMap<u64, usize>,
    ) -> Result<(), RevisionTokenError> {
        if lineage_id.trim().is_empty() {
            return Err(RevisionTokenError::InvalidFormat);
        }
        let mut entries = self.entries.lock().unwrap();
        if let Some(existing) = entries.get(lineage_id) {
            if existing.session.runtime_scope != session.runtime_scope {
                return Err(RevisionTokenError::RuntimeMismatch);
            }
            if existing.session.session_id != session.session_id
                || existing.session.transport_session_id != session.transport_session_id
            {
                return Err(RevisionTokenError::SessionMismatch);
            }
            if existing.pid != pid || existing.window_id != window_id {
                return Err(RevisionTokenError::TargetMismatch);
            }
        }
        entries.insert(
            lineage_id.to_owned(),
            RevisionTokenEntry {
                session,
                pid,
                window_id,
                snapshot_id,
                actionable_indices,
            },
        );
        Ok(())
    }

    // 【補足】解決の手順:
    // 1. トークンを lineage_id と element_id に分解（形式不正なら InvalidFormat）。
    // 2. 系列が未登録なら StaleLineage（古い/破棄済み）。
    // 3. ランタイム・セッション・pid が発行時と一致するか確認（不一致は別エラー）。
    // 4. 最新観測にその要素が操作可能な要素として存在しなければ StaleElement。
    fn resolve_for_session(
        &self,
        session: &ObservationSessionIdentity,
        pid: i32,
        token: &str,
    ) -> Result<(u32, usize, u32), RevisionTokenError> {
        let (lineage_id, element_id) = parse_revision_token(token)?;
        let entries = self.entries.lock().unwrap();
        let entry = entries
            .get(lineage_id)
            .ok_or(RevisionTokenError::StaleLineage)?;
        if entry.session.runtime_scope != session.runtime_scope {
            return Err(RevisionTokenError::RuntimeMismatch);
        }
        if entry.session.session_id != session.session_id
            || entry.session.transport_session_id != session.transport_session_id
        {
            return Err(RevisionTokenError::SessionMismatch);
        }
        if entry.pid != pid {
            return Err(RevisionTokenError::TargetMismatch);
        }
        let element_index = entry
            .actionable_indices
            .get(&element_id)
            .copied()
            .ok_or(RevisionTokenError::StaleElement)?;
        Ok((entry.window_id, element_index, entry.snapshot_id))
    }
}

// 【補足】プロセス全体で 1 つの登録簿を返す（OnceLock による遅延初期化のシングルトン）。
pub fn revision_tokens() -> &'static RevisionTokenRegistry {
    static REGISTRY: OnceLock<RevisionTokenRegistry> = OnceLock::new();
    REGISTRY.get_or_init(RevisionTokenRegistry::new)
}

// 【補足】トークン文字列を作る。例: lineage "l_ab", element_id 26 → "rv1:l_ab:1a"。
// is_revision_token は「このトークン形式か」を接頭辞で判定する（他形式のトークンとの振り分け用）。
pub fn revision_token_for(lineage_id: &str, element_id: u64) -> String {
    format!("{REVISION_TOKEN_PREFIX}{lineage_id}:{element_id:x}")
}

pub fn is_revision_token(token: &str) -> bool {
    token.starts_with(REVISION_TOKEN_PREFIX)
}

// 【補足】トークンを分解する。lineage_id に ':' が含まれても壊れないよう、
// 最後の ':' で分割（rsplit_once）して末尾だけを 16 進の element_id として読む。
fn parse_revision_token(token: &str) -> Result<(&str, u64), RevisionTokenError> {
    let rest = token
        .strip_prefix(REVISION_TOKEN_PREFIX)
        .ok_or(RevisionTokenError::InvalidFormat)?;
    let (lineage_id, element_id) = rest
        .rsplit_once(':')
        .ok_or(RevisionTokenError::InvalidFormat)?;
    if lineage_id.is_empty() || element_id.is_empty() {
        return Err(RevisionTokenError::InvalidFormat);
    }
    let element_id =
        u64::from_str_radix(element_id, 16).map_err(|_| RevisionTokenError::InvalidFormat)?;
    Ok((lineage_id, element_id))
}

// 【補足】保持用のノード（ネイティブ識別子 + 確定済みノード）と、保持用のリビジョン。
#[derive(Clone)]
struct StoredNode<I> {
    identity: I,
    rendered: RevisionNode,
}

#[derive(Clone)]
struct StoredRevision<I> {
    revision_id: String,
    nodes: Vec<StoredNode<I>>,
}

// 【補足】1 つの系列の状態。直近 max_revisions 個のリビジョンを VecDeque（両端キュー）に保持し、
// 古いものから捨てる。next_element_id は新しく現れた要素に振る次の番号。
// app_rendering=true（for_app()）のアプリ単位表示では、本文に element_token を出さず短い ID だけを
// 出す（トークンは別経路で管理される）。
// `impl<I> ... where I: Clone + Eq + Hash` は「I が複製・等価比較・ハッシュ可能な型であること」
// を要求するジェネリクス境界（Java の `<I extends ...>` に相当）。
pub struct ObservationLineage<I> {
    lineage_id: String,
    max_revisions: usize,
    next_revision_id: u64,
    next_element_id: u64,
    revisions: VecDeque<StoredRevision<I>>,
    app_rendering: bool,
}

impl<I> ObservationLineage<I>
where
    I: Clone + Eq + Hash,
{
    pub fn new(
        lineage_id: impl Into<String>,
        max_revisions: usize,
    ) -> Result<Self, ObservationRevisionError> {
        let lineage_id = lineage_id.into();
        if lineage_id.trim().is_empty() {
            return Err(ObservationRevisionError::EmptyLineageId);
        }
        if max_revisions == 0 {
            return Err(ObservationRevisionError::InvalidRetention);
        }
        Ok(Self {
            lineage_id,
            max_revisions,
            next_revision_id: 1,
            next_element_id: 0,
            revisions: VecDeque::new(),
            app_rendering: false,
        })
    }

    pub fn for_app(mut self) -> Self {
        self.app_rendering = true;
        self
    }

    // 【補足】observe 系の公開メソッドはどれも observe_inner の薄いラッパー。
    // - observe: 通常の観測（force_full=true なら理由 Requested で Full）。
    // - observe_with_reason: プラットフォーム側が決めた理由で Full を強制できる版。
    // - observe_bounded: 取得件数に上限がある観測（下記の英語コメント参照）。
    // - observe_unretained_full: 安定 ID を持てない場合の、保持しない一時的な Full。
    pub fn observe(
        &mut self,
        captured: Vec<CapturedNode<I>>,
        base_revision_id: Option<&str>,
        force_full: bool,
    ) -> Result<ObservationRevisionResult, ObservationRevisionError> {
        self.observe_inner(
            captured,
            base_revision_id,
            force_full.then_some(FullResyncReason::Requested),
            true,
            true,
        )
    }

    pub fn observe_with_reason(
        &mut self,
        captured: Vec<CapturedNode<I>>,
        base_revision_id: Option<&str>,
        force_full_reason: Option<FullResyncReason>,
    ) -> Result<ObservationRevisionResult, ObservationRevisionError> {
        self.observe_inner(captured, base_revision_id, force_full_reason, true, true)
    }

    /// A budget omission cannot prove deletion. Only identical bounded captures
    /// may omit their full state; changed captures replace the captured view.
    ///
    /// 取得量の上限による省略では、削除を立証できない。上限を適用した取得結果が同一の場合に
    /// 限り、完全な状態を省略できる。結果が変わった場合は、取得した範囲のビューを置き換える。
    pub fn observe_bounded(
        &mut self,
        captured: Vec<CapturedNode<I>>,
        base_revision_id: Option<&str>,
        force_full_reason: Option<FullResyncReason>,
    ) -> Result<ObservationRevisionResult, ObservationRevisionError> {
        // 【補足】上限で打ち切られた取得では「無くなったノード」が本当に消えたのか、上限で
        // 取れなかっただけなのか区別できない。そこで Diff になった場合は Full に差し替える
        // （NoChange は内容が完全に同一なのでそのまま返してよい）。
        let mut result = self.observe_with_reason(captured, base_revision_id, force_full_reason)?;
        if result.mode == ObservationMode::Diff {
            result.mode = ObservationMode::Full;
            result.base_revision_id = None;
            result.full_resync_reason = Some(FullResyncReason::CaptureIncomplete);
            result.text.clone_from(&result.full_text);
        }
        Ok(result)
    }

    pub fn observe_unretained_full(
        &mut self,
        captured: Vec<CapturedNode<I>>,
        reason: FullResyncReason,
    ) -> Result<ObservationRevisionResult, ObservationRevisionError> {
        self.observe_inner(captured, None, Some(reason), false, false)
    }

    // 【補足】観測処理の本体。流れ:
    // 1. ネイティブ識別子の重複を検査（同一性が曖昧だと ID が壊れるため）。
    // 2. 最新リビジョンの「識別子 → element_id」表を使い、同じ要素には同じ ID、新顔には新しい ID を振る。
    //    同時に depth_stack（各深さの直近ノード ID のスタック）から親 ID を求める。
    // 3. 新しいリビジョン ID を採番し、全体表示（full_text）を作る。
    // 4. 基点（base_revision_id）を保持中のリビジョンから探す。
    // 5. Full 強制・基点なし/破棄済みなら Full。そうでなければ ChangeSet で差分を計算し、
    //    - 変化なし → NoChange（ただし文言の方が長ければ Full）
    //    - 差分を基点に再適用して現在と一致しなければ Full（ValidationFailed）
    //    - 差分の方が長ければ Full（DiffNotSmaller）、それ以外は Diff。
    // 6. retain=true なら今回のリビジョンを保持し、上限を超えた古いものを捨てる。
    // 7. 計測値（処理時間・保持メモリ概算）を添えて結果を返す。
    fn observe_inner(
        &mut self,
        captured: Vec<CapturedNode<I>>,
        base_revision_id: Option<&str>,
        force_full_reason: Option<FullResyncReason>,
        stable_element_ids: bool,
        retain: bool,
    ) -> Result<ObservationRevisionResult, ObservationRevisionError> {
        let serializer_started = std::time::Instant::now();
        if stable_element_ids || retain {
            ensure_unique_identities(&captured)?;
        }

        let latest = self.revisions.back();
        let previous_ids = latest
            .map(|revision| {
                revision
                    .nodes
                    .iter()
                    .map(|node| (&node.identity, node.rendered.element_id))
                    .collect::<HashMap<_, _>>()
            })
            .unwrap_or_default();

        let mut depth_stack: Vec<Option<u64>> = Vec::new();
        let mut stored_nodes = Vec::with_capacity(captured.len());
        for (order, node) in captured.into_iter().enumerate() {
            let element_id = previous_ids
                .get(&node.identity)
                .copied()
                .unwrap_or_else(|| {
                    let id = self.next_element_id;
                    self.next_element_id += 1;
                    id
                });
            // 【補足】自分より浅い深さのうち最も深い位置にあるノードが親。例えば depth=2 なら
            // depth_stack[1]（無ければ [0]）が親になる。その後スタックを自分の深さまで伸縮する。
            let parent_id = depth_stack.iter().take(node.depth).rev().find_map(|id| *id);
            if depth_stack.len() <= node.depth {
                depth_stack.resize(node.depth + 1, None);
            } else {
                depth_stack.truncate(node.depth + 1);
            }
            depth_stack[node.depth] = Some(element_id);
            stored_nodes.push(StoredNode {
                identity: node.identity,
                rendered: RevisionNode {
                    element_id,
                    order,
                    depth: node.depth,
                    parent_id,
                    body: node.body,
                    actionable_index: node.actionable_index,
                },
            });
        }

        let revision_id = format!("{}:r{}", self.lineage_id, self.next_revision_id);
        self.next_revision_id += 1;
        let current = StoredRevision {
            revision_id: revision_id.clone(),
            nodes: stored_nodes,
        };
        let render_tokens = stable_element_ids && !self.app_rendering;
        let full_text = render_full(&current.nodes, &self.lineage_id, render_tokens);

        let requested_base = base_revision_id.and_then(|id| {
            self.revisions
                .iter()
                .find(|revision| revision.revision_id == id)
        });
        let missing_reason = if base_revision_id.is_none() {
            Some(FullResyncReason::MissingBase)
        } else if requested_base.is_none() {
            Some(FullResyncReason::BaseEvicted)
        } else {
            None
        };

        let (mode, actual_base, full_resync_reason, text) = if let Some(reason) = force_full_reason
        {
            (ObservationMode::Full, None, Some(reason), full_text.clone())
        } else if let Some(reason) = missing_reason {
            (ObservationMode::Full, None, Some(reason), full_text.clone())
        } else {
            let base = requested_base.expect("checked above");
            let changes = ChangeSet::between(base, &current);
            if changes.is_empty() {
                let candidate = if self.app_rendering {
                    "No accessibility changes.".to_owned()
                } else {
                    render_no_change(&base.revision_id)
                };
                if candidate.len() >= full_text.len() {
                    (
                        ObservationMode::Full,
                        None,
                        Some(FullResyncReason::DiffNotSmaller),
                        full_text.clone(),
                    )
                } else {
                    (
                        ObservationMode::NoChange,
                        Some(base.revision_id.clone()),
                        None,
                        candidate,
                    )
                }
            } else {
                let candidate = changes.render(base, &current, &self.lineage_id, render_tokens);
                if !changes.replays_to(base, &current) {
                    (
                        ObservationMode::Full,
                        None,
                        Some(FullResyncReason::ValidationFailed),
                        full_text.clone(),
                    )
                } else if candidate.len() >= full_text.len() {
                    (
                        ObservationMode::Full,
                        None,
                        Some(FullResyncReason::DiffNotSmaller),
                        full_text.clone(),
                    )
                } else {
                    (
                        ObservationMode::Diff,
                        Some(base.revision_id.clone()),
                        None,
                        candidate,
                    )
                }
            }
        };

        let nodes = current
            .nodes
            .iter()
            .map(|node| node.rendered.clone())
            .collect();
        if retain {
            self.revisions.push_back(current);
            while self.revisions.len() > self.max_revisions {
                self.revisions.pop_front();
            }
        }

        let cache_estimate_bytes = if retain {
            self.retained_cache_estimate_bytes()
        } else {
            0
        };
        let serializer_duration_us =
            u64::try_from(serializer_started.elapsed().as_micros()).unwrap_or(u64::MAX);

        Ok(ObservationRevisionResult {
            lineage_id: self.lineage_id.clone(),
            revision_id,
            base_revision_id: actual_base,
            mode,
            full_resync_reason,
            stable_element_ids,
            text,
            full_text,
            nodes,
            serializer_duration_us,
            cache_estimate_bytes,
        })
    }

    // 【補足】保持しているリビジョン群が使うメモリの概算（構造体サイズ + 文字列の確保容量）。
    // 正確な値ではなく、計測・上限管理の目安。
    fn retained_cache_estimate_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self.lineage_id.capacity()
            + self
                .revisions
                .iter()
                .map(|revision| {
                    std::mem::size_of::<StoredRevision<I>>()
                        + revision.revision_id.capacity()
                        + revision.nodes.capacity() * std::mem::size_of::<StoredNode<I>>()
                        + revision
                            .nodes
                            .iter()
                            .map(|node| node.rendered.body.capacity())
                            .sum::<usize>()
                })
                .sum::<usize>()
    }

    pub fn retained_revision_count(&self) -> usize {
        self.revisions.len()
    }

    pub fn lineage_id(&self) -> &str {
        &self.lineage_id
    }

    // 【補足】最新リビジョンから element_id の要素を探し、ネイティブ識別子とノードを返す。
    // 最新の観測に存在しない（削除された）要素は None。
    pub fn resolve_current(&self, element_id: u64) -> Option<(&I, &RevisionNode)> {
        self.revisions
            .back()?
            .nodes
            .iter()
            .find(|node| node.rendered.element_id == element_id)
            .map(|node| (&node.identity, &node.rendered))
    }
}

// 【補足】1 回の取得内で同じネイティブ識別子が 2 度現れたらエラー。HashSet::insert は
// 既に存在すると false を返すので、それを重複の検出に使っている。
fn ensure_unique_identities<I>(captured: &[CapturedNode<I>]) -> Result<(), ObservationRevisionError>
where
    I: Eq + Hash,
{
    let mut seen = HashSet::with_capacity(captured.len());
    if captured.iter().any(|node| !seen.insert(&node.identity)) {
        return Err(ObservationRevisionError::DuplicateIdentity);
    }
    Ok(())
}

// 【補足】基点リビジョンと現在リビジョンの差分。
// - added / removed / updated: 追加・削除・変更された element_id。
// - context: 変更箇所の位置を示すために一緒に表示する、変更されていない祖先ノード。
// - affected_at: 現在の並び順（order）→ 追加/変更されたノードの ID（再適用の検証に使う）。
#[derive(Default)]
struct ChangeSet {
    added: HashSet<u64>,
    removed: HashSet<u64>,
    updated: HashSet<u64>,
    context: HashSet<u64>,
    affected_at: HashMap<usize, u64>,
}

impl ChangeSet {
    // 【補足】差分の計算:
    // 1. ID 集合の差で added / removed を求める。
    // 2. 両方にある ID のうち、本文・深さ・親・操作可能かどうかが変わったものを updated とする
    //    （操作用の要素番号そのものの変化は、モデルに見える変化ではないので含めない）。
    // 3. 兄弟間の並び順が変わったノードも updated に加える（reordered_ids）。
    // 4. 追加/変更ノードの祖先、および削除ノードの（現在も残る）祖先を context に入れる。
    fn between<I>(base: &StoredRevision<I>, current: &StoredRevision<I>) -> Self {
        let before = node_map(&base.nodes);
        let after = node_map(&current.nodes);
        let before_ids = before.keys().copied().collect::<HashSet<_>>();
        let after_ids = after.keys().copied().collect::<HashSet<_>>();
        let added: HashSet<u64> = after_ids.difference(&before_ids).copied().collect();
        let removed: HashSet<u64> = before_ids.difference(&after_ids).copied().collect();
        let mut updated = before_ids
            .intersection(&after_ids)
            .filter_map(|id| {
                let old = before[id];
                let new = after[id];
                (old.body != new.body
                    || old.depth != new.depth
                    || old.parent_id != new.parent_id
                    || old.actionable_index.is_some() != new.actionable_index.is_some())
                .then_some(*id)
            })
            .collect::<HashSet<_>>();

        for id in reordered_ids(base, current, &before_ids, &after_ids) {
            updated.insert(id);
        }

        let mut context = HashSet::new();
        for id in added.iter().chain(updated.iter()) {
            add_current_ancestors(*id, &after, &added, &updated, &mut context);
        }
        for id in &removed {
            let mut parent = before[id].parent_id;
            while let Some(parent_id) = parent {
                if after.contains_key(&parent_id)
                    && !added.contains(&parent_id)
                    && !updated.contains(&parent_id)
                {
                    context.insert(parent_id);
                }
                parent = before.get(&parent_id).and_then(|node| node.parent_id);
            }
        }

        let affected_at = current
            .nodes
            .iter()
            .filter(|node| {
                added.contains(&node.rendered.element_id)
                    || updated.contains(&node.rendered.element_id)
            })
            .map(|node| (node.rendered.order, node.rendered.element_id))
            .collect();

        Self {
            added,
            removed,
            updated,
            context,
            affected_at,
        }
    }

    fn is_empty(&self) -> bool {
        self.added.is_empty() && self.removed.is_empty() && self.updated.is_empty()
    }

    // 【補足】差分の自己検証。「基点 + 差分」を機械的に再現し、現在のリビジョンと完全一致するか確かめる。
    // 1. 基点のノード表から removed を除き、added/updated を現在の内容で上書きする。
    // 2. ノード数と各ノードの内容が現在と一致するか比較。
    // 3. 並び順も検証: 現在の各位置について、affected_at にあればその ID、無ければ基点の
    //    「影響を受けていないノード」を順に当てはめ、現在の順序と一致するか確認する。
    // 一致しなければ差分にバグがあるとみなし、呼び出し側で Full に戻す（誤った差分を送らない安全策）。
    fn replays_to<I>(&self, base: &StoredRevision<I>, current: &StoredRevision<I>) -> bool {
        let mut replay = node_map(&base.nodes)
            .into_iter()
            .map(|(id, node)| (id, node.clone()))
            .collect::<HashMap<_, _>>();
        let current_map = node_map(&current.nodes);
        for id in &self.removed {
            replay.remove(id);
        }
        for id in self.added.iter().chain(self.updated.iter()) {
            if let Some(node) = current_map.get(id) {
                replay.insert(*id, (**node).clone());
            }
        }
        if replay.len() != current_map.len()
            || replay.iter().any(|(id, replayed)| {
                current_map
                    .get(id)
                    .is_none_or(|current| !same_rendered_node(replayed, current))
            })
        {
            return false;
        }

        let mut unaffected = base
            .nodes
            .iter()
            .map(|node| node.rendered.element_id)
            .filter(|id| {
                !self.removed.contains(id) && !self.added.contains(id) && !self.updated.contains(id)
            });
        let mut replayed_order = Vec::with_capacity(current.nodes.len());
        for order in 0..current.nodes.len() {
            if let Some(id) = self.affected_at.get(&order) {
                replayed_order.push(*id);
            } else if let Some(id) = unaffected.next() {
                replayed_order.push(id);
            } else {
                return false;
            }
        }
        unaffected.next().is_none()
            && replayed_order
                == current
                    .nodes
                    .iter()
                    .map(|node| node.rendered.element_id)
                    .collect::<Vec<_>>()
    }

    // 【補足】差分を文字列化する。見出し行の後に、CONTEXT（' '）、ADDED（'+'）、
    // CHANGED（'~'）、REMOVED（'-'）のセクションを、該当があるものだけ並べる。
    // REMOVED は基点側のノードから描画し、もう操作できないのでトークンは付けない。
    fn render<I>(
        &self,
        base: &StoredRevision<I>,
        current: &StoredRevision<I>,
        lineage_id: &str,
        stable_element_ids: bool,
    ) -> String {
        let mut sections = vec![format!(
            "Accessibility diff from revision {}:",
            base.revision_id
        )];
        if !self.context.is_empty() {
            sections.push(render_current_section(
                "CONTEXT",
                ' ',
                &current.nodes,
                &self.context,
                lineage_id,
                stable_element_ids,
            ));
        }
        if !self.added.is_empty() {
            sections.push(render_current_section(
                "ADDED",
                '+',
                &current.nodes,
                &self.added,
                lineage_id,
                stable_element_ids,
            ));
        }
        if !self.updated.is_empty() {
            sections.push(render_current_section(
                "CHANGED",
                '~',
                &current.nodes,
                &self.updated,
                lineage_id,
                stable_element_ids,
            ));
        }
        if !self.removed.is_empty() {
            sections.push(render_current_section(
                "REMOVED",
                '-',
                &base.nodes,
                &self.removed,
                lineage_id,
                false,
            ));
        }
        sections.join("\n")
    }
}

fn node_map<I>(nodes: &[StoredNode<I>]) -> HashMap<u64, &RevisionNode> {
    nodes
        .iter()
        .map(|node| (node.rendered.element_id, &node.rendered))
        .collect()
}

// 【補足】表示上同じノードかの比較。actionable_index は「有無」だけを比べる
// （番号はスナップショットごとに変わりうるが、モデルに見える内容には影響しないため）。
fn same_rendered_node(left: &RevisionNode, right: &RevisionNode) -> bool {
    left.element_id == right.element_id
        && left.depth == right.depth
        && left.parent_id == right.parent_id
        && left.body == right.body
        && left.actionable_index.is_some() == right.actionable_index.is_some()
}

// 【補足】並び順が変わったノードを求める。
// 1. 基点と現在の両方にあるノードを、親ごとの兄弟グループに分ける。
// 2. 同じ親の下に両方で存在する兄弟について、基点と現在の並びを比べる。
// 3. 並びが違えば、最長の「順序を保った部分列」に入るノードは動いていないとみなし、
//    それ以外を「移動した」として返す。
// 例: [A,B,C] → [B,C,A] なら B,C は順序を保っており、A だけが移動扱いになる。
// これにより、1 つの挿入や移動で兄弟全体が変更扱いになるのを防ぎ、差分を小さく保つ。
fn reordered_ids<I>(
    base: &StoredRevision<I>,
    current: &StoredRevision<I>,
    before_ids: &HashSet<u64>,
    after_ids: &HashSet<u64>,
) -> HashSet<u64> {
    let common = before_ids
        .intersection(after_ids)
        .copied()
        .collect::<HashSet<_>>();
    let base_groups = sibling_groups(&base.nodes, &common);
    let current_groups = sibling_groups(&current.nodes, &common);
    let mut reordered = HashSet::new();
    for (parent, current_ids) in current_groups {
        if let Some(base_ids) = base_groups.get(&parent) {
            let base_set = base_ids.iter().copied().collect::<HashSet<_>>();
            let current_set = current_ids.iter().copied().collect::<HashSet<_>>();
            let same_parent = base_set
                .intersection(&current_set)
                .copied()
                .collect::<HashSet<_>>();
            let base_order = base_ids
                .iter()
                .filter(|id| same_parent.contains(id))
                .copied()
                .collect::<Vec<_>>();
            let current_order = current_ids
                .iter()
                .filter(|id| same_parent.contains(id))
                .copied()
                .collect::<Vec<_>>();
            if base_order != current_order {
                let retained = longest_ordered_subsequence(&base_order, &current_order);
                reordered.extend(same_parent.difference(&retained).copied());
            }
        }
    }
    reordered
}

// 【補足】最長増加部分列（LIS: Longest Increasing Subsequence）を O(n^2) の動的計画法で求める。
// current の各 ID を「base 内での位置」に置き換えた列について、位置が増加し続ける最長の部分列を探し、
// その ID 集合を返す。lengths[i] は i で終わる最長部分列の長さ、previous[i] は 1 つ前の要素。
// 同じ長さが複数あるときは添字の小さい方を選び（Reverse）、結果を決定的にしている。
fn longest_ordered_subsequence(base: &[u64], current: &[u64]) -> HashSet<u64> {
    let positions = base
        .iter()
        .enumerate()
        .map(|(index, id)| (*id, index))
        .collect::<HashMap<_, _>>();
    let sequence = current
        .iter()
        .filter_map(|id| positions.get(id).map(|position| (*id, *position)))
        .collect::<Vec<_>>();
    if sequence.is_empty() {
        return HashSet::new();
    }

    let mut lengths = vec![1usize; sequence.len()];
    let mut previous = vec![None; sequence.len()];
    for index in 0..sequence.len() {
        for candidate in 0..index {
            if sequence[candidate].1 < sequence[index].1 && lengths[candidate] + 1 > lengths[index]
            {
                lengths[index] = lengths[candidate] + 1;
                previous[index] = Some(candidate);
            }
        }
    }
    let mut cursor = lengths
        .iter()
        .enumerate()
        .max_by_key(|(index, length)| (**length, std::cmp::Reverse(*index)))
        .map(|(index, _)| index);
    let mut retained = HashSet::new();
    while let Some(index) = cursor {
        retained.insert(sequence[index].0);
        cursor = previous[index];
    }
    retained
}

// 【補足】included に含まれるノードを親 ID ごとにまとめる（並び順を保持）。
// 親が None（ルート直下）のグループもある。
fn sibling_groups<I>(
    nodes: &[StoredNode<I>],
    included: &HashSet<u64>,
) -> HashMap<Option<u64>, Vec<u64>> {
    let mut groups = HashMap::<Option<u64>, Vec<u64>>::new();
    for node in nodes {
        if included.contains(&node.rendered.element_id) {
            groups
                .entry(node.rendered.parent_id)
                .or_default()
                .push(node.rendered.element_id);
        }
    }
    groups
}

// 【補足】現在のツリーで id の祖先をたどり、追加/変更でない祖先を context に入れる。
fn add_current_ancestors(
    id: u64,
    current: &HashMap<u64, &RevisionNode>,
    added: &HashSet<u64>,
    updated: &HashSet<u64>,
    context: &mut HashSet<u64>,
) {
    let mut parent = current.get(&id).and_then(|node| node.parent_id);
    while let Some(parent_id) = parent {
        if !added.contains(&parent_id) && !updated.contains(&parent_id) {
            context.insert(parent_id);
        }
        parent = current.get(&parent_id).and_then(|node| node.parent_id);
    }
}

// 【補足】以下は文字列描画のヘルパー。1 ノードの書式は
// "<マーカー><深さ×2 の空白>[<element_id>] <本文>" で、操作可能かつ安定 ID を出す場合だけ
// 末尾に " element_token=rv1:..." を付ける。
fn render_full<I>(nodes: &[StoredNode<I>], lineage_id: &str, stable_element_ids: bool) -> String {
    if nodes.is_empty() {
        return "Full accessibility state: no elements.".to_owned();
    }
    let lines = nodes
        .iter()
        .map(|node| render_node(' ', &node.rendered, lineage_id, stable_element_ids))
        .collect::<Vec<_>>()
        .join("\n");
    format!("Full accessibility state:\n{lines}")
}

fn render_no_change(base_revision_id: &str) -> String {
    format!("Accessibility tree unchanged from revision {base_revision_id}.")
}

fn render_current_section<I>(
    title: &str,
    marker: char,
    nodes: &[StoredNode<I>],
    included: &HashSet<u64>,
    lineage_id: &str,
    stable_element_ids: bool,
) -> String {
    let lines = nodes
        .iter()
        .filter(|node| included.contains(&node.rendered.element_id))
        .map(|node| render_node(marker, &node.rendered, lineage_id, stable_element_ids))
        .collect::<Vec<_>>()
        .join("\n");
    format!("{title}\n{lines}")
}

fn render_node(
    marker: char,
    node: &RevisionNode,
    lineage_id: &str,
    stable_element_ids: bool,
) -> String {
    let mut rendered = format!(
        "{marker}{}[{}] {}",
        "  ".repeat(node.depth),
        node.element_id,
        node.body
    );
    if stable_element_ids && node.actionable_index.is_some() {
        rendered.push_str(" element_token=");
        rendered.push_str(&revision_token_for(lineage_id, node.element_id));
    }
    rendered
}

#[cfg(test)]
mod tests {
    use super::*;

    // 【補足】アプリ単位表示（for_app）では本文に element_token を出さないが、安定 ID は維持され、
    // 変化なしのときは短い固定文言 "No accessibility changes." になることを確認。
    #[test]
    fn app_lineage_keeps_stable_action_identity_without_rendering_private_tokens() {
        let mut lineage = ObservationLineage::new("app", 8).unwrap().for_app();
        let captured = vec![
            node("window", 0, "Window \"Document\"", None),
            node("button", 1, "Button \"Save\"", Some(0)),
        ];
        let full = lineage.observe(captured.clone(), None, false).unwrap();
        assert!(full.stable_element_ids);
        assert!(!full.text.contains("element_token="));
        let unchanged = lineage
            .observe(captured, Some(&full.revision_id), false)
            .unwrap();
        assert_eq!(unchanged.text, "No accessibility changes.");
        assert_eq!(unchanged.nodes[1].element_id, full.nodes[1].element_id);
        assert_eq!(unchanged.nodes[1].actionable_index, Some(0));
    }

    // 【補足】テスト用ヘルパー: CapturedNode を簡潔に作る。識別子には文字列（&str）を使う。
    fn node(
        identity: &'static str,
        depth: usize,
        body: &str,
        actionable_index: Option<usize>,
    ) -> CapturedNode<&'static str> {
        CapturedNode {
            identity,
            depth,
            body: body.to_owned(),
            actionable_index,
        }
    }

    // 【補足】テスト用ヘルパー: 系列 ID "lineage"、保持数 retention の ObservationLineage を作る。
    fn lineage(retention: usize) -> ObservationLineage<&'static str> {
        ObservationLineage::new("lineage", retention).unwrap()
    }

    // 【補足】要求の解析: 正しい要求は読める、版 2 や未知のキーはエラー、
    // シリアライザー/射影の版違いはそれぞれの理由で Full 再同期になることを確認。
    #[test]
    fn revision_request_is_versioned_and_closed() {
        let request = parse_observation_revision_request(Some(&serde_json::json!({
            "version": 1,
            "serializer_version": ACCESSIBILITY_SERIALIZER_VERSION,
            "projection_version": ACCESSIBILITY_PROJECTION_VERSION,
            "base_revision_id": "lineage:r1",
            "force_full": true
        })))
        .unwrap()
        .unwrap();
        assert_eq!(request.version, 1);
        assert_eq!(request.serializer_version, ACCESSIBILITY_SERIALIZER_VERSION);
        assert_eq!(request.projection_version, ACCESSIBILITY_PROJECTION_VERSION);
        assert_eq!(request.base_revision_id.as_deref(), Some("lineage:r1"));
        assert!(request.force_full);

        assert!(parse_observation_revision_request(Some(&serde_json::json!({
            "version": 2
        })))
        .is_err());
        assert!(parse_observation_revision_request(Some(&serde_json::json!({
            "version": 1,
            "serializer_version": ACCESSIBILITY_SERIALIZER_VERSION,
            "projection_version": ACCESSIBILITY_PROJECTION_VERSION,
            "unexpected": true
        })))
        .is_err());

        let serializer_changed = parse_observation_revision_request(Some(&serde_json::json!({
            "version": 1,
            "serializer_version": "accessibility-render-v0",
            "projection_version": ACCESSIBILITY_PROJECTION_VERSION
        })))
        .unwrap()
        .unwrap();
        assert_eq!(
            requested_format_resync_reason(&serializer_changed),
            Some(FullResyncReason::SerializerChanged)
        );

        let projection_changed = parse_observation_revision_request(Some(&serde_json::json!({
            "version": 1,
            "serializer_version": ACCESSIBILITY_SERIALIZER_VERSION,
            "projection_version": "full-tree-v0"
        })))
        .unwrap()
        .unwrap();
        assert_eq!(
            requested_format_resync_reason(&projection_changed),
            Some(FullResyncReason::ProjectionChanged)
        );
    }

    // 【補足】テスト用ヘルパー: 変化させたいノードの前後に「変わらないノード」を 13 個足して全体を長くする。
    // 全体が短いと差分の方が長くなり DiffNotSmaller で Full に落ちるため、差分が選ばれる条件を作るのが目的。
    fn padded(mut changing: Vec<CapturedNode<&'static str>>) -> Vec<CapturedNode<&'static str>> {
        const IDENTITIES: [&str; 12] = [
            "pad-0", "pad-1", "pad-2", "pad-3", "pad-4", "pad-5", "pad-6", "pad-7", "pad-8",
            "pad-9", "pad-10", "pad-11",
        ];
        let mut nodes = vec![node("root", 0, "window stable fixture", None)];
        nodes.append(&mut changing);
        nodes.extend(IDENTITIES.map(|identity| {
            node(
                identity,
                1,
                "unchanged fixture element with deterministic state",
                None,
            )
        }));
        nodes
    }

    // 【補足】初回（基点なし）は Full（MissingBase）で、ID が 0 から順に振られ、親 ID が設定され、
    // 操作可能な行に element_token が付くことを確認。
    #[test]
    fn first_observation_is_full_and_assigns_stable_ids() {
        let mut lineage = lineage(4);
        let result = lineage
            .observe(
                vec![
                    node("root", 0, "window", None),
                    node("field", 1, "text value=one", Some(0)),
                ],
                None,
                false,
            )
            .unwrap();

        assert_eq!(result.mode, ObservationMode::Full);
        assert_eq!(
            result.full_resync_reason,
            Some(FullResyncReason::MissingBase)
        );
        assert_eq!(result.nodes[0].element_id, 0);
        assert_eq!(result.nodes[1].element_id, 1);
        assert_eq!(result.nodes[1].parent_id, Some(0));
        assert!(result.stable_element_ids);
        assert!(result.cache_estimate_bytes > 0);
        assert!(
            result.text.contains("element_token=rv1:lineage:1"),
            "actionable rows must expose their stable revision token"
        );
    }

    // 【補足】変化が無ければ NoChange になり、応答の基点が要求した基点と一致することを確認。
    #[test]
    fn unchanged_observation_names_the_requested_base() {
        let mut lineage = lineage(4);
        let first = lineage.observe(padded(Vec::new()), None, false).unwrap();
        let second = lineage
            .observe(padded(Vec::new()), Some(&first.revision_id), false)
            .unwrap();

        assert_eq!(second.mode, ObservationMode::NoChange);
        assert_eq!(
            second.base_revision_id.as_deref(),
            Some(first.revision_id.as_str())
        );
        assert_eq!(second.nodes[0].element_id, first.nodes[0].element_id);
    }

    // 【補足】全体が非常に短いと「変化なし」の文言の方が長くなるので Full（DiffNotSmaller）に戻ることを確認。
    #[test]
    fn no_change_larger_than_full_falls_back_to_full() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(vec![node("root", 0, "x", None)], None, false)
            .unwrap();
        let second = lineage
            .observe(
                vec![node("root", 0, "x", None)],
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(second.mode, ObservationMode::Full);
        assert_eq!(
            second.full_resync_reason,
            Some(FullResyncReason::DiffNotSmaller)
        );
        assert_eq!(second.text, second.full_text);
    }

    // 【補足】上限付き取得: 同一なら NoChange、変化があれば Diff ではなく Full（基点なし）になり、
    // 取得から消えたノードは REMOVED と表示されずに現在のビューから外れ、force_full の理由も保たれることを確認。
    #[test]
    fn bounded_captures_only_omit_identical_state() {
        let mut lineage = lineage(4);
        let initial = padded(vec![node("field", 1, "text value=one", Some(0))]);
        let first = lineage
            .observe_bounded(initial.clone(), None, None)
            .unwrap();
        let same = lineage
            .observe_bounded(initial, Some(&first.revision_id), None)
            .unwrap();
        assert_eq!(same.mode, ObservationMode::NoChange);
        assert_eq!(same.nodes, first.nodes);
        assert!(same.stable_element_ids);

        let changed = lineage
            .observe_bounded(
                padded(vec![node("field", 1, "text value=two", Some(0))]),
                Some(&same.revision_id),
                None,
            )
            .unwrap();
        assert_eq!(changed.mode, ObservationMode::Full);
        assert_eq!(changed.text, changed.full_text);
        assert!(changed.base_revision_id.is_none());
        assert_eq!(changed.nodes[1].element_id, first.nodes[1].element_id);

        let omitted = lineage
            .observe_bounded(padded(Vec::new()), Some(&changed.revision_id), None)
            .unwrap();
        assert_eq!(omitted.mode, ObservationMode::Full);
        assert!(!omitted.text.contains("REMOVED"));
        assert!(lineage.resolve_current(first.nodes[1].element_id).is_none());
        let forced = lineage
            .observe_bounded(
                padded(Vec::new()),
                Some(&omitted.revision_id),
                Some(FullResyncReason::Requested),
            )
            .unwrap();
        assert_eq!(forced.mode, ObservationMode::Full);
        assert_eq!(forced.full_resync_reason, Some(FullResyncReason::Requested));
    }

    // 【補足】アプリ単位表示 + 上限付き取得でも、短い安定 ID と操作用番号は保たれ、本文にトークンが出ないことを確認。
    #[test]
    fn bounded_app_captures_preserve_short_ids_without_private_tokens() {
        let mut lineage = lineage(4).for_app();
        let initial = padded(vec![node("field", 1, "TextField value=one", Some(0))]);
        let first = lineage
            .observe_bounded(initial.clone(), None, None)
            .unwrap();
        let same = lineage
            .observe_bounded(initial, Some(&first.revision_id), None)
            .unwrap();
        assert_eq!(same.mode, ObservationMode::NoChange);
        assert_eq!(same.text, "No accessibility changes.");
        assert_eq!(same.nodes, first.nodes);
        let changed = lineage
            .observe_bounded(
                padded(vec![node("field", 1, "TextField value=two", Some(0))]),
                Some(&same.revision_id),
                None,
            )
            .unwrap();
        assert_eq!(changed.mode, ObservationMode::Full);
        assert_eq!(changed.nodes[1].element_id, first.nodes[1].element_id);
        assert_eq!(changed.nodes[1].actionable_index, Some(0));
        for observation in [first, same, changed] {
            assert!(observation.stable_element_ids);
            assert!(!observation.text.contains("element_token="));
        }
    }

    // 【補足】同じ要素の表示名が変わっただけなら、同じ ID のまま CHANGED として扱われる（削除+追加にならない）。
    #[test]
    fn rename_is_an_update_with_the_same_id() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(
                padded(vec![node("button", 1, "button old", Some(0))]),
                None,
                false,
            )
            .unwrap();
        let second = lineage
            .observe(
                padded(vec![node("button", 1, "button new", Some(0))]),
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(second.mode, ObservationMode::Diff);
        assert_eq!(second.nodes[1].element_id, first.nodes[1].element_id);
        assert!(second.text.contains("CHANGED"));
        assert!(!second.text.contains("REMOVED"));
    }

    // 【補足】見た目が同じ兄弟を先頭に挿入しても、既存ノードの ID は振り直されず、新しいノードだけが ADDED になる。
    #[test]
    fn inserting_duplicate_sibling_does_not_renumber_existing_nodes() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(
                padded(vec![
                    node("a", 1, "button same", Some(0)),
                    node("b", 1, "button same", Some(1)),
                ]),
                None,
                false,
            )
            .unwrap();
        let second = lineage
            .observe(
                padded(vec![
                    node("new", 1, "button same", Some(0)),
                    node("a", 1, "button same", Some(1)),
                    node("b", 1, "button same", Some(2)),
                ]),
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(second.mode, ObservationMode::Diff);
        assert_eq!(second.nodes[2].element_id, first.nodes[1].element_id);
        assert_eq!(second.nodes[3].element_id, first.nodes[2].element_id);
        assert!(second.nodes[1].element_id > first.nodes[2].element_id);
        assert!(!second.text.contains("CHANGED"));
        assert!(second.text.contains("ADDED"));
    }

    // 【補足】見た目が同じでもネイティブ識別子が違う（作り直された）要素は新しい ID になり、ADDED と REMOVED が出る。
    #[test]
    fn recreated_lookalike_gets_a_new_id() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(
                padded(vec![node("old", 1, "button same", Some(0))]),
                None,
                false,
            )
            .unwrap();
        let second = lineage
            .observe(
                padded(vec![node("new", 1, "button same", Some(0))]),
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(second.mode, ObservationMode::Diff);
        assert_ne!(second.nodes[1].element_id, first.nodes[1].element_id);
        assert!(second.text.contains("ADDED"));
        assert!(second.text.contains("REMOVED"));
    }

    // 【補足】挿入だけなら既存兄弟の相対順序は変わらないので、CHANGED（並び替え）扱いにならない。
    #[test]
    fn insertion_only_does_not_mark_common_siblings_as_reordered() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(
                padded(vec![node("a", 1, "a", None), node("b", 1, "b", None)]),
                None,
                false,
            )
            .unwrap();
        let second = lineage
            .observe(
                padded(vec![
                    node("new", 1, "new", None),
                    node("a", 1, "a", None),
                    node("b", 1, "b", None),
                ]),
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(second.mode, ObservationMode::Diff);
        assert!(!second.text.contains("CHANGED"));
    }

    // 【補足】既存兄弟の順序が入れ替わったら CHANGED として報告される。
    #[test]
    fn reordering_common_siblings_marks_them_changed() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(
                padded(vec![node("a", 1, "a", None), node("b", 1, "b", None)]),
                None,
                false,
            )
            .unwrap();
        let second = lineage
            .observe(
                padded(vec![node("b", 1, "b", None), node("a", 1, "a", None)]),
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(second.mode, ObservationMode::Diff);
        assert!(second.text.contains("CHANGED"));
    }

    // 【補足】親が変わった（別グループへ移動した）要素は ID を保ったまま CHANGED になる。
    #[test]
    fn reparent_keeps_identity_and_marks_the_node_changed() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(
                padded(vec![
                    node("parent-a", 1, "group a", None),
                    node("moving", 2, "button moving", Some(0)),
                    node("parent-b", 1, "group b", None),
                ]),
                None,
                false,
            )
            .unwrap();
        let moving_id = first
            .nodes
            .iter()
            .find(|node| node.body == "button moving")
            .unwrap()
            .element_id;
        let second = lineage
            .observe(
                padded(vec![
                    node("parent-a", 1, "group a", None),
                    node("parent-b", 1, "group b", None),
                    node("moving", 2, "button moving", Some(0)),
                ]),
                Some(&first.revision_id),
                false,
            )
            .unwrap();
        let moved = second
            .nodes
            .iter()
            .find(|node| node.body == "button moving")
            .unwrap();

        assert_eq!(second.mode, ObservationMode::Diff);
        assert_eq!(moved.element_id, moving_id);
        assert!(second.text.contains("CHANGED"));
    }

    // 【補足】操作用の要素番号だけが変わってもモデルに見える変化ではないので NoChange だが、
    // 結果のノードには最新の番号が入っていることを確認。
    #[test]
    fn current_action_index_can_change_without_a_model_visible_update() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(
                padded(vec![node("button", 1, "button stable", Some(0))]),
                None,
                false,
            )
            .unwrap();
        let second = lineage
            .observe(
                padded(vec![node("button", 1, "button stable", Some(7))]),
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(second.mode, ObservationMode::NoChange);
        assert_eq!(second.nodes[1].actionable_index, Some(7));
        assert_eq!(second.nodes[1].element_id, first.nodes[1].element_id);
    }

    // 【補足】差分の文字列が全体より長い場合は Full（DiffNotSmaller）に戻る。
    #[test]
    fn candidate_larger_than_full_falls_back_to_full() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(vec![node("button", 0, "old", Some(0))], None, false)
            .unwrap();
        let second = lineage
            .observe(
                vec![node("button", 0, "new", Some(0))],
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(second.mode, ObservationMode::Full);
        assert_eq!(
            second.full_resync_reason,
            Some(FullResyncReason::DiffNotSmaller)
        );
    }

    // 【補足】途中の応答がモデルに届かなかった場合を想定し、保持中の古いリビジョンを基点にしても差分を作れることを確認。
    #[test]
    fn can_diff_from_an_older_retained_model_base() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(padded(vec![node("a", 1, "value=one", None)]), None, false)
            .unwrap();
        let _undelivered = lineage
            .observe(
                padded(vec![node("a", 1, "value=two", None)]),
                Some(&first.revision_id),
                false,
            )
            .unwrap();
        let third = lineage
            .observe(
                padded(vec![node("a", 1, "value=three", None)]),
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(third.mode, ObservationMode::Diff);
        assert_eq!(
            third.base_revision_id.as_deref(),
            Some(first.revision_id.as_str())
        );
    }

    // 【補足】保持数 1 で基点が既に捨てられていれば Full（BaseEvicted）になる。
    #[test]
    fn evicted_base_forces_full() {
        let mut lineage = lineage(1);
        let first = lineage
            .observe(vec![node("a", 0, "one", None)], None, false)
            .unwrap();
        let _second = lineage
            .observe(
                vec![node("a", 0, "two", None)],
                Some(&first.revision_id),
                false,
            )
            .unwrap();
        let third = lineage
            .observe(
                vec![node("a", 0, "three", None)],
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(third.mode, ObservationMode::Full);
        assert_eq!(
            third.full_resync_reason,
            Some(FullResyncReason::BaseEvicted)
        );
    }

    // 【補足】force_full で返した Full も保持され、次の観測の基点として使える。
    #[test]
    fn explicit_full_becomes_a_retained_revision() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(padded(vec![node("a", 1, "one", None)]), None, false)
            .unwrap();
        let full = lineage
            .observe(
                padded(vec![node("a", 1, "two", None)]),
                Some(&first.revision_id),
                true,
            )
            .unwrap();
        let third = lineage
            .observe(
                padded(vec![node("a", 1, "two", None)]),
                Some(&full.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(full.mode, ObservationMode::Full);
        assert_eq!(full.full_resync_reason, Some(FullResyncReason::Requested));
        assert_eq!(third.mode, ObservationMode::NoChange);
    }

    // 【補足】プラットフォームが指定した Full の理由がそのまま結果に残る。
    #[test]
    fn platform_full_reason_is_preserved() {
        let mut lineage = lineage(4);
        let result = lineage
            .observe_with_reason(
                vec![node("a", 0, "one", None)],
                None,
                Some(FullResyncReason::CaptureIncomplete),
            )
            .unwrap();

        assert_eq!(result.mode, ObservationMode::Full);
        assert_eq!(
            result.full_resync_reason,
            Some(FullResyncReason::CaptureIncomplete)
        );
    }

    // 【補足】保持しない Full は安定 ID なし・トークンなし・保持メモリ 0・保持数 0 になる。
    #[test]
    fn incomplete_capture_is_unretained_and_has_no_stable_tokens() {
        let mut lineage = lineage(4);
        let result = lineage
            .observe_unretained_full(
                vec![node("button", 0, "button", Some(0))],
                FullResyncReason::CaptureIncomplete,
            )
            .unwrap();

        assert_eq!(result.mode, ObservationMode::Full);
        assert!(!result.stable_element_ids);
        assert_eq!(result.cache_estimate_bytes, 0);
        assert!(!result.text.contains("element_token="));
        assert_eq!(lineage.retained_revision_count(), 0);
    }

    // 【補足】保持しない Full でも、render_full_with_action_tokens で呼び出し側のトークンを付けて描画できる。
    #[test]
    fn unretained_full_can_render_current_snapshot_tokens() {
        let mut lineage = lineage(4);
        let result = lineage
            .observe_unretained_full(
                vec![node("button", 0, "button", Some(7))],
                FullResyncReason::IdentityUnavailable,
            )
            .unwrap();

        let rendered = result.render_full_with_action_tokens(|index| format!("snapshot:{index}"));

        assert!(!result.text.contains("element_token="));
        assert!(rendered.contains("[0] button element_token=snapshot:7"));
    }

    // 【補足】無関係な変化があっても要素を最新の操作用番号で解決でき、その要素が消えた後は解決できない（None）。
    #[test]
    fn current_resolution_survives_unrelated_diff_and_rejects_removal() {
        let mut lineage = lineage(4);
        let first = lineage
            .observe(
                padded(vec![
                    node("button", 1, "button stable", Some(0)),
                    node("field", 1, "value=one", Some(1)),
                ]),
                None,
                false,
            )
            .unwrap();
        let button_id = first.nodes[1].element_id;
        let second = lineage
            .observe(
                padded(vec![
                    node("button", 1, "button stable", Some(7)),
                    node("field", 1, "value=two", Some(8)),
                ]),
                Some(&first.revision_id),
                false,
            )
            .unwrap();

        assert_eq!(second.mode, ObservationMode::Diff);
        let (identity, current) = lineage.resolve_current(button_id).unwrap();
        assert_eq!(*identity, "button");
        assert_eq!(current.actionable_index, Some(7));

        lineage
            .observe(
                padded(vec![node("field", 1, "value=two", Some(0))]),
                Some(&second.revision_id),
                false,
            )
            .unwrap();
        assert!(lineage.resolve_current(button_id).is_none());
    }

    // 【補足】テスト用ヘルパー: セッション身元を作る。
    fn session(runtime: &str, session: &str, transport: &str) -> ObservationSessionIdentity {
        ObservationSessionIdentity {
            runtime_scope: runtime.to_owned(),
            session_id: session.to_owned(),
            transport_session_id: transport.to_owned(),
        }
    }

    // 【補足】同じトークンが、登録が更新されるたびに最新の要素番号へ解決され、要素が消えれば StaleElement になる。
    #[test]
    fn revision_token_tracks_the_current_action_index() {
        let registry = RevisionTokenRegistry::new();
        let owner = session("runtime-a", "session-a", "transport-a");
        registry
            .register_for_session(
                owner.clone(),
                "lineage-a",
                42,
                7,
                10,
                HashMap::from([(3, 1)]),
            )
            .unwrap();
        let token = revision_token_for("lineage-a", 3);
        assert_eq!(
            registry.resolve_for_session(&owner, 42, &token),
            Ok((7, 1, 10))
        );

        registry
            .register_for_session(
                owner.clone(),
                "lineage-a",
                42,
                7,
                11,
                HashMap::from([(3, 9)]),
            )
            .unwrap();
        assert_eq!(
            registry.resolve_for_session(&owner, 42, &token),
            Ok((7, 9, 11))
        );

        registry
            .register_for_session(owner.clone(), "lineage-a", 42, 7, 12, HashMap::new())
            .unwrap();
        assert_eq!(
            registry.resolve_for_session(&owner, 42, &token),
            Err(RevisionTokenError::StaleElement)
        );
    }

    // 【補足】別セッション・別ランタイム・別プロセスからはトークンを使えず、セッション削除後は StaleLineage になる。
    #[test]
    fn revision_token_is_session_runtime_and_target_scoped() {
        let registry = RevisionTokenRegistry::new();
        let owner = session("runtime-a", "session-a", "transport-a");
        registry
            .register_for_session(
                owner.clone(),
                "lineage-a",
                42,
                7,
                10,
                HashMap::from([(3, 1)]),
            )
            .unwrap();
        let token = revision_token_for("lineage-a", 3);

        assert_eq!(
            registry.resolve_for_session(
                &session("runtime-a", "session-b", "transport-b"),
                42,
                &token,
            ),
            Err(RevisionTokenError::SessionMismatch)
        );
        assert_eq!(
            registry.resolve_for_session(
                &session("runtime-b", "session-a", "transport-a"),
                42,
                &token,
            ),
            Err(RevisionTokenError::RuntimeMismatch)
        );
        assert_eq!(
            registry.resolve_for_session(&owner, 99, &token),
            Err(RevisionTokenError::TargetMismatch)
        );

        registry.clear_session("session-a");
        assert_eq!(
            registry.resolve_for_session(&owner, 42, &token),
            Err(RevisionTokenError::StaleLineage)
        );
    }

    // 【補足】1 つの系列を消しても、別の系列のトークンは引き続き解決できる。
    #[test]
    fn clearing_one_lineage_does_not_invalidate_another() {
        let registry = RevisionTokenRegistry::new();
        let owner = session("runtime-a", "session-a", "transport-a");
        for lineage_id in ["lineage-a", "lineage-b"] {
            registry
                .register_for_session(
                    owner.clone(),
                    lineage_id,
                    42,
                    7,
                    10,
                    HashMap::from([(3, 1)]),
                )
                .unwrap();
        }

        registry.clear_lineage("lineage-a");

        assert_eq!(
            registry.resolve_for_session(&owner, 42, &revision_token_for("lineage-a", 3),),
            Err(RevisionTokenError::StaleLineage)
        );
        assert_eq!(
            registry.resolve_for_session(&owner, 42, &revision_token_for("lineage-b", 3),),
            Ok((7, 1, 10))
        );
    }

    // 【補足】1 回の取得内でネイティブ識別子が重複したらエラーになり、何も保持されない。
    #[test]
    fn duplicate_native_identity_is_rejected() {
        let mut lineage = lineage(4);
        let error = lineage
            .observe(
                vec![node("same", 0, "a", None), node("same", 0, "b", None)],
                None,
                false,
            )
            .unwrap_err();

        assert_eq!(error, ObservationRevisionError::DuplicateIdentity);
        assert_eq!(lineage.retained_revision_count(), 0);
    }

    // 【補足】安定 ID を使わない保持なしの Full なら、識別子が重複していても全体を返せる（ID は単なる連番）。
    #[test]
    fn unstable_unretained_full_can_report_duplicate_provider_nodes() {
        let mut lineage = lineage(4);
        let result = lineage
            .observe_unretained_full(
                vec![node("same", 0, "a", None), node("same", 0, "b", None)],
                FullResyncReason::IdentityUnavailable,
            )
            .unwrap();

        assert_eq!(result.mode, ObservationMode::Full);
        assert_eq!(
            result.full_resync_reason,
            Some(FullResyncReason::IdentityUnavailable)
        );
        assert!(!result.stable_element_ids);
        assert_eq!(result.nodes[0].element_id, 0);
        assert_eq!(result.nodes[1].element_id, 1);
        assert_eq!(lineage.retained_revision_count(), 0);
    }
}
