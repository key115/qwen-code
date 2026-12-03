use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;

use cua_driver_core::observation_revision::{
    current_observation_session_identity, CapturedNode, FullResyncReason, ObservationLineage,
    ObservationRevisionError, ObservationRevisionRequest, ObservationRevisionResult,
    ObservationSessionIdentity,
};

use super::projection::format_app_body;
use super::tree::{format_revision_body, AXIdentity, AXNode, TreeWalkResult};

// 【補足】このファイルの役割: macOS のアクセシビリティ（AX）ツリー観測に「リビジョン（版番号）」を
// 付け、前回の観測との差分（Diff）だけを返せるようにする macOS 側のアダプター。
// - 差分計算そのものは共通クレート cua_driver_core::observation_revision の
//   ObservationLineage（「系列」= 同じ対象を観測し続けた版の履歴）が担う。
// - このファイルは「どの観測を同じ系列とみなすか（RevisionKey）」と「系列を何個まで覚えておくか（LRU）」を管理する。
// - 主な呼び出し元: tools/get_window_state.rs（observe）、tools/mod.rs（clear_target / clear_runtime / clear_session）。
// - Linux 版は platform-linux/src/atspi/revision.rs、Windows 版は platform-windows/src/uia/revision.rs。
// 【補足】差分を返す目的: LLM エージェントに毎回ツリー全体を送るとトークンを浪費するため、
// 変化が無ければ NoChange、少しだけ変われば Diff を返してコンテキスト消費を抑える。

// 【補足】1 系列あたり保持する過去リビジョン数。クライアントが base_revision_id で指定できるのは
// この直近 8 版まで。それより古い版を指定されると差分が作れず Full（全体）を返すことになる。
const RETAINED_REVISIONS: usize = 8;
// 【補足】同時に保持する系列の上限。超えたら最も長く使われていない系列から捨てる（LRU）。
// 無制限だと多数のウィンドウ・セッションを観測したときにメモリが増え続けるため。
const MAX_LINEAGES: usize = 64;

// 【補足】「同じ系列」とみなす条件をまとめたキー（HashMap のキー。Java なら equals/hashCode を実装した値クラス）。
// どれか 1 つでも違えば別系列になる。例えば max_elements（取得上限）が変わると出力内容が変わるので、
// 前回の版と比較しても意味がない → 別系列として最初から Full を返す。
// - session: 信頼済みドライバーセッションの識別子（別セッション同士で版を混ぜないため）
// - pid / window_id: 観測対象のプロセスとウィンドウ
// - bounded: ツリー取得が上限で打ち切られたかどうか（下記 observe 参照）
// - serializer_version / projection_version: クライアントが想定する出力形式のバージョン
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RevisionKey {
    session: ObservationSessionIdentity,
    pid: i32,
    window_id: u32,
    max_elements: usize,
    max_depth: usize,
    app_context: bool,
    bounded: bool,
    serializer_version: String,
    projection_version: String,
}

// 【補足】系列の入れ物。lineages が本体、lru は「使われた順」の記録（先頭が最も古い）。
// AXIdentity は AX 要素を区別するための識別子（tree.rs で定義）で、版をまたいで同じ要素に同じ ID を振るのに使う。
#[derive(Default)]
struct RevisionStore {
    lineages: HashMap<RevisionKey, ObservationLineage<AXIdentity>>,
    lru: VecDeque<RevisionKey>,
}

impl RevisionStore {
    // 【補足】key を「最近使った」扱いにする（lru の末尾へ移動）。
    fn touch(&mut self, key: &RevisionKey) {
        self.lru.retain(|candidate| candidate != key);
        self.lru.push_back(key.clone());
    }

    // 【補足】新しい系列を 1 つ追加できるよう、上限に達していれば古い系列から削除する。
    fn ensure_capacity(&mut self) {
        while self.lineages.len() >= MAX_LINEAGES {
            let Some(key) = self.lru.pop_front() else {
                break;
            };
            self.remove(&key);
        }
    }

