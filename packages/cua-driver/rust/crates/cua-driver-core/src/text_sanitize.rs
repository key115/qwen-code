//! Defensive sanitization for `text` payloads passed to `type_text`.
//!
//! When an LLM agent calls a tool with a long multi-line `text` parameter
//! it occasionally hallucinates its own tool-protocol closing tags into
//! the trailing whitespace. Anthropic's tool-use format uses tags such
//! as `[/text]`, `[/invoke]`, `[/parameter]`, `[/function_calls]` (shown
//! here with brackets so this module itself doesn't recursively trip
//! the sanitizer). The model expects those next in its output buffer
//! and lets a few leak past the parameter boundary. The tool-invocation
//! transport parses the call correctly (it strips these at the protocol
//! layer) but the value of the `text` field still contains them. They
//! get faithfully delivered to the target window. The target then has
//! e.g. `[/text]` and `[/invoke]` typed at the end of its document, and
//! the agent often can't recover (Backspace is blocked on VCL targets
//! under background dispatch, the agent can't see the trailing content
//! without re-snapshotting, etc.).
//!
//! This sanitizer strips a TRAILING run of recognized agent-protocol
//! closing tags before the text leaves the tool layer. Three guardrails
//! against false positives:
//!
//!   1. Only tags whose names are in our known set are eligible.
//!      Generic HTML closing tags (`[/div]`, `[/span]`) are left alone.
//!   2. Only tags appearing at the very end of the string (after
//!      trimming trailing whitespace) are eligible.
//!   3. Only UNBALANCED tags are stripped. If an opening `[text]` (or
//!      `[parameter ...]` etc.) appears earlier in the text, the
//!      closing is treated as legitimate document content.
//!
//! Emits a `tracing::warn` when sanitization fires so daemon operators
//! can see how often agents stumble into this footgun.
//!
//! `type_text` に渡す `text` の値を防御的に整える。
//!
//! LLM エージェントが長い複数行の `text` 引数を渡してツールを呼ぶと、自身の
//! ツールプロトコルの閉じタグを、末尾の空白部分に誤って生成することがある。
//! Anthropic のツール呼び出し形式では `[/text]`、`[/invoke]`、`[/parameter]`、
//! `[/function_calls]` などを使う（このモジュール自身がサニタイザーを再帰的に
//! 作動させないよう、ここでは角括弧で表記している）。モデルが次の出力にこれらを予期し、
//! いくつかを引数の境界より内側に出してしまう。トランスポートはプロトコル側のタグを
//! 取り除いて呼び出しを正しく解析しても、`text` フィールドの値に混入したものは残り、
//! 対象ウィンドウにそのまま届く。たとえば文書末尾に `[/text]` や `[/invoke]` が入力される。
//! VCL の対象にバックグラウンドで Backspace を送れず、再度スナップショットを取らないと
//! 末尾を確認できない、といった事情から、エージェントが復旧できないことも多い。
//!
//! テキストがツール層を出る前に、末尾に連続する既知のエージェントプロトコルの
//! 閉じタグを取り除く。正しい内容まで除いてしまわないよう、次の三つの条件を設ける。
//!
//! 1. 名前が既知の集合に含まれるタグだけを対象とする。`[/div]`、
//! `[/span]` などの一般の HTML 閉じタグはそのまま残す。
//! 2. 末尾の空白を取り除いたうえで、文字列の一番最後にあるタグだけを対象とする。
//! 3. 対にする開始タグがない閉じタグだけを除く。それ以前に `[text]` や
//! `[parameter ...]` などの開始タグがあれば、閉じタグも正当な文書の内容として扱う。
//!
//! サニタイズを行った場合は `tracing::warn` を出力し、この問題がエージェントに
//! どの程度の頻度で生じるか、デーモンの運用者が確認できるようにする。

// 【補足】このファイルの役割:
// type_text（文字入力）ツールに渡された文字列の末尾から、LLM が誤って混入させた
// ツール呼び出し用の閉じタグを取り除く関数 strip_trailing_agent_protocol_tags() を提供する。
// 呼び出し元は各プラットフォームの type_text / type_text_chars 実装
// （platform-macos/src/tools/type_text.rs、platform-linux・platform-windows の tools/impl_.rs）。
// 上の説明ではタグを角括弧 [/text] で表記しているが、実際に検出するのは山括弧の閉じタグ（`</NAME>` 形式）。
// これが無いと、エージェントが入力した文書の末尾に余計なタグ文字列が残り、後から消すのも難しい。

