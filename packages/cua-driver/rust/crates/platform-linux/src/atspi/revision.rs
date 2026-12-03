use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Mutex;

use cua_driver_core::observation_revision::{
    CapturedNode, FullResyncReason, ObservationLineage, ObservationRevisionError,
    ObservationRevisionRequest, ObservationRevisionResult, ObservationSessionIdentity,
};

use super::{format_revision_body, AtspiBackend, AtspiIdentity, AtspiNode, AtspiTreeResult};

// 【補足】このファイルの役割: Linux（AT-SPI）版の「観測リビジョン」管理。get_window_state が毎回
// ツリー全体を返す代わりに、前回からの差分（Diff）や変化なし（NoChange）を返せるようにする。
// 差分計算そのものは共通クレートの cua_driver_core::observation_revision（ObservationLineage）が行い、
// ここでは Linux 固有の判断を担う:
// - どの観測を同じ系列（lineage）として扱うか（RevisionKey）
// - 差分を安全に使えない観測（X11 代替経路・読み取り不完全・identity 欠落/重複・提供元プロセスの再起動）
//   を検出し、系列を破棄して Full（全体）を返す「fail closed（安全側に倒す）」判断
// 呼び出し元: tools/impl_.rs の get_window_state（observe）、ウィンドウ終了時（clear_target）、
// セッション終了時（clear_session）、ランタイム終了時（clear_runtime）。
// macOS 版の対応実装は platform-macos/src/ax/revision.rs。

// 【補足】1 系列あたり差分の基点として保持する過去リビジョン数と、全体で保持する系列数の上限。
// 上限を超えたら最も長く使われていない系列（LRU）から捨てる。メモリ使用量を一定に抑えるため。
const RETAINED_REVISIONS: usize = 8;
const MAX_LINEAGES: usize = 64;

// 【補足】系列を識別するキー。セッション・ウィンドウ (pid, xid)・取得上限・書式/投影の版のどれかが
// 違えば別系列として扱う（条件が違う観測同士の差分は意味を持たないため）。
// bounded は「上限で打ち切った取得か」。打ち切り有無が変わると、見えている範囲が変わり差分が成り立たない。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RevisionKey {
    session: ObservationSessionIdentity,
    pid: u32,
    xid: u64,
    max_elements: usize,
    max_depth: usize,
    bounded: bool,
    serializer_version: String,
    projection_version: String,
}

// 【補足】共通の系列オブジェクトに、AT-SPI 提供元（D-Bus の unique_owner）の集合を添えたもの。
// アプリが再起動すると unique_owner が変わり、同じオブジェクトパスでも別物になるので、その検出に使う。
struct LinuxLineage {
    revision: ObservationLineage<AtspiIdentity>,
    owners: HashSet<String>,
}

impl LinuxLineage {
    // 【補足】ランダムな UUID から系列 ID "l_..." を作る。app_context=true（アプリ単位の投影）なら
    // for_app() でアプリ向けの表示（安定した数値 ID を見せる形式）に切り替える。
    fn new(app_context: bool) -> Result<Self, String> {
        Ok(Self {
            revision: ObservationLineage::new(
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
            owners: HashSet::new(),
        })
    }
}

// 【補足】系列の保管庫。lru は使用順（先頭が最古）のキュー。
#[derive(Default)]
struct RevisionStore {
    lineages: HashMap<RevisionKey, LinuxLineage>,
    lru: VecDeque<RevisionKey>,
}

impl RevisionStore {
    // 【補足】キーを LRU の末尾（最新）へ移す。
    fn touch(&mut self, key: &RevisionKey) {
        self.lru.retain(|candidate| candidate != key);
        self.lru.push_back(key.clone());
    }

    // 【補足】新規追加の前に、上限未満になるまで最古の系列を捨てる。
    fn ensure_capacity(&mut self) {
        while self.lineages.len() >= MAX_LINEAGES {
            let Some(key) = self.lru.pop_front() else {
                break;
            };
            self.remove(&key);
        }
    }

    // 【補足】系列を削除し、その系列に属する element_token（"rv1:..."）もグローバル登録から消して無効化する。
    fn remove(&mut self, key: &RevisionKey) {
        self.lru.retain(|candidate| candidate != key);
        if let Some(lineage) = self.lineages.remove(key) {
            cua_driver_core::observation_revision::revision_tokens()
                .clear_lineage(lineage.revision.lineage_id());
        }
    }
}

// 【補足】公開窓口。複数のツール呼び出しが並行して来うるので Mutex で保護する（Java の synchronized 相当）。
pub struct LinuxObservationRevisions {
    store: Mutex<RevisionStore>,
}

impl LinuxObservationRevisions {
    pub fn new() -> Self {
        Self {
            store: Mutex::new(RevisionStore::default()),
        }
    }

