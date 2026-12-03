use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

use cua_driver_core::observation_revision::{
    CapturedNode, FullResyncReason, ObservationLineage, ObservationRevisionRequest,
    ObservationRevisionResult, ObservationSessionIdentity,
};
use windows::core::Interface;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation, IUIAutomationElement};

use super::{format_app_revision_body, format_revision_body, UiaBackend, UiaNode, UiaTreeResult};

// 【補足】このファイルの役割: Windows 版「観測リビジョン（observation revision）」の管理。
// get_window_state ツールが UIA（UI Automation）で取得したアクセシビリティツリーを、
// 共通ロジック cua-driver-core/src/observation_revision.rs の ObservationLineage に渡し、
// 前回からの差分（Diff）/変化なし（NoChange）/全体（Full）のどれで返すかを決めてもらう。
// Windows 固有の仕事は「同じ UI 要素に毎回同じ安定 ID（stable id）を振ること」。
// UIA の RuntimeId を候補キーにし、IUIAutomation::CompareElements で本当に同一要素かを確認する。
// 呼び出し元: platform-windows/src/tools/impl_.rs（get_window_state 実装内の observe()、
// セッション終了時の clear_session()/clear_runtime()、ウィンドウ消失時の clear_target()）。

// 【補足】1 系列（lineage）あたり保持する過去リビジョン数。これより古い基点を指定されると
// Full で返す（BaseEvicted）。MAX_LINEAGES は同時に保持する系列数の上限で、超えたら
// 最も長く使われていない系列（LRU）から捨てる。メモリと COM 参照の保持量を抑えるため。
const RETAINED_REVISIONS: usize = 8;
const MAX_LINEAGES: usize = 64;

// 【補足】系列を特定するキー。セッション・プロセス ID・ウィンドウハンドル（HWND）・取得上限・
// シリアライザ/表示形式のバージョンが 1 つでも違えば別系列として扱う。
// bounded は「上限で打ち切られた取得か」。打ち切りの有無で差分の意味が変わるため別系列にする。
// derive(Hash, Eq) は Java の equals()/hashCode() 自動生成に相当し、HashMap のキーに使える。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct RevisionKey {
    session: ObservationSessionIdentity,
    pid: u32,
    hwnd: u64,
    max_elements: usize,
    max_depth: usize,
    bounded: bool,
    serializer_version: String,
    projection_version: String,
}

// 【補足】UIA 要素の COM ポインタを「参照カウントを 1 つ増やした状態」で保持するラッパー。
// 次回の観測で CompareElements に渡すため、ツリー取得側が要素を解放した後も生かしておく必要がある。
// usize で持つのは、生ポインタ型のままだとスレッド間で受け渡せない（Send でない）ため【推測】。
struct RetainedUiaElement(usize);

impl RetainedUiaElement {
    // 【補足】借用中のポインタから所有権付きの参照を作る手順:
    // 1. from_raw で COM オブジェクトを包むが、ManuallyDrop にして勝手に Release されないようにする（借りているだけなので）。
    // 2. clone() で AddRef（参照カウント +1）し、自分専用の参照を得る。
    // 3. mem::forget で Rust の自動解放を止め、生ポインタだけを保持する。解放は Drop 実装で行う。
    unsafe fn retain(ptr: usize) -> Result<Self, String> {
        if ptr == 0 {
            return Err("UIA element pointer is null".into());
        }
        let borrowed = std::mem::ManuallyDrop::new(IUIAutomationElement::from_raw(ptr as *mut _));
        let retained = (*borrowed).clone();
        let retained_ptr = retained.as_raw() as usize;
        std::mem::forget(retained);
        Ok(Self(retained_ptr))
    }

    fn as_ptr(&self) -> usize {
        self.0
    }
}

// 【補足】Drop は Java の try-with-resources の close() に近い後片付け。from_raw で包み直して
// すぐ drop することで COM の Release（参照カウント -1）を呼ぶ。
impl Drop for RetainedUiaElement {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe { drop(IUIAutomationElement::from_raw(self.0 as *mut _)) };
        }
    }
}

// 【補足】前回観測時の要素 1 つ分。stable_id はエージェントに見せた安定 ID、
// element は次回 CompareElements するために保持している COM 要素。
struct NativeIdentity {
    stable_id: u64,
    element: RetainedUiaElement,
}