use std::borrow::Cow;

/// Known agent-protocol tag names. These appear in Anthropic's tool-use
/// format (`invoke`, `parameter`, `function_calls`, `text`), in some
/// alternate vendors' formats (`tool_use`, `tool_call`, `function_call`),
/// and in the antml-namespaced variant Claude Code uses for nested
/// invocations.
///
/// 既知のエージェントプロトコルのタグ名。Anthropic のツール呼び出し形式の `invoke`、
/// `parameter`、`function_calls`、`text`、別のベンダーの形式の `tool_use`、`tool_call`、
/// `function_call`、および Claude Code が入れ子の呼び出しに使う antml 名前空間の形式に現れる。
const PROTOCOL_TAG_NAMES: &[&str] = &[
    "text",
    "parameter",
    "invoke",
    "function_calls",
    "function_call",
    "tool_use",
    "tool_call",
    "antml:parameter",
    "antml:invoke",
    "antml:function_calls",
];

/// Strip a trailing run of agent-protocol closing tags from `text`.
///
/// Returns `Cow::Borrowed(text)` when no sanitization was needed (the
/// common case — fast path). Returns `Cow::Owned(stripped)` when the
/// trailing tail matched and a logged warning was emitted.
///
/// See module docs for the false-positive guardrails. The function is
/// pure and allocation-free in the no-match path.
///
/// `text` の末尾に連続するエージェントプロトコルの閉じタグを取り除く。
///
/// 通常どおりサニタイズが不要なら高速経路で `Cow::Borrowed(text)` を返す。
/// 末尾が条件に一致した場合は警告を記録し、`Cow::Owned(stripped)` を返す。
///
/// 誤検出を防ぐ条件はモジュールのドキュメントを参照。この
/// 関数は純粋で、一致しなければメモリの割り当ても発生しない。
///
/// 【補足】`Cow`（Clone-on-Write）は「借用（元の文字列をそのまま参照）」か「所有（新しく作った文字列）」
/// のどちらかを持つ型。ほとんどの入力は変更不要なので、コピーせずに元を返せるようにしている。
/// 処理の流れ:
/// 1. 末尾の空白を除いた位置 `cursor` から、右から左へ 1 つずつ閉じタグを調べる。
/// 2. 既知のタグ名で、かつ前方に対応する開始タグが無い場合だけ取り除き、`cursor` を左へ進める。
/// 3. 条件に合わないものに出会ったら終了し、`cursor` より左側（末尾空白は除去）を返す。
/// 例: "End.\n[/text]\n[/invoke]"（実際は山括弧）→ "End."
pub fn strip_trailing_agent_protocol_tags(text: &str) -> Cow<'_, str> {
    let trimmed = text.trim_end();
    if trimmed.is_empty() {
        return Cow::Borrowed(text);
    }

    // Walk the tail right-to-left collecting closing tags. We accept
    // `</NAME>` patterns where NAME is in the known set. Any text that
    // isn't whitespace AND isn't one of those tags terminates the walk.
    // 末尾から左にたどって閉じタグを集める。NAME が既知の集合にある `</NAME>` 形式だけを
    // 受け付ける。空白にもそのようなタグにも該当しないテキストに出会った時点で探索を終える。
    let mut cursor = trimmed.len();
    let mut stripped_any = false;
    let mut stripped_names: Vec<&str> = Vec::new();
    loop {
        // Skip whitespace between tags.
        // タグとタグの間の空白を読み飛ばす。
        let head = &trimmed[..cursor];
        let trimmed_head = head.trim_end_matches(|c: char| c.is_whitespace());
        cursor = trimmed_head.len();
        if cursor == 0 {
            break;
        }
        // Must end with `>`.
        // 末尾は `>` でなければならない。
        if !trimmed_head.ends_with('>') {
            break;
        }
        // Find the matching `</` opener.
        // 対応する `</` の開始位置を探す。
        let open = match trimmed_head.rfind("</") {
            Some(i) => i,
            None => break,
        };
        // Extract the tag name.
        // タグ名を取り出す。
        let inner = &trimmed_head[open + 2..trimmed_head.len() - 1];
        // No whitespace / attrs allowed in a closing tag.
        // 閉じタグには空白も属性も認めない。
        if inner.is_empty() || inner.chars().any(char::is_whitespace) {
            break;
        }
        if !PROTOCOL_TAG_NAMES
            .iter()
            .any(|name| inner.eq_ignore_ascii_case(name))
        {
            break;
        }
        // Balance check: is there an opening `<NAME` (case-insensitive,
        // optionally followed by `>` or whitespace) earlier in the head?
        // If so, treat the closing as legitimate document content and stop.
        // 開始タグとの対応を確認する。これより前のテキストに、直後が `>` または
        // 空白になることもある `<NAME` 形式の開始タグが、大文字・小文字を区別せずに
        // 存在するか。あれば閉じタグを正当な文書の内容とみなし、そこで止める。
        let preceding = &trimmed_head[..open];
        if has_matching_opener(preceding, inner) {
            break;
        }
        // Strip the closing tag. Continue walking; the agent may have
        // emitted multiple in a row (`[/text][/invoke]`).
        // 閉じタグを取り除き、さらに前を調べる。エージェントが
        // `[/text][/invoke]` のように複数を連続して出力している場合がある。
        stripped_any = true;
        stripped_names.push("</tag>"); // logged generically; specific name in trace below
                                       // ここでは一般的な形でログに記録する。具体的な名前は後続のトレースに出る。
        let _ = stripped_names; // suppress unused warning if log macro short-circuits
                                // ログマクロが途中で評価を終える場合の未使用警告を抑える。
        cursor = open;
        // Don't actually shift `trimmed_head` here — next iteration
        // re-slices `trimmed[..cursor]`.
        // ここで `trimmed_head` 自体は移動させない。次の
        // 反復で `trimmed[..cursor]` からスライスを取り直す。
    }

    if !stripped_any {
        return Cow::Borrowed(text);
    }

    // 【補足】取り除いた部分より左を残し、タグの前にあった改行などの末尾空白も一緒に除く。
    // 警告ログには文字列の中身を出さず、長さだけを記録する（入力内容の漏えいを避けるため）。
    let kept = &trimmed[..cursor];
    let kept_trimmed = kept.trim_end();
    tracing::warn!(
        target: "cua-driver::sanitize",
        "type_text: stripped {} byte(s) of trailing agent-protocol closing tags from text payload. \
         Likely an LLM hallucinating its own tool-invocation tags into the parameter content. \
         Original length: {}, kept: {}.",
        text.len() - kept_trimmed.len(),
        text.len(),
        kept_trimmed.len(),
    );
    Cow::Owned(kept_trimmed.to_owned())
}

