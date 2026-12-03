//! Shared projection for query-filtered accessibility snapshots.
//!
//! Platform walkers keep their complete native cache so original handles stay
//! resolvable. This module only projects the protocol response to the indexed
//! rows rendered by the filtered Markdown tree.
//!
//! 問い合わせ条件で絞り込んだアクセシビリティスナップショットの共通の応答形式。
//!
//! 各プラットフォームのツリー走査処理は、元のハンドルを引き続き解決できるよう
//! ネイティブキャッシュを完全な形で保つ。ここで絞り込むのはプロトコルの応答だけ
//! で、フィルター済み Markdown ツリーに描いたインデックス付きの行を返す。

// 【補足】このファイルの役割:
// get_window_state などのツールに `query`（例: "Left" のような絞り込み文字列）が渡されたとき、
// 応答 JSON の `elements` 配列を「フィルター済み Markdown ツリーに実際に表示された行」だけに
// 減らす共通関数を提供する。呼び出し元は crates/platform-macos/src/tools/get_window_state.rs、
// crates/platform-windows/src/tools/impl_.rs、crates/platform-linux/src/tools/impl_.rs。
// ネイティブ側の要素キャッシュは絞り込まないため、element_index は元の番号のまま有効で、
// 後続の click 等で同じ index を指定すればそのまま対象を解決できる。

use serde_json::Value;
use std::collections::HashSet;

// 【補足】引数と処理の流れ:
// - elements: 全要素の JSON（各要素は `element_index` フィールドを持つ）。`mut` 付きの値渡しなので
//   所有権ごと受け取り、その場で retain（条件に合わない要素を削除）して返す。
// - query: 絞り込み条件。`None` なら絞り込みなしとして全要素をそのまま返す。
// - filtered_markdown: query で絞り込んだ後の Markdown ツリー文字列。
// 手順:
// 1. Markdown の各行から先頭空白を除き、`- [<番号>]` 形式の行の番号を集めて HashSet にする。
//    例: "  - [3] Left" → 3。形式に合わない行は `?` 演算子で None となり読み飛ばされる。
// 2. elements のうち element_index がその集合に含まれるものだけを残す。
//    マッチした要素だけでなく、ツリー表示に必要な祖先（親ウィンドウ等）の行も Markdown に
//    含まれるので、祖先要素も結果に残る（下のテスト参照）。
pub fn project_elements_for_query(
    mut elements: Vec<Value>,
    query: Option<&str>,
    filtered_markdown: &str,
) -> Vec<Value> {
    if query.is_none() {
        return elements;
    }

    let visible_indices: HashSet<u64> = filtered_markdown
        .lines()
        .filter_map(|line| {
            let rendered = line.trim_start().strip_prefix("- [")?;
            let (index, _) = rendered.split_once(']')?;
            index.parse().ok()
        })
        .collect();
    elements.retain(|entry| {
        entry
            .get("element_index")
            .and_then(Value::as_u64)
            .is_some_and(|index| visible_indices.contains(&index))
    });
    elements
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // 【補足】query 指定時、Markdown に描かれた行（マッチした [3] とその祖先 [0], [1]）だけが
    // 残り、番号が振り直されず元の index のままであることを確認する。番号がずれると後続の
    // クリック操作が別の要素を指してしまうため重要。
    #[test]
    fn projection_preserves_original_indices_for_matches_and_ancestors() {
        let elements = (0..5)
            .map(|element_index| json!({ "element_index": element_index }))
            .collect();
        let markdown = "- [0] Window\n  - [1] Window\n    - [3] Left\n";
        let projected = project_elements_for_query(elements, Some("Left"), markdown);
        let indices: Vec<_> = projected
            .iter()
            .map(|entry| entry["element_index"].as_u64().unwrap())
            .collect();
        assert_eq!(indices, vec![0, 1, 3]);
    }

    // 【補足】query が None のときは Markdown を見ずに全要素をそのまま返すことを確認する。
    #[test]
    fn absent_query_returns_every_element() {
        let elements = vec![json!({ "element_index": 7 })];
        assert_eq!(
            project_elements_for_query(elements.clone(), None, ""),
            elements
        );
    }
}
