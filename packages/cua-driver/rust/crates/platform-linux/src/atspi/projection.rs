use super::AtspiNode;

// 【補足】このファイルの役割: AT-SPI ツリー（AtspiNode の平らな配列）を、LLM に見せる前に
// 「意味を変えずに短くする」投影（projection）処理。レイアウト用の空パネルや、親と同じ文言を
// 繰り返すだけのラベルを畳み、隣接する静的テキストを 1 ノードに結合する。
// 目的はコンテキストウィンドウ（トークン数）の節約。ただし element_index（操作番号）・identity・
// 値・状態・アクションを持つノードは必ず残すので、モデルの操作対象は一切変わらない。
// 呼び出し元: tools/impl_.rs の get_window_state（差分表示 revision を要求されたときだけ compact を適用）。
// ブラウザー同意 UI の照合など内部処理には、圧縮前の元ツリーを使う。

// 【補足】表示ラベル。name → value → description の順で最初に存在するものを使う（無ければ空文字）。
fn label(node: &AtspiNode) -> &str {
    node.name
        .as_deref()
        .or(node.value.as_deref())
        .or(node.description.as_deref())
        .unwrap_or_default()
}

// 【補足】絶対に削除・結合してはならないノード。操作番号・フォーカス・選択・チェック・アクションのいずれかを持つもの。
fn protected(node: &AtspiNode) -> bool {
    node.element_index.is_some()
        || node.focused == Some(true)
        || node.selected == Some(true)
        || node.checked == Some(true)
        || !node.actions.is_empty()
}

// 【補足】「ラベル以外に情報を持たない」ノードか。無効（disabled）でなく、name/value/description の
// うち存在するものがすべて同じ文字列（= label）であれば真。値が別にある入力欄などは偽になり残る。
// `.flatten()` は Option の並びから Some の中身だけを取り出すイテレーター操作。
fn label_only(node: &AtspiNode) -> bool {
    node.enabled != Some(false)
        && [
            node.name.as_deref(),
            node.value.as_deref(),
            node.description.as_deref(),
        ]
        .into_iter()
        .flatten()
        .all(|value| value == label(node))
}

// 【補足】結合・重複除去の対象になる「純粋な静的テキストの葉ノード」か。
fn text_only(node: &AtspiNode, leaf: bool) -> bool {
    leaf && !protected(node)
        && label_only(node)
        && matches!(node.role.as_str(), "label" | "static" | "static text")
}

// 【補足】構造上の目印として残すロール（ウィンドウ、ダイアログ、メニュー、表・行・セル、リスト、ツリー、
// タブ、document 系）。空でも消すとモデルが表の行区切りや画面の区切りを見失うため保護する。
fn context(node: &AtspiNode) -> bool {
    matches!(
        node.role.as_str(),
        "frame"
            | "window"
            | "dialog"
            | "alert"
            | "menu"
            | "menu bar"
            | "table"
            | "table row"
            | "table cell"
            | "list"
            | "list item"
            | "tree"
            | "tree item"
            | "page tab list"
    ) || node.role.contains("document")
}

