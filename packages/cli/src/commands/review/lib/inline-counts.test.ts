/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: inline-counts.ts（PR に投稿するインラインコメント本文の解析）のユニットテスト。
// インラインコメントは `**[Critical]**` / `**[Suggestion]**` という重大度マーカーで始まり、その後に台帳 ID（例 `R1-2:`）付きの
// 主張行（claim line）が続く。検証の柱は次の 3 つ:
//   1. stripSeverityPrefix: review.attribution が off のときにマーカーを取り除いて投稿する形（投稿時の除去）
//   2. markerStrippedBody / carriedClaimLine / bareClaimLine: 投稿・下書きから主張行と台帳 ID を読み戻す処理（読み戻し）
//   3. severityOf / countInlineFindings / unmarkedComments / readClaimHead: 重大度の判定・件数集計・主張行の先頭スロットの解析
// 投稿時の除去と読み戻しの「不動点（fixpoint）」が一致しないと、同じ指摘に別の ID が付いたり、以前のスレッドが孤立したりする。
// そのため CommonMark（Markdown 仕様）上「描画されない」HTML コメントや不可視文字（Cf: 書式文字、ZWSP U+200B、BOM U+FEFF）、
// 「コードブロックになる」4 桁以上のインデントを、両方の処理が同じに解釈することを細かく固定している。
// テスト名の `#9940 review, round N` は、その不具合を見つけた PR レビューのラウンドを指す。
// 本番の呼び出し元: packages/cli/src/commands/review/submit.ts、compose-review.ts、presubmit.ts、lib/ledger.ts、lib/review-footer.ts など。
import { describe, expect, it } from 'vitest';
import {
  carriedClaimLine,
  countInlineFindings,
  markerStrippedBody,
  severityOf,
  stripSeverityPrefix,
  unmarkedComments,
  readClaimHead,
  codeBlockStartIn,
  separatorColonAt,
  separatorStrip,
  markerLineOpensHtmlBlock,
  bareClaimLine,
} from './inline-counts.js';
import { stripForUnattributedPost } from './review-footer.js';
import {
  FINDING_BASELINES,
  FINDING_DIRECTIONS,
} from '@qwen-code/qwen-code-core';

