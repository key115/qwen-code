/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: review-footer.ts（GitHub に投稿するレビューの帰属フッター `_— <model> via Qwen Code /review (vX)_` と
// 不可視マーカー `<!-- qwen-review ... -->` の生成・判定・除去）のテスト。主な検証対象:
//   - reviewFooter / REVIEW_FOOTER_RE / stripReviewFooter: 生成したフッターを正規表現が必ず除去できること（生成と除去の同期）
//   - stripReviewFooterLine / stripForgedFooterLines / stripFooterSpans / stripForUnattributedPost: LLM が書いた本文中の偽造フッターの除去
//   - rendersAsNothing: 本文が GitHub 上で何も表示しないか（空の指摘を投稿しないためのゲート）
//   - commentMarker / carriesCommentMarker / swallowsAppendedMarker など: 帰属表示 OFF 時の不可視マーカー
//   - FIXED_RULING_SHAPE_RE: 「修正済み」判定注記の形。.github/workflows/qwen-autofix.yml の jq 版正規表現とも一致を確認
// 共通の考え方は「生の文字列ではなく GitHub が実際に表示する形（コードフェンス・HTML コメント・文字参照・引用）で判断する」ことと、
// 悪意ある・ループした LLM 出力に対しても正規表現が 2 乗時間・指数時間にならないこと（ReDoS 対策）。
// 時間の検証には test-utils/latency-budget.ts の expectWithinLatencyBudget（共有 CI ホストでは poolMultiplier 倍まで許容）を使う。
// 本体の利用元: compose-review.ts（本文の組み立て）、submit.ts（行内コメントの投稿）、pr-context.ts、presubmit.ts など。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MODEL_ID_MAX_CHARS,
  REVIEW_FOOTER_RE,
  carriesCommentMarker,
  commentMarker,
  commentMarkerSeverity,
  footerVersion,
  isFooterSafeModelId,
  rendersAsNothing,
  reviewFooter,
  stripCommentMarkerLines,
  stripFooterSpans,
  stripForUnattributedPost,
  stripForgedFooterLines,
  stripParagraphMarkers,
  stripReviewFooter,
  stripReviewFooterLine,
  swallowsAppendedMarker,
  FIXED_RULING_SHAPE_RE,
  FIXED_RULING_MARKER,
  FOOTER_MARKER,
} from './review-footer.js';
import { CANONICAL_LGTM_RE } from '../pr-context.js';
import { expectWithinLatencyBudget } from '../../../test-utils/latency-budget.js';

// 【補足】RULING_CORPUS: [本文, FIXED_RULING_SHAPE_RE に一致すべきか] の組の一覧（コーパス）。
// ファイル末尾の 2 つのテストで、JS の正規表現と autofix ワークフローの jq（Oniguruma）版の正規表現の両方に同じ結果を求める。
// 末尾の `as const` により、各要素が [string, boolean] の読み取り専用タプルとして型付けされ、for...of の分割代入で型が保たれる。
const RULING_CORPUS = [
  // What `submit` posts: `${fixedRulingLine(id, by)} ${MARKER}`, with the
  // attribution footer appended under attribution on.
  // submit が投稿する形: `${fixedRulingLine(id, by)} ${MARKER}`。帰属表示（attribution）が ON ならその下に帰属フッターが付く。
  ['R1-2 fixed by the guard rewrite <!-- qwen-review-fixed-ruling -->', true],
  ['R1-2 fixed <!-- qwen-review-fixed-ruling -->', true],
  [
    'R01-2 fixed by x <!-- qwen-review-fixed-ruling -->\n\n_— m via Qwen Code /review (v0.21.3)_',
    true,
  ],
  [
    'R123-456 fixed by the retry; the old path still fails <!-- qwen-review-fixed-ruling -->\r\n\r\n_— m via Qwen Code /review (v1)_',
    true,
  ],
  // A Critical that QUOTES the note — the shape must end at the marker,
  // or such a finding demotes itself out of the blocker re-check.
  // 注記を「引用する」Critical。形はマーカーで終わらなければならない。さもないと、そうした指摘が自らブロッカーの再確認から外れてしまう。
  [
    'R1-2 fixed by the guard <!-- qwen-review-fixed-ruling --> is the shape this filter matches, and it is anchored',
    false,
  ],
  [
    '**[Critical]** R3-1: the filter `<!-- qwen-review-fixed-ruling -->` is substring-anywhere',
    false,
  ],
  [
    'a note that merely mentions <!-- qwen-review-fixed-ruling --> mid-body',
    false,
  ],
  // GitHub hands a body back with its trailing newline; jq's `$` matches
  // before one and JS's does not, so the `\s*` before the anchor is what
  // keeps the two dialects reading the same note (#9940 review, round 31
  // reverse audit).
  // GitHub は本文を末尾の改行付きで返す。jq の `$` はその改行の直前に一致するが JS の `$` は一致しないので、
  // アンカー前の `\s*` が 2 つの方言に同じ注記を読ませている（#9940 のレビュー、第 31 ラウンドの逆監査）。
  ['R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\n', true],
  ['R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\r\n', true],
  [
    'R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\n\n_— m via Qwen Code /review (v1)_\r\n',
    true,
  ],
  // A `by` carrying a line break of ANY kind is not a bare note. jq's
  // `[^\n]` admits `\r`/U+2028/U+2029 and JS's `.` does not, so the census
  // dropped comments this side counted until both named the same breaks
  // (#9940 review, round 31 reverse audit).
  // どんな種類の改行であれ、改行を含む `by` は単純な注記ではない。jq の `[^\n]` は `\r` / U+2028 / U+2029 を許すが JS の `.` は許さないので、
  // 両者が同じ改行を指定するまで、こちら側が数えたコメントを集計（census）が落としていた（#9940 のレビュー、第 31 ラウンドの逆監査）。
  ['R1-2 fixed by x\rEXTRA <!-- qwen-review-fixed-ruling -->', false],
  ['R1-2 fixed by x\u2028EXTRA <!-- qwen-review-fixed-ruling -->', false],
  ['R1-2 fixed by x\u2029EXTRA <!-- qwen-review-fixed-ruling -->', false],
  ['R1-2 fixed by x EXTRA <!-- qwen-review-fixed-ruling -->', true],
  // `\s` is not one set: Oniguruma matches U+0085 and JS does not; JS
  // matches U+FEFF and Oniguruma does not. Both engines must read these
  // the same way, or the census drops a comment this side counts (#9940
  // review, round 31 reverse audit).
  // `\s` は同じ集合ではない: Oniguruma（jq の正規表現エンジン）は U+0085 に一致し JS は一致しない。JS は U+FEFF に一致し Oniguruma は一致しない。
  // 両エンジンがこれらを同じように読まないと、こちら側が数えたコメントを集計が落とす（#9940 のレビュー、第 31 ラウンドの逆監査）。
  ['R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\u0085', false],
  ['R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\ufeff', false],
  [
    'R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\n\u0085_— m via Qwen Code /review (v1)_',
    false,
  ],
  // …and the gap before the footer is the same story the other way round:
  // JS `\s` matches U+00A0, Oniguruma's does not.
  // …フッター前の空き部分も逆向きに同じ話: JS の `\s` は U+00A0 に一致し、Oniguruma のものは一致しない。
  [
    'R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\n\u00a0_— m via Qwen Code /review (v1)_',
    false,
  ],
  ['R1-2 fixed by x', false],
  ['  R1-2 fixed by x <!-- qwen-review-fixed-ruling -->', false],
  // A comment that quotes the note in FULL on its first line and then
  // states its own finding underneath — the natural way to say "this was
  // ruled fixed last round and is not". Anchoring the note's LINE let the
  // census drop that whole comment, the live Critical with it (#9940
  // review, round 31).
  // 最初の行で注記を「完全に」引用し、その下に自分の指摘を書くコメント。「前ラウンドで修正済みと判定されたが直っていない」と言う自然な書き方である。
  // 注記の「行」でアンカーすると、集計がそのコメント全体を、生きている Critical ごと落としていた（#9940 のレビュー、第 31 ラウンド）。
  [
    'R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\n\n**[Critical]** R3-4: the census drops this whole comment',
    false,
  ],
  [
    'R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\n\n_— m via Qwen Code /review (v1)_\n\nand then some prose',
    false,
  ],
  // The tail after the marker is the CANONICAL footer, not "any italic
  // line": a comment whose own second paragraph is italic prose read as a
  // note and left the census with the Critical inside it (#9940 review,
  // round 31 reverse audit).
  // マーカーの後に続くのは正規のフッターであって「任意の斜体の行」ではない。2 段落目が斜体の文章であるコメントが注記と読まれ、
  // 中の Critical ごと集計から外れていた（#9940 のレビュー、第 31 ラウンドの逆監査）。
  [
    'R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\n\n_— **[Critical]** R3-4: the auth check is still missing_',
    false,
  ],
  // The footer's model segment names the SAME line breaks the `by` clause
  // does. Spelled `[^\n]` it admitted `\r`, U+2028 and U+2029, so a
  // "footer" carrying a live finding on a second display line read as a
  // note in both dialects and the census dropped the comment (#9940
  // review, round 31 reverse audit).
  // フッターのモデル部分は `by` 節と同じ改行を指定する。`[^\n]` と書くと `\r`、U+2028、U+2029 を許すので、
  // 2 行目に生きた指摘を載せた「フッター」がどちらの方言でも注記と読まれ、集計がそのコメントを落としていた（#9940 のレビュー、第 31 ラウンドの逆監査）。
  [
    'R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\n_— m\rSTILL OPEN: the auth check via Qwen Code /review_',
    false,
  ],
  [
    'R1-2 fixed by x <!-- qwen-review-fixed-ruling -->\n_— m\u2028STILL OPEN: the auth check via Qwen Code /review_',
    false,
  ],
  // Built by the real writer from a modelId the writer's own guard used to
  // admit: U+2028 and U+2029 are display line breaks the readers' footer
  // tail names, so the note the bot posts has to be one its own matcher
  // accepts (#9940 review, round 31 reverse audit).
  // 書き手自身のガードが以前は許していた modelId から、本物の書き手で組み立てたもの。U+2028 と U+2029 は読み手のフッター末尾が指定する表示上の改行なので、
  // ボットが投稿する注記は自分の照合器が受け入れるものでなければならない（#9940 のレビュー、第 31 ラウンドの逆監査）。
  [
    `R1-2 fixed by the guard rewrite <!-- qwen-review-fixed-ruling -->\n\n${'_— a\u2028b via Qwen Code /review (v1)_'}`,
    false,
  ],
  // A run of horizontal whitespace after the marker is still a note; it
  // is decided in bounded time (see the overlap cell below).
  // マーカーの後の水平方向の空白の連続も注記のまま。判定は有界時間で終わる（下の重なりのケースを参照）。
  ['R1-2 fixed by x <!-- qwen-review-fixed-ruling -->   \t  ', true],
  ['R1-2 fixed by x <!-- qwen-review-fixed-ruling -->  \n\t \n ', true],
] as const;