/// Project presentation only: native actionable indices and identities never change.
///
/// 表示だけを絞り込む。ネイティブの操作用インデックスや要素の識別情報は維持する。
///
/// 【補足】処理は 3 パス。入力は深さ優先（前順）で並んだノード列で、depth が階層を表す。
/// 1. 各ノードの部分木の終端 `ends[i]`（部分木の直後の添字、排他的）をスタックで求める。
///    `ends[i] == i + 1` なら子のない葉。再帰を使わないので深さ 5000 でもスタックあふれしない。
/// 2. 削除候補 `skip` を決める（保護ノード・構造ロール・ラベル以外の情報を持つノードは対象外）:
///    - ラベルが空のレイアウト用ノード（panel 等）や空の葉 → 削除
///    - レイアウト用ノードで、唯一の子（ends[i+1]==ends[i]）が同じラベル・同じ Web 区分 → 冗長な包みとして削除
/// 3. 出力を組み立てる。削除したノードの子は、残った最も近い祖先にぶら下げ直す。さらに
///    - 親と同じ文言の静的テキストの葉は捨てる（例: ボタン "Save" の中のラベル "Save"）
///    - 同じ親の下で連続する静的テキストは改行で 1 ノードに結合する
///    - depth を出力上の階層で振り直し、parent_element_index を残った祖先から再計算する
/// 例: frame > panel("") > panel("Save") > button("Save",#7) > label("Save") は frame > button(#7) の 2 ノードになる。
pub(crate) fn compact(nodes: Vec<AtspiNode>) -> Vec<AtspiNode> {
    // 【補足】パス 1: 部分木の終端。祖先スタックの末尾が現ノード以上の深さなら、その祖先の部分木はここで終わる。
    // ループ後もスタックに残ったノードの終端は、初期値の nodes.len()（列の末尾）のまま。
    let mut ends = vec![nodes.len(); nodes.len()];
    let mut ancestry: Vec<usize> = Vec::new();
    for (index, node) in nodes.iter().enumerate() {
        while ancestry
            .last()
            .is_some_and(|&parent| nodes[parent].depth >= node.depth)
        {
            ends[ancestry.pop().expect("checked ancestor")] = index;
        }
        ancestry.push(index);
    }
    // 【補足】パス 2: 削除候補の判定。`index + 1` の参照は !leaf（子が存在する）ときだけ評価されるので範囲外にならない。
    let mut skip = vec![false; nodes.len()];
    for (index, node) in nodes.iter().enumerate() {
        if protected(node) || context(node) || !label_only(node) {
            continue;
        }
        let leaf = ends[index] == index + 1;
        let layout = matches!(
            node.role.as_str(),
            "filler" | "panel" | "section" | "scroll pane" | "unknown"
        );
        skip[index] = (label(node).is_empty() && (layout || leaf))
            || (layout
                && !leaf
                && ends[index + 1] == ends[index]
                && nodes[index + 1].in_web_content == node.in_web_content
                && label(&nodes[index + 1]) == label(node));
    }

    // 【補足】パス 3: 出力の組み立て。parents は (元の depth, result 内の添字) の祖先スタック。
    // previous_* は「直前に出力したノードが静的テキストか、その親は誰か」を覚え、兄弟テキストの結合に使う。
    let mut result: Vec<AtspiNode> = Vec::new();
    let mut parents: Vec<(usize, usize)> = Vec::new();
    let mut previous_text_parent = None;
    let mut previous_was_text = false;
    for (index, mut node) in nodes.into_iter().enumerate() {
        while parents
            .last()
            .is_some_and(|(depth, _)| *depth >= node.depth)
        {
            parents.pop();
        }
        if skip[index] {
            continue;
        }
        let source_depth = node.depth;
        let parent = parents.last().map(|&(_, index)| index);
        let text = text_only(&node, ends[index] == index + 1);
        // 【補足】親と同じ文言の静的テキストは情報が重複するだけなので捨てる。
        if text
            && parent.is_some_and(|parent| {
                let parent = &result[parent];
                parent.in_web_content == node.in_web_content
                    && !label(parent).is_empty()
                    && label(parent) == label(&node)
            })
        {
            continue;
        }
        // 【補足】同じ親を持つ連続した静的テキストは直前のノードに改行で連結する（Web 内外はまたがない）。
        // 結合後は value/description を消し、name だけに連結結果を持たせる。
        if text && previous_was_text && previous_text_parent == parent {
            if let Some(previous) = result
                .last_mut()
                .filter(|previous| previous.in_web_content == node.in_web_content)
            {
                let combined = format!("{}\n{}", label(previous), label(&node));
                previous.name = Some(combined);
                previous.value = None;
                previous.description = None;
                continue;
            }
        }
        // 【補足】出力上の深さに振り直し、最も近い「操作可能な祖先」の番号を引き継ぐ。
        node.depth = parents.len();
        node.parent_element_index = parent.and_then(|parent| {
            result[parent]
                .element_index
                .or(result[parent].parent_element_index)
        });
        previous_was_text = text;
        previous_text_parent = parent;
        parents.push((source_depth, result.len()));
        result.push(node);
    }
    result
}

// 【補足】compact のテスト。どのケースでも「操作番号・identity・値・状態を失わない」ことを重視している。
#[cfg(test)]
mod tests {
    use super::*;
    use crate::atspi::AtspiIdentity;

    // 【補足】テスト用ノード生成。identity にはロール・深さ・番号から作った一意なパスを入れ、保持の確認に使う。
    fn node(role: &str, text: &str, depth: usize, index: Option<usize>) -> AtspiNode {
        AtspiNode {
            role: role.into(),
            name: Some(text.into()),
            depth,
            element_index: index,
            identity: Some(AtspiIdentity {
                unique_owner: ":1.2".into(),
                object_path: format!("/{role}/{depth}/{index:?}"),
            }),
            ..Default::default()
        }
    }