// 【補足】マーカー除去（投稿時の形）の規則: 前後の空白・コロン（全角含む）の許容、本文先頭以外のマーカーは残す、
// 積み重なったマーカーの反復除去、描画されない残骸の読み飛ばし、正規表現が指数時間にならないこと、マーカーだけの本文は空文字になること。
describe('stripSeverityPrefix — the attribution-off posted shape', () => {
  it('strips both markers, with the whitespace the counter tolerates', () => {
    expect(stripSeverityPrefix('**[Critical]** broken')).toBe('broken');
    expect(stripSeverityPrefix('**[Suggestion]** tidy')).toBe('tidy');
    // `severityOf` trims before matching; the strip sees the same body.
    // severityOf は照合前に trim するので、除去処理も同じ本文を見る。
    expect(stripSeverityPrefix('  **[Critical]** broken')).toBe('broken');
    // The ledger's title extraction tolerates a colon after the marker.
    // 台帳のタイトル抽出はマーカー直後のコロンを許容する。
    expect(stripSeverityPrefix('**[Critical]**: broken')).toBe('broken');
    // The full-width colon is the same looping/truncated marker shape in a
    // Chinese-context draft — every sibling parser admits both widths.
    // 全角コロンは、中国語の文脈の下書きで現れる、同じ繰り返し・途中切れのマーカーの形である。兄弟関係にあるどの解析処理も両方の幅を受け付ける。
    expect(stripSeverityPrefix('**[Critical]**： broken')).toBe('broken');
  });

  it('leaves an unmarked body alone', () => {
    expect(stripSeverityPrefix('just prose')).toBe('just prose');
    // A marker that does not OPEN the body is prose, not a marker.
    // 本文の先頭にないマーカーはマーカーではなく文章の一部である。
    expect(stripSeverityPrefix('see **[Critical]** above')).toBe(
      'see **[Critical]** above',
    );
  });

  // 【補足】同じ出力を繰り返すモデルがマーカーを重ねて書くことがあるので、何個重なっても除去しきることを確認する。
  it('strips stacked markers iteratively — a looping model drafts them', () => {
    expect(stripSeverityPrefix('**[Critical]** **[Suggestion]** broken')).toBe(
      'broken',
    );
    expect(
      stripSeverityPrefix('**[Critical]****[Critical]****[Critical]** x'),
    ).toBe('x');
  });

  it('skips render-nothing residue between stacked markers', () => {
    // An HTML comment or a Cf run between two markers is invisible on the
    // rendered post; the iteration must not converge with the second marker
    // intact because the residue hides it from the classifier.
    // 二つのマーカーの間にある HTML コメントや Cf 文字の並びは、投稿の描画結果では見えない。
    // 残骸が分類処理から 2 つ目のマーカーを隠してしまい、2 つ目が残ったまま反復が収束する、ということがあってはならない。
    expect(
      stripSeverityPrefix('**[Critical]**<!-- x -->**[Suggestion]** text'),
    ).toBe('text');
    expect(
      stripSeverityPrefix('**[Critical]**\u200B**[Suggestion]** text'),
    ).toBe('text');
    expect(stripSeverityPrefix('<!-- x -->**[Critical]** text')).toBe('text');
  });

  it('consumes the residue-and-colon separator the readback consumes — the fixpoints agree (#9940 review)', () => {
    // The readback projection (markerStrippedBody) strips residue before
    // its \s-wide colon; the post-time strip's [ \t] colon stopped at the
    // newline, so a newline-then-colon stacked draft read back as
    // carrying the id — the ledger carried it, the stamp stayed off —
    // while its attribution-off post led with `\n:\n…`: a root no later
    // carry or fixed ruling could ever reach (#9940 review).
    // 読み戻し側の射影（markerStrippedBody）は \s 幅のコロンの前に残骸を除去する。一方、投稿時の除去は [ \t] のコロンを使っていたので改行で止まり、
    // 「改行のあとにコロン」が来る積み重ねの下書きは、読み戻すと ID を持っている扱いになった（台帳は ID を引き継ぎ、スタンプは付かない）。
    // ところが attribution off の投稿は `\n:\n…` で始まり、後のどの引き継ぎや修正判定も到達できない根になっていた（#9940 review）。
    const stacked = '**[Critical]**\n:\n**[Suggestion]** R1-2: claim';
    expect(stripSeverityPrefix(stacked)).toBe('R1-2: claim');
    expect(stripSeverityPrefix(stacked)).toBe(markerStrippedBody(stacked));
    expect(carriedClaimLine(stacked)).toBe(stripSeverityPrefix(stacked));
    // Residue around the separator colon is the same machine grammar.
    // 区切りのコロンの周囲にある残骸も、同じ機械的な文法として扱う。
    const residue = '**[Critical]** <!-- x -->: R1-2: claim';
    expect(stripSeverityPrefix(residue)).toBe('R1-2: claim');
    expect(stripSeverityPrefix(residue)).toBe(markerStrippedBody(residue));
    expect(carriedClaimLine(residue)).toBe(stripSeverityPrefix(residue));
  });

  it('consumes a MULTI-line residue after the separator colon — the fixpoints still agree (#9940 review)', () => {
    // The separator's residue arm spans newlines and whole comments, but
    // the readback stripped residue only BEFORE its separator step and
    // then split on the newline: a multi-line comment between the colon
    // and the carried id truncated the claim line to `<!--` while the
    // attribution-off post exposed the id — the draft re-minted a fresh
    // id while the post led with the carried one, unreachable by the
    // ^-anchored ledger readback: one finding, two names, and the
    // original thread orphaned (#9940 review, round 10).
    // 区切りの残骸部分は改行や HTML コメント全体にまたがれるが、読み戻しは区切り処理の「前」でしか残骸を除かず、その後に改行で分割していた。
    // そのためコロンと引き継いだ ID の間に複数行のコメントがあると、主張行が `<!--` で切れる一方、attribution off の投稿には ID が見えていた。
    // 下書きは新しい ID を発行し直し、投稿は引き継いだ ID で始まり、行頭（^）に固定した台帳の読み戻しからは届かない。
    // 1 つの指摘に 2 つの名前が付き、元のスレッドが孤立した（#9940 review, round 10）。
    const residueAfter = '**[Critical]** : <!--\nx\n--> R1-2: claim';
    expect(stripSeverityPrefix(residueAfter)).toBe('R1-2: claim');
    expect(markerStrippedBody(residueAfter)).toBe('R1-2: claim');
    expect(carriedClaimLine(residueAfter)).toBe(
      stripSeverityPrefix(residueAfter),
    );
  });

  it('a residue-led draft with NO colon strips in bounded time — the separator regex stays linear (#9940 review, round 14)', () => {
    // The separator's residue-before-colon arm used a lazy comment token
    // that could stretch across the comments after it, giving a run of N
    // comments 2^N decompositions; with no colon to find, the engine
    // explored them all — ~30 leading comments hung a submit for minutes
    // (this runs on EVERY GitHub submit via stampCarriedId and every
    // attribution-off post). The unambiguous comment token keeps the
    // whole match linear; residue before plain content is still model
    // text the post keeps.
    // 区切りの「コロン前の残骸」部分は、後続のコメントにまで伸びられる最短一致（lazy）のコメントトークンを使っていたため、
    // N 個のコメントの並びに 2^N 通りの分解があり、コロンが見つからないと正規表現エンジンがすべてを試した（壊滅的バックトラック）。
    // 先頭に約 30 個のコメントがあるだけで送信が数分止まった（stampCarriedId 経由ですべての GitHub 送信と attribution off の投稿で実行される）。
    // 曖昧さのないコメントトークンにすることで一致全体が線形時間になる。普通の内容の前にある残骸は、投稿に残すモデルの文章のままである。
    const body = '**[Critical]** ' + '<!-- x -->'.repeat(64) + ' claim';
    const t0 = performance.now();
    const stripped = stripSeverityPrefix(body);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(stripped).toBe('<!-- x -->'.repeat(64) + ' claim');
  });

  it('a Cf-led draft with NO colon strips in bounded time too — the residue class is unambiguous (#9940 review, round 18)', () => {
    // The sibling ambiguity of the cell above, in the character half of
    // the token: `\s` and `\p{Cf}` both match U+FEFF (the only codepoint
    // in both), so as two ALTERNATIVES a FEFF run had the same 2^N
    // decompositions and the colon-less draft wedged the submit — the
    // R14-1 cell exercises comment runs only and stayed green. One
    // merged class matches each character exactly one way; the accepted
    // codepoint set is unchanged, so a FEFF run is still residue.
    // 上のケースと兄弟関係にある曖昧さで、トークンの「文字」側の問題。`\s` と `\p{Cf}` はどちらも U+FEFF に一致する（両方に含まれる唯一の符号位置）。
    // そのため 2 つの選択肢（alternative）として書くと FEFF の並びにも同じ 2^N 通りの分解があり、コロンのない下書きで送信が固まった。
    // R14-1 のケースはコメントの並びしか試さないので通っていた。1 つの文字クラスにまとめれば各文字の一致の仕方は 1 通りになり、
    // 受け付ける符号位置の集合は変わらないので、FEFF の並びは引き続き残骸として扱われる。
    const body = '**[Critical]** ' + '\uFEFF'.repeat(64) + ' claim';
    const t0 = performance.now();
    const stripped = stripSeverityPrefix(body);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(stripped).toBe('\uFEFF'.repeat(64) + ' claim');
    // Still residue everywhere else the shared token is read: leading
    // FEFF must not defeat the carried-id anchor, and the two
    // marker-strip fixpoints must keep agreeing on it.
    // 共有トークンを読む他の箇所でも引き続き残骸として扱う。先頭の FEFF で引き継ぎ ID の固定が外れてはならず、
    // 2 つのマーカー除去の不動点もこれについて一致し続けなければならない。
    const carried = '**[Critical]**\uFEFF:\uFEFFR1-2: claim';
    expect(stripSeverityPrefix(carried)).toBe('R1-2: claim');
    expect(stripSeverityPrefix(carried)).toBe(markerStrippedBody(carried));
    expect(severityOf({ body: '\uFEFF**[Critical]** x' })).toBe('critical');
  });

  // 【補足】マーカーしかない本文は空文字になる（送信ゲートが先に拒否する）。描画されない残骸やマーカーだけのコードブロックも「マーカーだけ」とみなす。
  it('a marker-only body strips to the empty string — the submit gate refuses it first', () => {
    expect(stripSeverityPrefix('**[Critical]**')).toBe('');
    expect(stripSeverityPrefix('**[Suggestion]**\n')).toBe('');
    expect(stripSeverityPrefix('**[Critical]** **[Suggestion]**')).toBe('');
    // Trailing render-nothing residue is still marker-only: `.trim()` sees
    // neither Cf characters nor HTML comments.
    // 末尾の描画されない残骸があってもマーカーだけの本文である。`.trim()` は Cf 文字も HTML コメントも取り除かない。
    expect(stripSeverityPrefix('**[Critical]**\u200B')).toBe('');
    expect(stripSeverityPrefix('**[Critical]**<!-- x -->')).toBe('');
    expect(stripSeverityPrefix('**[Critical]** <!-- x --> \u200B')).toBe('');
    // A kept code block whose only content is a machine marker is still
    // marker-only: posting it left a comment whose whole body is a bare
    // `**[Suggestion]**` rendered as code, with submit's
    // renders-as-nothing refusal disarmed (#9940 review, round 30).
    // 中身が機械的なマーカーだけのコードブロックが残っても、やはりマーカーだけの本文である。それを投稿すると、
    // 本文全体がコードとして表示された `**[Suggestion]**` だけのコメントになり、送信時の「何も描画されない」拒否が効かなくなっていた（#9940 review, round 30）。
    expect(stripSeverityPrefix('**[Suggestion]**\n\n\t**[Suggestion]**')).toBe(
      '',
    );
    expect(stripSeverityPrefix('**[Critical]**\n\n    **[Critical]**')).toBe(
      '',
    );
    // The separator grammar the marker trails is machine text too — the
    // readback accepts either colon, and a looping model that writes one
    // produced exactly this (#9940 review, round 30 reverse audit).
    // マーカーに続く区切りの文法も機械的なテキストである。読み戻しはどちらのコロンも受け付け、
    // コロンを書く繰り返し型のモデルがまさにこの形を出力した（#9940 review, round 30 の逆監査）。
    expect(stripSeverityPrefix('**[Suggestion]**\n\n\t**[Suggestion]**:')).toBe(
      '',
    );
    expect(stripSeverityPrefix('**[Critical]**\n\n    **[Critical]**：')).toBe(
      '',
    );
    // Every marker in the kept block projects out, not just the first,
    // and a format character is not content.
    // 残したブロック内のマーカーは最初の 1 つだけでなくすべて取り除き、書式文字は内容とみなさない。
    expect(
      stripSeverityPrefix(
        '**[Critical]**\n\n    **[Critical]** **[Suggestion]**\u200b',
      ),
    ).toBe('');
    // …while a kept block holding real content still posts.
    // …一方、実際の内容を含むブロックは引き続き投稿される。
    expect(stripSeverityPrefix('**[Critical]**\n\n    const x = 1;')).toBe(
      '    const x = 1;',
    );
    expect(stripSeverityPrefix('**[Critical]**\n\n    <!-- c -->')).toBe(
      '    <!-- c -->',
    );
  });
});

