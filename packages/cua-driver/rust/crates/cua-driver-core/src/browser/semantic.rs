//! Deterministic semantic browser snapshots.
//!
//! The collector joins Chrome's accessibility tree with pierced DOM metadata
//! and layout snapshot evidence. Accessibility supplies readable semantics,
//! DOM backend ids preserve exact mutation capabilities, and layout evidence
//! keeps hidden retained application state from displacing the active view.
//!
//! 同じ入力から一定の結果が得られる、意味情報に基づくブラウザーのスナップショット。
//!
//! Chrome のアクセシビリティツリーと、境界をまたいで取得した DOM メタデータ、
//! レイアウトスナップショットの情報を結び付ける。アクセシビリティは人が読める意味情報を、
//! DOM のバックエンド ID は正確な対象を変更する機能を提供する。レイアウトを参照する
//! ことで、保持されている非表示のアプリ状態が、現在表示中の内容に取って代わるのを防ぐ。

// 【補足】このファイルの役割: AI エージェントに渡す「ページの意味的な要約（セマンティックスナップショット）」を作る純粋関数群。
// CDP から取った 3 種類の生データを突き合わせ、操作可能な要素の一覧とアウトライン文字列を作る:
//   - DOM（DOM.getDocument の pierce 結果）→ build_dom_index(): タグ・属性・親子・フレーム ID・静的な非表示判定
//   - レイアウト（DOMSnapshot.captureSnapshot）→ build_layout_index(): 矩形・計算済みスタイル・描画順
//   - ビューポート（Page.getLayoutMetrics）→ parse_viewport()
//   - アクセシビリティツリー（Accessibility.getFullAXTree）→ compose_accessibility_tree() で上記と合成
// - 呼び出し元: engine.rs の collect_semantic_session() が索引を作って合成し、
//   get_browser_state 系の処理が SemanticDocument::page() でページ分割した結果をエージェントへ返す。
//   store.rs は SemanticDocument を保持し、ref（`p<snapshot>:<index>`）から要素を引けるようにする。
// - 「決定的（deterministic）」= 同じ入力なら常に同じ順序・同じ出力になるよう、BTreeMap や安定ソートを使っている。

use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::Value;

use super::store::{BrowserActionKind, BrowserVisibility, FrameRef, RefEntry};

// 【補足】DOMSnapshot.captureSnapshot に要求する計算済みスタイルの一覧。CDP は styles を「この配列と同じ順序の
// 文字列テーブル上のインデックス」で返すため、build_layout_index() はこの順序に依存して zip で名前を対応付ける。
// 順序を変えると可視性判定（display/visibility/opacity）や遮蔽判定（position/pointer-events）が壊れる点に注意。
pub(crate) const SEMANTIC_COMPUTED_STYLES: &[&str] = &[
    "display",
    "visibility",
    "opacity",
    "pointer-events",
    "cursor",
    "position",
    "z-index",
    "overflow-x",
    "overflow-y",
];
// 【補足】1 ページあたりに返すノード数の既定値（LLM のコンテキストを圧迫しないための上限）。
// NEAR_VIEWPORT_MARGIN は「画面外だが近い（1000px 以内）」と判定する余白。MAX_SEMANTIC_TEXT_CHARS は名前・値の最大文字数。
pub(crate) const DEFAULT_SEMANTIC_NODE_BUDGET: usize = 300;
const NEAR_VIEWPORT_MARGIN: f64 = 1_000.0;
const MAX_SEMANTIC_TEXT_CHARS: usize = 1_000;

// 【補足】CSS ピクセル単位の矩形。CDP の [x, y, width, height] 配列から作る。
#[derive(Debug, Clone, Copy, PartialEq)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn from_value(value: &Value) -> Option<Self> {
        let values = value.as_array()?;
        Some(Self {
            x: values.first()?.as_f64()?,
            y: values.get(1)?.as_f64()?,
            width: values.get(2)?.as_f64()?,
            height: values.get(3)?.as_f64()?,
        })
    }

    fn has_area(self) -> bool {
        self.width > 0.0 && self.height > 0.0
    }

    fn intersects(self, other: Self) -> bool {
        self.x < other.x + other.width
            && self.x + self.width > other.x
            && self.y < other.y + other.height
            && self.y + self.height > other.y
    }

    fn expanded(self, margin: f64) -> Self {
        Self {
            x: self.x - margin,
            y: self.y - margin,
            width: self.width + margin * 2.0,
            height: self.height + margin * 2.0,
        }
    }

    // 【補足】self が other を完全に包含するか（遮蔽判定で使う）。intersects は一部でも重なるか。
    fn covers(self, other: Self) -> bool {
        self.x <= other.x
            && self.y <= other.y
            && self.x + self.width >= other.x + other.width
            && self.y + self.height >= other.y + other.height
    }
}

// 【補足】DOM ノード 1 つ分のメタデータ。order は文書順（深さ優先の出現順）、css_hidden は hidden 属性・aria-hidden・
// インライン style による静的な非表示（祖先から継承）、frame_id は所属フレーム（iframe の contentDocument で切り替わる）。
#[derive(Debug, Clone, Default)]
struct DomMeta {
    tag: String,
    attrs: HashMap<String, String>,
    order: usize,
    css_hidden: bool,
    parent_backend_node_id: Option<i64>,
    frame_id: Option<String>,
}

// 【補足】backendNodeId → DomMeta の索引。css_hidden_count は「自分自身が非表示の起点になった要素」の数（省略数の報告用）。
#[derive(Debug, Clone, Default)]
pub(crate) struct DomIndex {
    nodes: HashMap<i64, DomMeta>,
    pub(crate) css_hidden_count: usize,
}

