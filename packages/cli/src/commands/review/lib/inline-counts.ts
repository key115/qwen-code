/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The inline finding counts, derived from the drafted comments — never accepted
// as numbers.
//
// A count handed over beside the thing it counts is a count that can disagree
// with it, and both directions have now happened on real runs: `submit` once
// took `criticalsInline` as a number and a run posted "Suggestions are inline"
// beside an empty comments array; then `compose-review` kept taking the numbers
// after `submit` stopped, and a dogfooded report-only run — which never reaches
// `submit`'s recount — moved its one Critical from the body list to an inline
// comment, dropped the count on the way, and `compose-review` printed
// `Verdict: Approve` over a Critical the report itself listed. One counting
// function, fed by the comments array both callers already hold.
//
// 日本語
// インライン指摘の件数は、下書きしたコメントから導き出し、数値として受け取ることはしない。
// 数えるものの横で渡された件数は、その対象と食い違い得る。実際の実行で両方向の食い違いが起きた。
// submit がかつて criticalsInline を数値として受け取っていたとき、空のコメント配列の横に「Suggestions are inline」と投稿した。
// その後 submit がやめても compose-review は数値を受け取り続け、試験運用したレポートのみの実行（submit の再集計に到達しない）で、
// 1 件の Critical を本文の一覧からインラインコメントへ移す途中で件数を落とし、レポート自身に Critical が載っているのに
// compose-review は `Verdict: Approve` と出力した。
// そこで、両方の呼び出し元がすでに持っているコメント配列から数える関数を 1 つだけ用意する。

// 【補足】このファイルの役割: PR に投稿するインラインコメントの本文を解析する、Markdown 構文を意識した文字列処理の集約点。
// 1. 重大度マーカー（`**[Critical]**` / `**[Suggestion]**`）の判定と件数集計（severityOf / countInlineFindings / unmarkedComments）
// 2. マーカーの除去（stripSeverityPrefix: `review.attribution: false` のときの投稿形）と、除去後本文の読み戻し
//    （markerStrippedBody / carriedClaimLine / bareClaimLine の各関数）
// 3. 主張行の先頭スロット（台帳 ID `R7-2:`、`(fix-induced)`、`[probe]` などのタグ）の解析（readClaimHead）
// - 主な呼び出し元: packages/cli/src/commands/review/compose-review.ts、submit.ts、presubmit.ts、
//   lib/ledger.ts、lib/review-footer.ts、lib/thread-lifecycle.ts など
// - 難所は CommonMark（Markdown 仕様）の扱い: HTML コメント `<!-- -->`・不可視文字・4 桁以上のインデント（コードブロック）を
//   「描画上見えないもの」「コードとして見えるもの」と正しく区別しないと、書き込み側と読み戻し側で解釈がずれる。
//   コメント中の `#9940 review, audit N` 等は、その不具合を見つけたレビューの記録。

import {
  FINDING_BASELINES,
  FINDING_DIRECTIONS,
} from '@qwen-code/qwen-code-core';
import { LEDGER_ID_READBACK, canonicalLedgerId } from './ledger.js';

/** The severity prefixes the skill mandates on every posted inline comment. */
// スキルが投稿するすべてのインラインコメントに義務付けている重大度の接頭辞。
export const CRITICAL_PREFIX = '**[Critical]**';
export const SUGGESTION_PREFIX = '**[Suggestion]**';

/** A drafted inline comment, as far as counting needs it. */
// 下書きされたインラインコメント（集計に必要な範囲だけを型にしたもの）。
// 【補足】body が `unknown` なのは、モデルが書いた JSON から読むため文字列とは限らないから。
export interface DraftedComment {
  body?: unknown;
}

// Render-nothing residue: whitespace, HTML comments, and Cf runs — what
// the render-nothing projection already removes. Invisible BETWEEN stacked
// markers on the rendered post, so the strip iteration skips it when
// re-classifying; otherwise it hides the second marker from the classifier
// and the loop converges with a bare machine marker intact. Stated once:
// the leading strip, the marker-only test, and the ledger's title read all
// project this same shape.
//
// The token admits exactly ONE parse per residue run, so a
// `RESIDUE*[:：]` quantification stays linear when the colon is absent —
// otherwise the failed colon makes the engine enumerate every
// decomposition of the run, and `stripSeverityPrefix` (every stamped
// GitHub submit, every attribution-off post) wedges synchronously on a
// draft its own gates accept. Both ambiguities are closed: the comment
// alternative's inner loop cannot cross a `-->` (the lazy
// `[\s\S]*?(?:-->|$)` form let one token stretch across the comments
// after it — #9940 review R14-1), and whitespace and format characters
// share ONE class, because `\s` and `\p{Cf}` overlap — U+FEFF is in
// both, the only such codepoint, and as two alternatives it gave a FEFF
// run the same 2^N decompositions (#9940 review R18-1). The merged class
// accepts the identical codepoint set: a character matches it once or
// not at all.
//
// 日本語
// 描画されない残りかす: 空白、HTML コメント、Cf（不可視の書式文字）の連続。描画されないものを除く射影がすでに取り除くものと同じである。
// 描画された投稿では重なったマーカーの「間」にあっても見えないので、除去の繰り返しで再分類するときに読み飛ばす。
// そうしないと 2 つ目のマーカーが分類器から隠れ、機械用のマーカーがむき出しのまま残った状態でループが収束してしまう。
// 1 か所で定義する: 先頭の除去、マーカーだけかどうかの判定、台帳のタイトル読み取りがすべて同じ形を射影する。
//
// このトークンは残りかすの連続 1 つにつき解析方法が 1 通りしかないので、`RESIDUE*[:：]` の量指定はコロンがないときも線形時間で済む。
// そうでないと、コロンの不一致でエンジンが連続の分解方法をすべて列挙し、stripSeverityPrefix（スタンプ付きのすべての GitHub 投稿、
// 帰属表示オフのすべての投稿）が、自身のゲートが受け入れる下書きで同期的に固まってしまう（いわゆる ReDoS）。
// 2 つの曖昧さを両方塞いでいる。コメントの選択肢の内側のループは `-->` をまたげない
// （遅延量指定 `[\s\S]*?(?:-->|$)` の形では 1 つのトークンが後続のコメントまで伸びられた。#9940 review R14-1）。
// また空白と書式文字は 1 つの文字クラスにまとめる。`\s` と `\p{Cf}` は重なっており（U+FEFF が両方に属する唯一の文字）、
// 2 つの選択肢にすると FEFF の連続に同じく 2^N 通りの分解を与えた（#9940 review R18-1）。
// 統合したクラスはまったく同じ文字集合を受け入れ、各文字は 1 回だけ一致するか、まったく一致しない。
// 【補足】String.raw はテンプレートリテラル中のバックスラッシュをエスケープとして解釈しないタグ関数（正規表現を書きやすくする）。
const INVISIBLE_RESIDUE = String.raw`(?:[\s\p{Cf}]|<!--(?:(?!-->)[\s\S])*(?:-->|$))`;

/** Leading residue — stripped before classifying and re-stripping. */
// 先頭の残りかす。分類と再除去の前に取り除く。
export const LEADING_INVISIBLE_RE = new RegExp(`^${INVISIBLE_RESIDUE}+`, 'u');

/**
 * The marker-only test's projection: every residue token swept out,
 * globally. A `^…*$` quantification would NOT do — under the end anchor
 * the unterminated-comment alternative backtracks and swallows visible
 * text to reach `$`, reading `<!-- x -->text` as residue-only.
 */
// マーカーだけかどうかの判定で使う射影: 残りかすのトークンを全体からすべて取り除く。
// `^…*$` の量指定ではうまくいかない。末尾アンカーの下では閉じていないコメントの選択肢がバックトラックして、
// `$` に届くまで見える文字列を飲み込み、`<!-- x -->text` を残りかすだけと読んでしまう。
const ALL_INVISIBLE_RE = new RegExp(INVISIBLE_RESIDUE, 'gu');