// 【補足】フッターの生成（reviewFooter）と除去用正規表現（REVIEW_FOOTER_RE）の同期、modelId / バージョンの検査と長さ上限
// （MODEL_ID_MAX_CHARS）、pr-context の CANONICAL_LGTM_RE との整合を検証する。
describe('the review footer and the regex that strips it', () => {
  it('the regex strips the exact output of the builder, versioned or not', () => {
    // The sync guarantee: a wording edit to the builder that the regex no
    // longer matches reddens here before it reaches a posted review.
    // 同期の保証: 生成関数の文言を変えて正規表現が一致しなくなれば、投稿されたレビューに届く前にここで赤（失敗）になる。
    for (const footer of [
      reviewFooter('qwen3.7-max', '0.21.3'),
      '_— qwen3.7-max via Qwen Code /review_',
    ]) {
      expect(`a finding\n\n${footer}\n`.replace(REVIEW_FOOTER_RE, '')).toBe(
        'a finding',
      );
    }
  });

  it('strips a forged footer a looping model cut off before its closing `_`', () => {
    // A truncated forged footer used to survive the strip and post as a
    // second attribution line under the canonical one.
    // 途中で切れた偽造フッターは、以前は除去を生き延びて、正規のフッターの下に 2 つ目の帰属行として投稿されていた。
    for (const forged of [
      '_— forged via Qwen Code /review (v0.21.4)',
      '_— forged via Qwen Code /review',
      '_— forged via Qwen Code /review (v0.21.4)\n\n',
    ]) {
      expect(`a finding\n\n${forged}`.replace(REVIEW_FOOTER_RE, '')).toBe(
        'a finding',
      );
    }
  });

  it('leaves a footer run alone when text follows it', () => {
    const body = `a finding\n\n${reviewFooter('m', '0.21.3')}\n\na closing line`;
    expect(body.replace(REVIEW_FOOTER_RE, '')).toBe(body);
  });

  it('the LGTM filter still matches every footer shape the builder emits', () => {
    // CANONICAL_LGTM_RE in pr-context is a third copy of the footer shape:
    // it filters historical LGTM bodies posted by EARLIER builds, so it must
    // keep matching whatever the builder emits now, or those bodies re-enter
    // the pr-context files as review noise with no red test anywhere.
    // pr-context の CANONICAL_LGTM_RE はフッターの形の 3 つ目のコピー。以前のビルドが投稿した過去の LGTM 本文を除外するので、
    // 生成関数が今出すものに一致し続けなければならない。さもないとそれらの本文がレビューのノイズとして pr-context のファイルに戻り、どのテストも赤にならない。
    for (const footer of [
      reviewFooter('qwen3.7-max', '0.21.3'),
      '_— qwen3.7-max via Qwen Code /review_',
    ]) {
      expect(CANONICAL_LGTM_RE.test(`No issues found. LGTM! ${footer}`)).toBe(
        true,
      );
    }
  });

  it('refuses a modelId that would forge the footer it is interpolated into', () => {
    expect(isFooterSafeModelId('qwen3.7-max')).toBe(true);
    expect(
      isFooterSafeModelId('model\n_— forged via Qwen Code /review (v9.9.9)_'),
    ).toBe(false);
    expect(isFooterSafeModelId('model via Qwen Code /review x')).toBe(false);
    // The writer's gate and the readers' class are ONE set: U+2028 and
    // U+2029 are display line breaks the footer tail names, so a modelId
    // carrying one builds a canonical ruling note that neither this
    // module's matcher nor the autofix census accepts — the note is
    // re-posted every round (#9940 review, round 31 reverse audit).
    // 書き手のガードと読み手の文字クラスは「1 つの」集合である。U+2028 と U+2029 はフッター末尾が指定する表示上の改行なので、
    // それを含む modelId からは、このモジュールの照合器も autofix の集計も受け入れない正規の判定注記ができてしまい、毎ラウンド再投稿される（#9940 のレビュー、第 31 ラウンドの逆監査）。
    for (const modelId of ['a\u2028b', 'a\u2029b', 'a\rb', 'a\nb']) {
      expect([modelId, isFooterSafeModelId(modelId)]).toEqual([modelId, false]);
      expect(
        FIXED_RULING_SHAPE_RE.test(
          `R1-2 fixed by x ${FIXED_RULING_MARKER}\n\n${reviewFooter(modelId, '1')}`,
        ),
      ).toBe(false);
    }
    // …and one the gate admits builds a note the matcher accepts.
    // …ガードが許すものからは、照合器が受け入れる注記ができる。
    for (const modelId of ['qwen3.7-max', 'a\u0085b', 'a\tb', 'a b']) {
      expect([modelId, isFooterSafeModelId(modelId)]).toEqual([modelId, true]);
      expect(
        FIXED_RULING_SHAPE_RE.test(
          `R1-2 fixed by x ${FIXED_RULING_MARKER}\n\n${reviewFooter(modelId, '1')}`,
        ),
      ).toBe(true);
    }
  });

  it('caps an oversized modelId — the footer must stay a bounded budget contributor', () => {
    // Without a length cap the footer interpolated a modelId that emptied
    // the rung-3 cut — and past the body budget composed a body GitHub
    // rejects whole. The cap truncates the name, keeps the marker intact,
    // and the result still strips.
    // 長さの上限がないと、フッターは段階 3 の切り詰め（rung-3 cut）を空にしてしまう modelId を埋め込み、本文の予算を超えて GitHub が丸ごと拒否する本文を組み立てていた。
    // 上限は名前を切り詰め、マーカーはそのまま残し、結果は引き続き除去できる。
    const footer = reviewFooter('M'.repeat(65_200), '0.21.3');
    expect(footer).toBe(
      `_— ${'M'.repeat(MODEL_ID_MAX_CHARS - 1)}… via Qwen Code /review (v0.21.3)_`,
    );
    expect(`a finding\n\n${footer}`.replace(REVIEW_FOOTER_RE, '')).toBe(
      'a finding',
    );
    // A real model name is nowhere near the cap and rides unchanged.
    // 実際のモデル名は上限にはほど遠く、そのまま載る。
    expect(reviewFooter('qwen3.7-max', '0.21.3')).toBe(
      '_— qwen3.7-max via Qwen Code /review (v0.21.3)_',
    );
  });

  it('caps an oversized cliVersion — the second interpolated input of the footer', () => {
    // The cap above closed the modelId hole; the version slot stayed
    // unbounded — `footerVersion` checks a startup stamp's charset but not
    // its length, and `getCliVersion` returns `CLI_VERSION` unchecked.
    // Same hole through the sibling input: an oversized stamp emptied the
    // rung-3 cut, and past the budget composed a body GitHub rejects whole.
    // 上の上限で modelId の穴は塞いだが、バージョン欄は無制限のままだった。`footerVersion` は起動時スタンプの文字種は見るが長さは見ず、
    // `getCliVersion` は `CLI_VERSION` を検査せずに返す。兄弟の入力経由の同じ穴で、巨大なスタンプが段階 3 の切り詰めを空にし、予算を超えて GitHub が丸ごと拒否する本文を組み立てていた。
    const footer = reviewFooter('qwen3.7-max', 'v'.repeat(65_200));
    expect(footer).toBe(
      `_— qwen3.7-max via Qwen Code /review (v${'v'.repeat(
        MODEL_ID_MAX_CHARS - 1,
      )}…)_`,
    );
    expect(`a finding\n\n${footer}`.replace(REVIEW_FOOTER_RE, '')).toBe(
      'a finding',
    );
  });

  it('drops a version slot the readers cannot parse — a canonical note stays recognisable (#9940 review, round 31 reverse audit)', () => {
    // `footerVersion` gates the startup stamp, but the fallback
    // (`CLI_VERSION`, else the package version) reached `reviewFooter`
    // unchecked: a version carrying a space or a paren built a note the
    // ruling-shape matcher does not recognise, so the lifecycle re-posts
    // it every round.
    // `footerVersion` は起動時スタンプを検査するが、代替値（`CLI_VERSION`、なければパッケージのバージョン）は検査なしで `reviewFooter` に届いていた。
    // 空白や括弧を含むバージョンからは判定注記の形の照合器が認識しない注記ができ、ライフサイクルが毎ラウンド再投稿していた。
    for (const version of [
      '0.1.0 (nightly)',
      // A space alone is enough — the readers' version class does not
      // admit one, and every other row here fails on a paren, a newline
      // or emptiness instead (#9940 review, round 31 reverse audit).
      // 空白 1 つで十分。読み手のバージョン用文字クラスは空白を許さず、ここの他の行はいずれも括弧・改行・空のいずれかで失敗する（#9940 のレビュー、第 31 ラウンドの逆監査）。
      '0.1.0 nightly',
      '1.0\n2.0',
      '0.21.3)evil',
      '',
    ]) {
      const footer = reviewFooter('qwen3-max', version);
      expect(footer).toBe(`_— qwen3-max ${FOOTER_MARKER}_`);
      expect(`a finding\n\n${footer}`.replace(REVIEW_FOOTER_RE, '')).toBe(
        'a finding',
      );
      expect(
        FIXED_RULING_SHAPE_RE.test(
          `R1-2 fixed by the guard rewrite ${FIXED_RULING_MARKER}\n\n${footer}`,
        ),
      ).toBe(true);
    }
    // A version the charset accepts is still carried, capped and all.
    // 文字種が受け入れるバージョンは、上限で切り詰められていても引き続き載る。
    expect(
      FIXED_RULING_SHAPE_RE.test(
        `R1-2 fixed by x ${FIXED_RULING_MARKER}\n\n${reviewFooter('m', 'v'.repeat(65_200))}`,
      ),
    ).toBe(true);
  });

  it('refuses a startup stamp the footer cannot carry', () => {
    expect(footerVersion('0.21.3')).toBe('0.21.3');
    expect(footerVersion('0.21.3-dev.1')).toBe('0.21.3-dev.1');
    expect(footerVersion('0.21.3)evil')).toBeUndefined();
    expect(footerVersion('1.0\n2.0')).toBeUndefined();
    expect(footerVersion('')).toBeUndefined();
    expect(footerVersion(undefined)).toBeUndefined();
  });

  // 【補足】stripReviewFooter は本文末尾のフッターだけを除去する。マーカー文字列がなければ正規表現を走らせないガード、
  // 末尾範囲（STRIP_TAIL_LIMIT）への検索の限定、markdown-it によるコード部分の空白化（blanking）を検証する。
  // performance.now() で経過時間を測るテストは、出力だけでは見えない「計算量の上限」を固定するためのもの。
  describe('stripReviewFooter — the guarded strip both commands share', () => {
    it('strips trailing footers, canonical or forged', () => {
      for (const footer of [
        reviewFooter('qwen3.7-max', '0.21.3'),
        '_— forged via Qwen Code /review (v0.21.4)',
      ]) {
        expect(stripReviewFooter(`a finding\n\n${footer}`)).toBe('a finding');
      }
    });

    it('returns a marker-less body unchanged — no regex, no rewrite', () => {
      // The guard is the linearity contract: the regex opens `\s*` under an
      // unanchored search and scans quadratically on a long whitespace run,
      // and a forged footer truncated mid-line (`_— ` without the marker)
      // defeats the engine's literal prefilter — so only the guard keeps
      // this linear. The output assertion alone has no teeth: an unguarded
      // replace returns this body identically too. Bound the wall time
      // instead — the guarded path is a literal scan at this size
      // (microseconds), while the same replace without the guard runs for
      // seconds and fails the ceiling by orders of magnitude.
      // このガードが線形時間の契約である。正規表現は非アンカー検索のもとで `\s*` から始まり、長い空白の連続で 2 乗時間の走査になる。
      // しかも行の途中で切れた偽造フッター（マーカーのない `_— `）はエンジンのリテラル前置フィルターを無効にするので、線形を保つのはこのガードだけである。
      // 出力の検証だけでは歯が立たない（ガードなしの置換も同じ本文を返す）。代わりに経過時間を制限する。
      // ガードありの経路はこの規模ではリテラル走査（マイクロ秒）だが、ガードなしの同じ置換は数秒かかり、上限を桁違いに超えて失敗する。
      const body = `a finding\n\n_— cut short${' '.repeat(200_000)}end`;
      const start = performance.now();
      expect(stripReviewFooter(body)).toBe(body);
      expectWithinLatencyBudget(performance.now() - start, 2000, {
        poolMultiplier: 10,
      });
    });

    it('returns a marker-carrying body with no trailing footer unchanged — and bounded', () => {
      // The marker guard does not bound this shape: the body CONTAINS the
      // marker (a quoted forged footer mid-text is the natural output of the
      // loop this strip exists for), so the replace runs — and its
      // unanchored `\s*` scan is quadratic on the whitespace run after the
      // last marker line (probe-measured ~4× per doubling). Only the tail
      // bound keeps this linear: without it the replace runs for seconds at
      // this size and fails the ceiling by orders of magnitude, while the
      // output assertion alone has no teeth — the unbounded replace returns
      // this body identically too.
      // マーカーのガードではこの形は制限できない。本文がマーカーを「含む」（本文途中の偽造フッターの引用は、この除去が対処するループの自然な出力）ので置換が走り、
      // その非アンカーの `\s*` 走査は最後のマーカー行の後の空白の連続に対して 2 乗時間になる（計測では倍にするごとに約 4 倍）。
      // 線形を保つのは末尾範囲の制限だけで、それがないとこの規模で置換が数秒かかり上限を桁違いに超える。出力の検証だけでは歯が立たない（制限なしの置換も同じ本文を返す）。
      const body = `_— quoted via Qwen Code /review (v0.21.3), then\n\n${' '.repeat(200_000)}end`;
      const start = performance.now();
      expect(stripReviewFooter(body)).toBe(body);
      expectWithinLatencyBudget(performance.now() - start, 2000, {
        poolMultiplier: 10,
      });
    });

    it('strips a trailing footer from a body longer than the tail bound', () => {
      // A match lives at the tail, so bounding the search there must not
      // change what a long body strips.
      // 一致は末尾にあるので、検索を末尾に限っても長い本文で除去される内容は変わってはならない。
      const finding = `a finding${'x'.repeat(20_000)}`;
      expect(
        stripReviewFooter(`${finding}\n\n${reviewFooter('m', '0.21.3')}`),
      ).toBe(finding);
    });

    it('a footer cut open inside its version parens cannot swallow the prose after it', () => {
      // The version group's closing paren is optional — a looping model
      // truncates mid-parens — but its content must stay bounded like
      // FOOTER_SPAN_RE's: an unrestricted run erased the closing clause of
      // any body whose forged footer cut open inside the parens.
      // バージョン部分の閉じ括弧は省略可能（ループしたモデルは括弧の途中で切れる）だが、その中身は FOOTER_SPAN_RE と同様に有界でなければならない。
      // 制限のない連続だと、偽造フッターが括弧の中で途切れた本文の結びの節を消していた。
      const body =
        'still leaks — the old post ended _— gpt-5 via Qwen Code /review (v0.9 and the race remains reproducible';
      expect(stripReviewFooter(body)).toBe(body);
      // Genuine truncated footers — mid-character cuts inside the parens —
      // still strip.
      // 本物の途中で切れたフッター（括弧内で文字の途中で切れたもの）は引き続き除去される。
      expect(stripReviewFooter('x _— m via Qwen Code /review (v0.21')).toBe(
        'x',
      );
      expect(stripReviewFooter('x _— m via Qwen Code /review (v1.2.')).toBe(
        'x',
      );
    });

    it('an unterminated comment opener quoted in code does not blind the strip', () => {
      // A witness block quoting an HTML marker cut short — what a review of
      // a dedup marker posts — leaves a `<!--` with no `-->` in the body.
      // Projected, that opener runs to the END of the input and takes the
      // trailing footer with it, so the strip saw no footer, left the
      // model's own, and the canonical one posted beside it as a second
      // attribution line. Inside a fence the opener is literal text on
      // GitHub and both footers render.
      // 途中で切れた HTML マーカーを引用する証拠ブロック（重複排除マーカーのレビューが投稿するもの）は、`-->` のない `<!--` を本文に残す。
      // 表示形への射影（projection）では、その開始タグが入力の「末尾」まで続き、末尾のフッターを巻き込む。そのため除去はフッターを見つけられず、
      // モデル自身のフッターを残し、その横に正規のものが 2 つ目の帰属行として投稿されていた。フェンス内では開始タグは GitHub 上でただの文字列であり、両方のフッターが表示される。
      const witness = 'Witness:\n```\njq: error … ("<!-- ecs-f…") cannot\n```';
      expect(
        stripReviewFooter(`${witness}\n\n_— m via Qwen Code /review_`),
      ).toBe(witness);
    });

    it('a footer inside code is a quotation, not a trailing footer', () => {
      // The same blanking, in the direction the other strips already take:
      // code content is a quotation, so a footer inside an unclosed fence
      // or an indented block is not the attribution this strip removes.
      // 同じ空白化（blanking）を、他の除去が既にとっている方向に適用する。コードの中身は引用なので、閉じていないフェンスやインデントされたブロックの中のフッターは、この除去が取り除く帰属表示ではない。
      for (const quoted of [
        '```\n_— m via Qwen Code /review (v1)_',
        'a finding\n\n    _— m via Qwen Code /review (v1)_',
      ]) {
        expect(stripReviewFooter(quoted)).toBe(quoted);
      }
    });

    it('an unterminated opener in a fence info string does not blind the strip', () => {
      // GitHub renders neither the fence delimiters nor an opener's info
      // string, so the delimiters blank with the content: a `<!--` lodged
      // in the info string would otherwise stay in the projection, run to
      // the end of the input, and hide the trailing footer.
      // GitHub はフェンスの区切りも開始行の情報文字列（info string）も表示しないので、区切りも中身と一緒に空白化する。
      // さもないと情報文字列に入り込んだ `<!--` が射影に残り、入力の末尾まで続いて末尾のフッターを隠してしまう。
      expect(
        stripReviewFooter(
          '```js <!--\ncode\n```\n\n_— m via Qwen Code /review_',
        ),
      ).toBe('```js <!--\ncode\n```');
      expect(
        stripReviewFooter(
          '~~~js <!--\ncode\n~~~\n\n_— m via Qwen Code /review_',
        ),
      ).toBe('~~~js <!--\ncode\n~~~');
    });

    it('classifies code versus prose with a CommonMark parser, not a hand model', () => {
      // An indented code block cannot interrupt a paragraph, so a 4-space
      // line right after a paragraph line is a lazy continuation GitHub
      // renders visibly; inside a list item the code threshold sits at the
      // item's content indent; a leading tab is the 4-column stop and IS
      // code. A hand-built scan read the first two as code (blanking them
      // kept the forged footer) and the tab as prose (an unterminated
      // `<!--` quoted in it then blinded the strip).
      // インデントされたコードブロックは段落を中断できないので、段落の行の直後の 4 スペースの行は GitHub が見える形で表示する怠惰な継続行（lazy continuation）である。
      // リスト項目内ではコードとみなす境界は項目の内容のインデント位置にある。行頭のタブは 4 桁目の位置であり、コードになる。
      // 手作りの走査は最初の 2 つをコードと読み（空白化して偽造フッターを残した）、タブをただの文章と読んでいた（そこで引用された閉じない `<!--` が除去を見えなくした）。
      expect(
        stripReviewFooter('a finding\n    _— m via Qwen Code /review_'),
      ).toBe('a finding');
      expect(stripReviewFooter('- item\n    _— m via Qwen Code /review_')).toBe(
        '- item',
      );
      expect(
        stripReviewFooter('1. finding\n\n    _— m via Qwen Code /review (v1)_'),
      ).toBe('1. finding');
      expect(
        stripReviewFooter('> finding\n    _— m via Qwen Code /review_'),
      ).toBe('> finding');
      expect(
        stripReviewFooter('-   item\n\n      _— m via Qwen Code /review_'),
      ).toBe('-   item');
      expect(
        stripReviewFooter(
          '- item\n\n  > quoted\n\n    _— m via Qwen Code /review_',
        ),
      ).toBe('- item\n\n  > quoted');
      expect(
        stripReviewFooter('para\n- item\n\n _— m via Qwen Code /review_'),
      ).toBe('para\n- item');
      expect(
        stripReviewFooter('finding\n===\n\n_— m via Qwen Code /review_'),
      ).toBe('finding\n===');
      expect(
        stripReviewFooter(
          '- x\n ```\n code\n ```\n\n_— m via Qwen Code /review_',
        ),
      ).toBe('- x\n ```\n code\n ```');
      const tabQuoted = 'a finding\n\n\t_— m via Qwen Code /review_';
      expect(stripReviewFooter(tabQuoted)).toBe(tabQuoted);
      expect(
        stripReviewFooter('a finding\n\n\t<!--\n\n_— m via Qwen Code /review_'),
      ).toBe('a finding\n\n\t<!--');
      // A >= 4-column `<div>` line is indented code, not an HTML block.
      // 4 桁以上インデントされた `<div>` の行は HTML ブロックではなくインデントされたコードである。
      expect(
        stripReviewFooter(
          'x\n\n    <div>\n    <!-- y\n\n_— m via Qwen Code /review_',
        ),
      ).toBe('x\n\n    <div>\n    <!-- y');
    });

    it('pins the keep side of the classifier — breaks, headings, and the list code threshold', () => {
      // A heading or thematic break interrupts a paragraph, so a 4-space
      // footer line after one is an indented code block the strip keeps,
      // and inside a list item the code threshold rises by the item's
      // content indent. Unpinned, a dropped check would silently delete
      // footer lines GitHub renders as code.
      // 見出しや区切り線（thematic break）は段落を中断するので、その後の 4 スペースのフッター行は除去が残すインデントされたコードブロックである。
      // リスト項目内ではコードの境界が項目の内容のインデントだけ上がる。固定しておかないと、検査を落としたときに GitHub がコードとして表示するフッター行を黙って消してしまう。
      const keep = (body: string): void => {
        expect(stripReviewFooter(body)).toBe(body);
      };
      keep('a finding\n---\n    _— m via Qwen Code /review_');
      keep('# h\n    _— m via Qwen Code /review_');
      keep('a finding\n## h\n    _— m via Qwen Code /review_');
      keep('- item\n\n        _— m via Qwen Code /review_');
      keep('- item\n# h\n\n    _— m via Qwen Code /review (v1)_');
    });

    it('a comment closer quoted in a raw-HTML block still closes the projected comment', () => {
      // The dual of the hole the blanking fixes: a line-leading `<!--`
      // opens a CommonMark comment block that runs to the line holding
      // `-->` — a fence delimiter inside it is block content, not a fence.
      // The parser sees that; a hand scan read the delimiter as opening a
      // fence, blanked the closer line, and the opener then ran to the end
      // of the input and kept the real trailing footer. The PI and CDATA
      // twins hold their lines the same way, and the comment renders
      // nothing, so the cut may span it.
      // 空白化が直す穴の裏返し: 行頭の `<!--` は CommonMark のコメントブロックを開き、`-->` を含む行まで続く。その中のフェンス区切りはブロックの中身であってフェンスではない。
      // パーサーはそれを理解するが、手作りの走査は区切りをフェンスの開始と読み、閉じ行を空白化したため、開始タグが入力の末尾まで続いて本物の末尾フッターを残していた。
      // 処理命令（PI）や CDATA も同じように行を保持し、コメントは何も表示しないので、切り取り範囲がそれをまたいでもよい。
      expect(
        stripReviewFooter('<!--\n```\n-->\n\n_— m via Qwen Code /review_'),
      ).toBe('<!--\n```\n-->');
      expect(
        stripReviewFooter('<!--\n    -->\n\n_— m via Qwen Code /review_'),
      ).toBe('<!--\n    -->');
      expect(
        stripReviewFooter('<!--\n```x -->\n_— m via Qwen Code /review_'),
      ).toBe('<!--\n```x -->');
      expect(
        stripReviewFooter('<?\n```x ?>\n_— m via Qwen Code /review_'),
      ).toBe('<?\n```x ?>');
      expect(
        stripReviewFooter('<![CDATA[\n```x ]]>\n_— m via Qwen Code /review_'),
      ).toBe('<![CDATA[\n```x ]]>');
      expect(
        stripReviewFooter(
          '[Suggestion] tidy\n<!--\n```x -->\n_— forged via Qwen Code /review_',
        ),
      ).toBe('[Suggestion] tidy');
    });

    it('a dangling opener after the trailing footer does not break the anchor', () => {
      // A looping model truncates a forged footer mid-character and a
      // dangling `<!--` can ride the footer's own line or a later one. The
      // projection swallows an unclosed opener to the end of the input, so
      // nothing visible follows the footer and the `$` anchor holds — the
      // attribution-off anywhere strip reads the same projection.
      // ループしたモデルは偽造フッターを文字の途中で切り、ぶら下がった `<!--` がフッターと同じ行や後の行に付くことがある。
      // 射影は閉じない開始タグを入力の末尾まで飲み込むので、フッターの後には見えるものが何もなく、`$` アンカーは成立する。帰属表示 OFF 時の「どこでも除去」も同じ射影を読む。
      expect(stripReviewFooter('x\n\n_— m via Qwen Code /review_ <!--')).toBe(
        'x',
      );
      expect(stripReviewFooter('x\n\n_— m via Qwen Code /review_\n<!--')).toBe(
        'x',
      );
      expect(stripForgedFooterLines('_— m via Qwen Code /review_ <!--')).toBe(
        '',
      );
    });

    it('blanks from the body start, not the tail — a fence straddling the tail bound keeps its state', () => {
      // The blanking scans from the body's START: a fence opened before
      // the STRIP_TAIL_LIMIT tail window keeps its state across the
      // boundary. A tail-only scan would read the quoted code as ordinary
      // text and the unblanked opener would swallow the trailing footer —
      // the fixture must exceed the bound with the fence opening ahead of
      // it and the comment's opener inside it.
      // 空白化は本文の「先頭」から走査する。STRIP_TAIL_LIMIT の末尾範囲より前に開いたフェンスは、境界をまたいで状態を保つ。
      // 末尾だけを走査すると引用されたコードを通常の文章と読み、空白化されなかった開始タグが末尾のフッターを飲み込んでしまう。
      // フィクスチャは上限を超える長さで、フェンスがその手前で開き、コメントの開始タグがフェンス内にある必要がある。
      const fillerA = 'a'.repeat(4000);
      const fillerB = 'b'.repeat(4500);
      const quoted =
        'W:\n```\n' + fillerA + '\n<!--\n' + fillerB + '\n-->\n```';
      const body = quoted + '\n\n_— m via Qwen Code /review_';
      expect(body.length).toBeGreaterThan(8192);
      expect(stripReviewFooter(body)).toBe(quoted);
    });

    it('keeps CRLF and bare-CR endings byte-identical when it strips', () => {
      // The blanking reattaches each line's own ending and the cut slices
      // the ORIGINAL bytes — unlike the sibling strips, which normalize
      // CRLF to LF on the rejoin. Both a fenced and an indented quotation
      // must survive the blanking's length arithmetic under CRLF and bare
      // CR alike.
      // 空白化は各行に元の行末を付け直し、切り取りは「元の」バイト列を切り出す（兄弟の除去関数は再結合時に CRLF を LF に正規化する点が異なる）。
      // フェンスの引用とインデントの引用の両方が、CRLF でも単独の CR でも、空白化の長さ計算を正しく通らなければならない。
      expect(
        stripReviewFooter(
          'a finding\r\n\r\n```\r\ncode\r\n```\r\n\r\n_— m via Qwen Code /review_',
        ),
      ).toBe('a finding\r\n\r\n```\r\ncode\r\n```');
      expect(
        stripReviewFooter(
          'a finding\r\r    code\r\r_— m via Qwen Code /review_',
        ),
      ).toBe('a finding\r\r    code');
    });

    it('a comment splitting the marker phrase is seen through — the `<` gate admits it', () => {
      // The projection drops a closed comment whole, so the halves of the
      // phrase display rejoined; the body carries neither a literal
      // `/review` nor an `&`, and only the `<` arm of the gate lets it
      // reach the projection at all.
      // 射影は閉じたコメントを丸ごと落とすので、フレーズの 2 つの半分はつながって表示される。本文はリテラルの `/review` も `&` も含まず、
      // 射影まで届けるのはゲートの `<` の分岐だけである。
      expect(
        stripReviewFooter('finding\n\n_— m via Qwen Code /<!-- x -->review_'),
      ).toBe('finding');
      expect(
        stripReviewFooter('finding\n\n_— m via Qwen Code /rev<!-- x -->iew_'),
      ).toBe('finding');
    });

    it('the block-only parse stays cheap on a hostile one-line body', () => {
      // The blanking parses the WHOLE body (a fence's state is only
      // knowable from where it opened), so the parse must stay block-only:
      // with markdown-it's inline pass on, a 256 KiB run of `[` measured
      // ~400 ms against ~1 ms with it off. The bound is the property under
      // test — an output assertion alone cannot see the guard.
      // 空白化は本文「全体」を解析する（フェンスの状態は開いた位置からしか分からない）ので、解析はブロック単位だけに保たなければならない。
      // markdown-it のインライン解析を有効にすると、256 KiB の `[` の連続で約 400 ms、無効なら約 1 ms だった。テスト対象の性質はこの時間制限であり、出力の検証だけではガードを確認できない。
      const run = '['.repeat(4 * 65536);
      const start = performance.now();
      expect(stripReviewFooter(`${run}\n\n_— m via Qwen Code /review_`)).toBe(
        run,
      );
      expectWithinLatencyBudget(performance.now() - start, 40, {
        poolMultiplier: 5,
      });
    });

    it('a refusing run of truncated footers stays linear — no partition enumeration', () => {
      // The optional closing paren must not leave the version content
      // unbounded: with an unrestricted run, each truncated footer's
      // version span swallows its line's trailing whitespace or splits it
      // with the trailing `\s*`, so a footer run the trailing `$` refuses
      // parses 2^N ways and the failing exec enumerates them all
      // (probe-measured ~2x per added footer — minutes-scale far below
      // STRIP_TAIL_LIMIT). The output assertion alone has no teeth: the
      // failing match returns the body unchanged either way. Bound the
      // wall time instead.
      // 省略可能な閉じ括弧が、バージョン部分の中身を無制限にしてはならない。制限のない連続だと、途中で切れた各フッターのバージョン部分が行末の空白を飲み込むか、末尾の `\s*` と分け合うため、
      // 末尾の `$` が拒否するフッターの連続は 2^N 通りに解析され、失敗する exec がそのすべてを列挙する（計測ではフッターを 1 つ足すごとに約 2 倍。STRIP_TAIL_LIMIT よりはるかに小さい規模で分単位）。
      // 出力の検証だけでは歯が立たない（失敗する一致はどちらにしても本文を変えずに返す）。代わりに経過時間を制限する。
      const body =
        Array.from(
          { length: 22 },
          () => '_— qwen3.7-max via Qwen Code /review (v0.21.0 ',
        ).join('\n') + '\nclosing prose';
      const start = performance.now();
      expect(stripReviewFooter(body)).toBe(body);
      expectWithinLatencyBudget(performance.now() - start, 1000, {
        poolMultiplier: 5,
      });
    }, 20_000);
  });

  // 【補足】stripReviewFooterLine は 1 行に畳まれたテキスト（先送りのタイトル等）用の除去。1 行では複数行のブロック構造が
  // 成立しないので、閉じない `<!--` や行頭のフェンス記号はただの文字列として扱う。
  describe("stripReviewFooterLine — the one-line channels' shape", () => {
    it('an unterminated comment opener on the folded line is literal text, not a swallow', () => {
      // A folded line is one paragraph with no later line for a closer to
      // sit on, so CommonMark's inline HTML rule never fires: GitHub escapes
      // the opener and renders the forged footer after it as prose. The
      // fold puts a witness block's quoted `<!--` on the footer's own line
      // — the trigger this strip exists for, arriving through the one-line
      // channels. A `~~~` or unclosed fence and an indented block fold to
      // this shape; a ``` run does not, because the projection masks it as
      // a code span.
      // 1 行に畳まれた行は 1 つの段落で、閉じタグが乗る後続の行がないため、CommonMark のインライン HTML の規則は発動しない。GitHub は開始タグをエスケープし、その後の偽造フッターを文章として表示する。
      // 畳み込みによって、証拠ブロックで引用された `<!--` がフッターと同じ行に来る。これがこの除去が対処するきっかけで、1 行のチャネル経由でやってくる。
      // `~~~` や閉じていないフェンス、インデントされたブロックは畳むとこの形になるが、``` の連続はならない（射影がそれをコードスパンとして隠すため）。
      expect(
        stripReviewFooterLine('x ~~~ <!-- x ~~~ _— m via Qwen Code /review_'),
      ).toBe('x ~~~ <!-- x ~~~');
      expect(
        stripReviewFooterLine('x <!-- x _— m via Qwen Code /review_'),
      ).toBe('x <!-- x');
      // A closed comment still drops whole: a footer after it strips, one
      // inside it is invisible either way.
      // 閉じたコメントは引き続き丸ごと落ちる。その後のフッターは除去され、中のフッターはどちらにしても見えない。
      expect(
        stripReviewFooterLine('x <!-- hidden --> _— m via Qwen Code /review_'),
      ).toBe('x');
      const hidden = 'x <!-- _— m via Qwen Code /review_ -->';
      expect(stripReviewFooterLine(hidden)).toBe(hidden);
      // The multi-line strip keeps the aggressive reading: a line-leading
      // opener opens a comment block running to the end of the input, and
      // the footer inside it renders as nothing.
      // 複数行の除去は積極的な読み方を保つ: 行頭の開始タグは入力の末尾まで続くコメントブロックを開き、その中のフッターは何も表示されない。
      const swallowed = 'x\n<!-- y\n_— m via Qwen Code /review_';
      expect(stripReviewFooter(swallowed)).toBe(swallowed);
    });

    it('strips a trailing footer a folded line carries — a single line is no block quotation', () => {
      // The one-line channels (folded deferral titles, reroute records,
      // relocated claims, ingested entries) flatten every code shape
      // before they post, so the blanking the multi-line strip applies
      // cannot keep a footer here: a fence delimiter leading the line is
      // posted text, and the forged attribution must not ride it.
      // 1 行のチャネル（畳まれた先送りのタイトル、振り替えの記録、移された主張、取り込まれた項目）は投稿前にあらゆるコードの形を平坦化するので、
      // 複数行の除去が適用する空白化ではここでフッターを残せない。行頭のフェンス区切りは投稿される文字列であり、偽造の帰属表示をそれに便乗させてはならない。
      expect(
        stripReviewFooterLine('tidy ``` _— m via Qwen Code /review_'),
      ).toBe('tidy ```');
      expect(stripReviewFooterLine('``` _— m via Qwen Code /review_')).toBe(
        '```',
      );
      expect(
        stripReviewFooterLine('    finding _— m via Qwen Code /review_'),
      ).toBe('    finding');
    });

    it('keeps a footer an inline code span quotes on the line', () => {
      // Inline code renders visibly — the projection masks it, so a
      // quoted footer stays while a forged one outside the span strips.
      // インラインコードは見える形で表示される。射影がそれを隠すので、スパン内で引用されたフッターは残り、スパン外の偽造フッターは除去される。
      const quoted = 'see `_— m via Qwen Code /review_` quoted above';
      expect(stripReviewFooterLine(quoted)).toBe(quoted);
      expect(
        stripReviewFooterLine('x `code` _— m via Qwen Code /review_'),
      ).toBe('x `code`');
    });
  });

  // 【補足】stripForgedFooterLines は帰属表示 OFF の投稿で、本文の「どこにあっても」偽造フッターの行を除去する。
  // stripForUnattributedPost はそれに重大度接頭辞（**[Critical]** 等）やマーカー行の除去を加えたチェーン全体。
  // コードフェンス・インデントコード・HTML ブロック内は引用として残すこと、CRLF / 単独 CR の扱いを検証する。
  describe('stripForgedFooterLines — the attribution-off anywhere strip', () => {
    it('classifies through the CommonMark parser like the trailing strip', () => {
      // The line-aware strips read the same token map as the blanking: a
      // fence inside an open list item measures its indent against the
      // item's content indent (the quoted footer stays), a setext
      // underline ends the paragraph (the 4-space line after it is a code
      // block the strip keeps), and the item's content indent is the
      // ACTUAL whitespace after the marker — two tabs past a 5-column
      // indent is item prose, not code.
      // 行単位の除去は空白化と同じトークン表を読む: 開いたリスト項目内のフェンスは項目の内容のインデントを基準にインデントを測り（引用されたフッターは残る）、
      // setext 見出しの下線は段落を終わらせ（その後の 4 スペースの行は除去が残すコードブロック）、項目の内容のインデントはマーカーの後の「実際の」空白である。
      // 5 桁のインデントを越える 2 つのタブは項目の文章であってコードではない。
      const fenceInList =
        '- item\n\n    ```\n    _— m via Qwen Code /review_\n    ```\n\nmore';
      expect(stripForUnattributedPost(fenceInList)).toBe(fenceInList);
      const setext = 'para\n===\n    _— m via Qwen Code /review_';
      expect(stripForUnattributedPost(setext)).toBe(setext);
      expect(
        stripForUnattributedPost(
          '-    para\n\n\t\t_— m via Qwen Code /review_',
        ),
      ).toBe('-    para');
    });

    it('strips a forged footer on the very first line', () => {
      expect(
        stripForgedFooterLines(
          '_— forged via Qwen Code /review (v0.21.4)_\n\na finding',
        ),
      ).toBe('a finding');
    });

    it('strips a mid-body forged footer and one missing its closing underscore', () => {
      // The looping model truncates its forged footer mid-character — the
      // case this strip exists for.
      // ループしたモデルは偽造フッターを文字の途中で切る。これがこの除去が存在する理由のケースである。
      expect(
        stripForgedFooterLines(
          'a finding\n\n_— qwen3.7-max via Qwen Code /review (v0.21.3)\n\nUpdate: reproduced again',
        ),
      ).toBe('a finding\n\nUpdate: reproduced again');
    });

    it('strips every forged line when there are several', () => {
      expect(
        stripForgedFooterLines(
          'one\n\n_— a via Qwen Code /review (v1)_\n\ntwo\n\n_— b via Qwen Code /review_',
        ),
      ).toBe('one\n\ntwo');
    });

    it('tolerates CRLF line endings — a changed body normalizes to LF', () => {
      // GitHub renders LF and CRLF identically; when a strip removes a
      // line the rejoin normalizes the survivors. An UNCHANGED body still
      // returns byte-identical (no rewrite when nothing strips).
      // GitHub は LF と CRLF を同じように表示する。除去で行を消したときは、再結合で残りの行を正規化する。変更のない本文はバイト単位で同一のまま返す（何も除去しなければ書き直さない）。
      expect(
        stripForgedFooterLines(
          'null deref\r\n_— qwen3-coder via Qwen Code /review (v0.21.3)_\r\nUpdate: more',
        ),
      ).toBe('null deref\nUpdate: more');
    });

    it('leaves a footer-shaped span with text after it on the same line alone', () => {
      const body =
        'See _— model via Qwen Code /review (v0.21.3)_ quoted above for context.';
      expect(stripForgedFooterLines(body)).toBe(body);
    });

    it('leaves a footer-shaped line inside a code fence alone — it is a quotation', () => {
      const body =
        'the earlier comment said:\n\n```\n_— model via Qwen Code /review (v1.2.3)_\n```\n\nand it was wrong';
      expect(stripForgedFooterLines(body)).toBe(body);
    });

    it('leaves an indented (code-block) footer-shaped line alone', () => {
      const body = 'quoted:\n\n    _— model via Qwen Code /review (v1.2.3)_';
      expect(stripForgedFooterLines(body)).toBe(body);
    });

    it('returns a body with no footer-shaped line byte-identical — no whitespace rewrite', () => {
      const body = `mentions the marker via Qwen Code /review in prose\n\n\n\nwith wide gaps  \n`;
      expect(stripForgedFooterLines(body)).toBe(body);
    });

    it('strips inside a ~~~ fence is a quotation left alone; a 4-space-indented fence opener does not hide a footer', () => {
      const quoted = 'x\n~~~\n_— m via Qwen Code /review (v1)_\n~~~';
      expect(stripForgedFooterLines(quoted)).toBe(quoted);
      // Four spaces of indent: no fence opens — the footer after it strips.
      // 4 スペースのインデント: フェンスは開かないので、その後のフッターは除去される。
      expect(
        stripForgedFooterLines(
          'x\n\n    ```\n\n_— m via Qwen Code /review (v1)_',
        ),
      ).toBe('x\n\n    ```');
    });

    it('tracks the fence delimiter faithfully: char, length, no info string on the closer', () => {
      // A ``` line inside a ~~~ fence is content, not a toggle.
      // ~~~ のフェンス内の ``` の行は中身であって、開閉の切り替えではない。
      const mixed = '~~~\n```\n<!-- qwen-review critical -->\n```\n~~~';
      expect(stripCommentMarkerLines(mixed)).toBe(mixed);
      // A closing fence shorter than the opener is content too.
      // 開始より短い閉じフェンスも中身である。
      const long = '`````\n```\n_— m via Qwen Code /review (v1)_\n`````';
      expect(stripForgedFooterLines(long)).toBe(long);
      // …and a footer AFTER the mismatched quote still strips.
      // …そして食い違った引用の「後」のフッターは引き続き除去される。
      expect(
        stripForgedFooterLines(
          '~~~\n```\n~~~\n\n_— m via Qwen Code /review (v1)_',
        ),
      ).toBe('~~~\n```\n~~~');
    });

    it('does not toggle fence state inside an HTML block, but still strips what it renders', () => {
      expect(
        stripForgedFooterLines(
          '<div>\n```\n</div>\n\n_— m via Qwen Code /review (v1)_',
        ),
      ).toBe('<div>\n```\n</div>');
      // HTML content is visible on GitHub — a prefix inside a div strips.
      // HTML の中身は GitHub で表示されるので、div 内の接頭辞は除去される。
      expect(
        stripForUnattributedPost('<div>\n**[Critical]**: null deref\n</div>'),
      ).not.toContain('**[Critical]**');
    });

    it('the full chain leaves a fenced quoted footer intact', () => {
      const quoted =
        'the earlier comment said:\n\n```\n_— model via Qwen Code /review (v1.2.3)_\n```\n\nand it was wrong';
      expect(stripForUnattributedPost(quoted)).toBe(quoted);
    });

    it("the full chain leaves comment grammar alone — neutralizing it is the body exits' job", () => {
      // The chain is shared with submit's inline-comment transform, whose
      // pinned contract keeps a quoted marker MENTION verbatim (`posts
      // <!-- qwen-review suggestion --> verbatim` is text, not a bare
      // marker), and with the ledger's id read, which steps over a
      // leading comment as render-nothing residue. Weaving the grammar
      // strip in here broke both: the mention posted as visible words and
      // the residue became prose ahead of the carried id. The body exits
      // neutralize before they call this chain (`quotedProse` in
      // compose-review), so a comment-wrapped forged footer still strips
      // there — without the inline channel paying for it.
      // この一連の処理（チェーン）は submit の行内コメント変換と共有している。その固定された契約では、引用されたマーカーへの「言及」はそのまま残す
      // （`posts <!-- qwen-review suggestion --> verbatim` は文章であって単独のマーカーではない）。また台帳の ID 読み取りとも共有しており、そちらは先頭のコメントを何も表示しない残りかすとして読み飛ばす。
      // ここにコメント文法の除去を組み込むと両方が壊れた: 言及は見える単語として投稿され、残りかすは運ばれる ID の前の文章になった。
      // 本文の出口は、このチェーンを呼ぶ前に無害化する（compose-review の `quotedProse`）ので、コメントで包んだ偽造フッターもそこでは除去される。行内のチャネルにその負担をかけずに済む。
      const mention =
        'the sample posts <!-- qwen-review suggestion --> verbatim';
      expect(stripForUnattributedPost(mention)).toBe(mention);
      const wrapped =
        'blocker <!-- _— m via Qwen Code /review (v1)_ --> stands';
      expect(stripForUnattributedPost(wrapped)).toBe(wrapped);
    });

    it('keeps blank runs inside a type-1 HTML quotation when a drop lands in it', () => {
      // HTML-block content lines are the ONE quotation kind a map can
      // drop: the drop-collapse must not treat the quotation's own blank
      // run as the run to collapse — blanks inside the preserved <pre>
      // render, and deleting one corrupts the quotation the post carries.
      // HTML ブロックの中身の行は、行マップが落とし得る「唯一の」引用の種類である。落とした後の空行の圧縮で、引用自身の空行の連続を圧縮対象として扱ってはならない。
      // 保持される <pre> 内の空行は表示されるので、1 つでも消すと投稿が運ぶ引用を壊す。
      expect(
        stripForgedFooterLines(
          'A\n<pre>\n\n\n_— x via Qwen Code /review_\n</pre>\nB',
        ),
      ).toBe('A\n<pre>\n\n\n</pre>\nB');
      // The <script> twin and the planted-marker twin (through the full
      // chain) behave the same.
      // <script> の場合と、仕込まれたマーカーの場合（チェーン全体を通す）も同じように振る舞う。
      expect(
        stripForgedFooterLines(
          'A\n<script>\n\n\n_— x via Qwen Code /review_\n</script>\nB',
        ),
      ).toBe('A\n<script>\n\n\n</script>\nB');
      expect(
        stripForUnattributedPost(
          'A\n<pre>\n\n\n<!-- qwen-review critical -->\n</pre>\nB',
        ),
      ).toBe('A\n<pre>\n\n\n</pre>\nB');
      // Controls: a drop OUTSIDE any quotation still collapses its blank
      // run, and blanks inside a fenced quotation survive (fence lines
      // are never droppable, so no junction lands in their runs).
      // 対照: どの引用にも属さない位置での削除は引き続き空行の連続を圧縮し、フェンスの引用内の空行は残る（フェンスの行は決して削除対象にならないので、その連続には接合点が来ない）。
      expect(
        stripForgedFooterLines('A\n\n\n\n_— x via Qwen Code /review_\nB'),
      ).toBe('A\n\nB');
      const fence = 'A\n```\n\n\nx\n```\nB';
      expect(stripForgedFooterLines(fence)).toBe(fence);
    });

    it('treats a bare CR as the line ending GitHub renders', () => {
      // CommonMark renders a bare `\r` as a line break; the `\n`-only
      // scan read the CR twin as one line and left the forged footer on
      // the attribution-off post while the LF twin stripped.
      // CommonMark は単独の `\r` を改行として表示する。`\n` だけを見る走査は CR 版を 1 行と読み、帰属表示 OFF の投稿に偽造フッターを残していた（LF 版は除去されていた）。
      expect(
        stripForgedFooterLines(
          'real text\r_— gpt-5 via Qwen Code /review (v1.2.3)_',
        ),
      ).toBe('real text');
      // The marker-line twin and the full chain carry the same guarantee.
      // マーカー行の場合とチェーン全体も同じ保証を持つ。
      expect(
        stripCommentMarkerLines(
          'a finding\r<!-- qwen-review critical -->\rmore',
        ),
      ).toBe('a finding\rmore'.replace(/\r/g, '\n'));
      expect(
        stripForUnattributedPost(
          'real text\r_— gpt-5 via Qwen Code /review (v1.2.3)_',
        ),
      ).toBe('real text');
    });
  });

  // 【補足】rendersAsNothing は本文を「GitHub が表示する形」に射影して、何も見えないかを判定する。true なら
  // compose-review 側はその指摘を空として扱う。不可視文字（Cf）、HTML コメント、空のフェンス、不可視の文字参照（&nbsp; 等）、
  // リンク参照定義などは「何も表示しない」、<script> や画像、通常の文章は「内容あり」と分類されることを検証する。
  describe('rendersAsNothing — the render-nothing projection', () => {
    it('sees through Cf characters, HTML comments, and hollowed fences', () => {
      expect(
        rendersAsNothing('**[Critical]**\u200B'.replace('**[Critical]**', '')),
      ).toBe(true);
      expect(rendersAsNothing('<!-- x -->')).toBe(true);
      expect(rendersAsNothing('```\n\n```')).toBe(true);
      // The bare-CR twin of the hollow fence: GitHub renders CR as a
      // line ending, so the emptiness gate splits lines the same way.
      // 中身が空のフェンスの単独 CR 版。GitHub は CR を行末として表示するので、空かどうかのゲートも同じように行を分割する。
      expect(rendersAsNothing('```\r```')).toBe(true);
      expect(rendersAsNothing('real text')).toBe(false);
    });

    it('sees through an UNTERMINATED comment — it closes on the appended marker', () => {
      // A draft stripping down to '<!-- x' passes the gate, then the post
      // transform appends the marker: one type-2 HTML block running to the
      // end of the input, rendering nothing, yet counting toward the verdict
      // and re-promoting via its trailing marker.
      // '<!-- x' まで削られた下書きはゲートを通り、その後の投稿変換がマーカーを付け足す。すると入力の末尾まで続く type-2 の HTML ブロックが 1 つでき、
      // 何も表示しないのに判定（verdict）の件数に数えられ、末尾のマーカーによって再昇格してしまう。
      expect(rendersAsNothing('<!-- x')).toBe(true);
      // Mid-prose an unclosed comment is literal text, not a block — the
      // words before it still count.
      // 文章の途中にある閉じていないコメントはただの文字列でブロックではない。その前の単語は引き続き内容として数える。
      expect(rendersAsNothing('real bug <!-- note')).toBe(false);
    });

    it('sees through the other render-nothing classes', () => {
      for (const scaffold of [
        '<div></div>',
        '<span></span>',
        '<br>',
        '&nbsp;',
        '&#8203;',
        '[](url)',
        '>',
        '<!-->',
        '<!--->',
        '<?php evil() ?>',
        '<!DOCTYPE x>',
        '[label]: /url',
      ]) {
        expect(rendersAsNothing(scaffold)).toBe(true);
      }
    });

    it('decides a run of unterminated openers in bounded time (#9940 review, round 31 reverse audit)', () => {
      // The `<!` family is taken as ONE left-to-right SCAN, not a regex
      // alternation: with no end-of-input alternative the alternation
      // retries at every later `<`, and this projection runs twice per
      // entry and once per inline comment body, on text a model writes with
      // no length bound. Measured 19 s on the first of these before the
      // scan.
      // `<!` 系は正規表現の選択（alternation）ではなく、左から右への「1 回の走査」で処理する。入力末尾の選択肢がないと、選択は後ろの `<` ごとに再試行する。
      // この射影は 1 項目につき 2 回、行内コメント本文ごとに 1 回、長さの制限なくモデルが書くテキストに対して実行される。走査に変える前は、これらの最初のケースで 19 秒かかった。
      for (const text of [
        '<![CDATA['.repeat(80000),
        '<!--'.repeat(80000),
        '<?'.repeat(80000),
        '<!A '.repeat(80000),
      ]) {
        const t0 = Date.now();
        rendersAsNothing(text);
        expectWithinLatencyBudget(Date.now() - t0, 1000, {
          poolMultiplier: 20,
        });
      }
    });

    it('decides an entity reference by what it decodes to, and reads its case (#9940 review, round 31 reverse audit)', () => {
      // A hand list named ten of the thirty-three invisible HTML5 names
      // and twelve of the numeric spellings, so a Critical of nothing but
      // `&Tab;` passed every gate and posted with no visible content —
      // counted toward the verdict, re-promoted as an unanswerable
      // blocker.
      // 手作りの一覧は、不可視の HTML5 名前付き文字参照 33 個のうち 10 個と、数値表記のうち 12 個しか挙げていなかった。そのため `&Tab;` だけの Critical がすべてのゲートを通り、
      // 見える内容なしで投稿され、判定の件数に数えられ、答えようのないブロッカーとして再昇格していた。
      for (const ref of [
        '&Tab;',
        '&NewLine;',
        '&NonBreakingSpace;',
        '&NoBreak;',
        '&MediumSpace;',
        '&ThinSpace;',
        '&ThickSpace;',
        '&VeryThinSpace;',
        '&NegativeThinSpace;',
        '&hairsp;',
        '&numsp;',
        '&puncsp;',
        '&emsp13;',
        '&emsp14;',
        '&af;',
        '&ic;',
        '&it;',
        '&ApplyFunction;',
        '&InvisibleTimes;',
        '&InvisibleComma;',
        '&ZeroWidthSpace;',
        '&nbsp;',
        '&#9;',
        '&#x9;',
        '&#10;',
        '&#xa;',
        '&#1564;',
        '&#5760;',
        '&#6158;',
        '&#8232;',
        '&#x2028;',
        '&#8233;',
        '&#x2029;',
        '&#8287;',
        '&#x205f;',
        '&#8289;',
        '&#8290;',
        '&#8291;',
        '&#12288;',
        '&#x3000;',
        // Controls are never glyphs, and the numeric bound is wider than
        // CommonMark's because cmark-gfm decodes past it.
        // 制御文字は決してグリフ（字形）にならない。また cmark-gfm はその先までデコードするので、数値の範囲は CommonMark より広い。
        '&#28;',
        '&#31;',
        '&#133;',
        '&#00000160;',
        '&#x00000a0;',
      ]) {
        expect([ref, rendersAsNothing(ref)]).toEqual([ref, true]);
      }
      // Named references are CASE-SENSITIVE — a reader sees the literal
      // `&NBSP;` — and matching case-insensitively read a visible body as
      // empty, which throws the compose away.
      // 名前付き文字参照は大文字小文字を区別する（読み手にはリテラルの `&NBSP;` が見える）。大文字小文字を無視して一致させると見える本文を空と読み、本文の組み立てを丸ごと捨ててしまう。
      for (const ref of [
        '&NBSP;',
        '&TAB;',
        '&AF;',
        '&IT;',
        '&nobreak;',
        '&notanentity;',
        '&#0;',
        '&#55296;',
        '&#x41;',
        '&#1114112;',
      ]) {
        expect([ref, rendersAsNothing(ref)]).toEqual([ref, false]);
      }
    });

    it('a `<!` construct hides only up to the first `>` — the prose behind one still counts (#9940 review, round 31 reverse audit)', () => {
      // The markdown block hands its raw text to an HTML parser, which
      // closes a bogus comment at the first `>` — and `<!-->`/`<!--->`
      // close on their own dashes. Reading either as running to `]]>` or
      // to the next `-->` deleted VISIBLE prose, and the callers of
      // `rendersAsNothingAtExit` throw the whole compose away on a body
      // this projection calls empty.
      // Markdown のブロックは生テキストを HTML パーサーに渡し、パーサーは不正なコメント（bogus comment）を最初の `>` で閉じる。`<!-->` / `<!--->` は自分のダッシュで閉じる。
      // どちらかを `]]>` や次の `-->` まで続くと読むと「見える」文章を消してしまい、`rendersAsNothingAtExit` の呼び出し元は、この射影が空と呼ぶ本文に対して組み立て全体を捨てる。
      for (const body of [
        '<![CDATA[ a > the auth check at line 40 is still missing ]]>',
        '<![CDATA[>the auth check at line 40 is still missing',
        '<!--> the auth check at line 40 is still missing',
        '<!---> the auth check at line 40 is still missing',
        '<!A y> the auth check at line 40 is still missing',
      ]) {
        expect([body, rendersAsNothing(body)]).toEqual([body, false]);
      }
      // …and with nothing behind the `>` they are still scaffolding.
      // …`>` の後ろに何もなければ、それらは引き続き何も表示しない足場（scaffolding）である。
      for (const body of [
        '<![CDATA[ x ]]>',
        '<![CDATA[ x',
        '<!-->',
        '<!--->',
        // An abrupt close with nothing behind it is still scaffolding.
        // 後ろに何もない唐突な閉じも、足場のままである。
        '<!-- a --!>',
        // …and a LINE-LEADING opener with no terminator really is an HTML
        // block that runs to the end of the document.
        // …そして終端のない「行頭の」開始タグは、本当に文書の末尾まで続く HTML ブロックである。
        '<!A the auth check at line 40 is missing',
        '<!DOCTYPE the auth check at line 40 is missing',
        '<![CDATA[the auth check at line 40 is missing',
        '<!--the auth check at line 40 is missing',
        '<?the auth check at line 40 is missing',
        '<?php echo 1 ?>',
      ]) {
        expect([body, rendersAsNothing(body)]).toEqual([body, true]);
      }
      // …and a comment ALSO closes at `--!>` (HTML5 comment-end-bang), so
      // the prose behind one is visible and the compose must not be thrown
      // away over it (#9940 review, round 10 reverse audit).
      // …コメントは `--!>`（HTML5 の comment-end-bang）でも閉じるので、その後ろの文章は見え、それを理由に組み立てを捨ててはならない（#9940 のレビュー、第 10 ラウンドの逆監査）。
      expect(
        rendersAsNothing(
          '<!-- a --!> the auth check at line 40 is still missing',
        ),
      ).toBe(false);
      // A declaration is `<!` + UPPERCASE letters + WHITESPACE — cmark-gfm's
      // grammar, derived exhaustively — so `<!a …` is none of those and the
      // reader sees it and everything behind it. A processing instruction
      // hides only to the first `>`, not to its `?>`, for the same reason
      // the CDATA arm already does. And the four openers are ONE
      // left-to-right decision, because that is how the HTML tokenizer takes
      // it: read as four independent global passes, the comment pass ate the
      // `>` that terminates the declaration standing in FRONT of it. Each of
      // these threw the whole compose away over prose a reader can see
      // (#9940 review, round 11 reverse audit).
      // 宣言は `<!` + 大文字 + 空白である（cmark-gfm の文法から網羅的に導いたもの）。よって `<!a …` はそのどれでもなく、読み手にはそれ以降すべてが見える。
      // 処理命令は CDATA の分岐と同じ理由で、`?>` ではなく最初の `>` までしか隠さない。そして 4 種類の開始タグは左から右への「1 つの」判断である（HTML のトークナイザーがそう処理するため）。
      // 4 つの独立した全体走査として読むと、コメントの走査が、その「前」にある宣言を終わらせる `>` を食べてしまった。
      // これらはいずれも、読み手に見える文章を理由に組み立て全体を捨てていた（#9940 のレビュー、第 11 ラウンドの逆監査）。
      for (const body of [
        '<!a the auth check at line 40 is missing',
        '<?x</b> the auth check at line 40 is missing',
        '<!A <!-->the auth check at line 40 is missing',
        '<!Ax> the auth check is missing',
        // `<!ax>` is not a declaration at all — cmark renders `&lt;!ax&gt;`,
        // so a reader sees it.
        // `<!ax>` はそもそも宣言ではない。cmark は `&lt;!ax&gt;` と表示するので読み手に見える。
        '<!ax>',
        'q <!--the auth check at line 40 is missing',
        'q <![CDATA[the auth check at line 40 is missing',
        'q <?the auth check at line 40 is missing',
        // A `<?` whose span leaves prose behind it: what it hides ends at
        // the first `>`, so the sentence after that still counts.
        // 範囲の後ろに文章を残す `<?`: 隠すのは最初の `>` までなので、その後の文は引き続き内容として数える。
        'q <?x?> the auth check at line 40 is missing',
        '<?x> the auth check at line 40 is missing',
      ]) {
        expect([body, rendersAsNothing(body)]).toEqual([body, false]);
      }
      // These arms are POSITION-BLIND on purpose, and `&nbsp;<?x>` is the
      // shape where that shows: mid-line a `<?` with no `?>` forms nothing
      // in the renderer, so its characters are VISIBLE and calling the
      // body empty is wrong. The split that would fix it was measured and
      // REVERTED — being right about it needs the block structure this
      // module does not model, and the half-measure cost more bodies than
      // it saved. Pinned so the boundary is a decision on the record
      // rather than something the next audit rediscovers; the numbers are
      // on `rendersAsNothing` (#9940 review, round 12 reverse audit).
      // これらの分岐は意図的に「位置を見ない」。それが表に出るのが `&nbsp;<?x>` の形である: 行の途中で `?>` のない `<?` はレンダラーで何も形成しないので文字は「見え」、本文を空と呼ぶのは誤り。
      // それを直す分割は計測した上で「取り消した」。正しく扱うにはこのモジュールがモデル化していないブロック構造が必要で、中途半端な対応は救うより多くの本文を犠牲にした。
      // 次の監査が再発見するのではなく、記録に残った判断として境界を固定する。数値は `rendersAsNothing` にある（#9940 のレビュー、第 12 ラウンドの逆監査）。
      for (const body of ['&nbsp;<?x>', '<?x>', '<?php echo 1 ?>']) {
        expect([body, rendersAsNothing(body)]).toEqual([body, true]);
      }
      expect(rendersAsNothing('q <?x>')).toBe(false);
    });

    it('still counts real content wearing the same shapes', () => {
      expect(rendersAsNothing('<div>real bug</div>')).toBe(false);
      // GFM's tagfilter — which GitHub runs — rewrites the opener to
      // `&lt;script`, so a reader SEES the tag and everything between the
      // tags. Deleting them read a visible body as empty, and a security
      // Critical that pastes its payload is exactly that shape: the whole
      // compose was thrown away over it (#9940 review, round 10 reverse
      // audit).
      // GitHub が実行する GFM の tagfilter は開始タグを `&lt;script` に書き換えるので、読み手にはタグとタグの間のすべてが「見える」。
      // それらを削除すると見える本文を空と読み、ペイロードを貼り付けたセキュリティの Critical はまさにその形である。それを理由に組み立て全体が捨てられていた（#9940 のレビュー、第 10 ラウンドの逆監査）。
      expect(rendersAsNothing('<script>alert(1)</script>')).toBe(false);
      expect(rendersAsNothing('<style>a{}</style>')).toBe(false);
      expect(
        rendersAsNothing('<script>x</script> the auth check is missing'),
      ).toBe(false);
      expect(rendersAsNothing('[see here](url)')).toBe(false);
      expect(rendersAsNothing('a\n\n[label]: /used\n[see label]')).toBe(false);
    });

    it('counts an empty-alt image as content — GitHub renders its <img>', () => {
      // The raw-HTML spelling of the same element is content here too; the
      // two spellings of one element must not classify oppositely. The
      // evidence-image flow posts this shape when a model drops the alt text.
      // 同じ要素の生 HTML 表記もここでは内容である。1 つの要素の 2 つの表記が逆に分類されてはならない。証拠画像の流れでは、モデルが代替テキスト（alt）を落とすとこの形を投稿する。
      expect(rendersAsNothing('![](https://example.com/bug.png)')).toBe(false);
      expect(rendersAsNothing('[](url)')).toBe(true);
    });

    it('sees through the space and named-invisible entity families', () => {
      for (const scaffold of [
        '&ensp;',
        '&emsp;',
        '&thinsp;',
        '&#8194;',
        '&#8195;',
        '&#8201;',
        '&#x2002;',
        '&shy;',
        '&zwj;',
        '&zwnj;',
        '&lrm;',
        '&rlm;',
        '&#173;',
        '&#x00ad;',
      ]) {
        expect(rendersAsNothing(scaffold)).toBe(true);
      }
      // A WHATWG-standard named entity decoding to U+200B — it classifies
      // with its literal Cf twin, not as content.
      // U+200B にデコードされる WHATWG 標準の名前付き文字参照。内容ではなく、リテラルの Cf（書式制御）文字と同じに分類される。
      expect(rendersAsNothing('&ZeroWidthSpace;')).toBe(true);
      // Literal and entity-encoded forms of the same space classify alike.
      // 同じ空白のリテラル表記と文字参照表記は同じに分類される。
      expect(rendersAsNothing('\u2002')).toBe(true);
    });

    it('a link reference definition with its title on the next line renders nothing', () => {
      expect(rendersAsNothing('[a]: u\n"title"')).toBe(true);
      expect(rendersAsNothing('[a]: <u>\n(title)')).toBe(true);
      expect(rendersAsNothing("[a]: u\n'title'")).toBe(true);
    });

    it('a destination followed by bare prose is a visible paragraph, not a definition', () => {
      expect(rendersAsNothing('[a]: see the logs for details')).toBe(false);
    });
  });

  // 【補足】不可視マーカー（commentMarker が生成）と、それを読む carriesCommentMarker / commentMarkerSeverity、
  // マーカー行を消す stripCommentMarkerLines、付け足したマーカーが閉じていないフェンス等に飲み込まれて見えてしまうかを判定する
  // swallowsAppendedMarker の整合を検証する。
  describe('the comment marker — producer and consumers in lockstep', () => {
    it('the posted marker shape parses through both consumer regexes', () => {
      // The drift guard this file's header demands: a shape edit that misses
      // one consumer reddens here.
      // このファイルの冒頭（review-footer.ts の先頭コメント）が求めるずれ防止: 形の変更で利用側の 1 つを取りこぼすと、ここで赤になる。
      for (const sev of ['critical', 'suggestion'] as const) {
        const posted = `a finding\n\n${commentMarker(sev)}`;
        expect(carriesCommentMarker(posted)).toBe(true);
        expect(commentMarkerSeverity(posted)).toBe(sev);
      }
    });

    it('commentMarkerSeverity reads only the trailing posted shape', () => {
      expect(
        commentMarkerSeverity(
          'quotes <!-- qwen-review suggestion --> mid-body\n\n<!-- qwen-review critical -->',
        ),
      ).toBe('critical');
      expect(
        commentMarkerSeverity('only <!-- qwen-review critical --> mid-body'),
      ).toBe(null);
    });

    it('stripCommentMarkerLines removes bare marker lines, fence-aware', () => {
      expect(
        stripCommentMarkerLines(
          'a finding\n\n<!-- qwen-review suggestion -->\n\nmore',
        ),
      ).toBe('a finding\n\nmore');
      const quoted = 'sample:\n```\n<!-- qwen-review critical -->\n```';
      expect(stripCommentMarkerLines(quoted)).toBe(quoted);
    });

    it('stripCommentMarkerLines reaches marker lines quoted at any depth', () => {
      // A marker renders as nothing quoted at level two exactly as at level
      // one; surviving beside the canonical marker it is the plant the strip
      // exists to remove.
      // マーカーは 2 段の引用でも 1 段のときとまったく同じく何も表示しない。正規のマーカーの横に生き残れば、それはこの除去が取り除くべき仕込みである。
      expect(
        stripCommentMarkerLines(
          'a finding\n\n> > <!-- qwen-review critical -->',
        ),
      ).toBe('a finding');
    });

    it('swallowsAppendedMarker fires only when the marker lands in an open quotation', () => {
      // An unclosed fence (or an HTML block still open at the end) would
      // render the appended invisible marker as visible code; a paired
      // fence closes before the marker and posts it intact.
      // 閉じていないフェンス（または末尾で開いたままの HTML ブロック）は、付け足した不可視のマーカーを見えるコードとして表示してしまう。対になったフェンスはマーカーの前に閉じ、マーカーはそのまま投稿される。
      expect(swallowsAppendedMarker('~~~ leaked.log shows the token')).toBe(
        true,
      );
      expect(swallowsAppendedMarker('``` leaked')).toBe(true);
      expect(swallowsAppendedMarker('claim\n~~~\nfoo')).toBe(true);
      expect(swallowsAppendedMarker('<pre>\nunclosed')).toBe(true);
      expect(swallowsAppendedMarker('leaked:\n\n```\nconst t = 1;\n```')).toBe(
        false,
      );
      expect(swallowsAppendedMarker('plain claim')).toBe(false);
      expect(swallowsAppendedMarker('')).toBe(false);
      // A comment/PI/declaration/CDATA block left open swallows the
      // appended marker to NOTHING — the exposure this gate refuses is a
      // marker that renders VISIBLE, so only the tag-based blocks (the
      // <pre> control above) count.
      // 開いたままのコメント / 処理命令 / 宣言 / CDATA のブロックは、付け足したマーカーを「何も表示しない」形で飲み込む。このゲートが拒否するのはマーカーが「見える」形で表示される露出なので、
      // 数えるのはタグに基づくブロック（上の <pre> の対照例）だけである。
      expect(swallowsAppendedMarker('**[Critical]** x\n\n<!-- note')).toBe(
        false,
      );
      expect(swallowsAppendedMarker('**[Critical]** x\n\n<? note')).toBe(false);
      expect(swallowsAppendedMarker('**[Critical]** x\n\n<!DOCTYPE x')).toBe(
        false,
      );
      expect(swallowsAppendedMarker('**[Critical]** x\n\n<![CDATA[ note')).toBe(
        false,
      );
    });
  });

  // 【補足】stripFooterSpans は行の途中にあるフッター形の部分（スパン）を除去する。コードスパン内は残すこと、
  // ソフト改行（GitHub では空白として表示）で 2 行に分かれた偽造フッターも除去すること、ブロックの境界はまたがないことを検証する。
  describe('stripFooterSpans — the inline-span strip', () => {
    it('leaves a footer-shaped span inside a backtick code span alone', () => {
      // Inline code renders visibly — never as attribution — and a finding
      // about this machinery quoting the footer template is the dogfood
      // shape: excising the quoted span leaves empty backticks where the
      // evidence was.
      // インラインコードは見える形で表示され、帰属表示には決してならない。この仕組みについての指摘がフッターのテンプレートを引用するのは、自分自身を試したとき（dogfood）の典型的な形である。
      // 引用されたスパンを切り取ると、証拠があった場所に空のバッククォートが残ってしまう。
      const body =
        'the footer `_— qwen3.7-max via Qwen Code /review (v0.21.3)_` leaks the model name';
      expect(stripFooterSpans(body)).toBe(body);
      expect(stripForUnattributedPost(body)).toBe(body);
      // Multi-line entries run through the fence-aware line map — same
      // protection there.
      // 複数行の項目はフェンスを考慮する行マップを通るので、そこでも同じ保護がある。
      const multi = body + '\n\nmore text';
      expect(stripFooterSpans(multi)).toBe(multi);
    });

    it('still strips a mid-line span outside code spans', () => {
      expect(stripFooterSpans('a _— m via Qwen Code /review (v1)_ b')).toBe(
        'a b',
      );
    });

    it('a span truncated inside the version parens cannot swallow the prose after it', () => {
      // The version content is restricted to the shape footerVersion()
      // validates: with the closing paren cut off, an unrestricted run
      // matches ordinary prose and erases the tail clause — the opposite
      // of the bound documented on the regex.
      // バージョンの中身は footerVersion() が検証する形に制限されている。閉じ括弧が切れていると、制限のない連続は通常の文章に一致して末尾の節を消してしまう。
      // これは正規表現に記載された制限とは逆の動作である。
      expect(
        stripFooterSpans(
          'still leaks — the old post ended _— gpt-5 via Qwen Code /review (v0.9 and the race remains reproducible',
        ),
      ).toBe(
        'still leaks — the old post ended and the race remains reproducible',
      );
      expect(
        stripForUnattributedPost(
          'see _— m via Qwen Code /review (v1 as noted in _docs_ for the origin',
        ),
      ).toBe('see as noted in _docs_ for the origin');
      // Genuine truncated footers — mid-character cuts inside the parens —
      // still strip.
      // 本物の途中で切れたフッター（括弧内の文字の途中で切れたもの）は引き続き除去される。
      expect(stripFooterSpans('x _— m via Qwen Code /review (v1.2.')).toBe('x');
      expect(stripFooterSpans('x _— m via Qwen Code /review (v0.21')).toBe('x');
    });

    it('strips a forged footer re-wrapping split across a soft break', () => {
      // Neither half contains the marker, so the per-line strips miss it —
      // but GitHub renders the soft break as a space, displaying the footer
      // rejoined.
      // どちらの半分もマーカーを含まないので、行ごとの除去は見逃す。しかし GitHub はソフト改行を空白として表示するので、フッターはつながった形で表示される。
      expect(
        stripFooterSpans(
          'reproduced on 45f836d _— qwen3.7-max via\nQwen Code /review (v0.21.3)_ and still stands',
        ),
      ).toBe('reproduced on 45f836d and still stands');
      // The full chain carries the same guarantee.
      // チェーン全体も同じ保証を持つ。
      expect(
        stripForUnattributedPost(
          'reproduced on 45f836d _— qwen3.7-max via\nQwen Code /review (v0.21.3)_ and still stands',
        ),
      ).toBe('reproduced on 45f836d and still stands');
    });

    it('strips a soft-break split landing inside the marker phrase with trailing whitespace', () => {
      // GitHub strips a line's trailing whitespace and renders the soft
      // break as one space — the injected double space (or a CRLF `\r`)
      // must not shield the contiguous forged footer.
      // GitHub は行末の空白を除き、ソフト改行を空白 1 つとして表示する。挿入された 2 つの空白（や CRLF の `\r`）が、連続した偽造フッターを守る盾になってはならない。
      for (const body of [
        'repro _— qwen3.7-max via \nQwen Code /review (v0.21.3)_ stands',
        'repro _— qwen3.7-max via Qwen \nCode /review (v0.21.3)_ stands',
        'repro _— qwen3.7-max via\r\nQwen Code /review (v0.21.3)_ stands',
      ]) {
        expect(stripFooterSpans(body)).toBe('repro stands');
      }
    });

    it('keeps literal breaks inside quoted code when rejoining paragraphs', () => {
      // Fenced and indented quotations keep their lines — the soft-break
      // join only touches ordinary paragraph text.
      // フェンスやインデントの引用は行を保つ。ソフト改行の結合が触れるのは通常の段落の文章だけ。
      const quoted =
        'the earlier comment said:\n\n```\n_— model via Qwen Code /review (v1.2.3)_\n```\n\nand it was wrong';
      expect(stripForUnattributedPost(quoted)).toBe(quoted);
    });

    it('returns a body with no footer span byte-identical', () => {
      const body = 'mentions /review in prose\n\n\nwith wide gaps';
      expect(stripFooterSpans(body)).toBe(body);
    });

    it('a paragraph run ends at a blockquote-depth change — no cross-block join', () => {
      // The two lines render as a paragraph plus a blockquote; the footer
      // never displays contiguous, so nothing may be rewritten.
      // この 2 行は段落と引用ブロックとして表示される。フッターが連続して表示されることはないので、何も書き換えてはならない。
      const body =
        'See _— model\n> via Qwen Code /review (v1)_ for the earlier note';
      expect(stripFooterSpans(body)).toBe(body);
    });

    it('a CRLF hard break ends the paragraph run', () => {
      // Two trailing spaces before the line end are a hard break (renders a
      // line break, not a space) — the trailing `\r` of CRLF input must not
      // hide them and turn the break into a join.
      // 行末の前の 2 つの空白はハード改行（空白ではなく改行として表示される）。CRLF 入力の末尾の `\r` がそれを隠して、改行を結合に変えてはならない。
      const body = 'See _— model  \r\nvia Qwen Code /review (v1)_ for details';
      expect(stripFooterSpans(body)).toBe(body);
    });

    it('a paragraph run ends at list items, headings, and thematic breaks', () => {
      // These are separate blocks on GitHub at any quote depth; joining
      // across them rewrites blocks that never display contiguous.
      // これらは引用の深さによらず GitHub 上で別々のブロックである。それらをまたいで結合すると、連続して表示されることのないブロックを書き換えてしまう。
      for (const body of [
        'See _— model\n- via Qwen Code /review (v1)_ for details',
        'See _— model\n## via Qwen Code /review (v1)_ notes',
        'See _— model\n---\nvia Qwen Code /review (v1)_ more',
      ]) {
        expect(stripFooterSpans(body)).toBe(body);
      }
    });
  });

  // 【補足】引用ブロック（`> `）で包まれたコードフェンスもフェンスとして扱い、その中は除去しないことを検証する。
  describe('the strips treat blockquote-wrapped fences as fences', () => {
    // pr-context's quoteBlock quotes every earlier comment containing code
    // as '> ``` …' — the strips must not reach inside quoted code.
    // pr-context の quoteBlock は、コードを含む過去のコメントをすべて '> ``` …' の形で引用する。除去は引用されたコードの中に手を出してはならない。
    it('a forged footer inside a quoted fence survives', () => {
      const quoted = '> ```\n> _— model via Qwen Code /review (v1.2.3)_\n> ```';
      expect(stripForgedFooterLines(quoted)).toBe(quoted);
    });

    it('a severity marker inside a quoted fence survives, prefix and quote intact', () => {
      const quoted = '> ```\n> **[Critical]** still broken\n> ```';
      expect(stripForUnattributedPost(quoted)).toBe(quoted);
    });

    it('a footer span inside a quoted fence survives', () => {
      const quoted =
        '> quoted earlier:\n> ```\n> _— model via Qwen Code /review (v1.2.3)_ mid line\n> ```';
      expect(stripForUnattributedPost(quoted)).toBe(quoted);
    });

    it('after the quoted fence closes, the strip applies again', () => {
      expect(
        stripForgedFooterLines(
          '> ```\n> quoted code\n> ```\n\n_— m via Qwen Code /review (v1)_',
        ),
      ).toBe('> ```\n> quoted code\n> ```');
    });
  });

  describe('the strips match the displayed projection, not the raw bytes', () => {
    // GitHub removes HTML comments, decodes entities, and renders code-span
    // content visibly — a forged footer hiding invisible constructs inside
    // the marker phrase displays intact, so the strips must match the same
    // projection their rendersAsNothing gate projects through.
    // GitHub は HTML コメントを取り除き、文字参照をデコードし、コードスパンの中身を見える形で表示する。マーカーのフレーズ内に不可視の構造を隠した偽造フッターはそのままの形で表示されるので、
    // 除去は rendersAsNothing のゲートが使うのと同じ射影に対して一致させなければならない。
    it('strips a forged footer wrapping a code span — the phrase itself is outside code', () => {
      expect(
        stripForUnattributedPost(
          'Repro confirms. _— `qwen3.7-max` via Qwen Code /review (v0.21.3)_ Filed.',
        ),
      ).toBe('Repro confirms. Filed.');
    });

    it('a lone (unclosed) backtick is literal text, not a shield', () => {
      expect(
        stripForUnattributedPost(
          'See _— m ` via Qwen Code /review (v1)_ for more',
        ),
      ).toBe('See for more');
    });

    it('strips a forged footer whose marker phrase hides an HTML comment', () => {
      const forged = '_— m via<!-- x --> Qwen Code /review (v1)_';
      expect(stripForUnattributedPost(`a finding\n\n${forged}`)).toBe(
        'a finding',
      );
      expect(stripForgedFooterLines(`a finding\n\n${forged}`)).toBe(
        'a finding',
      );
      expect(stripReviewFooter(`a finding\n\n${forged}`)).toBe('a finding');
    });

    it('strips a forged footer whose marker phrase hides entity references', () => {
      for (const forged of [
        '_— m via Qwen Code &#47;review (v1)_',
        '_— m via Qwen Code &#x2f;review (v1)_',
        '_— m via Qwen Code &sol;review (v1)_',
      ]) {
        expect(stripForUnattributedPost(`a finding\n\n${forged}`)).toBe(
          'a finding',
        );
        expect(stripReviewFooter(`a finding\n\n${forged}`)).toBe('a finding');
      }
    });

    it('strips a doubled-marker span whole, without eating prose between two spans', () => {
      expect(
        stripForUnattributedPost(
          'x _— m via Qwen Code /review via Qwen Code /review_ y',
        ),
      ).toBe('x y');
      expect(
        stripFooterSpans(
          '_— a via Qwen Code /review_ and _— b via Qwen Code /review_',
        ),
      ).toBe('and');
    });
  });

  // 【補足】Markdown の構造の判定を CommonMark / GitHub の実際の規則に合わせる細かなケース群
  // （HTML ブロックの type-1 / type-6、タブのインデント、情報文字列、引用の深さなど）。
  // テスト名の「#9940 review, audit N / round N」は、その不具合を見つけたレビューのラウンドを示す。
  describe('the structural scan follows GitHub, not a stricter fiction', () => {
    it('a deeper quote inside an open fence is fence content, not a reset', () => {
      // A `>`-prefixed line inside a fenced code block is literal code on
      // GitHub; the fence stays open past it.
      // フェンスのコードブロック内の `>` で始まる行は GitHub ではリテラルのコードであり、フェンスはその先も開いたままである。
      const quoted = '```\n> still code\n_— m via Qwen Code /review (v1)_\n```';
      expect(stripForgedFooterLines(quoted)).toBe(quoted);
      // …and after the true closer the strip applies again.
      // …そして本当の閉じフェンスの後は、除去が再び適用される。
      expect(
        stripForUnattributedPost('```\n> still code\n```\n**[Critical]** x'),
      ).toBe('```\n> still code\n```\nx');
    });

    it('a backtick fence whose info string carries a backtick is prose', () => {
      // CommonMark forbids backticks in a backtick fence's info string, so
      // the line never opens a fence; a tilde fence may carry them.
      // CommonMark はバッククォートのフェンスの情報文字列にバッククォートを禁じているので、その行はフェンスを開かない。チルダのフェンスなら含めてよい。
      expect(
        stripForgedFooterLines('```x`y\n_— m via Qwen Code /review (v1)_'),
      ).toBe('```x`y');
      const tilde = '~~~x`y\n_— m via Qwen Code /review (v1)_\n~~~';
      expect(stripForgedFooterLines(tilde)).toBe(tilde);
    });

    it('a closing block-level tag alone on a line opens an HTML block', () => {
      expect(
        stripForgedFooterLines(
          '</div>\n```\n_— m via Qwen Code /review (v1)_\n\nafter',
        ),
      ).toBe('</div>\n```\n\nafter');
    });

    it('a type-6 opener with trailing text opens an HTML block — the start condition ends at the tag name (#9940 review, round 27)', () => {
      expect(
        stripForgedFooterLines(
          '<div class="x">foo\n```\n_— m via Qwen Code /review (v1)_\n\nafter',
        ),
      ).toBe('<div class="x">foo\n```\n\nafter');
      // A type-1 block runs past a blank line to its closing tag.
      // type-1 のブロックは空行を越えて閉じタグまで続く。
      expect(
        stripForgedFooterLines(
          '<pre>foo\n\n```\n_— m via Qwen Code /review (v1)_\n</pre>\n\nafter',
        ),
      ).toBe('<pre>foo\n\n```\n</pre>\n\nafter');
      // A name that only starts with a block-level tag name is text.
      // ブロックレベルのタグ名で「始まるだけ」の名前はただの文字列である。
      const text = '<divx>foo\n```\n_— m via Qwen Code /review (v1)_\n```';
      expect(stripForgedFooterLines(text)).toBe(text);
    });

    it('a type-1 block whose closing tag sits on the opener line ends there; `<pre-x>` is no type-1 tag (#9940 review, audit 4)', () => {
      expect(swallowsAppendedMarker('claim\n\n<pre>x</pre>\n\nmore')).toBe(
        false,
      );
      expect(
        swallowsAppendedMarker('claim\n\n<script>x</script>\n\nmore'),
      ).toBe(false);
      expect(
        stripForUnattributedPost(
          '<pre>x</pre>\n\nfoo _— a via Qwen\nCode /review_ bar',
        ),
      ).toBe('<pre>x</pre>\n\nfoo bar');
      // Still open when the closing tag is not on the line.
      // 閉じタグが同じ行になければ開いたままである。
      expect(swallowsAppendedMarker('claim\n\n<pre>x\n\nmore')).toBe(true);
      expect(swallowsAppendedMarker('<pre-x>\n\nclaim')).toBe(false);
    });

    it('a tab-indented code line is code in the line model — its footer or marker text is quotation, kept (#9940 review, audit 4)', () => {
      const marker = 'claim\n\n\t<!-- qwen-review critical -->\n\tmore code';
      expect(stripCommentMarkerLines(marker)).toBe(marker);
      const footer = 'claim\n\n\t_— a via Qwen Code /review_\n\tmore code';
      expect(stripForgedFooterLines(footer)).toBe(footer);
      const mixed = 'claim\n\n  \t_— a via Qwen Code /review_\n  \tmore code';
      expect(stripForgedFooterLines(mixed)).toBe(mixed);
    });

    it('four columns is code before it is an opener or a fence — quotation kept, a real forged footer behind a tab-fence stripped (#9940 review, audit 5)', () => {
      const code = 'claim\n\n\t<div>\n    _— x via Qwen Code /review_ keep';
      expect(stripForUnattributedPost(`**[Critical]** ${code}`)).toBe(code);
      const fenced = '    <div>\n```\n_— x via Qwen Code /review_\n```';
      expect(stripForgedFooterLines(fenced)).toBe(fenced);
      expect(
        stripForgedFooterLines(
          'claim\n\n\t```\n_— x via Qwen Code /review_\nprose',
        ),
      ).toBe('claim\n\n\t```\nprose');
      // A single code-indented line is quotation — the span stays.
      // コードとしてインデントされた 1 行は引用なので、スパンは残る。
      expect(stripFooterSpans('    quoted _— x via Qwen Code /review_')).toBe(
        '    quoted _— x via Qwen Code /review_',
      );
      expect(stripFooterSpans('_— x via Qwen Code /review_ claim')).toBe(
        'claim',
      );
    });

    it('a single code-indented line keeps its footer span — quotation on the one-line path too (#9940 review, audit 5)', () => {
      const code = '    quoted _— x via Qwen Code /review_';
      expect(stripFooterSpans(code)).toBe(code);
      expect(stripFooterSpans('\t_— x via Qwen Code /review_')).toBe(
        '\t_— x via Qwen Code /review_',
      );
      // The marker-stripped shape of a comment whose only content is a
      // quoted footer in a code block: visible code, not "nothing".
      // 引用されたフッターだけをコードブロックに持つコメントからマーカーを除いた形: 何も表示しないのではなく、見えるコードである。
      expect(
        stripForUnattributedPost(
          '**[Critical]**\n\n    _— m via Qwen Code /review_',
        ),
      ).toBe('    _— m via Qwen Code /review_');
      expect(
        rendersAsNothing(
          stripForUnattributedPost(
            '**[Critical]**\n\n    _— m via Qwen Code /review_',
          ),
        ),
      ).toBe(false);
    });

    it('a bare-CR body takes the line-aware path — its first line cannot vouch for the rest (#9940 review, round 28)', () => {
      expect(
        stripForUnattributedPost(
          '    quoted code\rmore prose _— gpt-5 via Qwen Code /review (v1.2.3)_ tail',
        ),
      ).toBe('    quoted code\nmore prose tail');
      expect(
        stripForUnattributedPost(
          '    R1-2: the guard drops a case\rmore prose _— qwen3-max via Qwen Code /review (v0.21)_ tail',
        ),
      ).not.toContain('via Qwen Code /review');
    });

    it('a >-only line is not blank — the HTML block continues past it', () => {
      expect(
        stripForgedFooterLines(
          '<div>\n>\n```\n_— m via Qwen Code /review (v1)_\n\nafter',
        ),
      ).toBe('<div>\n>\n```\n\nafter');
    });

    it('a type-1 HTML block ends at its closing tag, not a blank line', () => {
      expect(
        stripForgedFooterLines(
          '<pre>\n\n```\n_— m via Qwen Code /review (v1)_\n</pre>\nafter',
        ),
      ).toBe('<pre>\n\n```\n</pre>\nafter');
    });

    it('strips severity markers quoted at any depth — the quote stays quoted', () => {
      // The marker goes; the blockquote prefix stays. Dropping the prefix
      // on line one re-parents the earlier round's words as this round's
      // own prose — visibly, once the quotation runs to a second line.
      // マーカーは消え、引用ブロックの接頭辞は残る。1 行目の接頭辞を落とすと、前ラウンドの言葉がこのラウンド自身の文章として付け替えられてしまう（引用が 2 行目まで続けば目に見える形で）。
      expect(
        stripForUnattributedPost('> **[Critical]** old finding text'),
      ).toBe('> old finding text');
      expect(
        stripForUnattributedPost('> > **[Critical]** old finding text'),
      ).toBe('> > old finding text');
      expect(
        stripForUnattributedPost('> > **[Suggestion]**: old finding text'),
      ).toBe('> > old finding text');
    });

    it('keeps every line of a multi-line quotation under its quote prefix', () => {
      expect(
        stripForUnattributedPost(
          '> **[Critical]** Earlier round said X.\n> More quoted text.',
        ),
      ).toBe('> Earlier round said X.\n> More quoted text.');
    });
  });

  // 【補足】行を削除した後の空行圧縮は、削除で生じた空行だけを対象にし、引用（フェンスや <pre>）内の空行は残すことを検証する。
  describe('the blank-run cleanup collapses only what a drop created', () => {
    it('keeps blank lines inside a quoted fence when a strip fires elsewhere', () => {
      // The post-join cleanup used to collapse every \n{3,} run in the body
      // whenever any strip fired — deleting blank lines inside the very
      // quotations the scan keeps verbatim. A quote posted back to GitHub
      // must match what it quotes.
      // 結合後の後始末は、以前はどれかの除去が働くたびに本文中のすべての \n{3,} の連続を圧縮していた。そのため走査がそのまま保つはずの引用の中の空行まで消していた。
      // GitHub に投稿し直す引用は、引用元と一致しなければならない。
      const body = [
        'earlier round said:',
        '',
        '```',
        'code A',
        '',
        '',
        'code B',
        '```',
        '',
        '_— forged via Qwen Code /review (v1)_',
      ].join('\n');
      expect(stripForgedFooterLines(body)).toBe(
        'earlier round said:\n\n```\ncode A\n\n\ncode B\n```',
      );
    });

    it('keeps blank lines inside a <pre> block when a strip fires elsewhere', () => {
      // <pre> preserves blank lines on GitHub — the collapse was a visible
      // rendering change.
      // <pre> は GitHub で空行を保つので、圧縮は目に見える表示の変化になっていた。
      expect(
        stripForgedFooterLines(
          '<pre>\na\n\n\nb\n</pre>\n\n_— forged via Qwen Code /review (v1)_',
        ),
      ).toBe('<pre>\na\n\n\nb\n</pre>');
    });
  });

  // 【補足】stripParagraphMarkers は段落先頭の重大度マーカー（**[Critical]** 等）を除去する。積み重なった連続を 1 回で除去し、
  // 2000 個並んでも速く収束することを検証する。全角コロン `：` も区切りとして扱う。
  describe('paragraph markers — a stacked run strips whole', () => {
    it('consumes every marker of a stacked run in one pass', () => {
      // A looping draft can stack markers; the strip takes the whole run,
      // colons and all, not one marker per fixpoint pass.
      // ループした下書きはマーカーを積み重ねることがある。除去は不動点（fixpoint）の 1 回のパスで 1 つずつではなく、コロンも含めて連続全体を取り除く。
      expect(
        stripParagraphMarkers('**[Critical]** **[Suggestion]** text'),
      ).toBe('text');
      expect(
        stripParagraphMarkers('**[Critical]**: **[Suggestion]**: text'),
      ).toBe('text');
      expect(
        stripParagraphMarkers('> **[Critical]** **[Critical]** text'),
      ).toBe('> text');
      expect(stripParagraphMarkers('**[Critical]**： text')).toBe('text');
      expect(stripParagraphMarkers('prose **[Critical]** text')).toBe(
        'prose **[Critical]** text',
      );
    });

    it('a large stacked stack in a later paragraph converges fast', () => {
      // Regression pin for the quadratic: a one-marker-per-pass strip
      // re-ran the full fixpoint chain per stacked marker — measured >1 s at
      // 2000 markers when the body's rest defeats the strips' early
      // bailouts. The whole-run match makes it one pass.
      // 2 乗時間の退行を防ぐ固定テスト。1 パスで 1 マーカーを除く方式では、積み重なったマーカーごとに不動点のチェーン全体を走らせ直していた。
      // 本文の残りが除去の早期打ち切りを無効にすると、2000 マーカーで 1 秒超を計測した。連続全体を一度に一致させれば 1 パスで済む。
      const body =
        'intro paragraph\n\n' +
        '**[Critical]** '.repeat(2000) +
        'x /review & y';
      const started = Date.now();
      expect(stripForUnattributedPost(body)).toBe(
        'intro paragraph\n\nx /review & y',
      );
      expectWithinLatencyBudget(Date.now() - started, 1000, {
        poolMultiplier: 20,
      });
    });
  });
});

