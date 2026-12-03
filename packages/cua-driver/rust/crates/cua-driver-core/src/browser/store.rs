//! Session-scoped target / tab / page-ref capability store.
//!
//! Browser target ids (`bt-<uuid>`), tab ids (`tab-<uuid>`) and page refs
//! (`p<snapshot>:<index>`) are opaque, session-scoped capabilities:
//! they only resolve in the session that minted them, and the whole
//! namespace is dropped when that session ends. Ids are minted from a
//! process-global counter so they never collide across sessions — a
//! capability leaked into another session simply fails to resolve.
//!
//! Refs map internally to CDP `backendNodeId`s plus a [`FrameRef`]
//! recording which frame (main, same-process iframe, or OOPIF child
//! target) minted the node and that frame's document identity
//! (`frame_id` + `loader_id`) at snapshot time. Navigation invalidates
//! every snapshot of the navigated tab; stale refs refuse with
//! `browser_ref_stale`, and frame identity is re-proven against the
//! live frame tree before any mutation.
//!
//! セッション単位でターゲット、タブ、ページ上の参照に対する操作権限を管理するストア。
//!
//! ブラウザーのターゲット ID（`bt-<uuid>`）、タブ ID（`tab-<uuid>`）、ページ参照
//! （`p<snapshot>:<index>`）は、内部構造に依存しないセッション単位の操作権限である。
//! 発行元のセッション内でだけ解決でき、そのセッションが終われば名前空間全体を
//! 破棄する。ID はプロセス全体のカウンターから発行し、別セッションの ID と
//! 衝突しないようにする。別セッションに漏れた値を渡しても解決に失敗する。
//!
//! 参照は内部で CDP の `backendNodeId` と [`FrameRef`] に対応付ける。後者にはノードを
//! 発行したフレーム（メイン、同一プロセスの iframe、OOPIF の子ターゲット）と、
//! スナップショット時点での文書の識別情報（`frame_id` と `loader_id`）を
//! 記録する。タブでページ遷移が起きると、そのタブのスナップショットを
//! すべて無効にし、古い参照には `browser_ref_stale` で拒否を返す。変更操作の
//! 前には毎回、現在のフレームツリーに照らして対象のフレームを確認し直す。

// 【補足】このファイルの役割: ブラウザー操作ツールが発行する ID（ターゲット・タブ・ページ参照）を
// セッションごとに保持するメモリ内ストア（Java でいうセッションスコープの Map<String, ...> を
// synchronized で守ったもの）。
// - データ構造の入れ子: BrowserStore → セッション名ごとの SessionTargets → TargetRecord（bt-…）
//   → TabRecord（tab-…）→ SnapshotRecord（p<id>）→ RefEntry（p<id>:<index>）。
// - 生成: engine.rs の `BrowserEngine::new_with_runtime_services()` が `BrowserStore::new()` で作り、
//   セッション終了フックで `remove_session()` を呼んで掃除する。
// - 主な利用: tools.rs（get_browser_state でスナップショット登録、クリック等で `resolve_ref()`）、
//   download.rs（ダウンロード対象要素の解決）、engine.rs（再接続時の `invalidate_endpoint_generation()`）。
// - なぜ必要か: LLM（AI エージェント）には CDP の生の backendNodeId を渡さず、セッション内でしか
//   通用しない不透明な ID だけを渡す。これにより、古い ID・他セッションの ID・ページ遷移後の ID で
//   誤った要素を操作する事故を「拒否（refusal）」として確実に検出できる。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::Serialize;
use uuid::Uuid;

use super::refusal::{BrowserRefusal, BrowserRefusalCode};
use super::semantic::SemanticDocument;
use super::types::{BindingQuality, ProcessFingerprint, Rect};

/// Browser action kinds proven for one semantic page ref.
///
/// ページ上の一つの意味的参照で実行可能と確認した、ブラウザー操作の種類。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserActionKind {
    Click,
    Type,
    Upload,
    Pointer,
    Scroll,
}

impl BrowserActionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Click => "click",
            Self::Type => "type",
            Self::Upload => "upload",
            Self::Pointer => "pointer",
            Self::Scroll => "scroll",
        }
    }
}

/// Browser-layout visibility. This is independent from native desktop
/// foreground or occlusion state.
///
/// ブラウザーのレイアウト上の可視性。ネイティブデスクトップで
/// の前面状態や、別のウィンドウによる遮蔽とは独立している。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserVisibility {
    InViewport,
    NearViewport,
    Offscreen,
    CssHidden,
    NoLayout,
    PageOccluded,
    Unknown,
}