/**
 * The separator a marker can trail: residue, an optional colon, residue
 * again — the acceptance the readback projection (`markerStrippedBody`)
 * applies after each marker, so the two marker-strip fixpoints agree on
 * what a stacked-marker run hides. Residue is consumed only when the
 * colon is present: residue before PLAIN content is model text the post
 * keeps (the stamp lands before it), while residue around a separator
 * colon is machine grammar. A `[ \t]`-only colon stopped at the newline
 * the readback's `\s` colon consumed — a newline-then-colon stacked
 * draft read back as carrying its id while the attribution-off post led
 * with `\n:\n…`, a root no later readback could match (#9940 review).
 */
// マーカーの後ろに続き得る区切り: 残りかす、省略可能なコロン、再び残りかす。
// 読み戻しの射影（markerStrippedBody）が各マーカーの後で適用する受け入れ条件と同じなので、
// 2 つのマーカー除去の不動点が、重なったマーカーの連続が何を隠すかについて一致する。
// 残りかすを消費するのはコロンがあるときだけ。普通の内容の前の残りかすは投稿が保持するモデルのテキストであり（スタンプはその前に入る）、
// 区切りのコロンの周りの残りかすは機械の文法である。
// `[ \t]` だけのコロン判定は、読み戻し側の `\s` コロンが消費する改行の手前で止まっていた。
// 改行の後にコロンがある重なった下書きは ID を持つと読み戻される一方、帰属表示オフの投稿は `\n:\n…` で始まり、
// 後のどの読み戻しも一致できないスレッドの根になった（#9940 review）。
const MARKER_SEPARATOR_RE = new RegExp(
  String.raw`^(?:${INVISIBLE_RESIDUE}*[:：]${INVISIBLE_RESIDUE}*|[ \t]*)`,
  'u',
);

/**
 * The line breaks inside a run of render-nothing residue that sit OUTSIDE
 * its HTML comments — the breaks the rendered page has. A break inside a
 * comment stays render-invisible (the comment spans it), so it is not a
 * new rendered line. Stated once for every reader that asks "does this
 * residue move the content to a later line": the stamp's skip, the
 * indented-code test below.
 */
// 描画されない残りかすの連続のうち、HTML コメントの「外」にある改行（描画されたページに現れる改行）。
// コメント内の改行は描画上見えないまま（コメントがそれをまたぐ）なので、新しい描画行にはならない。
// 「この残りかすで内容が後の行に移るか」を問うすべての読み手（スタンプの読み飛ばし、下のインデントコード判定）のために 1 か所で定義する。
export function residueLineBreaks(
  residue: string,
): Array<{ index: number; length: number }> {
  // One ordered walk over both lists — a break-by-span scan was quadratic
  // on a body of thousands of one-line comments (#9940 review, audit).
  // 両方の一覧を順に 1 回たどる。改行ごとにコメント範囲を走査する方法は、
  // 1 行コメントが数千ある本文で二乗の計算量になった（#9940 review, audit）。
  // 【補足】spans はコメントの範囲、各改行 m についてそれより前に終わるコメントを読み飛ばし、
  // m がコメント範囲内なら除外、範囲外なら結果に加える（2 本のポインタによる併合走査）。
  const spans = [...residue.matchAll(/<!--[\s\S]*?(?:-->|$)/g)];
  const out: Array<{ index: number; length: number }> = [];
  let i = 0;
  for (const m of residue.matchAll(/\r\n?|\n/g)) {
    while (
      i < spans.length &&
      spans[i]!.index + spans[i]![0].length <= m.index
    ) {
      i++;
    }
    const span = spans[i];
    if (span !== undefined && span.index <= m.index) continue;
    out.push({ index: m.index, length: m[0].length });
  }
  return out;
}

/**
 * The text with every HTML comment replaced by spaces of the same length —
 * positions preserved, so an index found in the masked text addresses the
 * original. For the reads that must not see grammar INSIDE a comment: a
 * severity marker or a separator colon quoted in one is comment content,
 * not a marker or a separator (#9940 review, audit).
 */
// すべての HTML コメントを同じ長さの空白に置き換えたテキスト。
// 位置が保たれるので、マスクしたテキストで見つけた位置は元のテキストにもそのまま当てはまる。
// コメント内の文法を見てはいけない読み取りのためのもの。コメント内に引用された重大度マーカーや区切りのコロンは、
// コメントの内容であって、マーカーや区切りではない（#9940 review, audit）。
export function maskHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?(?:-->|$)/g, (m) => ' '.repeat(m.length));
}

/**
 * The separator after a severity marker, split for the strip: `strip` is
 * how much of `afterLead` (the text after the marker and its leading
 * residue) the strip removes, and `codeKept` says an indented code block
 * follows — the separator colon, a block boundary, then four columns of
 * indentation. There the strip keeps the last line's indentation: the
 * block is the content's structure, not separator grammar, and a strip
 * that swallowed it posted the block's first line as prose (the
 * attribution-off exit) or read it as the claim (the marked leg) while the
 * stamp kept the block (#9940 review, audit). Without the boundary the
 * indented line is a lazy continuation — prose — on every projection, so
 * the whole separator goes.
 */
// 重大度マーカーの後の区切りを、除去のために分割する。
// strip は afterLead（マーカーとその先頭の残りかすの後のテキスト）のうち除去が取り除く量、
// codeKept はインデントされたコードブロックが続くこと（区切りのコロン、ブロック境界、そして 4 桁のインデント）を表す。
// その場合、除去は最後の行のインデントを残す。そのブロックは内容の構造であって区切りの文法ではない。
// それを飲み込む除去は、ブロックの 1 行目を散文として投稿したり（帰属表示オフの出口）、主張として読んだり（マーカー付きの経路）した一方、
// スタンプはブロックを保持していた（#9940 review, audit）。
// 境界がなければ、インデントされた行はどの射影でも遅延継続行（lazy continuation、つまり散文）なので、区切り全体を取り除く。
// 【補足】例: `**[Critical]**: R1-2: 説明` → afterMarker は `: R1-2: 説明`、strip は `: ` の 2 文字分。
export function separatorStrip(
  afterMarker: string,
  /**
   * Whether the marker's own line is an HTML block (a comment opens it up
   * to three columns in): that line is no paragraph, so the line after it
   * is never a lazy continuation — an indented one is a code block.
   */
  // マーカー自身の行が HTML ブロックか（コメントが 3 桁以内のインデントで始まる）。
  // その行は段落ではないので、次の行は決して遅延継続行にならず、インデントされていればコードブロックになる。
  markerLineIsHtmlBlock = false,
): {
  strip: number;
  codeKept: boolean;
} {
  const separator = MARKER_SEPARATOR_RE.exec(afterMarker)?.[0] ?? '';
  const colonAt = separatorColonAt(separator, markerLineIsHtmlBlock);
  // With no colon the residue before the content is the separator only
  // where it carries a line break: the soft break and the continuation
  // indentation after it go (a lazy continuation folds onto the marker
  // line), while a block boundary and four columns is an indented code
  // block of the content's own, kept. Same-line residue with no colon is
  // model text the post keeps — only spaces and tabs go.
  // コロンがない場合、内容の前の残りかすが区切りになるのは改行を含むときだけである。
  // ソフト改行とその後の継続行のインデントは取り除く（遅延継続行はマーカーの行に折り込まれる）一方、
  // ブロック境界と 4 桁のインデントは内容自身のインデントコードブロックなので残す。
  // コロンのない同じ行の残りかすは投稿が保持するモデルのテキストで、取り除くのはスペースとタブだけである。
  const run =
    colonAt === -1
      ? (LEADING_INVISIBLE_RE.exec(afterMarker)?.[0] ?? '')
      : separator.slice(colonAt + 1);
  const base = colonAt === -1 ? 0 : colonAt + 1;
  // The run's first line is the COLON's line when a colon precedes it: the
  // marker line's HTML-block-ness seeds the walk only while the colon sits
  // on the marker line; a colon on a later line is that line's visible
  // text — a paragraph line unless a comment leads it (an HTML block that
  // ends on the line carrying its `-->`), and an indented line under a
  // paragraph line is its lazy continuation, not code — so the seed is the
  // walk's own state after the residue before the colon (#9940 review,
  // round 29).
  // コロンが前にあるとき、連続の 1 行目はコロンの行である。
  // マーカー行が HTML ブロックかどうかを走査の初期状態に使うのは、コロンがマーカー行にある間だけである。
  // 後の行にあるコロンはその行の見える文字であり、コメントが先頭にない限り段落の行になる
  // （先頭にあれば、`-->` を含む行で終わる HTML ブロック）。段落の行の下のインデントされた行はコードではなく遅延継続行である。
  // そこで初期状態は、コロンより前の残りかすを走査した後の状態とする（#9940 review, round 29）。
  const boundaryBefore = scanResidue(
    separator.slice(0, base),
    markerLineIsHtmlBlock,
  ).boundary;
  const codeAt = codeBlockStartIn(run, boundaryBefore);
  if (codeAt !== -1) return { strip: base + codeAt, codeKept: true };
  // "Same line" is physical: a comment there that spans a break would,
  // once the marker before it is gone, lead its line as an HTML block that
  // ends on that first line and re-shape the line after it into a block of
  // its own (indented: code) — the residue goes with the rest of the run
  // (#9940 review, round 29 audit).
  // 「同じ行」は物理的な行を意味する。そこにある改行をまたぐコメントは、前のマーカーがなくなると、
  // その行の先頭に立って 1 行目で終わる HTML ブロックとなり、次の行を独自のブロック（インデントされていればコード）に作り変えてしまう。
  // そのため残りかすは連続の残りと一緒に取り除く（#9940 review, round 29 audit）。
  if (colonAt === -1 && !/\r\n?|\n/.test(run)) {
    return {
      strip: /^[ \t]*/.exec(afterMarker)?.[0].length ?? 0,
      codeKept: false,
    };
  }
  return { strip: base + residueStripLength(run), codeKept: false };
}