    // 【補足】空パネル・冗長なパネル・ボタン内の重複ラベルが畳まれ、ボタンの番号と identity は保たれ、深さが 1 に詰まること。
    #[test]
    fn folds_layout_and_duplicate_labels_without_changing_controls() {
        let button = node("push button", "Save", 3, Some(7));
        let projected = compact(vec![
            node("frame", "Document", 0, None),
            node("panel", "", 1, None),
            node("panel", "Save", 2, None),
            button.clone(),
            node("label", "Save", 4, None),
        ]);
        assert_eq!(projected.len(), 2);
        assert_eq!(projected[1].element_index, Some(7));
        assert_eq!(projected[1].identity, button.identity);
        assert_eq!(projected[1].depth, 1);
    }

    // 【補足】隣接する静的テキストは結合されるが、Web コンテンツとの境界や表の行（context ロール）をまたいでは結合しないこと。
    #[test]
    fn merges_static_siblings_but_keeps_table_and_web_boundaries() {
        let mut web = node("label", "web", 1, None);
        web.in_web_content = true;
        let projected = compact(vec![
            node("frame", "Document", 0, None),
            node("label", "first", 1, None),
            node("static", "second", 1, None),
            web,
            node("table row", "", 1, None),
            node("label", "row one", 2, None),
            node("table row", "", 1, None),
            node("label", "row two", 2, None),
        ]);
        assert_eq!(projected.len(), 7);
        assert_eq!(label(&projected[1]), "first\nsecond");
        assert_eq!(label(&projected[2]), "web");
        assert_eq!(label(&projected[4]), "row one");
        assert_eq!(label(&projected[6]), "row two");
    }

    // 【補足】空文字の値、フォーカス・無効・選択の状態、アクションを持つノードは、ラベルが空でも削除されないこと。
    // 最後の entry の parent_element_index が祖先 field(#4) を指すことも確認する。
    #[test]
    fn preserves_empty_values_states_actions_and_action_ancestry() {
        let mut field = node("entry", "Name", 0, Some(4));
        field.value = Some(String::new());
        let mut focused = node("panel", "", 1, None);
        focused.focused = Some(true);
        let mut disabled = node("push button", "", 1, None);
        disabled.enabled = Some(false);
        disabled.actions = vec!["click".into()];
        let mut selected = node("list item", "", 1, None);
        selected.selected = Some(true);
        let projected = compact(vec![
            field,
            focused,
            disabled,
            selected,
            node("entry", "Child", 1, Some(9)),
        ]);
        assert_eq!(projected.len(), 5);
        assert_eq!(projected[0].value.as_deref(), Some(""));
        assert_eq!(projected[1].focused, Some(true));
        assert_eq!(projected[2].actions, ["click"]);
        assert_eq!(projected[3].selected, Some(true));
        assert_eq!(projected[4].parent_element_index, Some(4));
    }

    // 【補足】深さ 5000 の空パネルの連なりでもスタックあふれせず（再帰を使っていない証拠）、末端の entry だけが深さ 0 で残ること。
    #[test]
    fn deep_empty_layout_is_iterative() {
        let mut nodes = (0..5000)
            .map(|depth| node("panel", "", depth, None))
            .collect::<Vec<_>>();
        nodes.push(node("entry", "End", 5000, Some(0)));
        let projected = compact(nodes);
        assert_eq!(projected.len(), 1);
        assert_eq!(projected[0].depth, 0);
        assert_eq!(projected[0].element_index, Some(0));
    }

    // 【補足】典型的なフォーム（パネル > 入力欄 > 同名ラベル）で出力テキストが実際に短くなり、
    // すべての入力欄の identity・値・アクションが保持されること。トークン節約という目的そのものの検証。
    #[test]
    fn redundant_form_shrinks_without_losing_field_values_or_tokens() {
        let mut nodes = vec![node("frame", "Profile", 0, None)];
        for index in 0..8 {
            nodes.push(node("panel", "", 1, None));
            let label = format!("Field {index}");
            let mut field = node("entry", &label, 2, Some(index));
            field.value = Some(format!("value {index}"));
            nodes.push(field);
            nodes.push(node("label", &label, 3, None));
        }
        let render = |nodes: &[AtspiNode]| {
            nodes
                .iter()
                .map(super::super::format_revision_body)
                .collect::<Vec<_>>()
                .join("\n")
        };
        let full = render(&nodes);
        let projected = compact(nodes.clone());
        let compact_text = render(&projected);
        assert!(compact_text.len() < full.len());
        assert_eq!(projected.len(), 9);
        for original in nodes.iter().filter(|node| node.element_index.is_some()) {
            let retained = projected
                .iter()
                .find(|node| node.element_index == original.element_index)
                .unwrap();
            assert_eq!(retained.identity, original.identity);
            assert_eq!(retained.value, original.value);
            assert_eq!(retained.actions, original.actions);
        }
    }
}