impl BrowserVisibility {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::InViewport => "in_viewport",
            Self::NearViewport => "near_viewport",
            Self::Offscreen => "offscreen",
            Self::CssHidden => "css_hidden",
            Self::NoLayout => "no_layout",
            Self::PageOccluded => "page_occluded",
            Self::Unknown => "unknown",
        }
    }
}

/// Which frame kind a ref was minted in. Exposed on the wire as a
/// stable string via [`FrameKind::as_str`]; everything else about the
/// frame stays internal.
///
/// 参照を発行したフレームの種類。[`FrameKind::as_str`] で安定した
/// 文字列として通信上に公開する。その他のフレーム情報は内部に留める。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameKind {
    /// The tab's main frame (including composed shadow DOM inside it).
    ///
    /// タブのメインフレーム。その内部で合成されたシャドウ DOM も含む。
    Main,
    /// A same-process iframe walked via `contentDocument`.
    ///
    /// `contentDocument` から走査した、同一プロセスの iframe。
    Iframe,
    /// An out-of-process iframe reached through a capability-tested
    /// child session beneath the tab's target.
    ///
    /// タブのターゲット配下で機能を確認済みの子セッションを
    /// 経由して到達した、別プロセスの iframe。
    Oopif,
}

impl FrameKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Main => "main",
            Self::Iframe => "iframe",
            Self::Oopif => "oopif",
        }
    }
}

/// CDP frame/document identity captured at snapshot time. The
/// `loader_id` changes on every document load, so equality against the
/// live frame tree proves the ref's document is still the one that was
/// snapshotted.
///
/// スナップショット取得時に記録した CDP のフレームと文書の識別情報。文書を
/// 読み込むたびに `loader_id` が変わるので、現在のフレームツリーとの一致を
/// 確認すれば、参照先がスナップショット時と同一の文書であることが分かる。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameIdentity {
    pub frame_id: String,
    pub loader_id: String,
}

/// The frame a ref belongs to, with everything needed to re-prove that
/// frame before mutation. Invariants enforced at mint time:
/// - `kind != Main` ⇒ `identity` is `Some` (unprovable frames are
///   omitted from snapshots, never guessed).
/// - `kind == Oopif` ⇔ `oopif_target_id` is `Some`.
///
/// 参照が属するフレームと、変更前にそれを再確認するために
/// 必要な情報。発行時に次の条件を満たすことを保証する。
/// `kind != Main` の場合、`identity` は `Some` でなければならない。
/// 裏付けのないフレームはスナップショットから除外し、推測で補わない。
/// `kind == Oopif` であるのは、`oopif_target_id` が `Some` の場合に限り、逆も成り立つ。
#[derive(Debug, Clone)]
pub struct FrameRef {
    pub kind: FrameKind,
    /// CDP target id of the OOPIF child target (contained beneath the
    /// bound tab), present only for `Oopif` refs.
    ///
    /// バインド済みタブの配下にある OOPIF 子ターゲット
    /// の CDP ターゲット ID。`Oopif` の参照だけが持つ。
    pub oopif_target_id: Option<String>,
    /// Document identity at snapshot time. `None` only on the
    /// v1-compat main-frame path where the endpoint cannot report a
    /// frame tree; node liveness checks remain the backstop there.
    ///
    /// スナップショット時点の文書の識別情報。`None` になるのは、エンドポイントが
    /// フレームツリーを報告できない v1 互換のメインフレーム経路だけ
    /// で、その場合はノードがまだ存在するかを最後の確認手段とする。
    pub identity: Option<FrameIdentity>,
}

impl FrameRef {
    /// The v1-compat main-frame ref: no frame tree available, identity
    /// unproven, mutation falls back to node-liveness checks only.
    ///
    /// v1 互換のメインフレーム参照。フレームツリーが得られず識別情報を
    /// 確認できないので、変更操作ではノードがまだ存在するかどうかだけを確認する。
    pub fn main_unproven() -> Self {
        Self {
            kind: FrameKind::Main,
            oopif_target_id: None,
            identity: None,
        }
    }
}