/**
 * Where the separator colon sits in a separator run, or -1: the search runs
 * with comments masked (a colon quoted in one is comment content), and a
 * colon on an indented code line behind a block boundary is code, not the
 * separator — `\n\n    : colon-led` is a code block whose text starts with
 * a colon (#9940 review, audit 5).
 */
// 区切りの連続の中で区切りのコロンがある位置。なければ -1。
// 検索はコメントをマスクして行う（コメント内に引用されたコロンはコメントの内容）。
// ブロック境界の後のインデントされたコード行にあるコロンはコードであって区切りではない。
// `\n\n    : colon-led` はコロンで始まるコードブロックである（#9940 review, audit 5）。
export function separatorColonAt(
  separator: string,
  /** Whether the marker's own line is an HTML block — see `separatorStrip`. */
  // マーカー自身の行が HTML ブロックか（separatorStrip を参照）。
  boundaryBefore = false,
): number {
  const colonAt = maskHtmlComments(separator).search(/[:：]/);
  if (colonAt === -1) return -1;
  // A colon on, or after, an indented code block the residue opened is
  // content — the block's first character, or a paragraph after the block
  // — never the separator (#9940 review, round 28: the same boundary state
  // `codeBlockStartIn` keeps, the marker line's HTML-block-ness included).
  // 残りかすが開いたインデントコードブロックの上、またはその後にあるコロンは内容であり
  // （ブロックの最初の文字、またはブロックの後の段落）、区切りにはならない
  // （#9940 review, round 28: codeBlockStartIn が保持するのと同じ境界状態で、マーカー行が HTML ブロックかどうかも含む）。
  return codeBlockStartIn(separator.slice(0, colonAt), boundaryBefore) === -1
    ? colonAt
    : -1;
}

/**
 * Where an indented code block begins inside a run of residue, or -1: the
 * offset just past a line break that follows a block boundary and leads a
 * line of four or more columns — the residue's own last line (the
 * indentation the content sits on), or an earlier comment LINE at four
 * columns, which is visible code, not render-nothing residue (a quoted
 * `    <!-- qwen-review -->` line vanished from the attribution-off post)
 * (#9940 review, audit 6).
 */
// 残りかすの連続の中でインデントコードブロックが始まる位置。なければ -1。
// ブロック境界の後の改行の直後で、4 桁以上のインデントの行を始める位置を指す。
// 対象は残りかす自身の最後の行（内容が載るインデント）か、それより前にある 4 桁インデントのコメント行である。
// 後者は描画されない残りかすではなく見えるコードである（引用された `    <!-- qwen-review -->` の行が帰属表示オフの投稿から消えていた）
// （#9940 review, audit 6）。
export function codeBlockStartIn(run: string, boundaryBefore = false): number {
  return scanResidue(run, boundaryBefore).codeAt;
}

/**
 * The block structure of a run of residue, walked over its PHYSICAL lines
 * from the state of the line the run starts on: `codeAt` is where an
 * indented code block begins (-1: nowhere), `boundary` whether an indented
 * line after the run's last line would be one.
 *
 * The boundary is the state SINCE the last paragraph line: a line that is
 * neither blank nor an HTML block (a format character or NBSP alone is
 * text) opens a paragraph, and an indented line after it is that
 * paragraph's lazy continuation — a boundary seen earlier does not survive
 * it (#9940 review, round 28). A comment up to three columns in opens an
 * HTML block that runs to the first line containing `-->` — the opener's
 * own line included — and every line of it is the block's; but a comment
 * that opens LATER on a line hides no break: the block that line was, if
 * any, closed on it, and the lines the comment runs on are lines of their
 * own — a paragraph line under an already-closed block, a blank line, a
 * fresh block — which the comment-span view `residueLineBreaks` takes
 * misread as one HTML-block line (#9940 review, round 29 audit).
 */
// 残りかすの連続のブロック構造を、連続が始まる行の状態から物理的な行ごとにたどって求める。
// codeAt はインデントコードブロックが始まる位置（-1 はなし）、boundary は連続の最後の行の後のインデントされた行がコードブロックになるかを表す。
//
// boundary は最後の段落行「以降」の状態である。空行でも HTML ブロックでもない行（書式文字や NBSP だけでもテキスト）は段落を開き、
// その後のインデントされた行はその段落の遅延継続行になる。それ以前に見た境界は引き継がれない（#9940 review, round 28）。
// 3 桁以内のインデントで始まるコメントは、`-->` を含む最初の行（開始行自身を含む）まで続く HTML ブロックを開き、その各行はブロックに属する。
// しかし行の途中で始まるコメントは改行を隠さない。その行がブロックだったならその行で閉じており、コメントがまたがる行はそれぞれ独立した行である
// （すでに閉じたブロックの下の段落行、空行、新しいブロック）。コメント範囲で見る residueLineBreaks はこれらを 1 つの HTML ブロック行と誤読する
// （#9940 review, round 29 audit）。
// 【補足】状態変数: boundary（ブロック境界の直後か）、inBlock（HTML ブロック内か）、inCode（コードブロック内か）、
// lastIsCode（最後の行がコードか）。CommonMark ではブロック境界（空行・HTML ブロック終了）の後の 4 桁インデント行がコードブロックになる。
function scanResidue(
  run: string,
  boundaryBefore: boolean,
): { codeAt: number; boundary: boolean; lastIsCode: boolean } {
  const breaks = [...run.matchAll(/\r\n?|\n/g)];
  // Blank by CommonMark's rule — spaces and tabs only. `trim()` also eats
  // an NBSP or a BOM, and a line of those under a boundary is an indented
  // code line, not a paragraph line (#9940 review, round 29 audit).
  // CommonMark の規則による空行（スペースとタブのみ）。trim() は NBSP や BOM も削ってしまうが、
  // 境界の下にあるそうした文字だけの行はインデントされたコード行であって段落行ではない（#9940 review, round 29 audit）。
  const blank = (line: string) => /^[ \t]*$/.test(line);
  let boundary = boundaryBefore;
  let inBlock = false;
  let inCode = false;
  let codeAt = -1;
  let lastIsCode = false;
  for (let i = 0; i < breaks.length; i++) {
    const start = breaks[i]!.index + breaks[i]![0].length;
    const last = i === breaks.length - 1;
    const segment = run.slice(start, last ? run.length : breaks[i + 1]!.index);
    // The run's last line is the indentation the CONTENT sits on — never
    // blank, whatever follows it.
    // 連続の最後の行は内容が載るインデントであり、後に何が続いても空行にはならない。
    const indented = indentColumns(segment) >= 4 && (last || !blank(segment));
    if (inCode) {
      // A code block runs on through indented lines (and blank ones — a
      // boundary that re-opens it, the same state either way); a line under
      // four columns with text ends it.
      // コードブロックはインデントされた行（と空行。再びブロックを開く境界であり、どちらでも同じ状態）の間続き、
      // 4 桁未満のインデントで文字のある行が来ると終わる。
      if (indented) {
        if (last) lastIsCode = true;
        continue;
      }
      inCode = false;
    }
    if (inBlock) {
      if (segment.includes('-->')) {
        inBlock = false;
        boundary = true;
      }
      continue;
    }
    if (boundary && indented) {
      if (codeAt === -1) codeAt = start;
      inCode = true;
      if (last) lastIsCode = true;
    } else if (!last && blank(segment)) {
      boundary = true;
    } else if (/^ {0,3}<!--/.test(segment)) {
      if (segment.includes('-->')) boundary = true;
      else inBlock = true;
    } else {
      boundary = false;
    }
  }
  return { codeAt, boundary, lastIsCode };
}