// 【補足】1 系列の状態。revision は共通のリビジョン管理（型引数 u64 = 安定 ID を同一性キーに使う）、
// identities は「RuntimeId → 前回の安定 ID と要素」の表、next_native_identity は次に払い出す安定 ID。
struct WindowsLineage {
    revision: ObservationLineage<u64>,
    identities: HashMap<Vec<i32>, NativeIdentity>,
    next_native_identity: u64,
}

impl WindowsLineage {
    fn new(lineage_id: String, app_context: bool) -> Result<Self, String> {
        Ok(Self {
            revision: ObservationLineage::new(lineage_id, RETAINED_REVISIONS)
                .map(|lineage| {
                    if app_context {
                        lineage.for_app()
                    } else {
                        lineage
                    }
                })
                .map_err(|error| error.to_string())?,
            identities: HashMap::new(),
            next_native_identity: 0,
        })
    }
}

// 【補足】ストアに入れる系列のエントリ。state を Arc<Mutex<...>>（共有所有＋排他ロック）にしているのは、
// ストア全体のロックを外した後でも、この系列だけをロックして時間のかかる COM 比較を行うため。
struct WindowsLineageEntry {
    lineage_id: String,
    state: Arc<Mutex<WindowsLineage>>,
}

impl WindowsLineageEntry {
    fn new(app_context: bool) -> Result<Self, String> {
        let lineage_id = format!("l_{}", uuid::Uuid::new_v4().simple());
        Ok(Self {
            state: Arc::new(Mutex::new(WindowsLineage::new(
                lineage_id.clone(),
                app_context,
            )?)),
            lineage_id,
        })
    }
}

// 【補足】全系列の入れ物。lineages が本体、lru は使用順（先頭が最も古い）を記録するキュー。
#[derive(Default)]
struct RevisionStore {
    lineages: HashMap<RevisionKey, WindowsLineageEntry>,
    lru: VecDeque<RevisionKey>,
}

impl RevisionStore {
    // 【補足】key を「最近使った」として LRU キューの末尾へ移す。
    fn touch(&mut self, key: &RevisionKey) {
        self.lru.retain(|candidate| candidate != key);
        self.lru.push_back(key.clone());
    }

    // 【補足】新しい系列を追加する前に呼び、上限に達していれば古い順に追い出して空きを作る。
    fn ensure_capacity(&mut self) {
        while self.lineages.len() >= MAX_LINEAGES {
            let Some(key) = self.lru.pop_front() else {
                break;
            };
            self.remove(&key);
        }
    }

    // 【補足】系列を削除し、その系列向けに発行済みの要素トークン（element_token）も無効化する。
    // これをしないと、捨てた系列のトークンでクリック等を指示されたときに古い要素を指してしまう。
    fn remove(&mut self, key: &RevisionKey) {
        self.lru.retain(|candidate| candidate != key);
        if let Some(lineage) = self.lineages.remove(key) {
            cua_driver_core::observation_revision::revision_tokens()
                .clear_lineage(&lineage.lineage_id);
        }
    }

    // 【補足】ロックを外している間に同じキーの系列が作り直されている可能性がある。
    // Arc::ptr_eq（同一インスタンスか＝Java の == 参照比較）で確認し、自分が扱っていた系列のときだけ消す。
    fn remove_if_current(&mut self, key: &RevisionKey, state: &Arc<Mutex<WindowsLineage>>) {
        if self
            .lineages
            .get(key)
            .is_some_and(|entry| Arc::ptr_eq(&entry.state, state))
        {
            self.remove(key);
        }
    }
}

// 【補足】外部（tools/impl_.rs の状態構造体）に公開される入口。全系列を 1 つの Mutex で守る。
pub struct WindowsObservationRevisions {
    store: Mutex<RevisionStore>,
}

impl WindowsObservationRevisions {
    pub fn new() -> Self {
        Self {
            store: Mutex::new(RevisionStore::default()),
        }
    }