/// One interactive element captured in a page snapshot.
///
/// ページのスナップショットに収録された操作可能な要素一つ。
#[derive(Debug, Clone, Serialize)]
pub struct RefEntry {
    /// CDP backendNodeId — internal only, never exposed to callers.
    /// Valid in the tab's own session, or in the OOPIF child session
    /// named by `frame.oopif_target_id`.
    ///
    /// CDP の backendNodeId。内部でのみ使用し、呼び出し元には公開しない。タブ自身のセッション、
    /// または `frame.oopif_target_id` で指定した OOPIF の子セッションで有効となる。
    #[serde(skip_serializing)]
    pub backend_node_id: i64,
    pub node_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    /// Semantic action kinds. Empty for legacy DOM refs, whose existing
    /// mutation behavior remains compatible during the v2 migration.
    ///
    /// 意味に基づいて定義した操作の種類。旧 DOM 参照では空にし、
    /// v2 への移行期間は従来の変更動作との互換性を保つ。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<BrowserActionKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub visibility: Option<BrowserVisibility>,
    /// Semantic refs enforce their declared action set. Legacy DOM refs keep
    /// their existing permissive behavior during the versioned migration.
    ///
    /// 意味に基づく参照では宣言済みの操作だけを許可する。旧 DOM 参照では、
    /// バージョン移行期間に限り、従来どおり制限の緩い動作を維持する。
    #[serde(skip_serializing)]
    pub semantic: bool,
    /// Frame identity — internal; only the kind string is surfaced.
    ///
    /// フレームの識別情報は内部用で、外部に公開するのは種類を表す文字列だけである。
    #[serde(skip_serializing)]
    pub frame: FrameRef,
}

// 【補足】1 回の get_browser_state で撮ったページのスナップショット。`id` が外部参照 `p<id>:…` の
// 前半になる。`generation` は撮影時の CDP 接続世代で、`resolve_ref()` はターゲットの現在の世代と
// 一致するものだけを有効とする（再接続をまたいだ古い参照を拒否するため）。
// `semantic` / `continuations` は v2 の意味的スナップショット（ページ分割された結果の「続き」を
// 取得するためのトークン → 再開位置）を保持する。`pub(crate)` はクレート内だけ公開する可視性
// （Java のパッケージプライベートに近い）。
#[derive(Debug, Clone)]
pub struct SnapshotRecord {
    pub id: u64,
    pub generation: u64,
    pub url: String,
    /// index → entry; the external ref is `p<id>:<index>`.
    ///
    /// インデックスからエントリへの対応。外部向けの参照は `p<id>:<index>` の形式。
    pub refs: HashMap<u32, RefEntry>,
    pub(crate) semantic: Option<SemanticDocument>,
    pub(crate) semantic_root_identity: Option<FrameIdentity>,
    pub(crate) continuations: HashMap<String, SemanticContinuation>,
}

// 【補足】意味的スナップショットの「続きを読む」ための状態。結果が大きすぎて一度に返せない場合に、
// 次回どこから（offset）、どの検索条件（query）・範囲（scope_backend_node_id）で再開するかを覚えておく。
// トークン文字列そのものは不透明で、ストア内の辞書のキーとしてだけ使う。
#[derive(Debug, Clone)]
pub struct SemanticContinuation {
    pub offset: usize,
    pub query: Option<String>,
    pub scope_backend_node_id: Option<i64>,
    pub oopif_supported: bool,
    pub oopif_frames: usize,
}

// 【補足】バインド済みターゲット配下のタブ 1 つ。`tab_id`（tab-<uuid>）が外部に渡す ID で、
// `cdp_target_id` が CDP 上の実際のページターゲット ID（内部用）。`snapshots` はページ遷移時に
// `invalidate_tab_snapshots()` で空にされる。
#[derive(Debug, Clone)]
pub struct TabRecord {
    pub tab_id: String,
    pub cdp_target_id: String,
    pub title: String,
    pub url: String,
    /// Native-window selection proof captured at bind time. `None` means the
    /// selected tab could not be proven without activating or foregrounding a
    /// page, so the public `active` field must be JSON null.
    ///
    /// バインド時に記録した、ネイティブウィンドウでの選択状態の根拠。`None` は、ページを
    /// アクティブにしたり最前面に出したりせずには選択中のタブを確定できなかったことを
    /// 表す。そのため公開の `active` フィールドは JSON の null でなければならない。
    pub active: Option<bool>,
    pub generation: u64,
    pub snapshots: HashMap<u64, SnapshotRecord>,
}