    // 【補足】系列を削除する。共通側のリビジョントークン表（revision_tokens）からも
    // その系列の情報を消すことで、削除済み系列の版 ID をクライアントが再利用しても受け付けないようにする。
    fn remove(&mut self, key: &RevisionKey) {
        self.lru.retain(|candidate| candidate != key);
        if let Some(lineage) = self.lineages.remove(key) {
            cua_driver_core::observation_revision::revision_tokens()
                .clear_lineage(lineage.lineage_id());
        }
    }
}

// 【補足】macOS 版のリビジョン管理の公開窓口。tools/mod.rs で Arc<MacObservationRevisions> として
// ツール共有状態に 1 つだけ作られ、複数のツール呼び出し（スレッド）から使われるため Mutex で保護する。
pub struct MacObservationRevisions {
    store: Mutex<RevisionStore>,
}

impl MacObservationRevisions {
    pub fn new() -> Self {
        Self {
            store: Mutex::new(RevisionStore::default()),
        }
    }

    // 【補足】1 回分の AX ツリー観測結果（tree）を系列に登録し、Full / Diff / NoChange のどれかを返す。
    // tools/get_window_state.rs から呼ばれる。処理の流れ:
    // 1. 現在の信頼済みセッションを取得（無ければエラー。版の管理はセッション単位のため）。
    // 2. RevisionKey を作り、bounded だけが逆の系列を削除する（打ち切りの有無が変わったら古い系列は無意味）。
    // 3. 取得が不完全（read_complete=false）またはウィンドウスコープ不一致（scope_matched=false）、
    //    あるいは要素の識別子が欠けている／重複している場合は、系列を捨てて保持しない一時的な Full を返す。
    //    識別子が信用できないと「同じ要素」を判定できず、誤った差分を返す危険があるため。
    // 4. 各ノードを CapturedNode（識別子・深さ・表示用テキスト・操作用インデックス）に変換。
    // 5. 系列が無ければ新規作成（ID は "l_" + UUID）、あれば LRU を更新。
    // 6. クライアントが想定するシリアライザ／プロジェクションのバージョンが現行と違えば Full を強制。
    // 7. 打ち切りありなら observe_bounded（未取得部分を「削除」と誤解しないよう Diff を Full に格上げ）、
    //    なければ observe_with_reason で差分計算する。
    // app_context=true は「アプリ向けの簡潔な表示（format_app_body）」を使うモード。
    pub fn observe(
        &self,
        pid: i32,
        window_id: u32,
        max_elements: usize,
        max_depth: usize,
        app_context: bool,
        tree: &TreeWalkResult,
        scope_matched: bool,
        request: &ObservationRevisionRequest,
    ) -> Result<ObservationRevisionResult, String> {
        let session = current_observation_session_identity().ok_or_else(|| {
            "observation_revision requires a bound trusted driver session".to_owned()
        })?;
        let key = RevisionKey {
            session,
            pid,
            window_id,
            max_elements,
            max_depth,
            app_context,
            bounded: tree.truncated,
            serializer_version: request.serializer_version.clone(),
            projection_version: request.projection_version.clone(),
        };
        let mut store = self.store.lock().unwrap();
        store.remove(&RevisionKey {
            bounded: !key.bounded,
            ..key.clone()
        });
        let nodes = &tree.nodes;
        let complete = tree.read_complete && scope_matched;
        let identities = nodes
            .iter()
            .map(|node| node.identity.clone())
            .collect::<Option<Vec<_>>>();
        // 【補足】上の collect::<Option<Vec<_>>>() は、1 つでも None があれば全体が None になる
        // （Java の Stream には無い Rust 特有の畳み込み）。ここでは「全員が識別子を持ち、かつ重複なし」を判定する。
        let identity_available = identities.as_ref().is_some_and(|identities| {
            let mut seen = HashSet::with_capacity(identities.len());
            identities.iter().all(|identity| seen.insert(identity))
        });
        if !complete || !identity_available {
            store.remove(&key);
            let reason = if complete {
                FullResyncReason::IdentityUnavailable
            } else {
                FullResyncReason::CaptureIncomplete
            };
            return transient_full(nodes, reason, app_context);
        }
        let captured = nodes
            .iter()
            .zip(identities.expect("checked above"))
            .map(|(node, identity)| CapturedNode {
                identity,
                depth: node.depth,
                body: if app_context {
                    format_app_body(node)
                } else {
                    format_revision_body(node)
                },
                actionable_index: node.element_index,
            })
            .collect::<Vec<_>>();
        if !store.lineages.contains_key(&key) {
            store.ensure_capacity();
            store.lineages.insert(
                key.clone(),
                ObservationLineage::new(
                    format!("l_{}", uuid::Uuid::new_v4().simple()),
                    RETAINED_REVISIONS,
                )
                .map(|lineage| {
                    if app_context {
                        lineage.for_app()
                    } else {
                        lineage
                    }
                })
                .map_err(|error| error.to_string())?,
            );
        }
        store.touch(&key);
        let lineage = store.lineages.get_mut(&key).expect("inserted above");
        let projection = if app_context {
            cua_driver_core::observation_revision::APP_ACCESSIBILITY_PROJECTION_VERSION
        } else {
            cua_driver_core::observation_revision::ACCESSIBILITY_PROJECTION_VERSION
        };
        let forced_reason = if request.serializer_version
            != cua_driver_core::observation_revision::ACCESSIBILITY_SERIALIZER_VERSION
        {
            Some(FullResyncReason::SerializerChanged)
        } else if request.projection_version != projection {
            Some(FullResyncReason::ProjectionChanged)
        } else {
            request.force_full.then_some(FullResyncReason::Requested)
        };
        let result = if tree.truncated {
            lineage.observe_bounded(captured, request.base_revision_id.as_deref(), forced_reason)
        } else {
            lineage.observe_with_reason(
                captured,
                request.base_revision_id.as_deref(),
                forced_reason,
            )
        };
        result.map_err(|error: ObservationRevisionError| error.to_string())
    }