/**
 * Whether the line a marker sits on opens as an HTML block: the residue
 * before the marker, on the marker's own line, starts with a comment up to
 * three columns in (#9940 review, audit 6).
 */
// マーカーがある行が HTML ブロックとして始まるか。
// マーカーより前で、マーカー自身の行にある残りかすが、3 桁以内のインデントのコメントで始まる場合に true（#9940 review, audit 6）。
export function markerLineOpensHtmlBlock(leading: string): boolean {
  // Physical lines: a comment that opens mid-line hides no break (see
  // `scanResidue`), and the marker's line is an HTML block's when a
  // comment-led line above it is still open on it (#9940 review, round 29
  // audit).
  // 物理的な行で判定する。行の途中で始まるコメントは改行を隠さない（scanResidue を参照）。
  // また、上にあるコメントで始まる行のブロックがマーカーの行でもまだ開いていれば、マーカーの行は HTML ブロックに属する
  // （#9940 review, round 29 audit）。
  const lines = leading.split(/\r\n?|\n/);
  let inBlock = false;
  for (const line of lines.slice(0, -1)) {
    if (inBlock) {
      if (line.includes('-->')) inBlock = false;
    } else if (/^ {0,3}<!--/.test(line) && !line.includes('-->')) {
      inBlock = true;
    }
  }
  return inBlock || /^ {0,3}<!--/.test(lines[lines.length - 1]!);
}

/**
 * How much of a separator's residue run the strip removes: all of it, except
 * that after the LAST line break only spaces and tabs go — a format
 * character or NBSP leading the content line is the line's own text (it
 * shields a `#` or `>` from opening a construct), and a comment there is a
 * line-leading HTML block; consuming them re-shaped the line the content
 * renders on (#9940 review, audit 5).
 */
// 区切りの残りかすの連続のうち、除去が取り除く量。基本はすべてだが、最後の改行の後はスペースとタブだけを取り除く。
// 内容の行の先頭にある書式文字や NBSP はその行自身のテキストであり（`#` や `>` が構文を開くのを防ぐ）、
// そこにあるコメントは行頭の HTML ブロックである。それらを消費すると内容が描画される行の形が変わってしまった（#9940 review, audit 5）。
function residueStripLength(run: string): number {
  const breaks = residueLineBreaks(run);
  if (breaks.length === 0) return run.length;
  const last = breaks[breaks.length - 1]!;
  const end = last.index + last.length;
  return end + (/^[ \t]*/.exec(run.slice(end))?.[0].length ?? 0);
}

/**
 * CommonMark's indentation of a line: spaces count one column, a tab
 * advances to the next multiple of four; counting stops at the first other
 * character. Four or more columns is an indented code block. The ONE
 * statement every indentation test applies — a character-counting test
 * (`/^(?: {4,}|\t)/`) disagreed with this on tab-mixed indents such as
 * `  \t`, and the two readback legs disagreed with each other (#9940
 * review, audit). The line model (`scanLines`) still counts characters —
 * its `code` class differs from this only on tab-mixed indents, and only
 * where the gate is more permissive.
 */
// CommonMark における行のインデント幅。スペースは 1 桁、タブは次の 4 の倍数まで進め、それ以外の文字で数えるのをやめる。
// 4 桁以上はインデントコードブロックである。すべてのインデント判定が使う唯一の定義である。
// 文字数で数える判定（`/^(?: {4,}|\t)/`）は `  \t` のようなタブ混じりのインデントでこれと食い違い、2 つの読み戻し経路も互いに食い違った
// （#9940 review, audit）。行モデル（scanLines）は今も文字数で数えるが、その code クラスがこれと異なるのはタブ混じりのインデントだけで、
// しかもゲートがより寛容になる側だけである。
// 【補足】例: `  \t` → 2 桁の後のタブで 4 桁に進む → 4（コード）。`\t` → 4。`   ` → 3。
export function indentColumns(line: string): number {
  let columns = 0;
  for (const ch of line) {
    if (ch === ' ') columns += 1;
    else if (ch === '\t') columns += 4 - (columns % 4);
    else break;
  }
  return columns;
}

/**
 * Whether the content after a run of render-nothing residue begins as an
 * INDENTED CODE BLOCK: the residue puts the content at the start of a
 * rendered line (a break outside comments — or the residue opens the
 * body, `atLineStart`), and the spaces and tabs after that reach four
 * columns before anything visible (`indentColumns`). CommonMark renders
 * that line as an indented code block; no claim lives there, so a code
 * block that happens to start `R1-2:` is not a carried id — read as one, a
 * fresh finding was diverted into R1-2's thread as a re-post (#9940
 * review, audit).
 */
// 描画されない残りかすの連続の後の内容が、インデントコードブロックとして始まるか。
// 残りかすが内容を描画行の先頭に置き（コメント外の改行、または残りかすが本文の先頭である atLineStart）、
// その後のスペースとタブが、見える文字より前に 4 桁に達する（indentColumns）場合である。
// CommonMark はその行をインデントコードブロックとして描画する。そこに主張はないので、たまたま `R1-2:` で始まるコードブロックは
// 引き継いだ ID ではない。ID として読むと、新しい指摘が再投稿として R1-2 のスレッドへ振り分けられてしまった（#9940 review, audit）。
export function codeIndentedAfter(
  residue: string,
  atLineStart: boolean,
): boolean {
  // The residue's last line is the content's; the lines before it are
  // classified by the one walk (`scanResidue`) — from the document start
  // (a boundary; the first line is a line of its own, hence the break put
  // in front of it), or from the state of the paragraph line the residue
  // follows visible text on. A tail of four columns is code only under a
  // boundary or inside a code block a line above opened; under a
  // paragraph line — a format character alone — it is a lazy continuation
  // (#9940 review, round 29 audit).
  // 残りかすの最後の行は内容の行であり、それより前の行は 1 つの走査（scanResidue）で分類する。
  // 文書の先頭からの場合（境界あり。最初の行は独立した行なので、その前に改行を置く）か、
  // 残りかすが見える文字の後に続く段落行の状態からの場合がある。
  // 末尾の 4 桁インデントがコードになるのは、境界の下か、上の行が開いたコードブロック内にある場合だけである。
  // 段落行（書式文字だけの行も含む）の下では遅延継続行になる（#9940 review, round 29 audit）。
  return atLineStart
    ? scanResidue(`\n${residue}`, true).lastIsCode
    : scanResidue(residue, false).lastIsCode;
}