/// One bound browser target: the full evidence set captured at bind
/// time, revalidated before every mutation.
///
/// バインド済みのブラウザーターゲット一つ。バインド時の
/// 根拠を一式保持し、変更操作の前に毎回検証し直す。
#[derive(Debug, Clone)]
pub struct TargetRecord {
    pub target_id: String,
    pub pid: i64,
    pub window_id: u64,
    pub ws_url: String,
    pub endpoint_owner_pid: i64,
    /// CDP connection generation that minted this capability. Zero denotes
    /// the legacy/non-grant route.
    ///
    /// この権限を発行した CDP 接続の世代。0 は旧方式、または許可付与に基づかない経路を示す。
    pub generation: u64,
    /// Internal transport owner for a grant-backed existing-profile route.
    ///
    /// 許可を得て既存プロファイルを使用する経路の、内部トランスポートの所有者。
    pub grant_transport_session: Option<String>,
    pub fingerprint: ProcessFingerprint,
    pub native_title: String,
    pub native_bounds: Rect,
    pub cdp_target_id: String,
    /// CDP browser window id, or None for the exact single-page embedded route.
    ///
    /// CDP のブラウザーウィンドウ ID。埋め込みの単一ページを厳密に特定する経路では None。
    pub cdp_window_id: Option<i64>,
    pub quality: BindingQuality,
    pub tabs: HashMap<String, TabRecord>,
}

// 【補足】1 セッション分のターゲット一覧（ターゲット ID → レコード）。`#[derive(Default)]` により
// 空の HashMap で初期化でき、`entry(...).or_default()` で初回アクセス時に自動作成される。
#[derive(Default)]
struct SessionTargets {
    targets: HashMap<String, TargetRecord>,
}

/// Parse an external page ref of the form `p<snapshot>:<index>`.
/// Anything else — including refs from other namespaces such as the
/// accessibility `element_index` / element-token space — is rejected.
///
/// `p<snapshot>:<index>` 形式の外部ページ参照を解析する。それ以外は拒否し、アクセシビリティ
/// の `element_index` や要素トークンのように別の名前空間から来た参照も受け付けない。
///
/// 【補足】例: `"p12:5"` → `Some((12, 5))`、`"e12"` や `"p1:+2"` → `None`。
/// Rust の `?` は Option が None ならその場で None を返す早期リターン（Java の null チェック + return に相当）。
/// `str::parse` は `+` 付きの数字も受け付けてしまうため、事前に全バイトが数字かを確かめている。
pub fn parse_ref(external: &str) -> Option<(u64, u32)> {
    let rest = external.strip_prefix('p')?;
    let (snap, idx) = rest.split_once(':')?;
    // Reject leading '+', whitespace, empty parts: only plain digits.
    // 先頭の「+」、空白、空の構成要素を拒否し、数字だけを認める。
    if snap.is_empty()
        || idx.is_empty()
        || !snap.bytes().all(|b| b.is_ascii_digit())
        || !idx.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some((snap.parse().ok()?, idx.parse().ok()?))
}

/// Format the external ref for a snapshot/index pair.
///
/// スナップショットとインデックスの組を、外部参照の形式に整える。
pub fn format_ref(snapshot_id: u64, index: u32) -> String {
    format!("p{snapshot_id}:{index}")
}

// 【補足】ストア本体。キーはセッション名（MCP クライアントのセッション ID）。複数のツール呼び出しが
// 並行して走りうるため `Mutex` で排他制御する。各メソッドは `lock().unwrap()` でロックを取り、
// 文の終わりで自動的に解放される（RAII。Java の synchronized ブロックに相当）。
// レコードは `.cloned()` でコピーを返すので、呼び出し側はロックを保持したまま CDP 通信などの
// 時間のかかる処理をしなくて済む。
pub struct BrowserStore {
    inner: Mutex<HashMap<String, SessionTargets>>,
}

impl BrowserStore {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    // 【補足】スナップショット ID の採番。関数内 `static` はプロセス全体で 1 つだけ存在する変数で、
    // ストアのインスタンスが複数あっても ID が重複しない（テスト page_refs_do_not_alias_… で確認）。
    // `AtomicU64::fetch_add` はロック不要のスレッド安全なインクリメント（Java の AtomicLong に相当）。
    fn next(&self) -> u64 {
        static NEXT_BROWSER_SNAPSHOT_ID: AtomicU64 = AtomicU64::new(1);
        NEXT_BROWSER_SNAPSHOT_ID.fetch_add(1, Ordering::Relaxed)
    }