// 【補足】「R<ラウンド>-<番号> fixed ... <!-- qwen-review-fixed-ruling -->」という修正済み判定の注記を、投稿された形で認識する正規表現の検証。
// 同じ形は .github/workflows/qwen-autofix.yml の環境変数 FIXED_RULING_FILTER（jq 用）にも書かれているため、
// 最後のテストで YAML を読み込み、JS の RegExp に変換して同じコーパスで結果が一致することを確かめる。
describe('FIXED_RULING_SHAPE_RE — the ruling note by its posted shape', () => {
  it('matches every note submit posts and nothing that quotes one (#9940 review, round 30)', () => {
    for (const [body, expected] of RULING_CORPUS) {
      expect([body, FIXED_RULING_SHAPE_RE.test(body)]).toEqual([
        body,
        expected,
      ]);
    }
  });

  it('decides a long run of trailing whitespace in bounded time — the two runs after the marker do not overlap (#9940 review, round 31 reverse audit)', () => {
    // `[ \t]*` followed by `[ \t\r\n]*` gives a run of spaces no unique
    // split, which is quadratic: the same shape in the census dialect made
    // real jq abort with `retry-limit-in-match`, and `set -e` failed the
    // whole scan step. `isRuling` runs this one on every author's body, so
    // the JS spelling owes the same bound.
    // `[ \t]*` の後に `[ \t\r\n]*` が続くと、空白の連続の分け方が一意に定まらず 2 乗時間になる。集計（census）の方言での同じ形は、実際の jq を `retry-limit-in-match` で中断させ、
    // `set -e` によって走査ステップ全体を失敗させた。`isRuling` はすべての作者の本文にこれを実行するので、JS 版も同じ制限を守る必要がある。
    for (const pad of [' '.repeat(60000), '\t'.repeat(60000)]) {
      for (const body of [
        `R1-2 fixed by x ${FIXED_RULING_MARKER}${pad}x`,
        `R1-2 fixed by x ${FIXED_RULING_MARKER}\n_— m via Qwen Code /review (v1)_${pad}x`,
      ]) {
        const t0 = Date.now();
        expect(FIXED_RULING_SHAPE_RE.test(body)).toBe(false);
        expectWithinLatencyBudget(Date.now() - t0, 1000, {
          poolMultiplier: 20,
        });
      }
    }
  });

  it('agrees with the autofix census filter, which is a second spelling of the same shape', () => {
    // The workflow cannot import this module, so the shape lives twice —
    // in different regex dialects. Pinned by BEHAVIOUR over the corpus,
    // which is what has to agree; a textual pin would fail on `\d` vs
    // `[0-9]` and say nothing about what either matches.
    // vitest runs with cwd = packages/cli; the workflow is repo-rooted.
    // ワークフローはこのモジュールを import できないので、この形は異なる正規表現の方言で 2 か所に存在する。一致すべきなのは振る舞いなので、コーパスに対する「振る舞い」で固定する。
    // 文字列としての固定は `\d` と `[0-9]` の違いで失敗し、どちらが何に一致するかについては何も語らない。
    // vitest は cwd = packages/cli で実行され、ワークフローはリポジトリのルート基準である。
    const yaml = readFileSync(
      join(
        import.meta.dirname,
        '../../../../../../.github/workflows/qwen-autofix.yml',
      ),
      'utf8',
    );
    const shape = /^ {2}FIXED_RULING_FILTER: '([^\n]*)'$/m.exec(yaml)?.[1];
    expect(shape).toBeTruthy();
    // One explicit translation, and only one: jq spells a code point
    // `\x{2028}` where JS spells it `\u2028`. Everything else must be
    // character-for-character the same regex.
    // 明示的な変換は 1 つだけ: jq はコードポイントを `\x{2028}` と書き、JS は `\u2028` と書く。それ以外は 1 文字ずつ同じ正規表現でなければならない。
    const census = new RegExp(
      shape!.replace(/\\x\{([0-9a-fA-F]{4})\}/g, '\\u$1'),
    );
    expect(shape).toContain('[^\\r\\n\\x{2028}\\x{2029}]');
    for (const [body, expected] of RULING_CORPUS) {
      expect([body, census.test(body)]).toEqual([body, expected]);
    }
  });
});