// 【補足】レイアウト情報。bounds は要素の矩形、client_rect / scroll_rect は表示領域とスクロール可能領域
// （scroll が client より大きければスクロール可能）、paint_order は描画順（大きいほど手前に描かれる）。
#[derive(Debug, Clone, Default)]
struct LayoutMeta {
    bounds: Option<Rect>,
    client_rect: Option<Rect>,
    scroll_rect: Option<Rect>,
    styles: HashMap<String, String>,
    paint_order: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct LayoutIndex {
    nodes: HashMap<i64, LayoutMeta>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct Viewport {
    rect: Option<Rect>,
}

// 【補足】エージェントに見せる要素 1 つ。ax_id はアクセシビリティノード ID（DOM から補ったものは `dom-<id>`）、
// backend_node_id は操作時に使う DOM ノード ID、role/name/value/states は意味情報、actions は許可される操作の種類
// （Click/Type/Upload/Pointer/Scroll）、visibility は画面上の見え方の分類。
#[derive(Debug, Clone)]
pub(crate) struct SemanticNode {
    pub(crate) ax_id: String,
    pub(crate) parent_ax_id: Option<String>,
    pub(crate) child_ax_ids: Vec<String>,
    pub(crate) backend_node_id: Option<i64>,
    pub(crate) role: String,
    pub(crate) name: Option<String>,
    pub(crate) value: Option<String>,
    pub(crate) states: BTreeMap<String, Value>,
    pub(crate) frame: FrameRef,
    pub(crate) visibility: BrowserVisibility,
    pub(crate) actions: Vec<BrowserActionKind>,
    pub(crate) document_order: usize,
}

impl SemanticNode {
    // 【補足】store.rs の RefEntry（ref から引ける操作対象情報）に変換する。DOM ノードがなければ操作できないので None。
    // semantic: true にすることで、pointer.rs 等が「宣言された actions の範囲内でのみ操作可」と判断する。
    pub(crate) fn to_ref_entry(&self) -> Option<RefEntry> {
        let backend_node_id = self.backend_node_id?;
        Some(RefEntry {
            backend_node_id,
            node_name: self.role.clone(),
            label: self.name.clone(),
            actions: self.actions.clone(),
            visibility: Some(self.visibility),
            semantic: true,
            frame: self.frame.clone(),
        })
    }
}

// 【補足】結果から省いた要素の内訳。エージェントに「見えていない要素がこれだけある」ことを知らせ、
// スクロールや次ページ取得（next_offset）を判断させるため。budget はページ上限で切り捨てた数。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct OmissionCounts {
    pub(crate) css_hidden: usize,
    pub(crate) offscreen: usize,
    pub(crate) page_occluded: usize,
    pub(crate) no_layout: usize,
    pub(crate) unknown: usize,
    pub(crate) budget: usize,
    pub(crate) unprovable_frame: usize,
}

// 【補足】page() の結果。outline はインデント付きテキスト（例: `- button "Reply"`）、selected は今回のページの要素、
// next_offset は続きがある場合の次の開始位置（Java でいうページングのカーソル）。
#[derive(Debug, Clone)]
pub(crate) struct SemanticPage {
    pub(crate) outline: String,
    pub(crate) selected: Vec<SemanticNode>,
    pub(crate) selected_nodes: usize,
    pub(crate) total_nodes: usize,
    pub(crate) next_offset: Option<usize>,
    pub(crate) omissions: OmissionCounts,
}

// 【補足】1 回のスナップショットで集めた全ノード。complete は収集が完全だったか（AX ツリーが取れなかった等で false）。
#[derive(Debug, Clone, Default)]
pub(crate) struct SemanticDocument {
    pub(crate) nodes: Vec<SemanticNode>,
    pub(crate) css_hidden_dom_count: usize,
    pub(crate) unprovable_frame_count: usize,
    pub(crate) complete: bool,
}

impl SemanticDocument {
    // 【補足】別フレーム（iframe / OOPIF）の文書を連結する。文書順が重複しないよう other の document_order をずらし、
    // 省略数は合算、complete は両方 true のときだけ true（最初が空なら other の値を引き継ぐ）。
    pub(crate) fn extend(&mut self, mut other: Self) {
        let was_empty = self.nodes.is_empty();
        let offset = self.nodes.len();
        for node in &mut other.nodes {
            node.document_order += offset;
        }
        self.nodes.extend(other.nodes);
        self.css_hidden_dom_count += other.css_hidden_dom_count;
        self.unprovable_frame_count += other.unprovable_frame_count;
        self.complete = if was_empty {
            other.complete
        } else {
            self.complete && other.complete
        };
    }

    // 【補足】ノード一覧から 1 ページ分を選ぶ。手順:
    //   1. scoped_indices(): scope（指定要素の子孫）と query（検索語）で候補を絞る。
    //   2. CSS で非表示・他要素に覆われた要素を除外する。
    //   3. 並べ替え: クエリ一致度（降順）→ rank()（フォーカス・ダイアログ > 画面内の操作可能要素 > ...）→ 文書順。
    //   4. offset から budget 件を切り出し、アウトライン表示用に祖先ノードも加えて描画する。
    //   5. 省略数（可視性別・予算超過）と next_offset を計算する。
    pub(crate) fn page(
        &self,
        offset: usize,
        budget: usize,
        query: Option<&str>,
        scope_backend_node_id: Option<i64>,
    ) -> SemanticPage {
        let mut candidates = scoped_indices(&self.nodes, query, scope_backend_node_id);
        candidates.retain(|idx| {
            !matches!(
                self.nodes[*idx].visibility,
                BrowserVisibility::CssHidden | BrowserVisibility::PageOccluded
            )
        });
        candidates.sort_by_key(|idx| {
            (
                Reverse(query.map_or(0, |query| query_score(&self.nodes[*idx], query))),
                rank(&self.nodes[*idx]),
                self.nodes[*idx].document_order,
            )
        });

        let start = offset.min(candidates.len());
        let end = (start + budget.max(1)).min(candidates.len());
        let page_slice = &candidates[start..end];
        let selected = with_ancestors(&self.nodes, page_slice);
        let outline = render_outline(&self.nodes, &selected);
        let selected_nodes = page_slice
            .iter()
            .map(|idx| self.nodes[*idx].clone())
            .collect::<Vec<_>>();
        let semantic_css_hidden = self
            .nodes
            .iter()
            .filter(|node| node.visibility == BrowserVisibility::CssHidden)
            .count();
        let mut omissions = OmissionCounts {
            css_hidden: self.css_hidden_dom_count.max(semantic_css_hidden),
            unprovable_frame: self.unprovable_frame_count,
            ..Default::default()
        };
        for node in &self.nodes {
            match node.visibility {
                BrowserVisibility::CssHidden => {}
                BrowserVisibility::Offscreen => omissions.offscreen += 1,
                BrowserVisibility::PageOccluded => omissions.page_occluded += 1,
                BrowserVisibility::NoLayout => omissions.no_layout += 1,
                BrowserVisibility::Unknown => omissions.unknown += 1,
                BrowserVisibility::InViewport | BrowserVisibility::NearViewport => {}
            }
        }
        omissions.budget = candidates.len().saturating_sub(end);

        SemanticPage {
            outline,
            selected: selected_nodes,
            selected_nodes: page_slice.len(),
            total_nodes: candidates.len(),
            next_offset: (end < candidates.len()).then_some(end),
            omissions,
        }
    }
}

// 【補足】DOM の親子関係の判定。visited は循環（壊れた入力）で無限ループしないための保険。
// shares_dom_branch は「片方がもう片方の祖先」か（遮蔽判定で、自分の親コンテナを覆いとみなさないため）。
impl DomIndex {
    fn is_ancestor_of(&self, ancestor: i64, mut descendant: i64) -> bool {
        let mut visited = HashSet::new();
        while visited.insert(descendant) {
            let Some(parent) = self
                .nodes
                .get(&descendant)
                .and_then(|node| node.parent_backend_node_id)
            else {
                return false;
            };
            if parent == ancestor {
                return true;
            }
            descendant = parent;
        }
        false
    }