    // 【補足】observe(): 取得済みツリー（tree）を受け取り、差分/全体の応答を作る。処理の流れ:
    // 1. 系列キーを作る。打ち切り有無（bounded）だけが違う反対側の系列は古い前提になるので削除。
    // 2. MSAA（旧 API）バックエンドや取得が不完全な場合は安定 ID を保証できないので、
    //    系列を捨てて一時的な Full（transient_full）を返す。
    // 3. 各ノードの RuntimeId を集め、COM（UIA）を初期化して比較用の IUIAutomation を作る。
    // 4. ストアのロック内で系列を取得/新規作成し、ストアのロックはすぐ外す。
    // 5. 系列だけをロックし、前回の RuntimeId と一致する要素を CompareElements で確認して安定 ID を決める。
    // 6. 共通の ObservationLineage に渡して Diff/NoChange/Full を決めてもらう。
    // 7. 次回用に「RuntimeId → 安定 ID・要素」の表を更新し、系列がまだ有効なら結果を返す。
    #[allow(clippy::too_many_arguments)]
    pub fn observe(
        &self,
        session: ObservationSessionIdentity,
        pid: u32,
        hwnd: u64,
        max_elements: usize,
        max_depth: usize,
        tree: &UiaTreeResult,
        request: &ObservationRevisionRequest,
    ) -> Result<ObservationRevisionResult, String> {
        let key = RevisionKey {
            session,
            pid,
            hwnd,
            max_elements,
            max_depth,
            bounded: tree.truncated,
            serializer_version: request.serializer_version.clone(),
            projection_version: request.projection_version.clone(),
        };

        // 【補足】`..key.clone()` は構造体更新構文。bounded 以外は key と同じ値で埋める（Java にはない書き方）。
        self.store.lock().unwrap().remove(&RevisionKey {
            bounded: !key.bounded,
            ..key.clone()
        });
        if tree.backend == UiaBackend::Msaa {
            self.store.lock().unwrap().remove(&key);
            return transient_full(&tree.nodes, FullResyncReason::UnsupportedBackend, request);
        }
        if !tree.read_complete() {
            self.store.lock().unwrap().remove(&key);
            return transient_full(&tree.nodes, FullResyncReason::CaptureIncomplete, request);
        }

        // 【補足】element_ptr が 0（COM 要素を持たないノード）は比較できないので、RuntimeId を None 扱いにする。
        let runtime_ids = tree
            .nodes
            .iter()
            .map(|node| {
                if node.element_ptr == 0 {
                    None
                } else {
                    node.runtime_id.clone()
                }
            })
            .collect::<Vec<_>>();
        let runtime_id_counts = runtime_id_counts(&runtime_ids);

        // 【補足】このスレッドで COM を MTA（マルチスレッド）として初期化する。既に初期化済みでもよいので結果は無視する。
        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        let automation: IUIAutomation = match unsafe {
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
        } {
            Ok(automation) => automation,
            Err(error) => {
                self.store.lock().unwrap().remove(&key);
                tracing::debug!(target: "uia", "UIA comparison initialization failed: {error}");
                return transient_full(&tree.nodes, FullResyncReason::ProviderInvalidated, request);
            }
        };

        // 【補足】ブロック式 `{ ... }` の最後の値が lineage_state になる。ストアのロック（store）はブロックを抜けると解放される。
        // projection_version がアプリ単位表示（APP_ACCESSIBILITY_PROJECTION_VERSION）なら for_app() 版の系列を作る。
        let lineage_state = {
            let mut store = self.store.lock().unwrap();
            if !store.lineages.contains_key(&key) {
                store.ensure_capacity();
                store
                    .lineages
                    .insert(key.clone(), WindowsLineageEntry::new(request.projection_version == cua_driver_core::observation_revision::APP_ACCESSIBILITY_PROJECTION_VERSION)?);
            }
            store.touch(&key);
            store
                .lineages
                .get(&key)
                .expect("inserted above")
                .state
                .clone()
        };
        // UIA provider calls can block. Serialize only this lineage while
        // comparing native elements so target/session cleanup and unrelated
        // observations never wait on a provider-owned COM call.
        // UIA プロバイダーの呼び出しはブロックすることがある。ネイティブ要素の
        // 比較はこの系統だけで直列化し、対象やセッションの後片付け、
        // 無関係な観測がプロバイダー側の COM 呼び出しを待たないようにする。
        let mut lineage = lineage_state.lock().unwrap();

        // 【補足】前回の表から「RuntimeId → 安定 ID」と「RuntimeId → 保持中の要素ポインタ」を取り出す。
        // reconcile_runtime_ids に渡すクロージャ（Java のラムダ相当）の中から lineage を借用できないため、先に複製している【推測】。
        let previous = lineage
            .identities
            .iter()
            .map(|(runtime_id, identity)| (runtime_id.clone(), identity.stable_id))
            .collect::<HashMap<_, _>>();
        let previous_ptrs = lineage
            .identities
            .iter()
            .map(|(runtime_id, identity)| (runtime_id.clone(), identity.element.as_ptr()))
            .collect::<HashMap<_, _>>();
        let stable_ids = reconcile_runtime_ids(
            &previous,
            &runtime_ids,
            &mut lineage.next_native_identity,
            |runtime_id, current_index| {
                let previous_ptr = previous_ptrs
                    .get(runtime_id)
                    .expect("candidate came from identities");
                compare_elements(
                    &automation,
                    *previous_ptr,
                    tree.nodes[current_index].element_ptr,
                )
            },
        );

        // 【補足】共通ロジックへ渡す入力（CapturedNode）を作る。identity に安定 ID、body に表示用 1 行テキストを入れる。
        let captured = tree
            .nodes
            .iter()
            .zip(stable_ids.iter().copied())
            .map(|(node, identity)| CapturedNode {
                identity,
                depth: node.depth,
                body: if request.projection_version
                    == cua_driver_core::observation_revision::APP_ACCESSIBILITY_PROJECTION_VERSION
                {
                    format_app_revision_body(node)
                } else {
                    format_revision_body(node)
                },
                actionable_index: node.element_index,
            })
            .collect::<Vec<_>>();
        // 【補足】Full を強制する理由。表示形式の変更による再同期理由を優先し、なければ force_full 指定なら Requested。
        // truncated（上限で打ち切り）なら observe_bounded を使い、削除を誤って差分として伝えないようにする。
        let forced_reason =
            cua_driver_core::observation_revision::requested_format_resync_reason(request)
                .or_else(|| request.force_full.then_some(FullResyncReason::Requested));
        let observed = if tree.truncated {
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
        };
        let result = match observed {
            Ok(result) => result,
            Err(error) => {
                drop(lineage);
                self.store
                    .lock()
                    .unwrap()
                    .remove_if_current(&key, &lineage_state);
                return Err(error.to_string());
            }
        };

        // 【補足】次回の比較用に表を作り直す。RuntimeId がない・重複している・要素を保持できないノードは
        // 次回同一性を確認できないので登録しない（次回は新しい安定 ID が振られる）。
        let mut next_identities = HashMap::with_capacity(tree.nodes.len());
        for ((node, runtime_id), stable_id) in tree.nodes.iter().zip(runtime_ids).zip(stable_ids) {
            let Some(runtime_id) = runtime_id else {
                continue;
            };
            if runtime_id_counts.get(&runtime_id) != Some(&1) {
                continue;
            }
            let Ok(element) = (unsafe { RetainedUiaElement::retain(node.element_ptr) }) else {
                continue;
            };
            next_identities.insert(runtime_id, NativeIdentity { stable_id, element });
        }
        lineage.identities = next_identities;
        drop(lineage);
        // 【補足】系列ロック中に clear_* などで系列が捨てられていたら、この結果の ID やトークンは無効になる。
        // その場合は保持しない一時的な Full を返し直す。
        let still_current = {
            let mut store = self.store.lock().unwrap();
            let current = store
                .lineages
                .get(&key)
                .is_some_and(|entry| Arc::ptr_eq(&entry.state, &lineage_state));
            if current {
                store.touch(&key);
            }
            current
        };
        if !still_current {
            return transient_full(&tree.nodes, FullResyncReason::ProviderInvalidated, request);
        }
        Ok(result)
    }