// 【補足】読み戻し側（carriedClaimLine 等）の検証。CommonMark の規則（空行が段落の境界になる、4 桁以上のインデントは直前が境界ならコード、
// 段落中なら「遅延継続行（lazy continuation）」、HTML コメントで始まる行は HTML ブロックになる、等）を、投稿時の除去と同じに解釈することを確認する。
// carriedClaimLine が '' を返すのは「主張行がコードとして描画されるので読まない」、null は「マーカーがない」ことを表す。
describe('carriedClaimLine — the shared readback strip', () => {
  it('the boundary state is the state since the last paragraph line — a text line between boundary and indent is seen (#9940 review, round 28)', () => {
    expect(codeBlockStartIn('\n\n\u200b\n    ')).toBe(-1);
    expect(codeBlockStartIn('\n\n    ')).toBe(2);
    // The colon's own index — after the NBSP line the indent is a lazy
    // continuation, so the colon is the separator.
    // コロン自身の位置。NBSP の行の後ではインデントは遅延継続行なので、このコロンは区切りである。
    expect(separatorColonAt('\n\n\u00a0\n    :')).toBe(8);
    expect(separatorColonAt('\n\n    :')).toBe(-1);
    // The marker line's own HTML-block-ness reaches the colon search.
    // マーカー行自体が HTML ブロックかどうかが、コロンの探索にも反映される。
    expect(stripSeverityPrefix('<!-- c -->**[Critical]**\n    : x')).toBe(
      '    : x',
    );
    expect(stripSeverityPrefix('<!-- c -->**[Critical]**\n    x')).toBe(
      '    x',
    );
    expect(
      carriedClaimLine('<!-- c -->**[Critical]**\n    : R3-4: the guard'),
    ).toBe('');
    expect(
      carriedClaimLine('**[Critical]**\n\n\u00a0\n    : R1-2: the guard'),
    ).toBe('R1-2: the guard');
  });

  it('the post and readback fixpoints agree on a stacked marker under a comment-led line (#9940 review, round 28)', () => {
    const body = '**[Critical]**\n<!-- c -->**[Suggestion]**\n    R1-2: claim';
    expect(stripSeverityPrefix(body)).toBe('    R1-2: claim');
    expect(markerStrippedBody(body)).toBe(stripSeverityPrefix(body));
    expect(carriedClaimLine(body)).toBe('');
    // A same-line comment before the claim is still read past.
    // 主張の前にある同じ行のコメントは引き続き読み飛ばす。
    expect(
      markerStrippedBody('**[Critical]** <!-- x --> R1-2: the claim'),
    ).toBe('R1-2: the claim');
  });

  it("the post-colon walk is seeded from the colon's own line, not the marker line (#9940 review, round 29)", () => {
    // A comment-led marker line is an HTML block, but a colon on the NEXT
    // line is a paragraph line of its own: the indented claim under it is
    // that paragraph's lazy continuation, and the carry must read it.
    // コメントで始まるマーカー行は HTML ブロックだが、次の行のコロンはそれ自体が段落の行である。
    // その下のインデントされた主張は段落の遅延継続行なので、引き継ぎ処理はそれを読まなければならない。
    const body = '<!-- c -->**[Critical]**\n:\n    R1-2: the claim';
    expect(stripSeverityPrefix(body)).toBe('R1-2: the claim');
    expect(markerStrippedBody(body)).toBe(stripSeverityPrefix(body));
    expect(carriedClaimLine(body)).toBe('R1-2: the claim');
    expect(separatorStrip('\n:\n    ', true)).toEqual({
      strip: 7,
      codeKept: false,
    });
    // The marker line's state still seeds a run that STARTS on it …
    // マーカー行の状態は、その行から「始まる」並びには引き続き初期状態として使われる…
    expect(separatorStrip(':\n    ', true)).toEqual({
      strip: 2,
      codeKept: true,
    });
    expect(carriedClaimLine('<!-- c -->**[Critical]**:\n    R1-2: code')).toBe(
      '',
    );
    // … a blank line under the colon is a boundary of its own …
    // …コロンの下の空行はそれ自体が境界になる…
    expect(
      carriedClaimLine('<!-- c -->**[Critical]**\n:\n\n    R1-2: code'),
    ).toBe('');
    // … and a comment-led colon line is an HTML block that ends on the line
    // carrying its `-->`, so the indented line under it is code.
    // …そしてコメントで始まるコロンの行は `-->` を含む行で終わる HTML ブロックなので、その下のインデントされた行はコードである。
    expect(
      carriedClaimLine('<!-- c -->**[Critical]**\n<!-- x -->:\n    R1-2: code'),
    ).toBe('');
    expect(separatorStrip('\n<!-- x -->:\n    ', true)).toEqual({
      strip: 13,
      codeKept: true,
    });
    // The attribution-off post of the round-29 shape reads the same id.
    // round 29 の形を attribution off で投稿したものからも、同じ ID が読める。
    expect(readClaimHead(stripForUnattributedPost(body)).id).toBe('R1-2');
    // A plain marker line, then a comment-led colon line: the HTML block
    // interrupts the paragraph and ends on its line — the indented line
    // under it is code (it read as a claim before the seed moved).
    // 通常のマーカー行の次にコメントで始まるコロンの行がある場合: HTML ブロックが段落を中断し、その行で終わる。
    // その下のインデントされた行はコードである（初期状態の取り方を変える前は主張として読まれていた）。
    expect(
      carriedClaimLine('**[Critical]**\n<!-- x -->:\n    R1-2: code'),
    ).toBe('');
    expect(separatorStrip('\n<!-- x -->:\n    ', false)).toEqual({
      strip: 13,
      codeKept: true,
    });
    expect(
      carriedClaimLine('<!-- c -->**[Critical]**\r\n:\r\n    R1-2: the claim'),
    ).toBe('R1-2: the claim');
  });

  it('a comment that opens mid-line hides no line break — the lines it runs on are lines of their own (#9940 review, round 29 audit)', () => {
    // A comment-led line's HTML block ends on the first line containing
    // `-->` (CommonMark 4.6, type 2). A second comment opening later on that
    // line spans into a NEW line, which is a paragraph line — and the
    // indented line under it a lazy continuation, not code.
    // コメントで始まる行の HTML ブロックは `-->` を含む最初の行で終わる（CommonMark 4.6 の type 2）。
    // 同じ行で後から開く 2 つ目のコメントは新しい行にまたがり、その行は段落の行になる。その下のインデントされた行は遅延継続行であり、コードではない。
    for (const body of [
      '**[Critical]**\n<!-- a --><!-- b\n-->:\n    R1-2: the claim',
      '**[Critical]**\n<!-- a -->:<!-- b\nc -->\n    R1-2: the claim',
      '<!-- c -->**[Critical]**<!-- a\nb -->:\n    R1-2: the claim',
      '<!-- c -->**[Critical]**:<!-- b\nc -->\n    R1-2: the claim',
      '<!-- a --><!-- b\n-->**[Critical]**\n    R1-2: the claim',
    ]) {
      expect(carriedClaimLine(body)).toBe('R1-2: the claim');
      expect(markerStrippedBody(body)).toBe(stripSeverityPrefix(body));
      expect(readClaimHead(stripForUnattributedPost(body)).id).toBe('R1-2');
    }
    // A comment-led line's block DOES run to the line carrying its `-->`,
    // the marker's own line included, and the line after it is code …
    // コメントで始まる行のブロックは、マーカー自身の行を含めて `-->` のある行まで続き、その次の行はコードである…
    expect(
      carriedClaimLine('**[Critical]**\n<!-- a\nb -->:\n    R1-2: code'),
    ).toBe('');
    expect(
      carriedClaimLine('<!-- a\nb -->**[Critical]**\n    R1-2: code'),
    ).toBe('');
    expect(codeBlockStartIn('\n<!-- a\n    b -->\n    ')).toBe(18);
    // … a blank line inside a mid-line comment still ends the paragraph,
    // so the comment's own closing line is code …
    // …行の途中で開いたコメントの中にある空行も段落を終わらせるので、コメントを閉じる行自体がコードになる…
    expect(
      carriedClaimLine('**[Critical]** <!-- a\n\n    b -->:\n    R1-2: code'),
    ).toBe('');
    // … and a comment opening after the colon on an HTML-block line
    // spans into a paragraph line.
    // …そして HTML ブロックの行でコロンの後に開くコメントは、段落の行へまたがる。
    expect(codeBlockStartIn('<!-- b\nc -->\n    ', true)).toBe(-1);
    expect(separatorStrip('\n<!-- a --><!-- b\n-->:\n    ', false)).toEqual({
      strip: 27,
      codeKept: false,
    });
    expect(markerLineOpensHtmlBlock('<!-- a\nb -->')).toBe(true);
    expect(markerLineOpensHtmlBlock('<!-- a --><!-- b\n-->')).toBe(false);
    expect(markerLineOpensHtmlBlock('x\n<!-- c -->')).toBe(true);
    expect(markerLineOpensHtmlBlock('')).toBe(false);
  });

  it('blank is spaces and tabs only, and the bare leg reads no claim past a code line in its lead (#9940 review, round 29 audit)', () => {
    // An indented line of an NBSP under a boundary is indented code
    // (`trim()` would have eaten the NBSP and called the line blank).
    // 境界の下にある NBSP（ノーブレークスペース）だけのインデントされた行はインデントコードである（`trim()` なら NBSP を削って空行と判定してしまう）。
    expect(
      carriedClaimLine('**[Critical]**\n\n\t\u00a0\n    R1-2: the claim'),
    ).toBe('');
    expect(codeBlockStartIn('\n\n\t\u00a0\n    ')).toBe(2);
    // The bare leg — the attribution-off post read back — agrees with the
    // marked leg on a code line inside the leading residue …
    // マーカーなしの経路（attribution off の投稿の読み戻し）も、先頭の残骸の中にあるコード行についてマーカー付きの経路と一致する…
    expect(bareClaimLine('\t\u200b\nR1-2: the claim')).toBeNull();
    expect(bareClaimLine('    <!-- x -->\nR1-2: the claim')).toBeNull();
    // … and on a lazy continuation under a format-character line.
    // …書式文字の行の下にある遅延継続行についても一致する。
    expect(bareClaimLine('\u200b\n    R1-2: the claim')).toBe(
      'R1-2: the claim',
    );
    expect(bareClaimLine('    R1-2: code')).toBeNull();
    // The marker-line guard asks whether the MARKER's line is code: not
    // after a code line it ends, not as a lazy continuation, yes inside a
    // code block that runs on to it, yes under a boundary.
    // マーカー行のガードは「マーカーの行がコードか」を問う。それが終わらせるコード行の後ならコードではなく、遅延継続行でもコードではない。
    // そこまで続くコードブロックの中ならコードであり、境界の下でもコードである。
    expect(severityOf({ body: '    <!-- x -->\n**[Critical]** x' })).toBe(
      'critical',
    );
    expect(severityOf({ body: '\u200b\n    **[Critical]** x' })).toBe(
      'critical',
    );
    expect(
      severityOf({ body: '    <!-- x -->\n    **[Critical]** x' }),
    ).toBeNull();
    expect(severityOf({ body: '\n    **[Critical]** x' })).toBeNull();
  });

  it('same-line residue is same-line physically — a comment spanning a break after the marker goes with the run (#9940 review, round 29 audit)', () => {
    // Kept, the residue would lead the attribution-off post's first line as
    // an HTML block that ends on that line, and the indented `-->` line
    // under it would be code: the claim vanished from the bare readback.
    // 残骸を残すと、attribution off の投稿の 1 行目がその行で終わる HTML ブロックで始まり、
    // その下のインデントされた `-->` の行はコードになってしまう。その結果、マーカーなしの読み戻しから主張が消えていた。
    const body = '**[Critical]**<!-- x --><!-- x\n\t-->R1-2: the claim';
    expect(stripSeverityPrefix(body)).toBe('R1-2: the claim');
    expect(markerStrippedBody(body)).toBe('R1-2: the claim');
    expect(bareClaimLine(stripForUnattributedPost(body))).toBe(
      'R1-2: the claim',
    );
    // A comment that closes on the marker's line stays model text.
    // マーカーの行で閉じるコメントは、モデルの文章として残る。
    expect(
      stripSeverityPrefix('**[Critical]** <!-- x --> R1-2: the claim'),
    ).toBe('<!-- x --> R1-2: the claim');
  });

  // 【補足】インデントコードブロック内の主張は読まないこと、ID の表記揺れ（先頭ゼロ等）を正規形（R2-3 など）に直すことを確認する。
  it('reads no claim off an indented code block, and a canonical id off a variant spelling (#9940 review, audit)', () => {
    expect(carriedClaimLine('**[Critical]**\n\n    R1-2: code')).toBe('');
    // One break and a tab is a lazy continuation, not code (audit 5).
    // 改行 1 つとタブは遅延継続行であり、コードではない（audit 5）。
    expect(carriedClaimLine('**[Critical]**\n\tR1-2: code')).toBe('R1-2: code');
    expect(carriedClaimLine('**[Critical]**\n\n\tR1-2: code')).toBe('');
    expect(carriedClaimLine('**[Critical]**\n  R1-2: not code')).toBe(
      'R1-2: not code',
    );
    expect(carriedClaimLine('**[Critical]** R1-2: x\rsecond')).toBe('R1-2: x');
    // `[regression](url)` is a LINK, not an axis tag: read as one, its
    // text left both the claim and the ledger title, which then opened
    // with a bare URL in parens (#9940 review, round 30).
    // `[regression](url)` は軸タグではなくリンクである。タグとして読むと、そのテキストが主張と台帳タイトルの両方から消え、
    // タイトルが括弧で囲まれた URL だけで始まっていた（#9940 review, round 30）。
    const link = readClaimHead(
      'R1-2: [regression](https://ci.test/run/9) shows the bug',
    );
    expect(link.id).toBe('R1-2');
    expect(link.claim).toBe(
      '[regression](https://ci.test/run/9) shows the bug',
    );
    expect(link.axes).toEqual([]);
    expect(readClaimHead('R1-2: [probe](https://x.test) ran').source).toBe(
      undefined,
    );
    // A real tag, with no `(` after it, still reads.
    // 後ろに `(` が続かない本物のタグは引き続き読める。
    expect(readClaimHead('R1-2: [regression] the guard').axes).toEqual([
      'regression',
    ]);
    expect(readClaimHead('R02-3: the guard').id).toBe('R2-3');
    expect(readClaimHead('[probe] R007-010: the guard').id).toBe('R7-10');
    expect(readClaimHead('R0-1: the guard').id).toBe('R0-1');
  });

  // 【補足】severityOf がマーカーとして受け付けるすべての形から、carriedClaimLine が主張行を正しく切り出せることを確認する。
  it('reads the claim through every shape the classifier admits', () => {
    // Leading residue: severityOf classifies through it, so the slice
    // must too — slicing the raw bytes cut mid-marker and garbled the
    // claim ('* R1-3: …' for the zwsp-led body).
    // 先頭の残骸: severityOf はそれを通して分類するので、切り出しも同じでなければならない。
    // 生のバイト列で切り出すとマーカーの途中で切れ、主張が壊れていた（ZWSP で始まる本文では '* R1-3: …' になった）。
    expect(carriedClaimLine('\u200B**[Critical]** R1-3: zwsp residue')).toBe(
      'R1-3: zwsp residue',
    );
    expect(carriedClaimLine('<!-- x -->**[Suggestion]** the claim')).toBe(
      'the claim',
    );
    // Residue BETWEEN the marker and the carried id.
    // マーカーと引き継いだ ID の「間」にある残骸。
    expect(carriedClaimLine('**[Critical]** <!-- x --> R1-2: the claim')).toBe(
      'R1-2: the claim',
    );
    // The full-width colon the prefix strip admits ('[:：]') — the
    // ASCII-only separator nulled the readback on this shape.
    // 接頭辞の除去が受け付ける全角コロン（'[:：]'）。ASCII だけの区切りでは、この形の読み戻しが null になっていた。
    expect(carriedClaimLine('**[Critical]**：R2-3: the claim')).toBe(
      'R2-3: the claim',
    );
    // The ASCII colon and the plain shapes keep their existing readback.
    // ASCII のコロンや単純な形は、従来どおりの読み戻しを保つ。
    expect(carriedClaimLine('**[Critical]**: R4-1: the claim')).toBe(
      'R4-1: the claim',
    );
    expect(carriedClaimLine('**[Suggestion]** plain')).toBe('plain');
    expect(carriedClaimLine('**[Critical]** first\nsecond')).toBe('first');
    expect(carriedClaimLine('no marker')).toBe(null);
  });

  it('strips the WHOLE stacked marker run — the readback and the post-time strip agree (#9940 review)', () => {
    // A looping model drafts stacked markers, and the strips that decide
    // what POSTS iterate them to a fixpoint; a readback that stopped at
    // the first marker hid a carried id behind the second — the gate saw
    // no re-post while the relocate leg carried the id standing.
    // 繰り返し型のモデルはマーカーを重ねて書き、何を投稿するかを決める除去処理はそれを不動点まで反復する。
    // 最初のマーカーで止まる読み戻しは、2 つ目の後ろに引き継いだ ID を隠してしまい、ゲートは再投稿を検出しないのに、
    // 移動処理の経路はその ID を「未解決のまま」として引き継いでいた。
    expect(
      carriedClaimLine('**[Critical]** **[Suggestion]** R1-2: still stands'),
    ).toBe('R1-2: still stands');
    expect(
      carriedClaimLine('**[Suggestion]** **[Critical]** R3-4: the claim'),
    ).toBe('R3-4: the claim');
    expect(
      carriedClaimLine('**[Critical]**<!-- x -->**[Suggestion]** R1-2: claim'),
    ).toBe('R1-2: claim');
  });
});