    // 【補足】以下 3 つは系列の一括破棄。tools/mod.rs から呼ばれる。
    // - clear_session: ドライバーセッション終了時（そのセッションの版 ID を無効化）
    // - clear_runtime: ランタイム（実行環境スコープ）が終了したとき
    // - clear_target: 対象ウィンドウが閉じた／変わったときなど、特定 pid+window の系列を捨てるとき
    pub fn clear_session(&self, session_id: &str) {
        self.clear_where(|key| key.session.session_id == session_id);
    }

    pub fn clear_runtime(&self, runtime_scope: &str) {
        self.clear_where(|key| key.session.runtime_scope == runtime_scope);
    }

    pub fn clear_target(&self, pid: i32, window_id: u32) {
        self.clear_where(|key| key.pid == pid && key.window_id == window_id);
    }

    fn clear_where(&self, predicate: impl Fn(&RevisionKey) -> bool) {
        let mut store = self.store.lock().unwrap();
        let keys = store
            .lineages
            .keys()
            .filter(|key| predicate(key))
            .cloned()
            .collect::<Vec<_>>();
        for key in keys {
            store.remove(&key);
        }
    }
}

impl Default for MacObservationRevisions {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】系列に保存しない、その場限りの Full 結果を作る。識別子が使えないケース用なので、
// identity には配列の添字（enumerate の番号）を仮に使う。保持しないため次回の差分の基点にはならない。
fn transient_full(
    nodes: &[AXNode],
    reason: FullResyncReason,
    app_context: bool,
) -> Result<ObservationRevisionResult, String> {
    let captured = nodes
        .iter()
        .enumerate()
        .map(|(identity, node)| CapturedNode {
            identity,
            depth: node.depth,
            body: if app_context {
                format_app_body(node)
            } else {
                format_revision_body(node)
            },
            actionable_index: node.element_index,
        })
        .collect::<Vec<_>>();
    let mut lineage = ObservationLineage::new(
        format!("l_{}", uuid::Uuid::new_v4().simple()),
        RETAINED_REVISIONS,
    )
    .map_err(|error| error.to_string())?;
    lineage
        .observe_unretained_full(captured, reason)
        .map_err(|error| error.to_string())
}