/**
 * The claim line of a MARKER-LESS body — the attribution-off posted shape,
 * where the visible marker was stripped and the claim leads the first
 * rendered line — or null when no claim line exists there: the first
 * visible line is indented code. The ONE statement of the bare readback
 * leg, shared by the thread matcher and presubmit's carried-id extractor
 * so the two cannot drift (#9940 review, audit).
 */
// マーカーのない本文（帰属表示オフで投稿された形。見えるマーカーが除去され、主張が最初の描画行の先頭にある）の主張行。
// そこに主張行がなければ null（最初の見える行がインデントコードの場合）。
// マーカーなしの読み戻し経路の唯一の定義であり、スレッドの照合処理と presubmit の引き継ぎ ID 抽出処理で共有して両者がずれないようにする
// （#9940 review, audit）。
export function bareClaimLine(body: string): string | null {
  const lead = LEADING_INVISIBLE_RE.exec(body)?.[0] ?? '';
  // The first rendered line is code when ANY line of the residue is — an
  // indented comment line, or an indented line of format characters — not
  // only when the content's own line is: the marked leg keeps the code
  // block from its first line and reads no claim off it, and the two legs
  // must agree (#9940 review, round 29 audit).
  // 最初の描画行がコードになるのは、内容の行自身がコードの場合だけでなく、残りかすのどれかの行がコードの場合も同じである
  // （インデントされたコメント行、インデントされた書式文字の行）。
  // マーカー付きの経路は最初の行からコードブロックを保持し、そこから主張を読まないので、2 つの経路は一致しなければならない
  // （#9940 review, round 29 audit）。
  if (codeBlockStartIn(`\n${lead}`, true) !== -1) return null;
  return body
    .slice(lead.length)
    .split(/\r\n?|\n/)[0]!
    .trim();
}

/**
 * Which severity marker a drafted comment opens with — or null for neither.
 *
 * The ONE statement of the predicate. The counter and the unmarked-scan each
 * restated it at first, and drift between restatements is exactly the
 * bug-class this file's header describes; every caller classifies through
 * here so the two can never disagree about what "marked" means.
 *
 * Classification runs on the same projection the post-time strip matches:
 * leading render-nothing residue is invisible BEFORE the marker on the
 * rendered post, so a gate that classified the raw bytes refused exactly
 * the drafts the strip is written and tested to accept, forcing a pointless
 * re-compose.
 */
// 下書きコメントがどちらの重大度マーカーで始まるか。どちらでもなければ null。
// この述語の唯一の定義である。当初は集計処理とマーカーなしの検出処理がそれぞれ書き直しており、
// 書き直し同士のずれはまさにこのファイルの冒頭が述べる種類の不具合である。
// すべての呼び出し元がここを通して分類するので、「マーカー付き」の意味について両者が食い違うことはない。
//
// 分類は、投稿時の除去が照合するのと同じ射影の上で行う。
// 先頭の描画されない残りかすは描画された投稿ではマーカーの前で見えないので、生のバイト列で分類するゲートは、
// 除去処理が受け入れるよう書かれテストされている下書きそのものを拒否し、無意味な再組み立てを強いていた。
// 【補足】戻り値の型 `'critical' | 'suggestion' | null` は文字列リテラル型のユニオン（Java の enum に近いが、実体は単なる文字列）。
export function severityOf(
  c: DraftedComment,
): 'critical' | 'suggestion' | null {
  if (typeof c?.body !== 'string') return null;
  const leading = LEADING_INVISIBLE_RE.exec(c.body)?.[0] ?? '';
  // A marker on an indented code line is code — an earlier comment quoted
  // as a code block, not this one's marker. Decided HERE, in the one
  // predicate every strip, readback and stamp consult, so none of them can
  // read a marker the others do not (#9940 review, audit 4 and 5).
  // インデントされたコード行にあるマーカーはコードであり、コードブロックとして引用された以前のコメントで、このコメントのマーカーではない。
  // すべての除去、読み戻し、スタンプが参照する唯一の述語であるここで決めるので、他が読まないマーカーをどれかが読むことはない
  // （#9940 review, audit 4 and 5）。
  if (codeIndentedAfter(leading, true)) return null;
  const body = c.body.slice(leading.length);
  if (body.startsWith(CRITICAL_PREFIX)) return 'critical';
  if (body.startsWith(SUGGESTION_PREFIX)) return 'suggestion';
  return null;
}

/**
 * The claim line a marked finding leads with: the severity marker, any
 * colon/whitespace right after it, and every line past the first stripped.
 * Null when the body opens with neither marker — `submit` refuses to post an
 * unmarked finding, so an unmarked body is not a finding and has no claim
 * line to read back.
 *
 * The ONE statement of the readback strip. compose-review's ledger builder
 * and presubmit's carried-id extractor both feed this line to
 * `LEDGER_ID_READBACK`, so the no-marker decision and the slice order can no
 * longer drift between the write side and the read sides — the drift the
 * shared regex removed for the id half (#9212 review).
 *
 * The slice runs on the same projection the classifier admits: leading
 * render-nothing residue is invisible BEFORE the marker on the rendered
 * post, so slicing the raw bytes cut mid-marker; the same residue can sit
 * BETWEEN the marker and the carried id; and the separator admits both
 * colon widths — every shape `severityOf` and `stripSeverityPrefix`
 * accept, and a shape they accept must read back, not garble or null.
 */
// マーカー付きの指摘の先頭にある主張行。重大度マーカー、その直後のコロンや空白、1 行目より後のすべての行を取り除いたもの。
// 本文がどちらのマーカーでも始まらなければ null。submit はマーカーのない指摘の投稿を拒否するので、マーカーのない本文は指摘ではなく、
// 読み戻す主張行もない。
//
// 読み戻し用の除去の唯一の定義である。compose-review の台帳作成処理と presubmit の引き継ぎ ID 抽出処理は、どちらもこの行を
// LEDGER_ID_READBACK に渡すので、マーカーなしの判断や切り出しの順序が書き込み側と読み取り側でずれることはもうない
// （ID の部分については共有の正規表現がそのずれを解消した。#9212 review）。
//
// 切り出しは分類器が受け入れるのと同じ射影の上で行う。先頭の描画されない残りかすは描画された投稿ではマーカーの前で見えないので、
// 生のバイト列で切り出すとマーカーの途中で切れていた。同じ残りかすはマーカーと引き継いだ ID の「間」にも置ける。
// 区切りは半角・全角どちらのコロンも受け入れる。severityOf と stripSeverityPrefix が受け入れるすべての形であり、
// それらが受け入れる形は、文字化けや null にならずに読み戻せなければならない。
export function carriedClaimLine(body: string): string | null {
  const rest = markerStrippedBody(body);
  if (rest === null) return null;
  // The strip keeps the indentation of a content line that opens an
  // indented code block (see `markerStrippedBody`): that line is code,
  // not a claim — the empty claim line, like a marker-only body's.
  // インデントコードブロックを開く内容の行については、除去がインデントを残す（markerStrippedBody を参照）。
  // その行はコードであって主張ではないので、マーカーだけの本文と同じく空の主張行とする。
  if (indentColumns(rest) >= 4) return '';
  return rest.split(/\r\n?|\n/)[0]!.trim();
}

/**
 * The WHOLE body past the severity marker (and the residue-and-colon
 * separator trailing it) — the multi-line form of the readback strip
 * above, and the same ONE statement: `carriedClaimLine` is its first
 * line, and the floor
 * enforcement's moved-record title is its collapsed whole. A second
 * restatement of the marker slice in either consumer is the drift class
 * this file's header exists to prevent. Null when the body opens with
 * neither marker.
 *
 * The strip iterates the WHOLE stacked marker run: a looping model drafts
 * stacked markers, and every strip that decides what POSTS iterates them to
 * a fixpoint (`stripSeverityPrefix`) — a readback that stopped at the first
 * marker hid a carried id behind the second, so the gate saw no re-post
 * while the Aone relocate leg carried the id standing (#9940 review).
 */