// 【補足】重大度判定（severityOf）・件数集計・マーカーなし検出が、除去処理と同じ受け入れ集合を持つことを検証する。
describe('severityOf — one acceptance set with the strip', () => {
  it('classifies through the leading residue the strip skips', () => {
    // The gates and the counter accept exactly the drafts the strip is
    // written and tested to remove — a body opening with render-nothing
    // residue before its marker is MARKED, not an unmarked refusal that
    // forces a pointless re-compose.
    // ゲートとカウンターは、除去処理が取り除くように書かれテストされている下書きと、まったく同じものを受け付ける。
    // マーカーの前に描画されない残骸がある本文は「マーカーあり」であり、無意味な書き直しを強いる「マーカーなし」の拒否にはしない。
    expect(severityOf({ body: '<!-- x -->**[Critical]** text' })).toBe(
      'critical',
    );
    expect(severityOf({ body: '\u200B**[Suggestion]** text' })).toBe(
      'suggestion',
    );
    expect(
      countInlineFindings([{ body: '<!-- x -->**[Critical]** text' }]),
    ).toEqual({ criticalsInline: 1, suggestionsInline: 0 });
    expect(
      unmarkedComments([{ body: '<!-- x -->**[Critical]** text' }]),
    ).toEqual([]);
  });

  it('still refuses a body with no marker after the residue', () => {
    expect(severityOf({ body: '<!-- x -->prose' })).toBe(null);
    expect(unmarkedComments([{ body: '<!-- x -->prose' }])).toEqual([0]);
  });
});