    /// Mint a target id and insert the record under `session`.
    /// Panics never; the caller has already enforced that `session` is
    /// an explicit (non-default) session.
    ///
    /// ターゲット ID を発行し、`session` の配下にレコードを挿入する。
    /// パニックは発生しない。`session` が明示的に指定した既定以外の
    /// セッションであることは、呼び出し元ですでに確認している。
    pub fn mint_target(&self, session: &str, mut record: TargetRecord) -> String {
        let id = format!("bt-{}", Uuid::new_v4());
        record.target_id = id.clone();
        self.inner
            .lock()
            .unwrap()
            .entry(session.to_owned())
            .or_default()
            .targets
            .insert(id.clone(), record);
        id
    }

    /// Mint a fresh tab id (caller stores it via [`Self::update_target`]).
    ///
    /// 新しいタブ ID を発行する。呼び出し元が [`Self::update_target`] 経由で保存する。
    pub fn mint_tab_id(&self) -> String {
        format!("tab-{}", Uuid::new_v4())
    }

    /// Mint a fresh snapshot id.
    ///
    /// 新しいスナップショット ID を発行する。
    pub fn mint_snapshot_id(&self) -> u64 {
        self.next()
    }

    /// Look up a target capability. Unknown ids — including ids minted
    /// by a *different* session — refuse with `browser_binding_stale`:
    /// the capability is simply not valid here.
    ///
    /// ターゲットの操作権限を検索する。不明な ID は、別セッションで発行されたものも
    /// 含め `browser_binding_stale` で拒否する。その権限はこのセッションでは無効である。
    pub fn get_target(
        &self,
        session: &str,
        target_id: &str,
    ) -> Result<TargetRecord, BrowserRefusal> {
        self.inner
            .lock()
            .unwrap()
            .get(session)
            .and_then(|s| s.targets.get(target_id))
            .cloned()
            .ok_or_else(|| {
                BrowserRefusal::new(
                    BrowserRefusalCode::BrowserBindingStale,
                    format!(
                        "target {target_id} is not a live binding in this session — \
                         re-run get_browser_state with pid + window_id"
                    ),
                )
            })
    }

    /// Mutate a stored target in place. No-op if it disappeared.
    ///
    /// 保存済みターゲットをその場で更新する。すでに消えていれば何もしない。
    pub fn update_target(&self, session: &str, target_id: &str, f: impl FnOnce(&mut TargetRecord)) {
        if let Some(rec) = self
            .inner
            .lock()
            .unwrap()
            .get_mut(session)
            .and_then(|s| s.targets.get_mut(target_id))
        {
            f(rec);
        }
    }

    /// Resolve an external page ref to a backendNodeId within one tab's
    /// live snapshot namespace.
    ///
    /// 一つのタブの現行スナップショットの名前空間で、
    /// 外部ページ参照に対応する backendNodeId を解決する。
    ///
    /// 【補足】tools.rs のクリック・入力・アップロード系ツールや download.rs から呼ばれる。手順:
    ///   1. `p<snapshot>:<index>` 形式でなければ `browser_ref_stale` で拒否。
    ///   2. セッション内にターゲットがなければ `browser_binding_stale`（get_target が返す）。
    ///   3. タブが見つからなければ `browser_tab_not_found`。
    ///   4. スナップショットが存在しない／世代（generation）が古い／インデックスがない → `browser_ref_stale`。
    /// 拒否メッセージには「get_browser_state を再実行せよ」という回復手順を含め、AI エージェントが
    /// 自力で立て直せるようにしている。
    pub fn resolve_ref(
        &self,
        session: &str,
        target_id: &str,
        tab_id: &str,
        external: &str,
    ) -> Result<RefEntry, BrowserRefusal> {
        let (snap, idx) = parse_ref(external).ok_or_else(|| {
            BrowserRefusal::new(
                BrowserRefusalCode::BrowserRefStale,
                format!(
                    "ref {external:?} is not a browser page ref — expected the \
                     p<snapshot>:<index> namespace from get_browser_state"
                ),
            )
        })?;
        let target = self.get_target(session, target_id)?;
        let tab = target.tabs.get(tab_id).ok_or_else(|| {
            BrowserRefusal::new(
                BrowserRefusalCode::BrowserTabNotFound,
                format!("tab {tab_id} is not known for target {target_id}"),
            )
        })?;
        tab.snapshots
            .get(&snap)
            .filter(|snapshot| snapshot.generation == target.generation)
            .and_then(|snapshot| snapshot.refs.get(&idx))
            .cloned()
            .ok_or_else(|| {
                BrowserRefusal::new(
                    BrowserRefusalCode::BrowserRefStale,
                    format!(
                        "ref {external} is stale — the page navigated or the snapshot \
                         was superseded; re-run get_browser_state to re-snapshot"
                    ),
                )
            })
    }