// 重大度マーカー（とその後に続く残りかすとコロンの区切り）より後の本文全体。
// 上の読み戻し用の除去の複数行版であり、同じ唯一の定義である。carriedClaimLine はその 1 行目、
// 最低条件の強制処理が移した記録のタイトルはその全体を 1 行にまとめたものである。
// どちらかの利用側でマーカーの切り出しを書き直すことは、このファイルの冒頭が防ぐためにある種類のずれである。
// 本文がどちらのマーカーでも始まらなければ null。
//
// 除去は重なったマーカーの連続「全体」を繰り返し処理する。ループに陥ったモデルはマーカーを重ねて下書きし、
// 何を投稿するかを決めるすべての除去はそれを不動点まで繰り返す（stripSeverityPrefix）。
// 最初のマーカーで止まる読み戻しは 2 つ目の後ろに引き継いだ ID を隠し、Aone の移設経路が ID を有効なまま引き継いでいる間、
// ゲートは再投稿を検出できなかった（#9940 review）。
// 【補足】`for (;;)` は無限ループ（Java の `for (;;)` / `while (true)` と同じ）。severityOf が null になる（マーカーがなくなる）か
// コードブロックを残すまで、先頭のマーカーと区切りを 1 つずつ剥がしていく。
export function markerStrippedBody(body: string): string | null {
  if (severityOf({ body }) === null) return null;
  let current = body;
  for (;;) {
    const sev = severityOf({ body: current });
    // At the fixpoint the readback reads past render-nothing residue the
    // post keeps (a same-line comment before the claim renders as nothing
    // either way); a kept code block returned above keeps its indentation.
    // 不動点では、読み戻しは投稿が保持する描画されない残りかすを読み飛ばす（主張の前の同じ行のコメントはどちらにしても何も描画しない）。
    // 上で返した保持コードブロックはインデントを保つ。
    if (sev === null) return current.replace(LEADING_INVISIBLE_RE, '');
    const marker = sev === 'critical' ? CRITICAL_PREFIX : SUGGESTION_PREFIX;
    const leading = LEADING_INVISIBLE_RE.exec(current)?.[0] ?? '';
    const afterMarker = current.slice(leading.length + marker.length);
    // The separator after the marker — with or without a colon — goes;
    // an indented code block behind a block boundary keeps its indentation
    // (`separatorStrip`): the block is the content's structure, and
    // `carriedClaimLine` reads no claim off such a line (#9940 review,
    // audit). Kept code is content, not a further marker to strip.
    // マーカーの後の区切りは、コロンの有無にかかわらず取り除く。
    // ブロック境界の後のインデントコードブロックはインデントを保つ（separatorStrip）。そのブロックは内容の構造であり、
    // carriedClaimLine はそうした行から主張を読まない（#9940 review, audit）。保持したコードは内容であって、さらに除去するマーカーではない。
    const { strip, codeKept } = separatorStrip(
      afterMarker,
      markerLineOpensHtmlBlock(leading),
    );
    current = afterMarker.slice(strip);
    if (codeKept) return current;
    // The residue stays between iterations — the NEXT marker's line is
    // classified on it (a comment leading that line makes it an HTML
    // block); stripping it here read the post's kept code block as prose
    // (#9940 review, round 28). The readback reads past render-nothing
    // residue at the fixpoint, below.
    // 残りかすは繰り返しの間も残す。次のマーカーの行はそれに基づいて分類される（その行の先頭にあるコメントはその行を HTML ブロックにする）。
    // ここで取り除くと、投稿が保持したコードブロックを散文として読んでいた（#9940 review, round 28）。
    // 読み戻しは下の不動点で、描画されない残りかすを読み飛ばす。
  }
}

/** How many drafted comments open with each severity marker. */
// 各重大度マーカーで始まる下書きコメントの件数。
// 【補足】compose-review.ts / submit.ts が判定（Approve / Comment / Request changes）を決める根拠になる件数。
export function countInlineFindings(comments: readonly DraftedComment[]): {
  criticalsInline: number;
  suggestionsInline: number;
} {
  let criticalsInline = 0;
  let suggestionsInline = 0;
  for (const c of comments) {
    const severity = severityOf(c);
    if (severity === 'critical') criticalsInline++;
    else if (severity === 'suggestion') suggestionsInline++;
  }
  return { criticalsInline, suggestionsInline };
}

/**
 * Both severity markers, wherever they sit — the projection the
 * marker-only test applies to a remainder before asking whether anything
 * is left (see `stripSeverityPrefix`).
 */
// どこにあっても両方の重大度マーカーに一致する正規表現。マーカーだけかどうかの判定で、何か残るかを問う前に残りの部分へ適用する射影
// （stripSeverityPrefix を参照）。
// 【補足】`replace(/[.*+?^${}()|[\]\\]/g, '\\$&')` は正規表現の特殊文字をエスケープする定番の処理（`**[` などを文字どおりに一致させる）。
const MARKERS_RE = new RegExp(
  `${CRITICAL_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|${SUGGESTION_PREFIX.replace(
    /[.*+?^${}()|[\]\\]/g,
    '\\$&',
  )}`,
  'g',
);

/**
 * The body with its leading severity markers removed — the shape an
 * attribution-off (`review.attribution: false`) run POSTS, applied by
 * `submit` after the verdict was counted from the marked payload.
 *
 * Iterative: a looping model can draft stacked markers
 * (`**[Critical]** **[Suggestion]** …`), and stripping only the first posts
 * the second — the bare machine marker the mode exists to remove. The
 * classification delegates to `severityOf` so "marked" keeps its ONE
 * statement. A body that is nothing but markers strips to the empty string;
 * `submit`'s consistency gate refuses exactly that shape before the post
 * transform runs, so an empty result never reaches GitHub.
 *
 * The separator each marker trails matches the readback's acceptance
 * (`MARKER_SEPARATOR_RE`), so a draft the ledger reads as CARRIED posts
 * leading with the same claim the readback read (#9940 review).
 */