    // 【補足】1 回の観測を記録し、Full / Diff / NoChange のいずれかの結果を返す。手順:
    // 1. キーを作り、打ち切り有無（bounded）だけが逆の系列を削除する（範囲が変わったので無効）。
    // 2. 以下は差分の前提が崩れるので、系列を削除して一時的な Full（transient_full）を返す:
    //    - X11 代替経路（UnsupportedBackend）
    //    - read_complete() が偽＝読み取り不完全（CaptureIncomplete）
    //    - identity が欠けたノードがある、または重複している（IdentityUnavailable）
    //    - 前回と提供元（unique_owner の集合）が違う＝アプリ再起動など（ProviderInvalidated）
    // 3. 系列がなければ作る（必要なら LRU で古い系列を追い出す）。
    // 4. 各ノードを CapturedNode（identity, 深さ, 1 行表現, 操作番号）に変換し、共通の差分計算に渡す。
    //    打ち切り取得なら observe_bounded（未取得部分を「削除」とみなさない）を使う。
    // 5. 成功したら提供元の集合を記録する。
    // `#[allow(clippy::too_many_arguments)]` は引数が多いという lint 警告の抑制。
    #[allow(clippy::too_many_arguments)]
    pub fn observe(
        &self,
        session: ObservationSessionIdentity,
        pid: u32,
        xid: u64,
        max_elements: usize,
        max_depth: usize,
        tree: &AtspiTreeResult,
        request: &ObservationRevisionRequest,
    ) -> Result<ObservationRevisionResult, String> {
        let key = RevisionKey {
            session,
            pid,
            xid,
            max_elements,
            max_depth,
            bounded: tree.truncated,
            serializer_version: request.serializer_version.clone(),
            projection_version: request.projection_version.clone(),
        };
        let mut store = self.store.lock().unwrap();
        store.remove(&RevisionKey {
            bounded: !key.bounded,
            ..key.clone()
        });
        if tree.backend == AtspiBackend::X11 {
            store.remove(&key);
            return transient_full(&tree.nodes, FullResyncReason::UnsupportedBackend, request);
        }
        if !tree.read_complete() {
            store.remove(&key);
            return transient_full(&tree.nodes, FullResyncReason::CaptureIncomplete, request);
        }
        // 【補足】`collect::<Option<Vec<_>>>()` は「1 つでも None があれば全体が None」になる集約。
        let identities = tree
            .nodes
            .iter()
            .map(|node| node.identity.clone())
            .collect::<Option<Vec<_>>>();
        let Some(identities) = identities else {
            store.remove(&key);
            return transient_full(&tree.nodes, FullResyncReason::IdentityUnavailable, request);
        };
        // 【補足】重複 identity があると要素の対応付けが曖昧になるので差分を諦める。
        if identities.iter().collect::<HashSet<_>>().len() != identities.len() {
            store.remove(&key);
            return transient_full(&tree.nodes, FullResyncReason::IdentityUnavailable, request);
        }
        let owners = identities
            .iter()
            .map(|identity| identity.unique_owner.clone())
            .collect::<HashSet<_>>();

        if store
            .lineages
            .get(&key)
            .is_some_and(|lineage| !lineage.owners.is_empty() && lineage.owners != owners)
        {
            store.remove(&key);
            return transient_full(&tree.nodes, FullResyncReason::ProviderInvalidated, request);
        }
        if !store.lineages.contains_key(&key) {
            store.ensure_capacity();
            store.lineages.insert(key.clone(), LinuxLineage::new(request.projection_version == cua_driver_core::observation_revision::APP_ACCESSIBILITY_PROJECTION_VERSION)?);
        }
        store.touch(&key);
        let lineage = store.lineages.get_mut(&key).expect("inserted above");
        let captured = tree
            .nodes
            .iter()
            .zip(identities)
            .map(|(node, identity)| CapturedNode {
                identity,
                depth: node.depth,
                body: format_revision_body(node),
                actionable_index: node.element_index,
            })
            .collect::<Vec<_>>();
        // 【補足】版の不一致など要求側の理由、または force_full 指定があれば Full を強制する。
        let forced_reason =
            cua_driver_core::observation_revision::requested_format_resync_reason(request)
                .or_else(|| request.force_full.then_some(FullResyncReason::Requested));
        let result = if tree.truncated {
            lineage.revision.observe_bounded(
                captured,
                request.base_revision_id.as_deref(),
                forced_reason,
            )
        } else {
            lineage.revision.observe_with_reason(
                captured,
                request.base_revision_id.as_deref(),
                forced_reason,
            )
        }
        .map_err(|error: ObservationRevisionError| error.to_string())?;
        lineage.owners = owners;
        Ok(result)
    }

