//! Accessibility-snapshot text helpers.
//!
//! `get_window_state` renders the AX/UIA tree as indented text lines like
//! `  [12] AXButton id=btn-ok "OK"`. The harness tests parse that text to find
//! an element's index or assert a control is present — logic that was
//! copy-pasted across the per-app harness files.
//!
//! アクセシビリティのスナップショットをテキストとして扱うための補助処理。
//!
//! `get_window_state` は AX／UIA ツリーを `  [12] AXButton id=btn-ok "OK"` の
//! ように字下げした行で表す。ハーネスのテストではこのテキストを解析し、
//! 要素のインデックスを取得したり、コントロールの存在を確認した
//! りする。以前はアプリごとのハーネスに同じ処理を複製していた。
//!
//! 【補足】このファイルの役割:
//! - 統合テスト用クレート cua-driver-testkit（出荷されない開発専用依存）の一部。
//! - `get_window_state` ツールが返すツリーの文字列から、要素の `[N]` インデックス
//!   （click などのツールで要素を指定するのに使う番号）を探す小さな文字列処理関数群。
//! - 各アプリのハーネステスト（cua-driver の tests/ 配下など）から呼ばれる。
//!   例: `element_index_by_id(text, "btn-ok")` → `[12] AXButton id=btn-ok "OK"` の行から Some(12)。

/// True when the snapshot text is empty or signals a permission wall (TCC on
/// macOS) rather than a real tree — the caller should skip element assertions.
///
/// スナップショットのテキストが空か、実際のツリーではなく権限不足（macOS
/// では TCC）を示す場合は true。この場合、呼び出し元は要素の検証を省略する。
///
/// 【補足】2 行以下しかない場合も「中身のあるツリーではない」とみなす（ウィンドウ見出し程度しか取れていない）。
pub fn looks_empty(text: &str) -> bool {
    let line_count = text.lines().count();
    text.is_empty()
        || line_count <= 2
        || text.contains("Accessibility permission required")
        || text.contains("TCC permission")
}

/// True when an element with `id=<id>` appears in the snapshot.
///
/// `id=<id>` を持つ要素がスナップショットにあれば true。
pub fn has_id(text: &str, id: &str) -> bool {
    text.contains(&format!("id={id}"))
}

/// The `[index]` of the first element line carrying `id=<id>`.
///
/// `id=<id>` を持つ最初の要素行の `[index]`。
pub fn element_index_by_id(text: &str, id: &str) -> Option<u64> {
    index_on_line_matching(text, &format!("id={id}"))
}

/// The `[index]` of the first element line containing `needle` (case-insensitive).
///
/// `needle` を含む最初の要素行の `[index]`。大文字と小文字は区別しない。
pub fn element_index_containing(text: &str, needle: &str) -> Option<u64> {
    let needle = needle.to_lowercase();
    for line in text.lines() {
        if line.to_lowercase().contains(&needle) {
            if let Some(idx) = bracket_index(line) {
                return Some(idx);
            }
        }
    }
    None
}

// 【補足】needle を含む最初の行を探し、その行の `[N]` を返す（大文字小文字は区別する）。
// 最初に見つかった行に `[N]` が無ければ、後続の行は探さずに None になる点が
// element_index_containing() と異なる。
fn index_on_line_matching(text: &str, needle: &str) -> Option<u64> {
    text.lines()
        .find(|line| line.contains(needle))
        .and_then(bracket_index)
}

/// Parse the leading `[N]` index token from an element line.
///
/// 要素行の先頭にある `[N]` のインデックスを読み取る。
///
/// 【補足】`?` 演算子は Option が None ならその場で None を返す早期リターン（Java の null チェック + return 相当）。
fn bracket_index(line: &str) -> Option<u64> {
    let start = line.find('[')? + 1;
    let end = line[start..].find(']')? + start;
    line[start..end].trim().parse().ok()
}