// 先頭の重大度マーカーを取り除いた本文。帰属表示オフ（`review.attribution: false`）の実行が投稿する形で、
// マーカー付きの内容から判定を数えた後に submit が適用する。
//
// 繰り返し処理する。ループに陥ったモデルはマーカーを重ねて下書きすることがあり（`**[Critical]** **[Suggestion]** …`）、
// 最初だけを取り除くと 2 つ目が投稿されてしまう。それはこのモードが取り除くためにある、むき出しの機械用マーカーである。
// 分類は severityOf に委ね、「マーカー付き」の定義を 1 つに保つ。
// マーカーだけの本文は空文字列になる。submit の整合性ゲートは投稿変換の前にまさにその形を拒否するので、空の結果が GitHub に届くことはない。
//
// 各マーカーの後に続く区切りは読み戻しの受け入れ条件（MARKER_SEPARATOR_RE）と一致するので、
// 台帳が引き継ぎと読む下書きは、読み戻しが読んだのと同じ主張で始まる形で投稿される（#9940 review）。
export function stripSeverityPrefix(body: string): string {
  let current = body;
  let stripped = false;
  let kept = false;
  for (;;) {
    // `severityOf` reads no marker off an indented code line — a body that
    // opens with one (an earlier comment quoted as code), or a kept block
    // the strip before left leading (#9940 review, audit 4).
    // severityOf はインデントされたコード行からマーカーを読まない。そうした行で始まる本文（コードとして引用された以前のコメント）や、
    // 前の除去が先頭に残した保持ブロックが該当する（#9940 review, audit 4）。
    const severity = severityOf({ body: current });
    if (severity === null) break;
    stripped = true;
    const leading = LEADING_INVISIBLE_RE.exec(current)?.[0] ?? '';
    const prefix =
      severity === 'critical' ? CRITICAL_PREFIX : SUGGESTION_PREFIX;
    const afterMarker = current.slice(leading.length + prefix.length);
    // The separator after the marker goes; an indented code block behind
    // a block boundary keeps its indentation (`separatorStrip`) and is
    // content, not a further marker to strip.
    // マーカーの後の区切りは取り除く。ブロック境界の後のインデントコードブロックはインデントを保ち（separatorStrip）、
    // 内容であって、さらに除去するマーカーではない。
    const { strip, codeKept } = separatorStrip(
      afterMarker,
      markerLineOpensHtmlBlock(leading),
    );
    current = afterMarker.slice(strip);
    if (codeKept) {
      kept = true;
      break;
    }
  }
  // A body that was nothing but markers and residue strips to the empty
  // string. Tested ONCE, at the fixpoint: testing the remainder after every
  // marker scanned the whole body per marker, and a run of twenty thousand
  // stacked markers took nine seconds (#9940 review, audit).
  //
  // A kept code block is visible by construction — a comment on a code
  // line is text — but "visible" is not "content": a body of a marker, a
  // blank line and an INDENTED marker kept the second one and posted a
  // comment whose only content is a bare machine marker rendered as code,
  // with `submit`'s renders-as-nothing refusal disarmed because the
  // remainder was non-empty. Projecting the markers out of the remainder
  // separates the two: a kept block holding real text (a quoted
  // `    <!-- qwen-review -->` line, `    const x = 1;`) still posts
  // (#9940 review, round 30).
  // マーカーと残りかすだけだった本文は空文字列になる。判定は不動点で 1 回だけ行う。
  // マーカーごとに残りを判定すると本文全体をマーカーの数だけ走査し、2 万個の重なったマーカーで 9 秒かかった（#9940 review, audit）。
  //
  // 保持したコードブロックは構造上見える（コード行にあるコメントは文字として表示される）が、「見える」ことは「内容がある」ことではない。
  // マーカー、空行、インデントされたマーカーからなる本文は 2 つ目を保持し、コードとして描画されたむき出しの機械用マーカーだけを内容とするコメントを投稿した。
  // しかも残りが空でないため、submit の「何も描画されない」拒否は無効になっていた。
  // 残りの部分からマーカーを除く射影でこの 2 つを分ける。実際のテキストを含む保持ブロック
  // （引用された `    <!-- qwen-review -->` の行、`    const x = 1;`）は引き続き投稿される（#9940 review, round 30）。
  if (stripped && !kept && current.replace(ALL_INVISIBLE_RE, '') === '') {
    return '';
  }
  // The kept block is tested against a NARROWER projection — markers, the
  // separator grammar they trail (`MARKER_SEPARATOR_RE` accepts either
  // colon) and whitespace, never comments: a quoted `    <!-- c -->` line
  // is the code the audit-6 case exists to KEEP HERE, while
  // `\t**[Suggestion]**` and `\t**[Suggestion]**:` are the machine marker
  // this mode removes wearing an indent (#9940 review, round 30). What
  // this strip keeps and what `submit` agrees to post are two questions:
  // its renders-as-nothing gate is comment-blind and refuses a body whose
  // kept block is only a comment anyway. This function owes the readback
  // the truthful projection, not the gate's verdict.
  // 保持ブロックはより狭い射影で判定する。マーカー、それに続く区切りの文法（MARKER_SEPARATOR_RE はどちらのコロンも受け入れる）、空白だけで、
  // コメントは含めない。引用された `    <!-- c -->` の行は audit-6 のケースがここで残すために存在するコードであり、
  // 一方 `\t**[Suggestion]**` や `\t**[Suggestion]**:` は、このモードが取り除く機械用マーカーがインデントを付けただけのものである
  // （#9940 review, round 30）。
  // この除去が何を残すかと、submit が何の投稿に同意するかは別の問題である。submit の「何も描画されない」ゲートはコメントを区別せず、
  // 保持ブロックがコメントだけの本文はいずれにしても拒否する。この関数が読み戻しに対して負うのは正直な射影であって、ゲートの判定ではない。
  if (
    stripped &&
    kept &&
    current.replace(MARKERS_RE, '').replace(/[:：\s\p{Cf}]/gu, '') === ''
  ) {
    return '';
  }
  // A kept block is returned VERBATIM. A marker on an indented line is
  // that block's own text — an earlier comment quoted as code, the shape
  // audit 4 pinned on every projection — and the bytes of a quotation and
  // of a stacked-then-indented marker are identical, so no predicate here
  // can tell them apart. What the block cannot be is machine text alone:
  // one of nothing but severity markers strips to the empty string above,
  // and one of nothing but comment markers is refused by
  // `rendersAsNothingAtExit`, which reads comments out. A block mixing the
  // two — a severity marker beside a quoted comment — is kept by both, and
  // deliberately: that IS the audit-6 quoted-code shape, and it posts as
  // an indented code block, which `severityOf` reads no marker off
  // (#9940 review, round 31).
  // 保持ブロックは原文のまま返す。インデントされた行にあるマーカーはそのブロック自身のテキストであり
  // （コードとして引用された以前のコメント。audit 4 がすべての射影で固定した形）、引用と「重ねてからインデントした」マーカーのバイト列は同一なので、
  // ここのどんな述語でも区別できない。
  // ブロックが機械用のテキストだけであることはあり得ない。重大度マーカーだけのものは上で空文字列になり、
  // コメントマーカーだけのものはコメントを読み飛ばす rendersAsNothingAtExit が拒否する。
  // 両者が混ざったブロック（引用されたコメントの横に重大度マーカー）はどちらでも保持され、それは意図的である。
  // それがまさに audit-6 の引用コードの形であり、インデントコードブロックとして投稿され、severityOf はそこからマーカーを読まない
  // （#9940 review, round 31）。
  return current;
}

/**
 * The indices of drafted comments that open with NEITHER severity marker.
 *
 * `countInlineFindings` counts such a comment as nothing at all — which for
 * a verdict computation means a blocker written without its marker weighs zero.
 * Both boundaries refuse these outright instead: `compose-review` because
 * Step 6 is where the draft is still cheap to fix, and `submit` because the
 * skill's own re-compose instruction expects the set to churn after Step 6 —
 * a marker lost in that churn would otherwise reach the one boundary that
 * actually posts, and weigh zero there.
 */
// どちらの重大度マーカーでも始まらない下書きコメントの添字（インデックス）。
// countInlineFindings はそうしたコメントをまったく数えないので、判定の計算ではマーカーなしで書かれた重大な指摘の重みがゼロになる。
// そのため 2 つの境界はどちらもこれを即座に拒否する。compose-review は Step 6 が下書きを安く直せる段階だから、
// submit はスキル自身の再組み立て指示が Step 6 以降に集合が入れ替わることを想定しているからである。
// その入れ替わりで失われたマーカーは、実際に投稿する唯一の境界に届き、そこで重みゼロになってしまう。
export function unmarkedComments(
  comments: readonly DraftedComment[],
): number[] {
  const out: number[] = [];
  comments.forEach((c, i) => {
    if (severityOf(c) === null) out.push(i);
  });
  return out;
}

/**
 * The fix-induced marking, read from the head of the CLAIM — after the id
 * and its separator, never inside the id grammar. Case-insensitive, and
 * tolerant of inner spacing, because it governs only whether a comment
 * counts as first-time work — never which finding it is. The token is
 * stated ONCE, unanchored (`FIX_INDUCED_TOKEN_RE`): the readback anchors
 * it at the head slot, and the stamp removes it from a FRESH claim it
 * would otherwise promote into a marking (#9940 review, round 26).
 */
// 修正起因（fix-induced）の印。主張の先頭、つまり ID とその区切りの後から読み、ID の文法の内側では読まない。
// 大文字小文字を区別せず、内側の空白も許容する。この印が左右するのはコメントを初回の作業として数えるかどうかだけで、
// どの指摘かには関係しないためである。
// トークンはアンカーなしで 1 か所に定義する（FIX_INDUCED_TOKEN_RE）。読み戻しはそれを先頭スロットに固定し、
// スタンプは、そうしなければ印に格上げしてしまう新規の主張からそれを取り除く（#9940 review, round 26）。
export const FIX_INDUCED_TOKEN_RE = /\(\s*fix-induced\s*\)[:.,-]?\s*/i;
export const FIX_INDUCED_READBACK = new RegExp(
  `^${FIX_INDUCED_TOKEN_RE.source}`,
  'i',
);

