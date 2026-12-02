/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /review コマンドが GitHub に投稿するレビュー本文へ、PR 由来の
// 信頼できない文字列（ファイルパス、リンター出力、モデルが書いた文章）を埋め込む際の無害化ヘルパー。
// - mdField(): 値をインラインコードスパン `...` に包む（compose-review.ts、lib/convergence.ts から利用）
// - stripCommentGrammar(): HTML コメント記法 `<!--` / `-->` を無害化する（台帳マーカーの偽装対策）
// 本文は人間だけでなく次ラウンドのパイプラインも機械的に読む（台帳マーカーを生テキストから復元する）ため、
// 表示崩れだけでなく「機械可読チャネルの偽装」を防ぐのが主目的。

/**
 * Render a PR-controlled segment — a diff file path, a linter's message — safe to
 * splice into the review body we POST to GitHub. Git allows almost any byte in a
 * filename, so an unescaped path could carry `@mentions`, HTML, Markdown, or a
 * newline that forges body structure. An inline code span makes Markdown/HTML/`@`
 * inert; stripping backticks and newlines stops the value breaking out of the span
 * or forging new lines. (`capture-local`'s `display()` does the terminal-side
 * equivalent for stderr; this is the Markdown-body side.)
 *
 * Shared rather than restated: every body surface that renders a PR-controlled
 * path routes through this ONE function. The convergence paragraph spelled its
 * own backticks at first and shipped the breakout this strip exists to stop —
 * a path recorded in one round's ledger, rendered in the next round's cluster
 * sentence, terminated the code span early and the remainder rendered as live
 * Markdown in the bot's own public body.
 *
 * 日本語
 * PR 側が制御できる断片（差分のファイルパス、リンターのメッセージなど）を、GitHub に POST する
 * レビュー本文へ安全に埋め込める形に整形する。Git はファイル名にほぼ任意のバイトを許すため、
 * エスケープしないパスは `@メンション`、HTML、Markdown、本文構造を偽装する改行を持ち込める。
 * インラインコードスパンで囲めば Markdown/HTML/`@` は無害になり、逆引用符と改行を取り除けば
 * 値がスパンから抜け出したり新しい行を偽装したりできなくなる。（`capture-local` の `display()` が
 * stderr 向けに同等の処理をしており、こちらは Markdown 本文側の対策。）
 *
 * 各所で書き直さず共有している: PR 制御のパスを描画する本文はすべてこの「1 つの」関数を通す。
 * 収束（convergence）段落は当初独自に逆引用符を付けていたため、まさにこの除去が防ぐはずの
 * はみ出しを出荷してしまった — あるラウンドの台帳（ledger）に記録されたパスが次のラウンドの
 * クラスタ文で描画され、コードスパンを途中で閉じ、残りがボット自身の公開本文で生の Markdown として
 * 描画された。
 */
export function mdField(s: unknown): string {
  // Backticks and newlines break OUT of the code span; the comment-grammar
  // half is stripCommentGrammar — one implementation shared with the
  // verbatim-prose exits, so a hardening of the strip reaches both body
  // paths at once.
  // コードスパンから値がはみ出す逆引用符と改行を処理する。
  // コメント構文は stripCommentGrammar で処理し、文章をそのまま引用する場合とも実装を共有して、強化を両方の出力経路に反映する。
  const inner = stripCommentGrammar(String(s).replace(/[`\r\n]+/g, ' ')).trim();
  // A value that strips to nothing would emit a bare pair of backticks, which
  // is not a code span at all: two such runs in one paragraph pair up as
  // opener and closer, and the bot's own prose between them renders as code.
  // Git permits a filename that is nothing but backticks, so the empty case
  // is PR-controlled like every other input here.
  // 除去の結果が空になる値だと裸の逆引用符 2 つ（``）が出力されるが、これはコードスパンにならない。
  // 同じ段落に 2 つあると開始・終了として対になり、間にあるボット自身の文章がコードとして描画されてしまう。
  // Git は逆引用符だけのファイル名も許すので、空のケースも他の入力と同様に PR 側が制御できる。
  // 【補足】そのため空なら '(unnamed)' に置き換える。
  return '`' + (inner === '' ? '(unnamed)' : inner) + '`';
}

/**
 * The comment-grammar half of mdField, shared by mdField itself and by the
 * prose exits that quote model-written text verbatim (blockers, duplicate
 * and cannot-tell entries, not-reviewed disclosures) where a code span is
 * not an option. The posted body is a machine-read channel — the ledger
 * marker is recovered from raw text and the deferred-list block is located
 * by its marker — so a literal `<!--`/`-->` pair in quoted text is a
 * forgery vector (a fake marker occurrence, a fake ledger), never
 * formatting the reader needs. This pipeline's own readers scan the RAW
 * body, and `stripLedgerMarker` takes the FIRST `<!-- qwen-review-ledger`
 * it finds — so a path named `a <!-- qwen-review-ledger .sh` (git permits
 * it) makes the next round's strip swallow everything from the forged
 * opener to the real marker's `-->`, deleting that round's prose AND its
 * marker; a complete forged pair additionally parses as the recovered
 * ledger on any round the real marker is missing. No legitimate value
 * needs raw comment grammar in either surface. The text between the
 * delimiters survives; only the grammar goes inert.
 *
 * 日本語
 * mdField のうち「コメント構文」を扱う半分。mdField 自身と、モデルが書いた文章をそのまま引用する
 * 出力経路（ブロッカー、重複・判断不能のエントリ、未レビューの開示など、コードスパンが使えない場所）で共有する。
 * 投稿される本文は機械が読むチャネルでもある — 台帳マーカーは生テキストから復元され、
 * 保留リストのブロックもマーカーで位置を特定する — ため、引用文中の生の `<!--`/`-->` は
 * 読者に必要な書式ではなく、偽装の手段（偽マーカー、偽の台帳）になる。このパイプライン自身の読み取り処理は
 * 生の本文を走査し、`stripLedgerMarker` は最初に見つかった `<!-- qwen-review-ledger` を採用する。
 * そのため `a <!-- qwen-review-ledger .sh` という名前のパス（Git は許す）があると、次ラウンドの除去処理が
 * 偽の開始から本物のマーカーの `-->` までを丸ごと飲み込み、そのラウンドの文章とマーカーを消してしまう。
 * 偽の開始・終了がそろっていれば、本物のマーカーが欠けたラウンドではそれが台帳として復元されてしまう。
 * どちらの出力経路でも、正当な値が生のコメント構文を必要とすることはない。区切りの間のテキストは残り、
 * 構文だけが無効化される。
 */
export function stripCommentGrammar(s: unknown): string {
  // Coerce like mdField does: scriptLintGate quotes side-file report fields
  // read with `JSON.parse(...) as ScriptLintReport` and no runtime
  // validation, and the report is a side file the review agent can rewrite
  // — a non-string or missing field must degrade to rendered prose, never a
  // TypeError, because a thrown compose loses the whole round, Criticals
  // included (this module's stated invariant for every malformed shape).
  // mdField と同じく値を文字列に変換する。
  // scriptLintGate は補助ファイルを実行時に検証せず ScriptLintReport として JSON.parse し、その項目を引用する。
  // レビューエージェントが書き換えられるファイルなので、文字列以外や値の欠落も文章として表示できるようにする。
  // 合成中の TypeError でラウンド全体が失われると重大な指摘まで消えてしまうため、不正な形でもこのモジュールの方針を守る。
  return String(s).replace(/<!--|-->/g, ' ');
}