    /// Resolve an opaque continuation within the same session, target, tab,
    /// snapshot generation, and currently-live snapshot namespace.
    ///
    /// 同じセッション、ターゲット、タブ、スナップショット世代、現在も
    /// 有効なスナップショット名前空間の中で、内部構造を公開しない継続用の値を解決する。
    pub fn resolve_semantic_continuation(
        &self,
        session: &str,
        target_id: &str,
        tab_id: &str,
        token: &str,
    ) -> Result<(SnapshotRecord, SemanticContinuation), BrowserRefusal> {
        let target = self.get_target(session, target_id)?;
        let tab = target.tabs.get(tab_id).ok_or_else(|| {
            BrowserRefusal::new(
                BrowserRefusalCode::BrowserTabNotFound,
                format!("tab {tab_id} is not known for target {target_id}"),
            )
        })?;
        tab.snapshots
            .values()
            .find(|snapshot| {
                snapshot.generation == target.generation
                    && snapshot.semantic.is_some()
                    && snapshot.continuations.contains_key(token)
            })
            .and_then(|snapshot| {
                snapshot
                    .continuations
                    .get(token)
                    .cloned()
                    .map(|continuation| (snapshot.clone(), continuation))
            })
            .ok_or_else(|| {
                BrowserRefusal::new(
                    BrowserRefusalCode::BrowserRefStale,
                    "the semantic continuation is stale or does not belong to this session and tab",
                )
            })
    }

    /// Drop every snapshot of one tab (navigation invalidates refs).
    ///
    /// 一つのタブのスナップショットをすべて破棄する。ページ遷移で参照が無効になるためである。
    pub fn invalidate_tab_snapshots(&self, session: &str, target_id: &str, tab_id: &str) {
        self.update_target(session, target_id, |rec| {
            if let Some(tab) = rec.tabs.get_mut(tab_id) {
                tab.snapshots.clear();
            }
        });
    }

    /// Drop the whole namespace for an ended session. Wired to
    /// `session::register_session_end_hook` by the engine.
    ///
    /// 終了したセッションの名前空間全体を破棄する。
    /// エンジンが `session::register_session_end_hook` に接続する。
    pub fn remove_session(&self, session: &str) {
        self.inner.lock().unwrap().remove(session);
    }

    /// Invalidate every capability minted for one browser endpoint before a
    /// reconnect generation becomes visible.
    ///
    /// 再接続後の世代が公開される前に、一つの
    /// ブラウザーエンドポイントに対して発行した権限をすべて無効にする。
    ///
    /// 【補足】engine.rs の再接続処理（既存プロファイルへの CDP 再接続）から呼ばれる。全セッションを
    /// 横断し、同じブラウザー PID かつ古い世代のターゲットだけを削除する。戻り値は削除件数。
    /// これがないと、再接続前に発行したターゲット ID で新しい接続上の要素を誤操作しうる。
    pub fn invalidate_endpoint_generation(&self, pid: i64, generation: u64) -> usize {
        let mut removed = 0;
        for session in self.inner.lock().unwrap().values_mut() {
            let before = session.targets.len();
            session
                .targets
                .retain(|_, target| !(target.pid == pid && target.generation == generation));
            removed += before - session.targets.len();
        }
        removed
    }

    /// Number of live targets in a session (diagnostics/tests).
    ///
    /// セッション内で現在有効なターゲット数。診断やテストに使用する。
    pub fn target_count(&self, session: &str) -> usize {
        self.inner
            .lock()
            .unwrap()
            .get(session)
            .map_or(0, |s| s.targets.len())
    }
}

impl Default for BrowserStore {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】単体テスト。CDP やブラウザーは使わず、ストアの ID 発行・解決・無効化の規則だけを検証する。
// 共通の前提データは `record()`（ダミーのターゲット）と `store_with_ref()`（セッション sess-a に
// ターゲット・タブ・スナップショット・参照 1 件を登録済みのストア）で作る。
#[cfg(test)]
mod tests {
    use super::*;
    use crate::browser::types::BindingQuality;