// Built from the core lists, never spelled a fourth time: a value added
// there that this tokeniser did not know would stop the head scan at the
// unknown bracket, hide a carried id behind it, and read the tag as prose.
// `(?!\()` — a bracket run followed by `(` is a markdown LINK, not a tag:
// a claim opening `[regression](https://…) shows the bug` had its link
// text read as an axis tag and stripped from both the claim and the
// ledger title, leaving a title that opens with a bare URL in parens
// (#9940 review, round 30).
// コア（@qwen-code/qwen-code-core）の一覧から組み立て、4 か所目として綴り直すことはしない。
// コアに追加された値をこのトークナイザーが知らないと、先頭の走査が未知の角括弧で止まり、その後ろに引き継いだ ID を隠し、タグを散文として読んでしまう。
// `(?!\()`: 角括弧の連続の直後に `(` があれば、それはタグではなく Markdown のリンクである。
// `[regression](https://…) shows the bug` で始まる主張では、リンクのテキストが軸タグとして読まれて主張と台帳のタイトルの両方から取り除かれ、
// 括弧で囲まれたむき出しの URL で始まるタイトルが残っていた（#9940 review, round 30）。
const HEAD_AXIS_TAG_RE = new RegExp(
  `^\\[(${[...FINDING_DIRECTIONS, ...FINDING_BASELINES].join('|')})\\](?!\\()\\s*`,
  'i',
);
const HEAD_SOURCE_TAG_RE = /^\[(build|test|probe)\](?!\()\s*/i;

/** What a claim line's head slot carries — see `readClaimHead`. */
// 主張行の先頭スロットに含まれるもの（readClaimHead を参照）。
export interface ClaimHead {
  /** The carried ledger id, wherever in the head slot it sits. */
  // 引き継いだ台帳 ID（先頭スロット内のどこにあってもよい）。
  id?: string;
  /** The `(fix-induced)` marking — honoured only beside a carried id. */
  // `(fix-induced)` の印。引き継いだ ID と一緒にあるときだけ有効。
  fixInduced: boolean;
  /** The axis tags in the slot, lower-cased, in order; duplicates kept. */
  // スロット内の軸タグ。小文字化し、出現順で、重複も残す。
  axes: string[];
  /** The deterministic source tag in the slot, lower-cased. */
  // スロット内の決定的な出所タグ（小文字化したもの）。
  source?: 'build' | 'test' | 'probe';
  /** The source tag's verbatim token (trailing whitespace included). */
  // 出所タグの原文どおりのトークン（末尾の空白を含む）。
  sourceText?: string;
  /** The claim past the head slot. */
  // 先頭スロットより後の主張。
  title: string;
  /**
   * The line with ONLY the axis tags removed — id, marking, source tag and
   * title all where they were — for the readers that anchor an id at `^`.
   */
  // 軸タグ「だけ」を取り除いた行。ID、印、出所タグ、タイトルはすべて元の位置のまま。ID を `^` に固定して読む読み手のためのもの。
  stripped: string;
  /**
   * The line with the id, the marking and the axis tags removed — the
   * source tag and the title where they were: the ledger's title, which
   * keeps a deterministic tag as the finding's own text.
   */
  // ID、印、軸タグを取り除き、出所タグとタイトルを元の位置に残した行。
  // 台帳のタイトルであり、決定的なタグを指摘自身のテキストとして保持する。
  claim: string;
}

/**
 * The claim line's HEAD SLOT: the contiguous run of machine tokens the
 * posting contract puts before the title — a carried id (`R7-2:`), the
 * `(fix-induced)` marking, the deterministic source tag (`[probe]`) and the
 * two axis tags (`[fails-closed] [new-surface]`, #10291) — in any order,
 * ending at the first token that is none of them.
 *
 * The ONE statement of that grammar. Every reader that anchors on the id or
 * acts on the axes goes through here, so a title that merely QUOTES a tag
 * in its prose — natural when the review target is the review pipeline
 * itself — is never read as a classification, and a tag placed before the
 * id never hides the id from an anchored readback: the axis read and the
 * axis strip share one window, the slot, not the line and not the body.
 */
// 主張行の先頭スロット: 投稿の取り決めがタイトルの前に置く機械用トークンの連続した並び。
// 引き継いだ ID（`R7-2:`）、`(fix-induced)` の印、決定的な出所タグ（`[probe]`）、2 種類の軸タグ（`[fails-closed] [new-surface]`、#10291）が
// 任意の順で並び、どれにも当たらない最初のトークンで終わる。
//
// この文法の唯一の定義である。ID を基準にしたり軸に基づいて動いたりするすべての読み手はここを通る。
// そのため、タイトルの散文の中でタグを引用しているだけのもの（レビュー対象がレビューパイプライン自身なら自然に起こる）が分類として読まれることはなく、
// ID の前に置いたタグが、アンカー付きの読み戻しから ID を隠すこともない。軸の読み取りと軸の除去は、行でも本文でもなく、スロットという 1 つの範囲を共有する。
// 【補足】例: `R7-2: (fix-induced) [probe] [fails-closed] null を返す` →
//   id = 'R7-2'、fixInduced = true、source = 'probe'、axes = ['fails-closed']、title = 'null を返す'。
export function readClaimHead(line: string): ClaimHead {
  let rest = line.trim();
  let id: string | undefined;
  let marked = false;
  const axes: string[] = [];
  let source: ClaimHead['source'];
  let sourceText: string | undefined;
  // Two projections, kept in step token by token: `stripped` keeps every
  // head token but the axis tags, `claim` keeps only the source tag.
  // 2 つの射影をトークンごとに歩調を合わせて保つ。stripped は軸タグ以外のすべての先頭トークンを、claim は出所タグだけを保持する。
  const stripped: string[] = [];
  const claim: string[] = [];
  for (;;) {
    if (id === undefined) {
      const m = LEDGER_ID_READBACK.exec(rest);
      if (m) {
        // The one spelling every join compares (#9940 review, audit).
        // すべての照合が比較に使う唯一の表記に正規化する（#9940 review, audit）。
        id = canonicalLedgerId(m[1]!);
        stripped.push(m[0]);
        rest = rest.slice(m[0].length);
        continue;
      }
    }
    // Only ever a marking on a CARRIED id: on a fresh finding there is no
    // entry for the defect to have been induced by, so the token is prose.
    // Anywhere in the slot past the id — a source tag between the two is
    // the one placement the old head-anchored read missed.
    // 印として扱うのは引き継いだ ID がある場合だけ。新規の指摘には欠陥を誘発した元の項目がないので、そのトークンは散文である。
    // ID より後ならスロット内のどこでもよい。両者の間に出所タグがある配置は、以前の先頭固定の読み取りが見逃していた唯一の配置である。
    if (id !== undefined) {
      const f = FIX_INDUCED_READBACK.exec(rest);
      if (f) {
        marked = true;
        stripped.push(f[0]);
        rest = rest.slice(f[0].length);
        continue;
      }
    }
    const a = HEAD_AXIS_TAG_RE.exec(rest);
    if (a) {
      axes.push(a[1].toLowerCase());
      rest = rest.slice(a[0].length);
      continue;
    }
    if (source === undefined) {
      const s = HEAD_SOURCE_TAG_RE.exec(rest);
      if (s) {
        source = s[1].toLowerCase() as ClaimHead['source'];
        sourceText = s[0];
        stripped.push(s[0]);
        claim.push(s[0]);
        rest = rest.slice(s[0].length);
        continue;
      }
    }
    break;
  }
  return {
    ...(id === undefined ? {} : { id }),
    fixInduced: marked,
    axes,
    ...(source === undefined ? {} : { source, sourceText }),
    title: rest.trim(),
    stripped: (stripped.join('') + rest).trim(),
    claim: (claim.join('') + rest).trim(),
  };
}