    // 【補足】以下の clear_* は条件に合う系列をまとめて削除する（セッション終了・ランタイム終了・ウィンドウ終了時）。
    pub fn clear_session(&self, session_id: &str) {
        self.clear_where(|key| key.session.session_id == session_id);
    }

    pub fn clear_runtime(&self, runtime_scope: &str) {
        self.clear_where(|key| key.session.runtime_scope == runtime_scope);
    }

    pub fn clear_target(&self, pid: u32, xid: u64) {
        self.clear_where(|key| key.pid == pid && key.xid == xid);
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

impl Default for LinuxObservationRevisions {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】保存しない使い捨ての系列で Full 結果を作る。identity が信用できない場合でも出力できるよう、
// identity の代わりに配列内の位置（enumerate の番号）を使う。結果の stable_element_ids は偽になり、
// 呼び出し側（エージェント）はこの結果を次回の差分の基点に使えない。
fn transient_full(
    nodes: &[AtspiNode],
    reason: FullResyncReason,
    request: &ObservationRevisionRequest,
) -> Result<ObservationRevisionResult, String> {
    let captured = nodes
        .iter()
        .enumerate()
        .map(|(identity, node)| CapturedNode {
            identity,
            depth: node.depth,
            body: format_revision_body(node),
            actionable_index: node.element_index,
        })
        .collect::<Vec<_>>();
    let mut lineage = ObservationLineage::new(
        format!("l_{}", uuid::Uuid::new_v4().simple()),
        RETAINED_REVISIONS,
    )
    .map_err(|error| error.to_string())?;
    if request.projection_version
        == cua_driver_core::observation_revision::APP_ACCESSIBILITY_PROJECTION_VERSION
    {
        lineage = lineage.for_app();
    }
    lineage
        .observe_unretained_full(captured, reason)
        .map_err(|error| error.to_string())
}

// 【補足】テスト群。observe を実際に呼び、返るモード（Full/Diff/NoChange）・系列 ID・element_id の
// 安定性・Full に戻った理由を検証する。共通の差分計算はモックせず本物を使う結合寄りのテスト。
#[cfg(test)]
mod tests {
    use super::*;
    use cua_driver_core::observation_revision::{
        ObservationMode, ACCESSIBILITY_PROJECTION_VERSION, ACCESSIBILITY_SERIALIZER_VERSION,
        OBSERVATION_REVISION_VERSION,
    };

    fn session() -> ObservationSessionIdentity {
        ObservationSessionIdentity {
            runtime_scope: "runtime".into(),
            session_id: "session".into(),
            transport_session_id: "transport".into(),
        }
    }

    fn request(base_revision_id: Option<String>) -> ObservationRevisionRequest {
        ObservationRevisionRequest {
            version: OBSERVATION_REVISION_VERSION,
            serializer_version: ACCESSIBILITY_SERIALIZER_VERSION.into(),
            projection_version: ACCESSIBILITY_PROJECTION_VERSION.into(),
            base_revision_id,
            force_full: false,
        }
    }

    // 【補足】identity（オブジェクトパス）を指定できる button ノードを作るヘルパー。
    fn node(path: &str, name: &str) -> AtspiNode {
        AtspiNode {
            element_index: Some(0),
            role: "button".into(),
            name: Some(name.into()),
            value: None,
            checked: None,
            enabled: Some(true),
            selected: None,
            focused: None,
            description: None,
            actions: vec!["click".into()],
            element_key: 0,
            depth: 0,
            parent_element_index: None,
            in_web_content: false,
            identity: Some(AtspiIdentity {
                unique_owner: ":1.5".into(),
                object_path: path.into(),
            }),
        }
    }

    // 【補足】window_scoped かつ complete な、差分に使える「健全な」走査結果を作るヘルパー。
    fn tree(nodes: Vec<AtspiNode>) -> AtspiTreeResult {
        AtspiTreeResult {
            tree_markdown: String::new(),
            nodes,
            bounds: Vec::new(),
            trusted: true,
            degraded_reason: None,
            window_scoped: true,
            backend: AtspiBackend::Atspi,
            complete: true,
            truncated: false,
            incomplete_notes: Vec::new(),
        }
    }

    // 【補足】アプリ単位の投影では、表示に数値 ID "[0]" を出し、内部トークン "rv1:" は見せないこと。
    // 同じ内容を再観測すると NoChange になり element_id が維持されること。
    #[test]
    fn app_projection_retains_numeric_ids_without_rendering_private_tokens() {
        let revisions = LinuxObservationRevisions::new();
        let capture = tree(vec![node("/button", "Save")]);
        let mut req = request(None);
        req.projection_version =
            cua_driver_core::observation_revision::APP_ACCESSIBILITY_PROJECTION_VERSION.into();
        let first = revisions
            .observe(session(), 10, 20, 100, 10, &capture, &req)
            .unwrap();
        assert!(first.stable_element_ids);
        assert!(first.text.contains("[0]"));
        assert!(!first.text.contains("rv1:"));
        req.base_revision_id = Some(first.revision_id.clone());
        let second = revisions
            .observe(session(), 10, 20, 100, 10, &capture, &req)
            .unwrap();
        assert_eq!(second.mode, ObservationMode::NoChange);
        assert_eq!(second.nodes[0].element_id, first.nodes[0].element_id);
    }

    // 【補足】上限による打ち切り（意図的な省略）なら系列は維持され NoChange / Full（同じ系列）になる一方、
    // 通信失敗などの理由が混ざる、window_scoped でなくなる、打ち切り有無が変わる、のいずれかで系列が作り直されること。
    #[test]
    fn budget_captures_retain_lineage_but_failures_and_coverage_changes_invalidate_it() {
        for reason in [
            "max_elements_reached",
            "max_depth_reached",
            "managed_descendants_omitted",
            "hidden_menu_subtrees_omitted",
        ] {
            let revisions = LinuxObservationRevisions::new();
            let mut bounded = tree(vec![node("/button", "Before")]);
            bounded.complete = false;
            bounded.truncated = true;
            bounded.incomplete_notes = vec![reason.into()];
            let observe = |tree: &AtspiTreeResult, base| {
                revisions
                    .observe(session(), 10, 20, 1, 3, tree, &request(base))
                    .unwrap()
            };
            let first = observe(&bounded, None);
            assert!(bounded.read_complete());
            assert!(first.stable_element_ids);
            let unchanged = observe(&bounded, Some(first.revision_id.clone()));
            assert_eq!(unchanged.mode, ObservationMode::NoChange);
            assert_eq!(unchanged.lineage_id, first.lineage_id);
            bounded.nodes[0].name = Some("After".into());
            let changed = observe(&bounded, Some(unchanged.revision_id));
            assert_eq!(changed.mode, ObservationMode::Full);
            assert!(changed.stable_element_ids);
            assert_eq!(changed.lineage_id, first.lineage_id);
            assert_eq!(changed.nodes[0].element_id, first.nodes[0].element_id);
            for failure in [
                "provider_unresponsive",
                "walk_deadline_reached",
                "read_failed",
            ] {
                bounded.incomplete_notes.push(failure.into());
                assert!(!bounded.read_complete());
                let failed = observe(&bounded, Some(changed.revision_id.clone()));
                assert!(!failed.stable_element_ids);
                assert_eq!(
                    failed.full_resync_reason,
                    Some(FullResyncReason::CaptureIncomplete)
                );
                bounded.incomplete_notes.pop();
            }
            bounded.window_scoped = false;
            assert!(!bounded.read_complete());
            assert!(!observe(&bounded, None).stable_element_ids);
            bounded.window_scoped = true;
            let recovered = observe(&bounded, Some(changed.revision_id));
            assert_ne!(recovered.lineage_id, first.lineage_id);
            let full = observe(
                &tree(vec![node("/button", "After")]),
                Some(recovered.revision_id),
            );
            assert_eq!(full.mode, ObservationMode::Full);
            assert_ne!(full.lineage_id, recovered.lineage_id);
            let bounded_again = observe(&bounded, Some(full.revision_id));
            assert_eq!(bounded_again.mode, ObservationMode::Full);
            assert_ne!(bounded_again.lineage_id, recovered.lineage_id);
        }
    }

    // 【補足】提供元とパスが同じなら、変化なしは NoChange、1 要素の変更は Diff になり、同じ系列・同じ element_id が続くこと。
    #[test]
    fn stable_owner_and_path_retain_no_change_and_diff_lineage() {
        let revisions = LinuxObservationRevisions::new();
        let capture = |name| {
            tree(
                (0..8)
                    .map(|index| {
                        let mut captured = node(
                            &format!("/button/{index}"),
                            if index == 0 { name } else { "Unchanged" },
                        );
                        captured.element_index = Some(index);
                        captured
                    })
                    .collect(),
            )
        };
        let initial = revisions
            .observe(
                session(),
                10,
                20,
                5000,
                usize::MAX,
                &capture("Before"),
                &request(None),
            )
            .unwrap();
        assert_eq!(initial.mode, ObservationMode::Full);
        assert!(initial.stable_element_ids);

        let unchanged = revisions
            .observe(
                session(),
                10,
                20,
                5000,
                usize::MAX,
                &capture("Before"),
                &request(Some(initial.revision_id.clone())),
            )
            .unwrap();
        assert_eq!(unchanged.mode, ObservationMode::NoChange);

        let changed = revisions
            .observe(
                session(),
                10,
                20,
                5000,
                usize::MAX,
                &capture("After"),
                &request(Some(unchanged.revision_id)),
            )
            .unwrap();
        assert_eq!(changed.mode, ObservationMode::Diff);
        assert_eq!(changed.lineage_id, initial.lineage_id);
        assert_eq!(changed.nodes[0].element_id, initial.nodes[0].element_id);
    }

    // 【補足】ラベルと値が別の入力欄で、値の入力・空への消去が Diff として必ず見えること
    // （値の変化を見落とすとエージェントが入力結果を確認できない）。
    #[test]
    fn named_editable_changes_and_clearing_remain_visible() {
        let revisions = LinuxObservationRevisions::new();
        let mut captured = tree(
            (0..8)
                .map(|index| {
                    let mut item = node(&format!("/field/{index}"), "Name");
                    item.element_index = Some(index);
                    item.role = "entry".into();
                    item.value = Some(String::new());
                    item
                })
                .collect(),
        );
        let mut base = None;
        let mut element_id = None;
        for (value, mode) in [
            ("", ObservationMode::Full),
            ("prefix|X", ObservationMode::Diff),
            ("prefix|X", ObservationMode::NoChange),
            ("", ObservationMode::Diff),
        ] {
            captured.nodes[0].value = Some(value.into());
            let observation = revisions
                .observe(
                    session(),
                    10,
                    20,
                    5000,
                    usize::MAX,
                    &captured,
                    &request(base),
                )
                .unwrap();
            assert_eq!(observation.mode, mode);
            assert!(observation.nodes[0]
                .body
                .contains(&format!("value={value:?}")));
            if let Some(id) = &element_id {
                assert_eq!(&observation.nodes[0].element_id, id);
            }
            element_id = Some(observation.nodes[0].element_id.clone());
            base = Some(observation.revision_id);
        }
    }

    // 【補足】format_revision_body の書式検証。改行・引用符のエスケープ、disabled/selected、
    // 主アクション（activate）を除いた副アクションの表示、および各状態の変化で行が変わること。
    #[test]
    fn compact_rows_preserve_text_state_and_secondary_actions() {
        let mut control = node("/entry", "Line 1\n\"Line 2\"");
        control.role = "entry".into();
        control.value = control.name.clone();
        control.enabled = Some(false);
        control.selected = Some(true);
        control.actions = vec!["activate".into(), "showContextMenu".into()];
        let body = format_revision_body(&control);
        assert_eq!(
            body,
            "<entry> \"Line 1\\n\\\"Line 2\\\"\" disabled selected actions=[\"showContextMenu\"]"
        );
        let disabled = body.clone();
        control.enabled = Some(true);
        assert_ne!(format_revision_body(&control), disabled);
        let selected = format_revision_body(&control);
        control.selected = Some(false);
        assert_ne!(format_revision_body(&control), selected);
        let secondary = format_revision_body(&control);
        control.actions.pop();
        assert_ne!(format_revision_body(&control), secondary);
        assert_eq!(control.actions, ["activate"]);
    }

    // 【補足】projection::compact 適用後のツリーでも、静的テキストの変化が差分に現れ、
    // ボタン（操作番号 17）の element_id は変わらないこと。
    #[test]
    fn compact_static_text_changes_are_visible_without_remapping_controls() {
        let revisions = LinuxObservationRevisions::new();
        let capture = |message: &str| {
            let mut root = node("/window", "Dialog");
            root.role = "dialog".into();
            root.element_index = None;
            root.actions.clear();
            let mut text = node("/message", message);
            text.role = "label".into();
            text.element_index = None;
            text.actions.clear();
            text.depth = 1;
            let mut button = node("/ok", "OK");
            button.element_index = Some(17);
            button.depth = 1;
            tree(super::super::projection::compact(vec![root, text, button]))
        };
        let first = revisions
            .observe(session(), 10, 20, 50, 5, &capture("Saved"), &request(None))
            .unwrap();
        let unchanged = revisions
            .observe(
                session(),
                10,
                20,
                50,
                5,
                &capture("Saved"),
                &request(Some(first.revision_id.clone())),
            )
            .unwrap();
        assert_eq!(unchanged.mode, ObservationMode::NoChange);
        let changed = revisions
            .observe(
                session(),
                10,
                20,
                50,
                5,
                &capture("Failed to save"),
                &request(Some(unchanged.revision_id)),
            )
            .unwrap();
        assert!(changed.text.contains("Failed to save"));
        let control =
            |result: &cua_driver_core::observation_revision::ObservationRevisionResult| {
                result
                    .nodes
                    .iter()
                    .find(|node| node.actionable_index == Some(17))
                    .unwrap()
                    .element_id
            };
        assert_eq!(control(&first), control(&changed));
        assert!(changed
            .nodes
            .iter()
            .filter(|node| node.actionable_index.is_some())
            .all(|node| node.actionable_index == Some(17)));
    }

    // 【補足】提供元の変化（アプリ再起動）や不完全な取得では、差分を出さず理由付きの Full に倒すこと。
    #[test]
    fn owner_change_and_incomplete_capture_fail_closed() {
        let revisions = LinuxObservationRevisions::new();
        let initial = revisions
            .observe(
                session(),
                10,
                20,
                5000,
                usize::MAX,
                &tree(vec![node("/button", "Before")]),
                &request(None),
            )
            .unwrap();

        let mut restarted = node("/button", "After");
        restarted.identity.as_mut().unwrap().unique_owner = ":1.9".into();
        let provider_changed = revisions
            .observe(
                session(),
                10,
                20,
                5000,
                usize::MAX,
                &tree(vec![restarted]),
                &request(Some(initial.revision_id.clone())),
            )
            .unwrap();
        assert_eq!(provider_changed.mode, ObservationMode::Full);
        assert_eq!(
            provider_changed.full_resync_reason,
            Some(FullResyncReason::ProviderInvalidated)
        );
        assert!(!provider_changed.stable_element_ids);

        let mut incomplete = tree(vec![node("/button", "After")]);
        incomplete.complete = false;
        incomplete.truncated = true;
        let partial = revisions
            .observe(
                session(),
                10,
                20,
                5000,
                usize::MAX,
                &incomplete,
                &request(Some(initial.revision_id)),
            )
            .unwrap();
        assert_eq!(partial.mode, ObservationMode::Full);
        assert_eq!(
            partial.full_resync_reason,
            Some(FullResyncReason::CaptureIncomplete)
        );
        assert!(!partial.stable_element_ids);
    }

    // 【補足】X11 代替経路の結果を受けたら既存の AT-SPI 系列を破棄し、AT-SPI に戻っても新しい系列で始まること。
    #[test]
    fn x11_fallback_retires_the_previous_atspi_lineage() {
        let revisions = LinuxObservationRevisions::new();
        let initial = revisions
            .observe(
                session(),
                10,
                20,
                5000,
                usize::MAX,
                &tree(vec![node("/button", "Before")]),
                &request(None),
            )
            .unwrap();

        let mut x11 = tree(vec![node("/button", "Fallback")]);
        x11.backend = AtspiBackend::X11;
        let fallback = revisions
            .observe(
                session(),
                10,
                20,
                5000,
                usize::MAX,
                &x11,
                &request(Some(initial.revision_id.clone())),
            )
            .unwrap();
        assert_eq!(
            fallback.full_resync_reason,
            Some(FullResyncReason::UnsupportedBackend)
        );
        assert!(!fallback.stable_element_ids);

        let recovered = revisions
            .observe(
                session(),
                10,
                20,
                5000,
                usize::MAX,
                &tree(vec![node("/button", "Before")]),
                &request(Some(initial.revision_id)),
            )
            .unwrap();
        assert_eq!(recovered.mode, ObservationMode::Full);
        assert_ne!(recovered.lineage_id, initial.lineage_id);
    }
}