/// Returns true iff `prelude` contains an opening tag matching `name`
/// (case-insensitive, with or without attributes). Used by the
/// balance-check guardrail so legitimately-balanced document content
/// like `[text]foo[/text]` is left alone.
///
/// `prelude` に `name` と一致する開始タグがある場合に限って真を返す。
/// 大文字・小文字は区別せず、属性の有無も問わない。開始タグと閉じタグの対応を
/// 確かめることで、`[text]foo[/text]` のように正しく釣り合った文書の内容を残す。
fn has_matching_opener(prelude: &str, name: &str) -> bool {
    // Look for `<NAME>` or `<NAME ` (attributes / namespaces follow with
    // whitespace). Case-insensitive match.
    // `<NAME>` または `<NAME ` を探す。後者では空白の後に
    // 属性や名前空間が続く。大文字・小文字は区別しない。
    let needle_lower = format!("<{}", name.to_ascii_lowercase());
    let prelude_lower = prelude.to_ascii_lowercase();
    let mut from = 0usize;
    while let Some(idx) = prelude_lower[from..].find(&needle_lower) {
        let abs = from + idx;
        let after = abs + needle_lower.len();
        let next = prelude_lower.as_bytes().get(after).copied();
        // Valid opener: next char is `>`, whitespace, or end-of-string.
        // 有効な開始タグでは、次の文字が `>`、空白、または文字列の末尾になる。
        match next {
            None => return true,
            Some(b'>') => return true,
            Some(b) if (b as char).is_whitespace() => return true,
            _ => {
                from = after;
                continue;
            }
        }
    }
    false
}

// 【補足】単体テスト。末尾のプロトコルタグだけが除去され、正当な内容（対になったタグ、
// 一般の HTML、普通の文章、空文字列）は Cow::Borrowed のまま変更されないことを確認する。
#[cfg(test)]
mod tests {
    use super::*;