// 【補足】主張行の先頭スロット（`[軸タグ] R1-2: [軸タグ] (fix-induced) 本文` のような部分）の解析を検証する。
// 軸タグの語彙は core（packages/core/src/tools/report-findings.ts の FINDING_DIRECTIONS / FINDING_BASELINES）から作るので、
// core 側で語が増えてもテストが追随する。
describe('readClaimHead — the claim head slot (#10291)', () => {
  it('tokenises every axis word the core lists define, before or after the id', () => {
    // Built from the core vocabulary, so a value added there cannot stop
    // the head scan at an unknown bracket and hide the id behind it.
    // core の語彙から組み立てているので、そこに値が追加されても、未知の括弧で先頭の走査が止まって ID が隠れることはない。
    for (const word of [...FINDING_DIRECTIONS, ...FINDING_BASELINES]) {
      expect(readClaimHead(`[${word}] R1-2: x`).id).toBe('R1-2');
      expect(readClaimHead(`R1-2: [${word}] x`)).toMatchObject({
        id: 'R1-2',
        axes: [word],
        title: 'x',
        stripped: 'R1-2: x',
      });
    }
    // An unknown bracket is where the slot ends: it is prose.
    // 未知の括弧はスロットの終わりであり、そこからは文章である。
    expect(readClaimHead('[new-direction] R7-2: title')).toMatchObject({
      axes: [],
      title: '[new-direction] R7-2: title',
    });
  });

  // 【補足】(fix-induced) や [probe] は ID の後ならスロット内のどこにあっても読み、ID がなければ fix-induced と扱わないことを確認する。
  it('reads the marking anywhere in the slot past the id, and only past an id', () => {
    const between = readClaimHead(
      'R3-2: [probe] (fix-induced) the fix opened a gap',
    );
    expect(between).toMatchObject({
      id: 'R3-2',
      fixInduced: true,
      source: 'probe',
      title: 'the fix opened a gap',
      claim: '[probe] the fix opened a gap',
    });
    expect(readClaimHead('(fix-induced) no id here').fixInduced).toBe(false);
    expect(readClaimHead('R3-2: (fix-induced) x').claim).toBe('x');
  });
});