    fn shares_dom_branch(&self, left: i64, right: i64) -> bool {
        self.is_ancestor_of(left, right) || self.is_ancestor_of(right, left)
    }
}

// 【補足】DOM ツリー（JSON）を深さ優先で走査して DomIndex を作る。内部関数 walk() を再帰的に呼ぶ:
//   - nodeType 9（Document）ならそのノードの frameId を所属フレームとし、以下に継承する。
//   - 非表示は祖先から継承（親が非表示なら子も非表示）。
//   - 子要素 → shadowRoots（user-agent のもの＝ブラウザー内部の部品は除外）→ contentDocument（同一プロセス iframe）の順に辿る。
//   - backendNodeId を持たないノードは索引に入れず、子から見た親 ID には一つ上の祖先の ID をそのまま渡す。
pub(crate) fn build_dom_index(root: &Value) -> DomIndex {
    fn walk(
        node: &Value,
        inherited_hidden: bool,
        parent_backend_node_id: Option<i64>,
        inherited_frame_id: Option<&str>,
        order: &mut usize,
        index: &mut DomIndex,
    ) {
        let node_type = node.get("nodeType").and_then(Value::as_i64).unwrap_or(0);
        let attrs = attributes(node);
        let hidden = inherited_hidden || statically_hidden(&attrs);
        let backend_node_id = node.get("backendNodeId").and_then(Value::as_i64);
        let frame_id = if node_type == 9 {
            node.get("frameId").and_then(Value::as_str)
        } else {
            inherited_frame_id
        };
        if let Some(backend) = backend_node_id {
            let tag = node
                .get("nodeName")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            if node_type == 1 && hidden && !inherited_hidden {
                index.css_hidden_count += 1;
            }
            index.nodes.insert(
                backend,
                DomMeta {
                    tag,
                    attrs,
                    order: *order,
                    css_hidden: hidden,
                    parent_backend_node_id,
                    frame_id: frame_id.map(str::to_owned),
                },
            );
            *order += 1;
        }
        if let Some(children) = node.get("children").and_then(Value::as_array) {
            for child in children {
                walk(
                    child,
                    hidden,
                    backend_node_id.or(parent_backend_node_id),
                    frame_id,
                    order,
                    index,
                );
            }
        }
        if let Some(shadow_roots) = node.get("shadowRoots").and_then(Value::as_array) {
            for shadow_root in shadow_roots {
                if shadow_root.get("shadowRootType").and_then(Value::as_str) == Some("user-agent") {
                    continue;
                }
                walk(
                    shadow_root,
                    hidden,
                    backend_node_id.or(parent_backend_node_id),
                    frame_id,
                    order,
                    index,
                );
            }
        }
        if let Some(content_document) = node.get("contentDocument") {
            walk(
                content_document,
                hidden,
                backend_node_id.or(parent_backend_node_id),
                content_document.get("frameId").and_then(Value::as_str),
                order,
                index,
            );
        }
    }

    let mut index = DomIndex::default();
    let mut order = 0;
    walk(
        root,
        false,
        None,
        root.get("frameId").and_then(Value::as_str),
        &mut order,
        &mut index,
    );
    index
}

// 【補足】DOMSnapshot.captureSnapshot の結果を backendNodeId → LayoutMeta に変換する。
// この CDP 応答は容量削減のため「列指向＋文字列テーブル」形式になっている:
//   - strings: すべての文字列を一度だけ格納する配列。他の場所はそのインデックスで参照する（string_at）。
//   - layout.nodeIndex[i]: i 番目のレイアウト要素が nodes の何番目か。nodes.backendNodeId[その番号] で DOM と対応付ける。
//   - layout.bounds[i] / styles[i] / paintOrders[i] 等: i 番目のレイアウト要素の情報（styles は SEMANTIC_COMPUTED_STYLES の順）。
pub(crate) fn build_layout_index(snapshot: &Value) -> LayoutIndex {
    let Some(strings) = snapshot.get("strings").and_then(Value::as_array) else {
        return LayoutIndex::default();
    };
    let string_at = |idx: i64| -> Option<String> {
        usize::try_from(idx)
            .ok()
            .and_then(|idx| strings.get(idx))
            .and_then(Value::as_str)
            .map(str::to_owned)
    };

    let mut out = LayoutIndex::default();
    let Some(documents) = snapshot.get("documents").and_then(Value::as_array) else {
        return out;
    };
    for document in documents {
        let Some(backend_ids) = document
            .pointer("/nodes/backendNodeId")
            .and_then(Value::as_array)
        else {
            continue;
        };
        let layout = document.get("layout").unwrap_or(&Value::Null);
        let node_indices = layout
            .get("nodeIndex")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let bounds = layout
            .get("bounds")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let styles = layout
            .get("styles")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let paint_orders = layout
            .get("paintOrders")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let client_rects = layout
            .get("clientRects")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let scroll_rects = layout
            .get("scrollRects")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();

        for (layout_idx, node_index) in node_indices.iter().enumerate() {
            let Some(node_index) = node_index.as_u64().and_then(|v| usize::try_from(v).ok()) else {
                continue;
            };
            let Some(backend) = backend_ids.get(node_index).and_then(Value::as_i64) else {
                continue;
            };
            let mut computed = HashMap::new();
            if let Some(style_indices) = styles.get(layout_idx).and_then(Value::as_array) {
                for (name, value_idx) in SEMANTIC_COMPUTED_STYLES
                    .iter()
                    .zip(style_indices.iter().filter_map(Value::as_i64))
                {
                    if let Some(value) = string_at(value_idx) {
                        computed.insert((*name).to_owned(), value);
                    }
                }
            }
            out.nodes.insert(
                backend,
                LayoutMeta {
                    bounds: bounds.get(layout_idx).and_then(Rect::from_value),
                    client_rect: client_rects.get(layout_idx).and_then(Rect::from_value),
                    scroll_rect: scroll_rects.get(layout_idx).and_then(Rect::from_value),
                    styles: computed,
                    paint_order: paint_orders.get(layout_idx).and_then(Value::as_i64),
                },
            );
        }
    }
    out
}

// 【補足】Page.getLayoutMetrics の結果からビューポート矩形（ページ座標）を得る。新しい cssVisualViewport を優先し、
// なければ旧形式の visualViewport を使う。幅・高さがなければ rect は None（可視性は Unknown 扱いになる）。
pub(crate) fn parse_viewport(metrics: &Value) -> Viewport {
    let viewport = metrics
        .get("cssVisualViewport")
        .or_else(|| metrics.get("visualViewport"));
    let Some(viewport) = viewport else {
        return Viewport::default();
    };
    let x = viewport
        .get("pageX")
        .or_else(|| viewport.get("offsetX"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let y = viewport
        .get("pageY")
        .or_else(|| viewport.get("offsetY"))
        .and_then(Value::as_f64)
        .unwrap_or(0.0);
    let width = viewport.get("clientWidth").and_then(Value::as_f64);
    let height = viewport.get("clientHeight").and_then(Value::as_f64);
    Viewport {
        rect: width.zip(height).map(|(width, height)| Rect {
            x,
            y,
            width,
            height,
        }),
    }
}

// 【補足】アクセシビリティツリーを主軸に、DOM・レイアウト索引を合成して SemanticDocument を作る。手順:
//   1. AX ノードごとに、ignored・ID なし・inlinetextbox（文字単位の細かすぎるノード）を除外する。
//   2. backendDOMNodeId で DomMeta / LayoutMeta を引き、可視性（classify_visibility）と操作種類（action_kinds）を決める。
//   3. name/value は clean_semantic_text() で正規化する。
//   4. supplement_dom_actions(): AX ツリーに現れないが操作可能な DOM 要素（onclick 付き div 等）を補う。
//   5. apply_page_occlusion(): 手前の固定オーバーレイに覆われた要素を PageOccluded にする。
//   6. remove_redundant_static_text(): 親と同じ文字列の静的テキストを除去して出力を簡潔にする。
// AX ツリー自体が取れなければ complete: false の空文書を返す。
pub(crate) fn compose_accessibility_tree(
    ax_tree: &Value,
    dom: &DomIndex,
    layout: &LayoutIndex,
    viewport: &Viewport,
    frame: FrameRef,
) -> SemanticDocument {
    let Some(ax_nodes) = ax_tree.get("nodes").and_then(Value::as_array) else {
        return SemanticDocument {
            complete: false,
            css_hidden_dom_count: dom.css_hidden_count,
            ..Default::default()
        };
    };

    let mut nodes = Vec::new();
    for (fallback_order, ax) in ax_nodes.iter().enumerate() {
        if ax.get("ignored").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        let ax_id = ax
            .get("nodeId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        if ax_id.is_empty() {
            continue;
        }
        let role = ax_value_string(ax.get("role"))
            .unwrap_or_else(|| "unknown".to_owned())
            .to_ascii_lowercase();
        if role == "inlinetextbox" {
            continue;
        }
        let backend_node_id = ax.get("backendDOMNodeId").and_then(Value::as_i64);
        let dom_meta = backend_node_id.and_then(|backend| dom.nodes.get(&backend));
        let layout_meta = backend_node_id.and_then(|backend| layout.nodes.get(&backend));
        let states = ax_states(ax);
        let visibility = classify_visibility(dom_meta, layout_meta, viewport);
        let actions = action_kinds(&role, dom_meta, &states, layout_meta);
        let name = ax_value_string(ax.get("name")).and_then(clean_semantic_text);
        let value = ax_value_string(ax.get("value")).and_then(clean_semantic_text);
        let document_order = dom_meta.map_or(fallback_order, |meta| meta.order);
        nodes.push(SemanticNode {
            ax_id,
            parent_ax_id: ax
                .get("parentId")
                .and_then(Value::as_str)
                .map(str::to_owned),
            child_ax_ids: ax
                .get("childIds")
                .and_then(Value::as_array)
                .map(|ids| {
                    ids.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default(),
            backend_node_id,
            role,
            name,
            value,
            states,
            frame: frame.clone(),
            visibility,
            actions,
            document_order,
        });
    }

    supplement_dom_actions(&mut nodes, dom, layout, viewport, &frame);
    apply_page_occlusion(&mut nodes, dom, layout);
    remove_redundant_static_text(&mut nodes);
    SemanticDocument {
        nodes,
        css_hidden_dom_count: dom.css_hidden_count,
        unprovable_frame_count: 0,
        complete: true,
    }
}

// 【補足】画面内の要素が、別要素に完全に覆われていれば PageOccluded にする（例: モーダルの背後にあるボタン）。
// 「覆っている」とみなす条件（すべて満たす場合のみ）:
//   - 自分自身でも祖先・子孫でもない（ダイアログが自分の中身を覆う、という誤判定を避ける）。
//   - 描画順が自分より後（手前）。position が fixed/absolute。pointer-events が none でない。非表示でない。
//   - 面積があり、自分の矩形を完全に包含する。
// 覆われた要素をクリックすると実際には手前の要素に当たるため、エージェントに見せないことで誤操作を防ぐ。
fn apply_page_occlusion(nodes: &mut [SemanticNode], dom: &DomIndex, layout: &LayoutIndex) {
    for node in nodes {
        if node.visibility != BrowserVisibility::InViewport {
            continue;
        }
        let Some(target_backend) = node.backend_node_id else {
            continue;
        };
        let Some(target) = layout.nodes.get(&target_backend) else {
            continue;
        };
        let (Some(target_bounds), Some(target_paint)) = (target.bounds, target.paint_order) else {
            continue;
        };
        let covered = layout.nodes.iter().any(|(&backend, overlay)| {
            if backend == target_backend
                || dom.shares_dom_branch(backend, target_backend)
                || overlay
                    .paint_order
                    .is_none_or(|paint| paint <= target_paint)
                || !overlay
                    .styles
                    .get("position")
                    .is_some_and(|position| matches!(position.as_str(), "fixed" | "absolute"))
                || overlay
                    .styles
                    .get("pointer-events")
                    .is_some_and(|value| value == "none")
                || layout_hidden(overlay)
            {
                return false;
            }
            overlay
                .bounds
                .is_some_and(|bounds| bounds.has_area() && bounds.covers(target_bounds))
        });
        if covered {
            node.visibility = BrowserVisibility::PageOccluded;
        }
    }
}

// 【補足】AX ツリーにないが操作可能な DOM 要素をノードとして追加する。
// - 既に AX ノードがある要素、別フレームの要素、非表示・遮蔽された要素は対象外。
// - role 属性がなければタグ名（a→link, input[type]→checkbox/radio/button/slider/textbox 等）から推定する。
// - action_kinds() が空（＝操作不可）なら追加しない。名前は aria-label → placeholder → title → name → id の順で採用する。
// - parent_ax_id は DOM の親に対応する AX ノードがあればそれを使う（アウトラインの階層表示のため）。
fn supplement_dom_actions(
    nodes: &mut Vec<SemanticNode>,
    dom: &DomIndex,
    layout: &LayoutIndex,
    viewport: &Viewport,
    frame: &FrameRef,
) {
    let existing = nodes
        .iter()
        .filter_map(|node| node.backend_node_id)
        .collect::<HashSet<_>>();
    let expected_frame = frame
        .identity
        .as_ref()
        .map(|identity| identity.frame_id.as_str());
    let by_backend = nodes
        .iter()
        .filter_map(|node| Some((node.backend_node_id?, node.ax_id.clone())))
        .collect::<HashMap<_, _>>();
    let mut candidates = dom.nodes.iter().collect::<Vec<_>>();
    candidates.sort_by_key(|(_, meta)| meta.order);
    for (&backend_node_id, meta) in candidates {
        if existing.contains(&backend_node_id)
            || expected_frame.is_some_and(|expected| meta.frame_id.as_deref() != Some(expected))
        {
            continue;
        }
        let layout_meta = layout.nodes.get(&backend_node_id);
        let visibility = classify_visibility(Some(meta), layout_meta, viewport);
        if matches!(
            visibility,
            BrowserVisibility::CssHidden | BrowserVisibility::PageOccluded
        ) {
            continue;
        }
        let role = meta
            .attrs
            .get("role")
            .map(|value| value.to_ascii_lowercase())
            .unwrap_or_else(|| match meta.tag.as_str() {
                "a" => "link".to_owned(),
                "button" => "button".to_owned(),
                "input" => match meta.attrs.get("type").map(String::as_str) {
                    Some("checkbox") => "checkbox".to_owned(),
                    Some("radio") => "radio".to_owned(),
                    Some("button" | "submit" | "reset" | "image") => "button".to_owned(),
                    Some("range") => "slider".to_owned(),
                    _ => "textbox".to_owned(),
                },
                "textarea" => "textbox".to_owned(),
                "select" => "combobox".to_owned(),
                "option" => "option".to_owned(),
                "summary" => "summary".to_owned(),
                _ => "generic".to_owned(),
            });
        let mut states = BTreeMap::new();
        if meta.attrs.contains_key("disabled") {
            states.insert("disabled".to_owned(), Value::Bool(true));
        }
        let actions = action_kinds(&role, Some(meta), &states, layout_meta);
        if actions.is_empty() {
            continue;
        }
        let name = ["aria-label", "placeholder", "title", "name", "id"]
            .iter()
            .find_map(|key| meta.attrs.get(*key).cloned())
            .and_then(clean_semantic_text);
        nodes.push(SemanticNode {
            ax_id: format!("dom-{backend_node_id}"),
            parent_ax_id: meta
                .parent_backend_node_id
                .and_then(|parent| by_backend.get(&parent).cloned()),
            child_ax_ids: Vec::new(),
            backend_node_id: Some(backend_node_id),
            role,
            name,
            value: meta
                .attrs
                .get("value")
                .cloned()
                .and_then(clean_semantic_text),
            states,
            frame: frame.clone(),
            visibility,
            actions,
            document_order: meta.order,
        });
    }
}

// 【補足】CDP の attributes は ["name1", "value1", "name2", "value2", ...] という平坦な配列なので、
// chunks_exact(2) で 2 個ずつ組にして HashMap にする（属性名は小文字化）。
fn attributes(node: &Value) -> HashMap<String, String> {
    node.get("attributes")
        .and_then(Value::as_array)
        .map(|attrs| {
            attrs
                .chunks_exact(2)
                .filter_map(|pair| {
                    Some((
                        pair[0].as_str()?.to_ascii_lowercase(),
                        pair[1].as_str()?.to_owned(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default()
}

// 【補足】属性だけで分かる非表示判定（hidden 属性、aria-hidden="true"、インライン style の display:none 等）。
// 計算済みスタイルによる判定は layout_hidden() が担う。
fn statically_hidden(attrs: &HashMap<String, String>) -> bool {
    if attrs.contains_key("hidden") || attrs.get("aria-hidden").is_some_and(|v| v == "true") {
        return true;
    }
    let style = attrs
        .get("style")
        .map(|value| value.to_ascii_lowercase())
        .unwrap_or_default();
    style.contains("display:none")
        || style.contains("display: none")
        || style.contains("visibility:hidden")
        || style.contains("visibility: hidden")
        || style.contains("opacity:0")
        || style.contains("opacity: 0")
}

fn layout_hidden(layout: &LayoutMeta) -> bool {
    layout
        .styles
        .get("display")
        .is_some_and(|value| value.eq_ignore_ascii_case("none"))
        || layout
            .styles
            .get("visibility")
            .is_some_and(|value| value.eq_ignore_ascii_case("hidden"))
        || layout
            .styles
            .get("opacity")
            .and_then(|value| value.parse::<f64>().ok())
            .is_some_and(|opacity| opacity <= 0.0)
}

// 【補足】要素の見え方を分類する（判定順に）:
//   CssHidden（非表示）→ Unknown（レイアウト情報なし）→ NoLayout（矩形なし・面積 0）→ Unknown（ビューポート不明）
//   → InViewport（画面内）→ NearViewport（画面から 1000px 以内）→ Offscreen（それ以外）。
fn classify_visibility(
    dom: Option<&DomMeta>,
    layout: Option<&LayoutMeta>,
    viewport: &Viewport,
) -> BrowserVisibility {
    if dom.is_some_and(|meta| meta.css_hidden) || layout.is_some_and(layout_hidden) {
        return BrowserVisibility::CssHidden;
    }
    let Some(layout) = layout else {
        return BrowserVisibility::Unknown;
    };
    let Some(bounds) = layout.bounds else {
        return BrowserVisibility::NoLayout;
    };
    if !bounds.has_area() {
        return BrowserVisibility::NoLayout;
    }
    let Some(viewport) = viewport.rect else {
        return BrowserVisibility::Unknown;
    };
    if bounds.intersects(viewport) {
        BrowserVisibility::InViewport
    } else if bounds.intersects(viewport.expanded(NEAR_VIEWPORT_MARGIN)) {
        BrowserVisibility::NearViewport
    } else {
        BrowserVisibility::Offscreen
    }
}

// 【補足】要素に許可する操作の種類を決める。ここで宣言された操作だけが semantic ref で実行できる。
//   1. disabled なら何も許可しない。
//   2. ボタン・リンク・チェックボックス等の role なら Click。
//   3. ファイル入力なら Upload（文字入力ではなくファイル選択）、テキスト系・編集可能要素なら Type。
//   4. まだ何もなければ、onclick 属性・tabindex・cursor:pointer（html/body 以外）を持ち面積がある要素に Click を付ける。
//   5. 面積があり pointer-events:none でなければ、操作がある要素に Pointer、スクロール可能なら Scroll を付ける。
fn action_kinds(
    role: &str,
    dom: Option<&DomMeta>,
    states: &BTreeMap<String, Value>,
    layout: Option<&LayoutMeta>,
) -> Vec<BrowserActionKind> {
    if states.get("disabled").and_then(Value::as_bool) == Some(true) {
        return Vec::new();
    }
    let mut actions = Vec::new();
    if matches!(
        role,
        "button"
            | "link"
            | "checkbox"
            | "radio"
            | "switch"
            | "tab"
            | "menuitem"
            | "menuitemcheckbox"
            | "menuitemradio"
            | "option"
            | "treeitem"
            | "slider"
            | "spinbutton"
            | "combobox"
            | "listbox"
            | "summary"
    ) {
        actions.push(BrowserActionKind::Click);
    }
    let tag = dom.map(|meta| meta.tag.as_str()).unwrap_or("");
    let editable = states.get("editable").is_some_and(|value| {
        value.as_bool() == Some(true) || value.as_str().is_some_and(|value| value != "false")
    }) || dom.is_some_and(|meta| {
        meta.attrs
            .get("contenteditable")
            .is_some_and(|value| value.is_empty() || value.eq_ignore_ascii_case("true"))
    });
    let file_input = tag == "input"
        && dom.is_some_and(|meta| {
            meta.attrs
                .get("type")
                .is_some_and(|value| value.eq_ignore_ascii_case("file"))
        });
    if file_input {
        actions.push(BrowserActionKind::Upload);
    } else if matches!(role, "textbox" | "searchbox")
        || matches!(tag, "input" | "textarea")
        || editable
    {
        actions.push(BrowserActionKind::Type);
    }
    if actions.is_empty()
        && dom.is_some_and(|meta| {
            meta.attrs.contains_key("onclick")
                || meta
                    .attrs
                    .get("tabindex")
                    .is_some_and(|value| value != "-1")
                || (!matches!(meta.tag.as_str(), "html" | "body")
                    && layout.is_some_and(|layout| {
                        layout
                            .styles
                            .get("cursor")
                            .is_some_and(|cursor| cursor.eq_ignore_ascii_case("pointer"))
                            && !layout
                                .styles
                                .get("pointer-events")
                                .is_some_and(|value| value.eq_ignore_ascii_case("none"))
                    }))
        })
        && layout.is_some_and(|meta| meta.bounds.is_some_and(Rect::has_area))
    {
        actions.push(BrowserActionKind::Click);
    }
    if let Some(layout) = layout.filter(|meta| {
        meta.bounds.is_some_and(Rect::has_area)
            && !meta
                .styles
                .get("pointer-events")
                .is_some_and(|value| value.eq_ignore_ascii_case("none"))
    }) {
        if !actions.is_empty() {
            actions.push(BrowserActionKind::Pointer);
        }
        if layout_is_scrollable(layout) {
            actions.push(BrowserActionKind::Scroll);
        }
    }
    actions
}

// 【補足】overflow が auto/scroll/overlay で、かつスクロール領域が表示領域より大きい（0.5px の誤差を許容）軸があればスクロール可能。
fn layout_is_scrollable(layout: &LayoutMeta) -> bool {
    let (Some(client), Some(scroll)) = (layout.client_rect, layout.scroll_rect) else {
        return false;
    };
    let scrollable_axis = |overflow: Option<&String>, scroll_extent: f64, client_extent: f64| {
        overflow.is_some_and(|value| {
            matches!(
                value.to_ascii_lowercase().as_str(),
                "auto" | "scroll" | "overlay"
            )
        }) && scroll_extent > client_extent + 0.5
    };
    scrollable_axis(layout.styles.get("overflow-x"), scroll.width, client.width)
        || scrollable_axis(
            layout.styles.get("overflow-y"),
            scroll.height,
            client.height,
        )
}

// 【補足】AX ノードの properties から、エージェントに有用な状態（checked, disabled, expanded など）だけを抜き出す。
// BTreeMap（キー順に並ぶ Map。Java の TreeMap に相当）を使うのは出力順を決定的にするため。
fn ax_states(node: &Value) -> BTreeMap<String, Value> {
    const KEPT: &[&str] = &[
        "checked",
        "disabled",
        "editable",
        "expanded",
        "focused",
        "focusable",
        "pressed",
        "required",
        "selected",
    ];
    node.get("properties")
        .and_then(Value::as_array)
        .map(|properties| {
            properties
                .iter()
                .filter_map(|property| {
                    let name = property.get("name").and_then(Value::as_str)?;
                    KEPT.contains(&name).then(|| {
                        (
                            name.to_owned(),
                            property
                                .pointer("/value/value")
                                .cloned()
                                .unwrap_or(Value::Null),
                        )
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

// 【補足】AX の値オブジェクト `{ "type": ..., "value": ... }` から value を文字列として取り出す。
fn ax_value_string(value: Option<&Value>) -> Option<String> {
    let value = value?.get("value")?;
    match value {
        Value::String(value) => Some(value.clone()),
        Value::Bool(value) => Some(value.to_string()),
        Value::Number(value) => Some(value.to_string()),
        _ => None,
    }
}

// 【補足】テキストの正規化: ゼロ幅文字・ノーブレークスペース・私用領域（U+E000〜U+F8FF。アイコンフォントの字形に多い）を
// 空白に置き換え、連続空白を 1 つにまとめ、最大 MAX_SEMANTIC_TEXT_CHARS 文字に切り詰める。空になれば None。
fn clean_semantic_text(value: String) -> Option<String> {
    let normalized = value
        .chars()
        .map(|ch| match ch {
            '\u{feff}' | '\u{200b}' | '\u{200c}' | '\u{200d}' | '\u{2060}' | '\u{00a0}'
            | '\u{2007}' | '\u{202f}' => ' ',
            '\u{e000}'..='\u{f8ff}' => ' ',
            _ => ch,
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if normalized.is_empty() {
        return None;
    }
    Some(normalized.chars().take(MAX_SEMANTIC_TEXT_CHARS).collect())
}

// 【補足】statictext/text ロールのノードのうち、名前がないもの、または親と同じ名前のもの（例: ボタン "Reply" の中の
// テキスト "Reply"）を除去し、アウトラインの重複を減らす。
fn remove_redundant_static_text(nodes: &mut Vec<SemanticNode>) {
    let names: HashMap<String, String> = nodes
        .iter()
        .filter_map(|node| node.name.clone().map(|name| (node.ax_id.clone(), name)))
        .collect();
    nodes.retain(|node| {
        if node.role != "statictext" && node.role != "text" {
            return true;
        }
        let Some(name) = node.name.as_deref() else {
            return false;
        };
        node.parent_ax_id
            .as_ref()
            .and_then(|parent| names.get(parent))
            .is_none_or(|parent_name| parent_name != name)
    });
}

// 【補足】並べ替えの優先度（小さいほど先）。フォーカス中の要素とダイアログを最優先し、次に画面内の操作可能要素、
// 画面内の非操作要素、画面近く…と続く。エージェントが限られた予算内で「今操作すべきもの」を先に見られるようにする。
fn rank(node: &SemanticNode) -> u8 {
    let priority_context = node.states.get("focused").and_then(Value::as_bool) == Some(true)
        || matches!(node.role.as_str(), "dialog" | "alertdialog");
    if priority_context {
        return 0;
    }
    match (node.visibility, node.actions.is_empty()) {
        (BrowserVisibility::InViewport, false) => 1,
        (BrowserVisibility::InViewport, true) => 2,
        (BrowserVisibility::NearViewport, false) => 3,
        (BrowserVisibility::NearViewport, true) => 4,
        (BrowserVisibility::Unknown | BrowserVisibility::NoLayout, false) => 5,
        (BrowserVisibility::Unknown | BrowserVisibility::NoLayout, true) => 6,
        (BrowserVisibility::Offscreen, false) => 7,
        (BrowserVisibility::Offscreen, true) => 8,
        (BrowserVisibility::CssHidden | BrowserVisibility::PageOccluded, _) => 9,
    }
}

// 【補足】候補ノードのインデックスを絞り込む。
//   - scope 指定時: その要素から child_ax_ids を辿った子孫だけを許可する（スタックによる深さ優先探索）。
//   - query 指定時: 部分一致するノードが 1 つでもあれば部分一致のみ、なければ単語単位の一致（query_score > 0）で緩く拾う。
fn scoped_indices(
    nodes: &[SemanticNode],
    query: Option<&str>,
    scope_backend_node_id: Option<i64>,
) -> Vec<usize> {
    let by_ax_id: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .map(|(idx, node)| (node.ax_id.as_str(), idx))
        .collect();
    let mut allowed = HashSet::new();
    if let Some(scope_backend) = scope_backend_node_id {
        if let Some(scope) = nodes
            .iter()
            .find(|node| node.backend_node_id == Some(scope_backend))
        {
            let mut stack = vec![scope.ax_id.as_str()];
            while let Some(ax_id) = stack.pop() {
                if !allowed.insert(ax_id.to_owned()) {
                    continue;
                }
                if let Some(idx) = by_ax_id.get(ax_id) {
                    stack.extend(nodes[*idx].child_ax_ids.iter().map(String::as_str));
                }
            }
        }
    }
    let query = query.map(|value| value.trim().to_ascii_lowercase());
    let in_scope =
        |node: &SemanticNode| scope_backend_node_id.is_none() || allowed.contains(&node.ax_id);
    let exact_match_exists = query.as_ref().is_some_and(|query| {
        !query.is_empty()
            && nodes
                .iter()
                .any(|node| in_scope(node) && node_contains_query(node, query))
    });
    nodes
        .iter()
        .enumerate()
        .filter(|(_, node)| {
            in_scope(node)
                && query.as_ref().is_none_or(|query| {
                    query.is_empty()
                        || if exact_match_exists {
                            node_contains_query(node, query)
                        } else {
                            query_score(node, query) > 0
                        }
                })
        })
        .map(|(idx, _)| idx)
        .collect()
}

// 【補足】role・name・value のいずれかに検索語が（大文字小文字を無視して）含まれるか。
fn node_contains_query(node: &SemanticNode, query: &str) -> bool {
    node.role.to_ascii_lowercase().contains(query)
        || node
            .name
            .as_ref()
            .is_some_and(|name| name.to_ascii_lowercase().contains(query))
        || node
            .value
            .as_ref()
            .is_some_and(|value| value.to_ascii_lowercase().contains(query))
}

// 【補足】一致度スコア。全体が部分一致なら最大値、そうでなければ検索語を英数字以外で区切った単語のうち、
// いずれかのフィールドに含まれる単語の数を返す。
fn query_score(node: &SemanticNode, query: &str) -> usize {
    let query = query.trim().to_ascii_lowercase();
    if query.is_empty() {
        return 0;
    }
    if node_contains_query(node, &query) {
        return usize::MAX;
    }
    let fields = [
        Some(node.role.as_str()),
        node.name.as_deref(),
        node.value.as_deref(),
    ]
    .into_iter()
    .flatten()
    .map(str::to_ascii_lowercase)
    .collect::<Vec<_>>();
    query
        .split(|character: char| !character.is_alphanumeric())
        .filter(|term| !term.is_empty())
        .filter(|term| fields.iter().any(|field| field.contains(term)))
        .count()
}

// 【補足】選ばれたノードに、その祖先ノードを加える（アウトラインで階層構造を保つため）。既に含まれる祖先に達したら打ち切る。
fn with_ancestors(nodes: &[SemanticNode], selected: &[usize]) -> HashSet<usize> {
    let by_ax_id: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .map(|(idx, node)| (node.ax_id.as_str(), idx))
        .collect();
    let mut keep: HashSet<usize> = selected.iter().copied().collect();
    for idx in selected {
        let mut parent = nodes[*idx].parent_ax_id.as_deref();
        while let Some(parent_id) = parent {
            let Some(parent_idx) = by_ax_id.get(parent_id).copied() else {
                break;
            };
            if !keep.insert(parent_idx) {
                break;
            }
            parent = nodes[parent_idx].parent_ax_id.as_deref();
        }
    }
    keep
}

// 【補足】選ばれたノードを文書順に並べ、インデント付きのテキストにする。深さは「選ばれている祖先」の数で決める
// （rootwebarea は除外）。各行は `- role "name": value [state=...]` の形式。例: `  - button "Reply" [focused=true]`。
fn render_outline(nodes: &[SemanticNode], selected: &HashSet<usize>) -> String {
    let by_ax_id: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .map(|(idx, node)| (node.ax_id.as_str(), idx))
        .collect();
    let mut ordered: Vec<usize> = selected.iter().copied().collect();
    ordered.sort_by_key(|idx| nodes[*idx].document_order);
    let mut lines = Vec::new();
    for idx in ordered {
        let node = &nodes[idx];
        if matches!(node.role.as_str(), "rootwebarea" | "webarea") {
            continue;
        }
        let mut depth = 0;
        let mut parent = node.parent_ax_id.as_deref();
        while let Some(parent_id) = parent {
            let Some(parent_idx) = by_ax_id.get(parent_id).copied() else {
                break;
            };
            if selected.contains(&parent_idx)
                && !matches!(nodes[parent_idx].role.as_str(), "rootwebarea" | "webarea")
            {
                depth += 1;
            }
            parent = nodes[parent_idx].parent_ax_id.as_deref();
        }
        let mut line = format!("{}- {}", "  ".repeat(depth), node.role);
        if let Some(name) = &node.name {
            line.push(' ');
            line.push_str(&serde_json::to_string(name).unwrap_or_else(|_| "\"\"".to_owned()));
        }
        if let Some(value) = &node.value {
            if node.name.as_deref() != Some(value) {
                line.push_str(": ");
                line.push_str(value);
            }
        }
        if !node.states.is_empty() {
            let states = node
                .states
                .iter()
                .map(|(name, value)| format!("{name}={value}"))
                .collect::<Vec<_>>()
                .join(",");
            line.push_str(&format!(" [{states}]"));
        }
        lines.push(line);
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    // 【補足】以下は CDP 応答を模した JSON を直接与えるテスト（実ブラウザー不要）。
    // ファイル入力は role が textbox でも Type ではなく Upload だけを許可することを確認する（任意文字列入力を防ぐ）。
    #[test]
    fn file_inputs_expose_upload_instead_of_text_typing() {
        let dom = DomMeta {
            tag: "input".into(),
            attrs: HashMap::from([("type".into(), "file".into())]),
            order: 0,
            css_hidden: false,
            parent_backend_node_id: None,
            frame_id: None,
        };
        assert_eq!(
            action_kinds("textbox", Some(&dom), &BTreeMap::new(), None),
            vec![BrowserActionKind::Upload]
        );
    }
    use crate::browser::store::FrameRef;

    fn frame() -> FrameRef {
        FrameRef::main_unproven()
    }

    // 【補足】aria-hidden の要素は非表示として省略数に数えられ、操作可能な一覧には表示中の "Reply" だけが入ることを確認する。
    // SPA が非表示で保持している古い画面の要素を、エージェントが誤って操作しないための検証。
    #[test]
    fn hidden_dom_nodes_do_not_enter_the_visible_working_set() {
        let dom = build_dom_index(&json!({
            "nodeType": 9,
            "children": [
                {"nodeType": 1, "nodeName": "BUTTON", "backendNodeId": 1,
                 "attributes": ["aria-hidden", "true"]},
                {"nodeType": 1, "nodeName": "BUTTON", "backendNodeId": 2,
                 "attributes": ["aria-label", "Reply"]}
            ]
        }));
        let ax = json!({"nodes": [
            {"nodeId": "root", "ignored": false, "role": {"value": "RootWebArea"},
             "childIds": ["retained", "reply"]},
            {"nodeId": "retained", "parentId": "root", "ignored": false,
             "backendDOMNodeId": 1, "role": {"value": "button"},
             "name": {"value": "Retained"}},
            {"nodeId": "reply", "parentId": "root", "ignored": false,
             "backendDOMNodeId": 2, "role": {"value": "button"},
             "name": {"value": "Reply"}}
        ]});
        let document = compose_accessibility_tree(
            &ax,
            &dom,
            &LayoutIndex::default(),
            &Viewport::default(),
            frame(),
        );
        let page = document.page(0, 300, None, None);
        assert_eq!(page.omissions.css_hidden, 1);
        let actionable = page
            .selected
            .iter()
            .filter(|node| !node.actions.is_empty())
            .collect::<Vec<_>>();
        assert_eq!(actionable.len(), 1);
        assert_eq!(actionable[0].name.as_deref(), Some("Reply"));
    }

    // 【補足】AX ツリーにない div のうち、onclick を持つものだけが Click+Pointer 付きで補われ、
    // 何の操作の手がかりもない div は追加されないことを確認する。
    #[test]
    fn dom_supplement_adds_only_explicit_visible_custom_actions() {
        let dom = build_dom_index(&json!({
            "nodeType": 9,
            "frameId": "F_MAIN",
            "children": [
                {"nodeType": 1, "nodeName": "DIV", "backendNodeId": 1,
                 "attributes": ["aria-label", "Custom action", "onclick", "run()"]},
                {"nodeType": 1, "nodeName": "DIV", "backendNodeId": 2,
                 "attributes": ["aria-label", "Static panel"]}
            ]
        }));
        let layout = build_layout_index(&json!({
            "strings": ["block", "visible", "1", "auto"],
            "documents": [{
                "nodes": {"backendNodeId": [1, 2]},
                "layout": {
                    "nodeIndex": [0, 1],
                    "bounds": [[10, 10, 100, 30], [10, 50, 100, 30]],
                    "styles": [[0, 1, 2, 3, 3, 3, 3], [0, 1, 2, 3, 3, 3, 3]],
                    "paintOrders": [1, 2]
                }
            }]
        }));
        let viewport = parse_viewport(&json!({
            "cssVisualViewport": {"pageX": 0.0, "pageY": 0.0,
                                  "clientWidth": 800.0, "clientHeight": 600.0}
        }));
        let document = compose_accessibility_tree(
            &json!({"nodes": [{"nodeId": "root", "ignored": false,
                "role": {"value": "RootWebArea"}, "childIds": []}]}),
            &dom,
            &layout,
            &viewport,
            frame(),
        );
        let page = document.page(0, 300, None, None);
        assert!(page.selected.iter().any(|node| {
            node.name.as_deref() == Some("Custom action")
                && node.actions == vec![BrowserActionKind::Click, BrowserActionKind::Pointer]
        }));
        assert!(page
            .selected
            .iter()
            .all(|node| node.name.as_deref() != Some("Static panel")));
    }

    // 【補足】overflow:scroll で内容がはみ出す div は Scroll だけを許可され（Click は付かない）、
    // overflow:visible の div は追加されないことを確認する。styles 配列は SEMANTIC_COMPUTED_STYLES の順に strings を参照している。
    #[test]
    fn dom_supplement_exposes_scrollable_containers_without_click_authority() {
        let dom = build_dom_index(&json!({
            "nodeType": 9,
            "frameId": "F_MAIN",
            "children": [
                {"nodeType": 1, "nodeName": "DIV", "backendNodeId": 1,
                 "attributes": ["aria-label", "Scrollable archive"]},
                {"nodeType": 1, "nodeName": "DIV", "backendNodeId": 2,
                 "attributes": ["aria-label", "Overflow-visible panel"]}
            ]
        }));
        let layout = build_layout_index(&json!({
            "strings": ["block", "visible", "1", "auto", "default", "static", "0", "scroll"],
            "documents": [{
                "nodes": {"backendNodeId": [1, 2]},
                "layout": {
                    "nodeIndex": [0, 1],
                    "bounds": [[10, 10, 100, 50], [10, 80, 100, 50]],
                    "clientRects": [[10, 10, 100, 50], [10, 80, 100, 50]],
                    "scrollRects": [[0, 0, 100, 250], [0, 0, 100, 250]],
                    "styles": [
                        [0, 1, 2, 3, 4, 5, 6, 3, 7],
                        [0, 1, 2, 3, 4, 5, 6, 1, 1]
                    ],
                    "paintOrders": [1, 2]
                }
            }]
        }));
        let viewport = parse_viewport(&json!({
            "cssVisualViewport": {"pageX": 0.0, "pageY": 0.0,
                                  "clientWidth": 800.0, "clientHeight": 600.0}
        }));
        let document = compose_accessibility_tree(
            &json!({"nodes": [{"nodeId": "root", "ignored": false,
                "role": {"value": "RootWebArea"}, "childIds": []}]}),
            &dom,
            &layout,
            &viewport,
            frame(),
        );
        let page = document.page(0, 300, None, None);
        let scrollable = page
            .selected
            .iter()
            .find(|node| node.name.as_deref() == Some("Scrollable archive"))
            .expect("scrollable DOM supplement");
        assert_eq!(scrollable.actions, vec![BrowserActionKind::Scroll]);
        assert!(page
            .selected
            .iter()
            .all(|node| node.name.as_deref() != Some("Overflow-visible panel")));
    }

    // 【補足】予算 1 件のとき、画面外（y=5000）のテキストより画面内のボタンが先に選ばれ、next_offset で続きが示されることを確認する。
    #[test]
    fn layout_ranks_in_viewport_actions_before_offscreen_content() {
        let dom = build_dom_index(&json!({
            "nodeType": 9,
            "children": [
                {"nodeType": 1, "nodeName": "P", "backendNodeId": 1},
                {"nodeType": 1, "nodeName": "BUTTON", "backendNodeId": 2}
            ]
        }));
        let layout = build_layout_index(&json!({
            "strings": ["block", "visible", "1", "auto", "pointer"],
            "documents": [{
                "nodes": {"backendNodeId": [1, 2]},
                "layout": {
                    "nodeIndex": [0, 1],
                    "bounds": [[0, 5000, 100, 20], [10, 10, 100, 30]],
                    "styles": [[0, 1, 2, 3, 4], [0, 1, 2, 3, 4]],
                    "paintOrders": [1, 2]
                }
            }]
        }));
        let viewport = parse_viewport(&json!({
            "cssVisualViewport": {"pageX": 0.0, "pageY": 0.0,
                                  "clientWidth": 800.0, "clientHeight": 600.0}
        }));
        let ax = json!({"nodes": [
            {"nodeId": "root", "ignored": false, "role": {"value": "RootWebArea"},
             "childIds": ["text", "reply"]},
            {"nodeId": "text", "parentId": "root", "ignored": false,
             "backendDOMNodeId": 1, "role": {"value": "StaticText"},
             "name": {"value": "Old content"}},
            {"nodeId": "reply", "parentId": "root", "ignored": false,
             "backendDOMNodeId": 2, "role": {"value": "button"},
             "name": {"value": "Reply"}}
        ]});
        let document = compose_accessibility_tree(&ax, &dom, &layout, &viewport, frame());
        let page = document.page(0, 1, None, None);
        assert_eq!(page.selected[0].name.as_deref(), Some("Reply"));
        assert_eq!(page.next_offset, Some(1));
    }

    // 【補足】手前に描かれた position:fixed の全画面 div に覆われたボタンが PageOccluded として一覧から除かれることを確認する。
    #[test]
    fn fixed_painted_overlay_marks_covered_action_as_page_occluded() {
        let dom = build_dom_index(&json!({
            "nodeType": 9,
            "frameId": "F_MAIN",
            "children": [
                {"nodeType": 1, "nodeName": "BUTTON", "backendNodeId": 1},
                {"nodeType": 1, "nodeName": "DIV", "backendNodeId": 2}
            ]
        }));
        let layout = build_layout_index(&json!({
            "strings": ["block", "visible", "1", "auto", "fixed", "100"],
            "documents": [{
                "nodes": {"backendNodeId": [1, 2]},
                "layout": {
                    "nodeIndex": [0, 1],
                    "bounds": [[10, 10, 100, 30], [0, 0, 800, 600]],
                    "styles": [[0, 1, 2, 3, 3, 3, 3], [0, 1, 2, 3, 3, 4, 5]],
                    "paintOrders": [1, 2]
                }
            }]
        }));
        let viewport = parse_viewport(&json!({
            "cssVisualViewport": {"pageX": 0.0, "pageY": 0.0,
                                  "clientWidth": 800.0, "clientHeight": 600.0}
        }));
        let ax = json!({"nodes": [
            {"nodeId": "root", "ignored": false, "role": {"value": "RootWebArea"},
             "childIds": ["button"]},
            {"nodeId": "button", "parentId": "root", "ignored": false,
             "backendDOMNodeId": 1, "role": {"value": "button"},
             "name": {"value": "Covered"}}
        ]});
        let document = compose_accessibility_tree(&ax, &dom, &layout, &viewport, frame());
        let page = document.page(0, 300, None, None);
        assert!(page
            .selected
            .iter()
            .all(|node| node.name.as_deref() != Some("Covered")));
        assert_eq!(page.omissions.page_occluded, 1);
    }

    // 【補足】fixed の alertdialog が自分の子ボタン（Cancel/Remove）を覆っていると誤判定しないこと
    // （shares_dom_branch による祖先除外）を確認する。これがないとモーダルのボタンが操作できなくなる。
    #[test]
    fn dialog_container_does_not_occlude_its_own_actions() {
        let dom = build_dom_index(&json!({
            "nodeType": 9,
            "frameId": "F_MAIN",
            "children": [{
                "nodeType": 1,
                "nodeName": "DIV",
                "backendNodeId": 10,
                "attributes": ["role", "alertdialog", "aria-label", "Remove app"],
                "children": [
                    {"nodeType": 1, "nodeName": "BUTTON", "backendNodeId": 11,
                     "attributes": ["aria-label", "Cancel"]},
                    {"nodeType": 1, "nodeName": "BUTTON", "backendNodeId": 12,
                     "attributes": ["aria-label", "Remove"]}
                ]
            }]
        }));
        let layout = build_layout_index(&json!({
            "strings": ["block", "visible", "1", "auto", "default", "static", "0", "fixed", "100"],
            "documents": [{
                "nodes": {"backendNodeId": [10, 11, 12]},
                "layout": {
                    "nodeIndex": [0, 1, 2],
                    "bounds": [[0, 0, 800, 600], [250, 400, 120, 36], [390, 400, 120, 36]],
                    "styles": [
                        [0, 1, 2, 3, 4, 7, 8, 3, 3],
                        [0, 1, 2, 3, 4, 5, 6, 3, 3],
                        [0, 1, 2, 3, 4, 5, 6, 3, 3]
                    ],
                    "paintOrders": [100, 10, 11]
                }
            }]
        }));
        let viewport = parse_viewport(&json!({
            "cssVisualViewport": {"pageX": 0.0, "pageY": 0.0,
                                  "clientWidth": 800.0, "clientHeight": 600.0}
        }));
        let ax = json!({"nodes": [
            {"nodeId": "root", "ignored": false, "role": {"value": "RootWebArea"},
             "childIds": ["dialog"]},
            {"nodeId": "dialog", "parentId": "root", "ignored": false,
             "backendDOMNodeId": 10, "role": {"value": "alertdialog"},
             "name": {"value": "Remove app"}, "childIds": ["cancel", "remove"]},
            {"nodeId": "cancel", "parentId": "dialog", "ignored": false,
             "backendDOMNodeId": 11, "role": {"value": "button"},
             "name": {"value": "Cancel"}, "childIds": []},
            {"nodeId": "remove", "parentId": "dialog", "ignored": false,
             "backendDOMNodeId": 12, "role": {"value": "button"},
             "name": {"value": "Remove"}, "childIds": []}
        ]});
        let document = compose_accessibility_tree(&ax, &dom, &layout, &viewport, frame());
        let page = document.page(0, 300, None, None);
        let actions = page
            .selected
            .iter()
            .filter(|node| !node.actions.is_empty())
            .filter_map(|node| node.name.as_deref())
            .collect::<Vec<_>>();
        assert_eq!(actions, vec!["Cancel", "Remove"]);
        assert_eq!(page.omissions.page_occluded, 0);
    }

    // 【補足】私用領域のアイコン文字とノーブレークスペースが取り除かれ、通常の空白に正規化されることを確認する。
    #[test]
    fn semantic_text_removes_icon_glyphs_and_nonbreaking_spaces() {
        assert_eq!(
            clean_semantic_text("\u{e001} Reply\u{00a0}now \u{f8ff}".to_owned()).as_deref(),
            Some("Reply now")
        );
    }
}