    // Test inputs use `{C}` / `{I}` / `{P}` / `{F}` placeholders, replaced
    // at runtime with the real closing-tag strings. This lets us write
    // the test source without typing the tags literally — useful if your
    // editor / tool chain is itself sensitive to those sequences.
    // テスト入力では `{C}`、`{I}`、`{P}`、`{F}` を使い、実行時に本来の
    // 閉じタグ文字列に置き換える。テストソースにそのままタグを書かずに済むため、
    // それらの並びを特別扱いするエディターやツールチェーンでも利用できる。
    fn substitute(s: &str) -> String {
        s.replace("{C}", "\x3c/text\x3e")
            .replace("{I}", "\x3c/invoke\x3e")
            .replace("{P}", "\x3c/parameter\x3e")
            .replace("{F}", "\x3c/function_calls\x3e")
            .replace("{aP}", "\x3c/antml:parameter\x3e")
            .replace("{aI}", "\x3c/antml:invoke\x3e")
            .replace("{aF}", "\x3c/antml:function_calls\x3e")
            .replace("{Ot}", "\x3ctext\x3e")
            .replace("{Op}", "\x3cparameter name=\"foo\"\x3e")
    }

    // 【補足】最も典型的な混入例（text と invoke の閉じタグが改行区切りで続く）が除去されることを確認する。
    #[test]
    fn strips_trailing_text_invoke_tail() {
        let bad = substitute("End of document.\n{C}\n{I}");
        let out = strip_trailing_agent_protocol_tags(&bad);
        assert!(matches!(out, Cow::Owned(_)));
        assert_eq!(out, "End of document.");
    }

    // 【補足】名前空間付き（antml:）のタグ名も 3 つ連続で除去されることを確認する。
    #[test]
    fn strips_with_antml_namespace() {
        let bad = substitute("Some body.\n{aP}\n{aI}\n{aF}");
        let out = strip_trailing_agent_protocol_tags(&bad);
        assert!(matches!(out, Cow::Owned(_)));
        assert_eq!(out, "Some body.");
    }

    #[test]
    fn leaves_balanced_text_alone() {
        // User legitimately typed `<text>foo</text>` as document content.
        // Balance check sees the opener and stops.
        // 利用者が文書の内容として正当に `<text>foo</text>` を入力した
        // 場合。対応を調べると開始タグが見つかるので、処理を止める。
        let ok = substitute("{Ot}foo{C}");
        let out = strip_trailing_agent_protocol_tags(&ok);
        assert!(matches!(out, Cow::Borrowed(_)));
        assert_eq!(out, ok);
    }

    // 【補足】属性付きの開始タグ（parameter name="foo"）があれば、対応する閉じタグも残すことを確認する。
    #[test]
    fn leaves_balanced_parameter_alone() {
        let ok = substitute("{Op}body{P}");
        let out = strip_trailing_agent_protocol_tags(&ok);
        assert!(matches!(out, Cow::Borrowed(_)));
        assert_eq!(out, ok);
    }

    #[test]
    fn leaves_unrelated_html_alone() {
        // Generic HTML closing tag — not in the protocol set.
        // 一般的な HTML 閉じタグであり、プロトコル用タグの集合には含まれない。
        let ok = "Hello world </div>";
        let out = strip_trailing_agent_protocol_tags(ok);
        assert!(matches!(out, Cow::Borrowed(_)));
        assert_eq!(out, ok);
    }

    // 【補足】タグを含まない普通の文章は、コピーせず借用のまま返すことを確認する。
    #[test]
    fn leaves_plain_text_alone() {
        let ok = "Lorem ipsum dolor sit amet.";
        let out = strip_trailing_agent_protocol_tags(ok);
        assert!(matches!(out, Cow::Borrowed(_)));
        assert_eq!(out, ok);
    }

    #[test]
    fn strips_only_trailing_protocol_tags_keeps_inner_html() {
        // Inner `<b>...</b>` is legitimate document content; only the
        // trailing protocol tags should be stripped.
        // 内側にある `<b>...</b>` は正当な文書の内容なので、末尾のプロトコルタグだけを取り除く。
        let bad = substitute("Hello <b>world</b>\n{C}");
        let out = strip_trailing_agent_protocol_tags(&bad);
        assert_eq!(out, "Hello <b>world</b>");
    }

    // 【補足】空文字列でも panic せず借用のまま返すことを確認する（早期リターンの経路）。
    #[test]
    fn empty_input_is_borrowed() {
        let out = strip_trailing_agent_protocol_tags("");
        assert!(matches!(out, Cow::Borrowed(_)));
        assert_eq!(out, "");
    }
}