    fn record() -> TargetRecord {
        TargetRecord {
            target_id: String::new(),
            pid: 42,
            window_id: 7,
            ws_url: "ws://127.0.0.1:9222/devtools/browser/x".into(),
            // 【補足】ダミーの接続先。ストアのテストでは CDP に接続しない。
            endpoint_owner_pid: 42,
            generation: 0,
            grant_transport_session: None,
            fingerprint: ProcessFingerprint {
                pid: 42,
                start_time: Some(1),
                executable: None,
            },
            native_title: "Docs - Chrome".into(),
            native_bounds: Rect::new(0.0, 0.0, 800.0, 600.0),
            cdp_target_id: "CDP1".into(),
            cdp_window_id: Some(11),
            quality: BindingQuality::Exact,
            tabs: HashMap::new(),
        }
    }

    fn store_with_ref() -> (BrowserStore, String, String, String) {
        let store = BrowserStore::new();
        let tid = store.mint_target("sess-a", record());
        let tab_id = store.mint_tab_id();
        let snap_id = store.mint_snapshot_id();
        let ext = format_ref(snap_id, 0);
        store.update_target("sess-a", &tid, |rec| {
            let mut refs = HashMap::new();
            refs.insert(
                0,
                RefEntry {
                    backend_node_id: 555,
                    node_name: "button".into(),
                    label: Some("Submit".into()),
                    actions: Vec::new(),
                    visibility: None,
                    semantic: false,
                    frame: FrameRef {
                        kind: FrameKind::Main,
                        oopif_target_id: None,
                        identity: Some(FrameIdentity {
                            frame_id: "F_MAIN".into(),
                            loader_id: "L1".into(),
                        }),
                    },
                },
            );
            rec.tabs.insert(
                tab_id.clone(),
                TabRecord {
                    tab_id: tab_id.clone(),
                    cdp_target_id: "CDP1".into(),
                    title: "Example".into(),
                    url: "https://example.test".into(),
                    // 【補足】タブの現在 URL（テスト用のダミー値）。
                    active: Some(true),
                    generation: 0,
                    snapshots: HashMap::from([(
                        snap_id,
                        SnapshotRecord {
                            id: snap_id,
                            generation: 0,
                            url: "https://example.test".into(),
                            // 【補足】スナップショット撮影時の URL（ダミー値）。
                            refs,
                            semantic: None,
                            semantic_root_identity: None,
                            continuations: HashMap::new(),
                        },
                    )]),
                },
            );
        });
        (store, tid, tab_id, ext)
    }

    // 【補足】`p<数字>:<数字>` だけを受け付け、符号・空白・欠落・別形式（e12 等）を拒否することを確認する。
    #[test]
    fn ref_parsing_accepts_only_the_p_namespace() {
        assert_eq!(parse_ref("p12:5"), Some((12, 5)));
        assert_eq!(parse_ref("p0:0"), Some((0, 0)));
        for bad in [
            "e12", "12:5", "p:5", "p12:", "p-1:2", "p 1:2", "p1:+2", "p1", "",
        ] {
            assert_eq!(parse_ref(bad), None, "must reject {bad:?}");
        }
    }

    #[test]
    fn resolve_ref_happy_path() {
        let (store, tid, tab, ext) = store_with_ref();
        let entry = store.resolve_ref("sess-a", &tid, &tab, &ext).unwrap();
        assert_eq!(entry.backend_node_id, 555);
        assert_eq!(entry.node_name, "button");
        assert_eq!(entry.frame.kind, FrameKind::Main);
        assert_eq!(
            entry.frame.identity.as_ref().map(|i| i.loader_id.as_str()),
            Some("L1")
        );
    }

    // 【補足】JSON 化したとき backendNodeId やフレーム識別情報が外部（AI エージェント）に漏れないことを確認する。
    #[test]
    fn ref_entry_serialization_hides_internal_identifiers() {
        let (store, tid, tab, ext) = store_with_ref();
        let entry = store.resolve_ref("sess-a", &tid, &tab, &ext).unwrap();
        let v = serde_json::to_value(&entry).unwrap();
        assert!(v.get("backend_node_id").is_none(), "{v}");
        assert!(v.get("frame").is_none(), "frame identity is internal: {v}");
    }