    // 【補足】clear_* はセッション終了・ランタイム終了・対象ウィンドウ消失時に tools/impl_.rs から呼ばれ、
    // 該当する系列（と発行済みトークン）をまとめて破棄する。
    pub fn clear_session(&self, session_id: &str) {
        self.clear_where(|key| key.session.session_id == session_id);
    }

    pub fn clear_runtime(&self, runtime_scope: &str) {
        self.clear_where(|key| key.session.runtime_scope == runtime_scope);
    }

    pub fn clear_target(&self, pid: u32, hwnd: u64) {
        self.clear_where(|key| key.pid == pid && key.hwnd == hwnd);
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

impl Default for WindowsObservationRevisions {
    fn default() -> Self {
        Self::new()
    }
}

// 【補足】安定 ID を保証できないときの応答を作る。その場限りの系列を新規作成し、
// ノードの並び順をそのまま ID にして、保持しない Full（observe_unretained_full）を返す。
// 系列はストアに登録しないので、次回はこの結果を基点にした差分は作られない。
fn transient_full(
    nodes: &[UiaNode],
    reason: FullResyncReason,
    request: &ObservationRevisionRequest,
) -> Result<ObservationRevisionResult, String> {
    let captured = nodes
        .iter()
        .enumerate()
        .map(|(identity, node)| CapturedNode {
            identity,
            depth: node.depth,
            body: if request.projection_version
                == cua_driver_core::observation_revision::APP_ACCESSIBILITY_PROJECTION_VERSION
            {
                format_app_revision_body(node)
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
    if request.projection_version
        == cua_driver_core::observation_revision::APP_ACCESSIBILITY_PROJECTION_VERSION
    {
        lineage = lineage.for_app();
    }
    lineage
        .observe_unretained_full(captured, reason)
        .map_err(|error| error.to_string())
}

// 【補足】前回保持した要素と今回の要素が同じ UI 要素かを UIA に問い合わせる。
// 両ポインタとも借用なので ManuallyDrop で包み、比較後に Release されないようにしている。
fn compare_elements(
    automation: &IUIAutomation,
    previous_ptr: usize,
    current_ptr: usize,
) -> Result<bool, String> {
    if previous_ptr == 0 || current_ptr == 0 {
        return Err("UIA comparison received a null element".into());
    }
    unsafe {
        let previous =
            std::mem::ManuallyDrop::new(IUIAutomationElement::from_raw(previous_ptr as *mut _));
        let current =
            std::mem::ManuallyDrop::new(IUIAutomationElement::from_raw(current_ptr as *mut _));
        automation
            .CompareElements(&*previous, &*current)
            .map(|same| same.as_bool())
            .map_err(|error| error.to_string())
    }
}

// 【補足】RuntimeId ごとの出現回数を数える。2 回以上出る ID は曖昧なので安定 ID のキーに使わない。
fn runtime_id_counts(runtime_ids: &[Option<Vec<i32>>]) -> HashMap<Vec<i32>, usize> {
    let mut counts = HashMap::new();
    for runtime_id in runtime_ids.iter().flatten() {
        *counts.entry(runtime_id.clone()).or_insert(0) += 1;
    }
    counts
}

// 【補足】今回の各ノードに安定 ID を割り当てる。ルール:
// - RuntimeId が無い/重複 → 新しい ID を払い出す。
// - 前回に同じ RuntimeId があり、compare が true → 前回の ID を引き継ぐ。
// - compare が false（同じ RuntimeId でも別要素に再生成された）やエラー → 新しい ID。
// 例: 前回 {[1]→4, [2]→5}、今回 [[2],[3],[1]] で比較がすべて true → [5, 6, 4]。
// RuntimeId は要素が作り直されると再利用されることがあるため、ID 一致だけでは信用せず実物で確認する。
fn reconcile_runtime_ids(
    previous: &HashMap<Vec<i32>, u64>,
    current: &[Option<Vec<i32>>],
    next_identity: &mut u64,
    mut compare: impl FnMut(&[i32], usize) -> Result<bool, String>,
) -> Vec<u64> {
    let counts = runtime_id_counts(current);
    current
        .iter()
        .enumerate()
        .map(|(index, runtime_id)| {
            if let Some(runtime_id) = runtime_id {
                if counts.get(runtime_id) != Some(&1) {
                    let stable_id = *next_identity;
                    *next_identity += 1;
                    return stable_id;
                }
                if let Some(stable_id) = previous.get(runtime_id) {
                    match compare(runtime_id, index) {
                        Ok(true) => return *stable_id,
                        Ok(false) => {}
                        Err(error) => {
                            tracing::debug!(
                                target: "uia",
                                "CompareElements failed for one node; replacing its identity: {error}"
                            );
                        }
                    }
                }
            }
            let stable_id = *next_identity;
            *next_identity += 1;
            stable_id
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    // 【補足】件数/深さ上限による打ち切り「だけ」なら完全な読み取りとみなし、
    // プロバイダー無応答などが混じれば不完全とみなすことを検証する。
    fn only_budget_truncation_is_a_complete_read() {
        let mut tree = UiaTreeResult {
            tree_markdown: String::new(),
            nodes: vec![],
            backend: UiaBackend::Uia,
            complete: false,
            truncated: true,
            incomplete_notes: vec!["uia_max_elements_reached".into()],
        };
        assert!(tree.read_complete());
        tree.incomplete_notes.push("provider_unresponsive".into());
        assert!(!tree.read_complete());
        tree.incomplete_notes.clear();
        assert!(!tree.read_complete());
    }

    #[test]
    // 【補足】取得が不完全（タイムアウト）なら既存の系列を捨て、CaptureIncomplete 理由の Full を返し、
    // 安定 ID ではない（stable_element_ids=false）ことを検証する。古い系列が残ると誤った差分の基点になるため。
    fn incomplete_capture_evicts_the_current_lineage() {
        let revisions = WindowsObservationRevisions::new();
        let session = ObservationSessionIdentity {
            runtime_scope: "runtime".into(),
            session_id: "session".into(),
            transport_session_id: "transport".into(),
        };
        let request = ObservationRevisionRequest {
            version: 1,
            serializer_version: "serializer".into(),
            projection_version: "projection".into(),
            base_revision_id: None,
            force_full: false,
        };
        let key = RevisionKey {
            session: session.clone(),
            pid: 42,
            hwnd: 7,
            max_elements: 100,
            max_depth: 10,
            bounded: false,
            serializer_version: request.serializer_version.clone(),
            projection_version: request.projection_version.clone(),
        };
        {
            let mut store = revisions.store.lock().unwrap();
            store
                .lineages
                .insert(key.clone(), WindowsLineageEntry::new(false).unwrap());
            store.touch(&key);
        }
        let tree = UiaTreeResult {
            tree_markdown: "button".into(),
            nodes: vec![UiaNode {
                element_index: Some(0),
                control_type: "Button".into(),
                name: Some("Retry".into()),
                value: None,
                automation_id: Some("retry".into()),
                help_text: None,
                actions: vec!["invoke".into()],
                runtime_id: Some(vec![1]),
                enabled: Some(true),
                selected: None,
                element_ptr: 0,
                center_x: 0,
                center_y: 0,
                rect: None,
                msaa_role: None,
                depth: 0,
                parent_element_index: None,
                in_web_content: false,
            }],
            backend: UiaBackend::Uia,
            complete: false,
            truncated: false,
            incomplete_notes: vec!["provider timed out".into()],
        };

        let result = revisions
            .observe(session, 42, 7, 100, 10, &tree, &request)
            .unwrap();

        assert_eq!(
            result.full_resync_reason,
            Some(FullResyncReason::CaptureIncomplete)
        );
        assert!(!result.stable_element_ids);
        assert!(!revisions.store.lock().unwrap().lineages.contains_key(&key));
    }

    #[test]
    // 【補足】RuntimeId が一致しても CompareElements が false なら、ID を引き継がず新しい ID を振ることを検証する。
    // compare 引数にクロージャを渡して COM を使わずにテストしている。
    fn runtime_id_candidate_requires_native_confirmation() {
        let previous = HashMap::from([(vec![1, 2], 9)]);
        let mut next = 10;
        let same =
            reconcile_runtime_ids(&previous, &[Some(vec![1, 2])], &mut next, |_, _| Ok(true));
        assert_eq!(same, vec![9]);
        assert_eq!(next, 10);

        let recreated =
            reconcile_runtime_ids(&previous, &[Some(vec![1, 2])], &mut next, |_, _| Ok(false));
        assert_eq!(recreated, vec![10]);
        assert_eq!(next, 11);
    }

    #[test]
    // 【補足】要素の挿入や並び替えがあっても、確認済みの既存要素は元の ID を保つことを検証する。
    fn insertion_and_reorder_keep_confirmed_existing_identities() {
        let previous = HashMap::from([(vec![1], 4), (vec![2], 5)]);
        let mut next = 6;
        let identities = reconcile_runtime_ids(
            &previous,
            &[Some(vec![2]), Some(vec![3]), Some(vec![1])],
            &mut next,
            |_, _| Ok(true),
        );
        assert_eq!(identities, vec![5, 6, 4]);
        assert_eq!(next, 7);
    }

    #[test]
    // 【補足】RuntimeId が無い・重複するノードや、比較がエラーになったノードだけが新しい ID になり、
    // 他のノード（[2]→5）は影響を受けないことを検証する。
    fn unavailable_or_ambiguous_identities_are_replaced_locally() {
        let previous = HashMap::from([(vec![1], 4), (vec![2], 5)]);
        let mut next = 6;
        assert_eq!(
            reconcile_runtime_ids(
                &previous,
                &[Some(vec![1]), None, Some(vec![1]), Some(vec![2])],
                &mut next,
                |_, _| Ok(true),
            ),
            vec![6, 7, 8, 5]
        );
        assert_eq!(next, 9);

        assert_eq!(
            reconcile_runtime_ids(&previous, &[Some(vec![1])], &mut next, |_, _| Err(
                "provider disconnected".into()
            ),),
            vec![9]
        );
        assert_eq!(next, 10);
    }
}