    // 【補足】他セッション（sess-b）から sess-a の ID を使っても解決できない＝セッション分離を確認する。
    #[test]
    fn target_ids_do_not_resolve_in_a_foreign_session() {
        let (store, tid, tab, ext) = store_with_ref();
        let err = store.resolve_ref("sess-b", &tid, &tab, &ext).unwrap_err();
        assert_eq!(err.code, BrowserRefusalCode::BrowserBindingStale);
        let err = store.get_target("sess-b", &tid).unwrap_err();
        assert_eq!(err.code, BrowserRefusalCode::BrowserBindingStale);
    }

    // 【補足】別のストアインスタンスで発行した参照が衝突・流用されないこと（採番がプロセス全体で一意）を確認する。
    #[test]
    fn page_refs_do_not_alias_across_runtime_owned_stores() {
        let (_store_a, _target_a, _tab_a, ref_a) = store_with_ref();
        let (store_b, target_b, tab_b, ref_b) = store_with_ref();
        assert_ne!(ref_a, ref_b);
        let error = store_b
            .resolve_ref("sess-a", &target_b, &tab_b, &ref_a)
            .unwrap_err();
        assert_eq!(error.code, BrowserRefusalCode::BrowserRefStale);
    }

    #[test]
    fn foreign_namespace_refs_are_refused_as_stale() {
        let (store, tid, tab, _) = store_with_ref();
        // An accessibility element_index-style ref must not resolve.
        // アクセシビリティの element_index 形式の参照は解決できてはならない。
        let err = store.resolve_ref("sess-a", &tid, &tab, "e42").unwrap_err();
        assert_eq!(err.code, BrowserRefusalCode::BrowserRefStale);
    }

    #[test]
    fn unknown_snapshot_or_index_is_stale() {
        let (store, tid, tab, _) = store_with_ref();
        let err = store
            .resolve_ref("sess-a", &tid, &tab, "p999999:0")
            .unwrap_err();
        assert_eq!(err.code, BrowserRefusalCode::BrowserRefStale);
    }

    #[test]
    fn unknown_tab_is_tab_not_found() {
        let (store, tid, _, ext) = store_with_ref();
        let err = store
            .resolve_ref("sess-a", &tid, "tab999", &ext)
            .unwrap_err();
        assert_eq!(err.code, BrowserRefusalCode::BrowserTabNotFound);
    }

    // 【補足】ページ遷移相当の無効化後は、それ以前の参照が stale として拒否されることを確認する。
    #[test]
    fn navigation_invalidates_tab_refs() {
        let (store, tid, tab, ext) = store_with_ref();
        assert!(store.resolve_ref("sess-a", &tid, &tab, &ext).is_ok());
        store.invalidate_tab_snapshots("sess-a", &tid, &tab);
        let err = store.resolve_ref("sess-a", &tid, &tab, &ext).unwrap_err();
        assert_eq!(err.code, BrowserRefusalCode::BrowserRefStale);
    }

    #[test]
    fn remove_session_drops_the_whole_namespace() {
        let (store, tid, tab, ext) = store_with_ref();
        assert_eq!(store.target_count("sess-a"), 1);
        store.remove_session("sess-a");
        assert_eq!(store.target_count("sess-a"), 0);
        let err = store.resolve_ref("sess-a", &tid, &tab, &ext).unwrap_err();
        assert_eq!(err.code, BrowserRefusalCode::BrowserBindingStale);
    }

    // 【補足】再接続時の無効化が「同じ PID かつ同じ世代」だけを全セッション横断で消し、
    // 新しい世代や別プロセスのターゲットは残すことを確認する。
    #[test]
    fn generation_invalidation_is_browser_wide_and_exact() {
        let store = BrowserStore::new();
        let mut old = record();
        old.generation = 1;
        let mut current = record();
        current.generation = 2;
        let mut other_process = record();
        other_process.pid = 99;
        other_process.endpoint_owner_pid = 99;
        other_process.fingerprint.pid = 99;
        other_process.generation = 1;
        store.mint_target("session-a", old);
        store.mint_target("session-b", current);
        store.mint_target("session-c", other_process);

        assert_eq!(store.invalidate_endpoint_generation(42, 1), 1);
        assert_eq!(store.target_count("session-a"), 0);
        assert_eq!(store.target_count("session-b"), 1);
        assert_eq!(store.target_count("session-c"), 1);
    }

    #[test]
    fn minted_ids_are_unique_across_sessions() {
        let store = BrowserStore::new();
        let a = store.mint_target("s1", record());
        let b = store.mint_target("s2", record());
        assert_ne!(a, b, "capability ids must never collide across sessions");
    }
}
