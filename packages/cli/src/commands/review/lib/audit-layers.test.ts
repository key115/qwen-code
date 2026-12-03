/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: audit-layers.ts（外部の実行系、例えばシェルを模倣する差分について、
// 逆監査（reverse audit）がどの「欠陥の層（defect layer）」を確認済みかを数える仕組み）のユニットテスト。
// 監査エージェントは確認した層ごとに `Layer walked: <id> — <note>` という受領行（receipt）を返す。
// ここでは次を検証する:
//   1. 層の分類表（SHELL_MODEL_LAYERS）の形式と、指示書用の一覧描画が同じ定義から作られること
//   2. parseLayerReceipts が「GitHub 上で実際に見える行頭の受領行」だけを数え、引用・コード・属性・
//      不可視文字で偽装されたものを数えないこと（markdown-it で描画結果を再構成して判定する）
//   3. layerCoverage / uncoveredLayers / owedLayerDimensions が未確認の層を「未払いの義務」として列挙すること
// 主な利用元: packages/cli/src/commands/review/agent-prompt.ts、lib/layer-audit-gate.ts、lib/retirement.ts、lib/agent-briefs.ts。
import { describe, expect, it } from 'vitest';
import {
  MODELED_SYSTEM_DOMAIN,
  SHELL_MODEL_LAYERS,
  inferLayersFromProse,
  layerCoverage,
  owedLayerDimensions,
  parseLayerReceipts,
  renderShellLayerBriefList,
  uncoveredLayers,
} from './audit-layers.js';

// 【補足】層の分類表（taxonomy）そのものの整合性テスト。ID の重複・形式、指示書への描画内容、
// PR #8687 で見落とされた「状態の層」（scope-propagation など）が含まれていることを確かめる。
describe('audit-layers taxonomy', () => {
  it('has unique kebab-case ids, non-empty signals, and a brief hint', () => {
    const ids = SHELL_MODEL_LAYERS.map((l) => l.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const layer of SHELL_MODEL_LAYERS) {
      expect(layer.id).toMatch(/^[a-z][a-z-]*$/);
      expect(layer.label.length).toBeGreaterThan(0);
      expect(layer.briefHint.length).toBeGreaterThan(0);
      expect(layer.signals.length).toBeGreaterThan(0);
    }
  });

  it('renders the brief layer list from the taxonomy — one source, no drift', () => {
    const rendered = renderShellLayerBriefList();
    for (const layer of SHELL_MODEL_LAYERS) {
      expect(rendered).toContain(`\`${layer.id}\``);
      expect(rendered).toContain(layer.briefHint);
    }
    // What the brief shows and what the parser reads are the same id set.
    // 指示書に表示する内容と、パーサーが読む内容は同じ ID の集合である。
    expect(
      parseLayerReceipts(`Layer walked: ${SHELL_MODEL_LAYERS[0].id}`).size,
    ).toBe(1);
    // The state layers name the REMOVAL side, not only the add side — an
    // add-only model that never handles `unset -f`/`set +a` is the divergence.
    // 状態の層は追加側だけでなく「削除」側も挙げる。`unset -f` や `set +a` を扱わない追加専用のモデルこそが乖離の原因になる。
    expect(rendered).toContain('unset -f');
    expect(rendered).toContain('set +a');
  });

  it('names the state layer PR #8687 exposed', () => {
    expect(SHELL_MODEL_LAYERS.map((l) => l.id)).toContain('scope-propagation');
    expect(SHELL_MODEL_LAYERS.map((l) => l.id)).toContain('resolution-order');
    expect(SHELL_MODEL_LAYERS.map((l) => l.id)).toContain('inheritance');
  });
});

// 【補足】parseLayerReceipts: 監査エージェントの返答から受領行を読み取るパーサーのテスト群。
// 受領行を偽装・引用しただけで「確認済み」と認定され、監査の上限（cap）が解除されてしまう抜け道を、
// 1 つずつ実例で塞いでいる。受領の数え過ぎは「認定・解除の方向」の誤りで危険なので、疑わしい形はすべて数えない。
describe('parseLayerReceipts', () => {
  it('reads the structured marker and validates the id', () => {
    const text = [
      'Re-walked the evaluator.',
      'Layer walked: scope-propagation — every function-body cwd is merged back.',
      '- Layer walked: resolution-order — checked `git`/`cd` shadowing and `command`.',
      'Layer walked: not-a-real-layer — should be ignored.',
    ].join('\n');
    const ids = parseLayerReceipts(text);
    expect([...ids].sort()).toEqual(['resolution-order', 'scope-propagation']);
  });

  it('returns empty when the marker is absent', () => {
    expect(parseLayerReceipts('No issues found — re-read the diff.').size).toBe(
      0,
    );
  });

  // 【補足】コードフェンスや引用ブロック（>）内の受領行は、書式の説明であり使用ではないので数えない。
  it('does not read the marker when it is QUOTED (fence or blockquote)', () => {
    const fenced = [
      '```',
      'Layer walked: lexing — this is a quotation, not a receipt.',
      '```',
      '> Layer walked: expansion — quoting the format is not using it.',
    ].join('\n');
    expect(parseLayerReceipts(fenced).size).toBe(0);
  });

  // 【補足】Markdown の強調（**）や全角コロン（：）が付いていても受領行として読めること。中国語の注記も許容する。
  it('tolerates markdown emphasis and a full-width colon', () => {
    const text = '**Layer walked:** inheritance — set -a into `$(…)` checked.';
    const zh = 'Layer walked：toctou — 检查了 planted .git 的时序。';
    expect([...parseLayerReceipts(text)]).toEqual(['inheritance']);
    expect([...parseLayerReceipts(zh)]).toEqual(['toctou']);
  });

  it('does not read a marker inside an inline code span or an indented code block', () => {
    // A QUOTED marker is not a USED one. Before this the leading-backtick
    // tolerance and unbounded indent let an auditor enumerating the owed layers
    // in the brief's own backtick-wrapped form mark them covered and release the
    // cap — probe-verified as a real bypass.
    //
    // 日本語
    // 「引用された」受領行は「使われた」ものではない。以前は先頭のバッククォートを許容し、インデントも無制限に
    // 認めていたため、監査者が指示書と同じバッククォート付きの形で未確認の層を列挙するだけで確認済みになり、
    // 上限が解除されていた。実際の抜け道として検証済み。
    expect(parseLayerReceipts('`Layer walked: toctou — quoted`').size).toBe(0);
    expect(
      parseLayerReceipts('- `Layer walked: scope-propagation — quoted`').size,
    ).toBe(0);
    expect(
      parseLayerReceipts('    Layer walked: inheritance — 4-space code block')
        .size,
    ).toBe(0);
    expect(
      parseLayerReceipts('\tLayer walked: lexing — tab code block').size,
    ).toBe(0);
  });

  it('tracks fences the CommonMark way — a quoted marker survives no divergence', () => {
    // Probe cases from the round-2 review. A naive symmetric toggle released each
    // of these quoted markers as a live receipt (the credit/release direction).
    // (1) a mismatched fence line must not close the block:
    // 日本語
    // 第 2 ラウンドのレビューで調べた例。単純に開閉を切り替える実装は、これらの引用された受領行を
    // どれも有効な受領として解放していた（認定・解除の方向の誤り）。
    // (1) 種類の異なるフェンス行でブロックを閉じてはならない:
    expect(
      parseLayerReceipts(
        ['```', '~~~', 'Layer walked: toctou — quoted', '~~~', '```'].join(
          '\n',
        ),
      ).size,
    ).toBe(0);
    // (2) a list-item fence must open (GitHub renders the marker as quoted code):
    // (2) リスト項目内のフェンスはブロックを開かなければならない（GitHub は受領行を引用コードとして描画する）:
    expect(
      parseLayerReceipts(
        ['The form:', '- ```', '  Layer walked: toctou — quoted', '  ```'].join(
          '\n',
        ),
      ).size,
    ).toBe(0);
    // (3) a fence line with trailing content must not close the block:
    // (3) 後ろに文字が続くフェンス行でブロックを閉じてはならない:
    expect(
      parseLayerReceipts(
        [
          '```',
          'Layer walked: toctou — quoted',
          '``` end of quote',
          'Layer walked: inheritance — quoted',
          '```',
        ].join('\n'),
      ).size,
    ).toBe(0);
    // A genuine fenced block still closes and a real receipt after it counts.
    // 本物のフェンスブロックはきちんと閉じ、その後の本物の受領行は数える。
    expect([
      ...parseLayerReceipts(
        ['```', 'quoted', '```', 'Layer walked: scope-propagation — real'].join(
          '\n',
        ),
      ),
    ]).toEqual(['scope-propagation']);
  });

  it('defers quotation to the authority — constructs a hand-rolled scanner missed', () => {
    // markdown-it owns which lines are quoted, so an HTML block, a tab-indented
    // code line, and a nested blockquote each quote their markers — three of the
    // "four more constructs" a hand-rolled fence toggle released, and the reason
    // this stopped chasing CommonMark corners by hand.
    //
    // 日本語
    // どの行が引用かは markdown-it が決める。そのため HTML ブロック、タブでインデントしたコード行、ネストした
    // 引用ブロックはいずれも受領行を引用扱いにする。これらは手作りのフェンス切り替えが解放してしまった
    // 「さらに 4 つの構文」のうちの 3 つであり、CommonMark の細かな規則を手で追いかけるのをやめた理由でもある。
    expect(
      parseLayerReceipts(
        ['<div>', 'Layer walked: toctou — quoted', '</div>'].join('\n'),
      ).size,
    ).toBe(0);
    expect(parseLayerReceipts('\tLayer walked: lexing — quoted').size).toBe(0);
    expect(
      parseLayerReceipts('> > Layer walked: expansion — quoted').size,
    ).toBe(0);
    // A real receipt in plain prose after a quoted block still counts.
    // 引用ブロックの後の、普通の文章にある本物の受領行は数える。
    expect([
      ...parseLayerReceipts(
        [
          '<div>',
          'x',
          '</div>',
          '',
          'Layer walked: scope-propagation — real',
        ].join('\n'),
      ),
    ]).toEqual(['scope-propagation']);
    // A receipt after a `>` BLOCKQUOTE counts too — the close-depth decrement
    // must return to 0, or every later inline would be skipped as still-quoted.
    // `>` の引用ブロックの後の受領行も数える。閉じる際の深さの減算が 0 に戻らないと、
    // 以後のインライン要素がすべて引用中のものとして飛ばされてしまう。
    expect([
      ...parseLayerReceipts('> quoted\n\nLayer walked: toctou — real'),
    ]).toEqual(['toctou']);
  });

  it('does not credit a marker hidden in an INLINE construct — the R4-1 residual, closed', () => {
    // Reading the rendered prose (not source lines) drops a marker GitHub shows
    // as nothing or as monospace/attribute text — the inline families a block-only
    // pass leaked. Each verified against markdown-it, GitHub's own family.
    //
    // 日本語
    // ソースの行ではなく描画後の文章を読むことで、GitHub が何も表示しない、または等幅・属性のテキストとして
    // 表示する受領行を落とす。これはブロック単位だけの処理が漏らしていたインライン要素の類である。
    // いずれも GitHub と同系統の markdown-it で確認済み。
    const hidden = [
      '`x\nLayer walked: toctou`', // multi-line inline code span （複数行にまたがるインラインコード）
      '<!-- Layer walked: toctou -->', // HTML comment （HTML コメント）
      '<a title="Layer walked: toctou">t</a>', // tag attribute value （タグの属性値）
      '[t](/u "Layer walked: toctou")', // link title （リンクのタイトル）
      '[x\nLayer walked: toctou]: /url', // link-reference continuation （リンク参照定義の継続行）
      '![Layer walked: toctou](/u)', // image alt — an attribute, never prose （画像の代替テキスト — 属性であり文章ではない）
      'Layer walked: `toctou` — styled id', // id inside a code span, dropped （コードスパン内の ID は落とされる）
      // A dropped inline node becomes a non-whitespace sentinel, so a marker
      // never stitches across it into an id GitHub renders as one token. Both
      // render two things: "Layer walked: xtoctou" and "Layer walked: ⟨img⟩toctou".
      // 落とされたインライン要素は空白でない番兵（sentinel）文字に置き換えるので、受領行がそれをまたいで
      // GitHub が 1 つの語として描画する ID と結合されることはない。両方とも「Layer walked: xtoctou」と
      // 「Layer walked: ⟨画像⟩toctou」という 2 つのものとして描画される。
      'Layer walked: `x`toctou', // code span splits marker from id （コードスパンが受領行と ID を分断する）
      'Layer walked: ![a](/u)toctou', // image splits marker from id （画像が受領行と ID を分断する）
      // The sentinel is not a line break either, so an inline node BEFORE a marker
      // leaves it mid-line — exactly where GitHub renders it — not floated to a
      // fresh line start. GitHub shows "x Layer walked: toctou", never a receipt.
      // 番兵は改行でもないので、受領行の「前」にあるインライン要素は受領行を行の途中に残す（GitHub の描画どおり）。
      // 新しい行頭に浮かせることはない。GitHub は「x Layer walked: toctou」と表示し、受領にはならない。
      '`x` Layer walked: toctou', // code span before the marker （受領行の前にあるコードスパン）
      // A hard break (two trailing spaces) IS a visible line break, so it splits
      // an inline-`<br>` marker from its id — GitHub shows the id on its own line.
      // 強制改行（行末の空白 2 つ）は目に見える改行なので、インラインの `<br>` となった受領行と ID を分ける。GitHub では ID が独立した行に表示される。
      'Layer walked:  \ntoctou',
      // Raw-text elements (`<script>`, `<style>`, `<textarea>`, `<title>`,
      // `<template>`, `<noscript>`): markdown-it exposes their inner text as a
      // child, but GitHub renders it only inline/escaped, never as a line-leading
      // receipt. The sentinel keeps the marker mid-line, matching that render.
      // 生テキスト要素（`<script>`、`<style>`、`<textarea>`、`<title>`、`<template>`、`<noscript>`）は、
      // markdown-it が内側のテキストを子要素として公開するが、GitHub はインラインかエスケープ表示しかせず、
      // 行頭の受領として描画することはない。番兵が受領行を行の途中に保ち、その描画と一致させる。
      'x <script>Layer walked: toctou</script>',
      'x <style>Layer walked: toctou</style>',
      'x <textarea>Layer walked: toctou</textarea>',
      'x <title>Layer walked: toctou</title>',
      'x <template>Layer walked: toctou</template>',
      'x <noscript>Layer walked: toctou</noscript>',
      '<script>Layer walked: toctou</script>', // even with no prefix （前置きがなくても同じ）
      // A numeric entity decoding to a newline lands as a raw \n INSIDE a text
      // child (markdown-it decodes at parse time); GitHub collapses that LF to a
      // space, so it must not forge a line start. Mid-line here → not a receipt.
      // 改行に復号される数値文字参照は、テキストの子要素の「内側」に生の \n として現れる（markdown-it は解析時に
      // 復号する）。GitHub はその LF を空白にまとめるので、行頭を偽造してはならない。ここでは行の途中 → 受領ではない。
      'x&#10;Layer walked: toctou',
      'x&#x0A;Layer walked: toctou',
      // Two more R4-1 origin families: a terminated multi-line LRD title and an
      // image TITLE attribute — both live in attributes, never in visible prose.
      // R4-1 由来の残り 2 種類: 終端された複数行のリンク参照定義のタイトルと、画像の TITLE 属性。
      // どちらも属性の中にあり、表示される文章には現れない。
      '[x]: /url "a\nLayer walked: toctou\nb"',
      '![x](/u "Layer walked: toctou")',
      // Trailing stitch — the mirror of the leading cases: a dropped inline node
      // touching the END of the id stitches the visible token into a longer word
      // GitHub renders as one (`toctoux`, `toctou-x`), so it is not a receipt.
      // 末尾側の結合 — 先頭側の例の鏡像。落とされたインライン要素が ID の「末尾」に接すると、表示上の語が
      // GitHub で 1 語として描画される長い語（`toctoux`、`toctou-x`）につながるので、受領ではない。
      'Layer walked: toctou`x`', // code span after the id （ID の後ろのコードスパン）
      'Layer walked: toctou<b>x</b>', // inline HTML after the id （ID の後ろのインライン HTML）
      'Layer walked: toctou![a](/u)', // image after the id （ID の後ろの画像）
      // An INVISIBLE code point (zero-width space, soft hyphen, word joiner)
      // wedged between the id and the text after it renders as one stitched word
      // on GitHub (`toctoux`), so it is not a receipt — the sentinel-only guard
      // would miss these; folding them out of the prose view catches them.
      // ID と後続のテキストの間に挟まった「不可視」のコードポイント（ゼロ幅スペース、ソフトハイフン、
      // 単語結合子）は、GitHub 上では 1 つの結合した語（`toctoux`）として描画されるので受領ではない。
      // 番兵だけのガードではこれを見逃すが、文章ビューからこれらを畳み込んで除くことで検出できる。
      'Layer walked: toctou&#8203;x', // U+200B zero-width space （U+200B ゼロ幅スペース）
      'Layer walked: toctou&#173;x', // U+00AD soft hyphen （U+00AD ソフトハイフン）
      'Layer walked: toctou&#8288;`x`', // U+2060 word joiner + code span （U+2060 単語結合子 + コードスパン）
      'Layer walked: toctou&#8294;x', // U+2066 bidi isolate — `\p{Cf}`, not an enum gap （U+2066 双方向分離 — 列挙漏れではなく `\p{Cf}` で扱う）
      'Layer walked: toctou&#65039;x', // U+FE0F variation selector （U+FE0F 異体字セレクター）
      'Layer walked: toctou&#6157;x', // U+180D Mongolian free variation selector （U+180D モンゴル文字の自由異体字セレクター）
      // A VISIBLE word constituent stitched onto the id (letter, digit, connector,
      // combining mark) also renders one word GitHub never reads as a receipt —
      // and needs no entity to reach: pure ASCII `toctou_x` leaks without the guard.
      // ID に結合した「見える」語の構成文字（文字、数字、連結子、結合記号）も、GitHub が受領として読まない
      // 1 語として描画される。文字参照も不要で、純粋な ASCII の `toctou_x` でもガードがなければ漏れる。
      'Layer walked: toctou_x — note', // underscore (connector punctuation) （アンダースコア ＝ 連結子の句読点）
      'Layer walked: toctoué', // trailing letter （末尾の文字）
      'Layer walked: toctou&#65400;', // fullwidth `x` (letter) （全角の `x` ＝ 文字）
      'Layer walked: toctou&#1635;', // Arabic-Indic digit three （アラビア・インド数字の 3）
      'Layer walked: toctou&#769;x', // U+0301 combining acute on the id （ID に付いた U+0301 結合アキュート）
      // Punctuation or a symbol stitched between the id and more word content also
      // renders one joined token GitHub never reads as a receipt — pure ASCII, no
      // entity needed. A trailing dash the id class does not swallow (U+2010, not
      // ASCII `-`) is the same shape.
      // ID とさらに続く語の内容の間に挟まった句読点や記号も、GitHub が受領として読まない 1 つの結合したトークンとして
      // 描画される（純粋な ASCII で、文字参照は不要）。ID の文字クラスが含まない末尾のダッシュ（ASCII の `-` ではなく U+2010）も同じ形である。
      'Layer walked: toctou.x', // period （ピリオド）
      'Layer walked: toctou/x', // slash （スラッシュ）
      'Layer walked: toctou)x', // close paren （閉じ括弧）
      'Layer walked: toctou$x', // currency symbol （通貨を表す記号）
      'Layer walked: toctou&#8208;x', // U+2010 hyphen (a `\p{Pd}` dash) （U+2010 ハイフン ＝ `\p{Pd}` のダッシュ）
      'Layer walked: lexing.extra', // id then `.` then more of the word （ID の後に `.` と語の続きがある）
      'Layer walked: toctou.,x', // chained punctuation then word （句読点が連続した後に語が続く）
      'Layer walked: toctou.<b>x</b>', // punctuation then a dropped node （句読点の後に落とされる要素が続く）
      // A CONNECTOR (`\p{Pc}`) joins with no word break (UAX#29), so even a lone
      // trailing one renders one word — not a receipt.
      // 連結子（`\p{Pc}`）は語の区切りにならない（UAX#29）ので、末尾に 1 つだけあっても 1 語として描画され、受領ではない。
      'Layer walked: toctou_', // trailing low line （末尾の下線）
      'Layer walked: expansion_', // a real layer id, connector-joined （実在する層の ID でも連結子でつながれば同様）
      'Layer walked: toctou&#8255;', // U+203F undertie （U+203F アンダータイ）
      // FORM FEED (U+000C) is JS `\s` but CSS does not collapse it to a space, so
      // GitHub renders it verbatim — a glued phrase or a wedged id, never a receipt.
      // 改ページ（FORM FEED, U+000C）は JS の `\s` に一致するが、CSS では空白にまとめられないので GitHub は
      // そのまま描画する。語句の結合や ID への割り込みになり、受領にはならない。
      'Layer&#12;walked: toctou', // FF glues the phrase （FF が語句を結合する）
      'Layer walked: toctou&#12;x', // FF wedges the id （FF が ID に割り込む）
      // A bidi control REORDERS the visible text, so the logical marker is not what
      // a human reads — mapped to the opaque sentinel, which breaks the match.
      // 双方向制御文字は表示上のテキストを「並べ替える」ので、論理的な受領行は人が読むものと一致しない。
      // 不透明な番兵に置き換えて一致を壊す。
      '&#8238;Layer walked: toctou', // U+202E right-to-left override, line-leading （行頭の U+202E 右から左への上書き）
    ];
    for (const q of hidden) expect(parseLayerReceipts(q).size).toBe(0);
    // Trailing PUNCTUATION with nothing stuck after it is a real boundary — the id
    // still ends its visible word — so these stay credited.
    // 後ろに何も続かない末尾の「句読点」は本物の区切りであり、ID は表示上の語の終わりになるので、これらは引き続き数える。
    for (const q of [
      'Layer walked: toctou', // end of line （行の末尾）
      'Layer walked: toctou.', // sentence period （文末のピリオド）
      'Layer walked: toctou,', // comma （カンマ）
      'Layer walked: toctou. note', // period then a space （ピリオドの後に空白）
    ]) {
      expect([...parseLayerReceipts(q)]).toEqual(['toctou']);
    }
    // A link's VISIBLE text is prose and still counts, and a hard break BEFORE a
    // whole marker leaves the marker at the start of its own visible line.
    // リンクの「表示される」テキストは文章なので数える。また受領行全体の「前」にある強制改行は、
    // 受領行を表示上の独立した行の先頭に置く。
    expect([
      ...parseLayerReceipts('[Layer walked: toctou](/u) — real'),
    ]).toEqual(['toctou']);
    expect([...parseLayerReceipts('x  \nLayer walked: toctou')]).toEqual([
      'toctou',
    ]);
    // A `<br>` IS a visible line break on GitHub, so a marker after it starts its
    // own line — a real receipt (the entity LF above collapses; a `<br>` does not).
    // Pin the regex's tolerances (`\/?`, case, attributes) so a regression cannot
    // drop them — GitHub strips a `<br>`'s attributes but keeps the break.
    // GitHub では `<br>` は目に見える改行なので、その後の受領行は独立した行の先頭になり、本物の受領である
    // （上の改行の文字参照は空白にまとめられるが、`<br>` はまとめられない）。正規表現の許容範囲
    // （`\/?`、大小文字、属性）を固定し、退行で外れないようにする。GitHub は `<br>` の属性を除くが改行は残す。
    for (const br of ['<br>', '<br/>', '<BR>', '<br >', '<br class="a">']) {
      expect([...parseLayerReceipts(`x${br}Layer walked: toctou`)]).toEqual([
        'toctou',
      ]);
    }
    // But NOT a `<br-…>` custom element or `<brfoo>` — GitHub strips the
    // non-allowlisted tag, leaving no break, so the marker stays mid-line. The
    // break test must not fabricate a receipt from these (a dropped `\b` would).
    // A NON-ASCII space after `br` is not tag whitespace in the HTML grammar, so
    // GitHub does not parse the tag at all — it must not count as a break either.
    // 日本語
    // ただし `<br-…>` のカスタム要素や `<brfoo>` は改行ではない。GitHub は許可リストにないタグを除去し、
    // 改行は残らないので、受領行は行の途中にとどまる。改行の判定がこれらから受領を作り出してはならない（`\b` を落とすとそうなる）。
    // `br` の後の非 ASCII の空白は HTML の文法上タグ内の空白ではないので、GitHub はそもそもタグとして解析しない。これも改行と見なしてはならない。
    const notBr = [
      '<br-foo>',
      '<brfoo>',
      '<BR-FOO>',
      '<br->',
      '<br\u00A0>', // no-break space — not ASCII tag whitespace （ノーブレークスペース — ASCII のタグ内空白ではない）
      '<br\u2000>', // en quad （En クワッド）
      '<br\u3000>', // ideographic space （和文の全角スペース）
    ];
    for (const t of notBr) {
      expect(parseLayerReceipts(`x${t}Layer walked: toctou`).size).toBe(0);
    }
    // A paragraph-LEADING entity newline collapses to a space GitHub renders at
    // paragraph start, so the marker stays a visible receipt.
    // 段落の「先頭」にある改行の文字参照は、GitHub が段落の先頭に描画する空白にまとめられるので、受領行は見える受領のままである。
    expect([...parseLayerReceipts('&#10;Layer walked: toctou')]).toEqual([
      'toctou',
    ]);
    // Carve-out: an invisible wedge sitting just before a REAL break still leaves
    // a clean line-leading receipt — folding it out keeps that credited.
    // 例外: 本物の改行の直前にある不可視の割り込み文字は、行頭の受領をきれいなまま残す。畳み込んで除くことで、それを数え続ける。
    expect([
      ...parseLayerReceipts('Layer walked: toctou&#8203;  \nmore'),
    ]).toEqual(['toctou']);
  });

  // 【補足】文字参照を復号した文章ビューから、見えない書式文字を畳み込んで除くことを検証する。
  // 除去を怠ると「見えない文字で偽造した受領」を数え、除き過ぎると「描画上は本物の受領」を落とす。両方向を確認している。
  it('folds invisible format characters out of the entity-decoded prose view', () => {
    // markdown-it decodes numeric entities at parse time, so a code point JS `\s`
    // matches but GitHub renders as NOTHING (U+2028/U+2029 line separators, VT,
    // BOM) would glue `layer<x>walked` into a phrase the anchored regex matches
    // yet GitHub shows fused (`layerwalked`). The plain first receipt passes the
    // prefilter (any parroted return carries one); only the glued second must drop.
    //
    // 日本語
    // markdown-it は数値文字参照を解析時に復号する。そのため JS の `\s` には一致するが GitHub では何も表示しない
    // コードポイント（U+2028/U+2029 の行・段落区切り、VT、BOM）は、`layer<x>walked` を、行頭固定の正規表現が一致する
    // 一方で GitHub では融合して表示される（`layerwalked`）語句に変えてしまう。1 つ目の普通の受領は事前フィルターを
    // 通す（オウム返しの返答には必ず含まれる）。落とさなければならないのは結合された 2 つ目だけである。
    for (const cp of ['&#8232;', '&#8233;', '&#11;', '&#65279;']) {
      expect([
        ...parseLayerReceipts(
          `Layer walked: lexing — ok\nlayer${cp}walked: toctou`,
        ),
      ]).toEqual(['lexing']);
    }
    // The fold target for an entity newline must be a SPACE, not empty — else it
    // stitches `Lay`+`er walked` into a line-leading receipt GitHub never renders
    // (it shows `Lay er walked`). A plain marker carries the input past the prefilter.
    // 改行の文字参照を畳み込む先は空文字列ではなく「空白」でなければならない。さもないと `Lay`+`er walked` を
    // GitHub が描画しない行頭の受領（GitHub の表示は `Lay er walked`）に結合してしまう。普通の受領行は入力を事前フィルターに通すために置いている。
    expect([
      ...parseLayerReceipts(
        'Layer walked: lexing — real\nLay&#10;er walked: toctou',
      ),
    ]).toEqual(['lexing']);
    // The prefilter reads RAW text; an entity that only DECODES into the marker
    // phrase must not be vetoed before the parser sees the rendered prose. Each of
    // these renders `Layer walked: toctou` on GitHub, so each is a real receipt.
    // 事前フィルターは「生の」テキストを読む。復号して初めて受領の語句になる文字参照を、パーサーが描画後の
    // 文章を見る前に拒否してはならない。以下はいずれも GitHub 上で `Layer walked: toctou` と描画されるので、本物の受領である。
    for (const q of [
      'Layer&#32;walked: toctou', // entity space separator （文字参照の空白で区切る）
      '&#76;ayer walked: toctou', // entity-encoded leading `L` （先頭の `L` を文字参照で表す）
      '&#76;ayer w&#97;lked: toctou', // BOTH words entity-encoded — isolates the entity clause （両方の語を文字参照で表し、文字参照の条件だけを切り分ける）
      'Layer&nbsp;walked: toctou', // named entity → visible nbsp space （名前付き文字参照 → 表示されるノーブレークスペース）
      // The two words split by inline markup that the reconstructed prose rejoins:
      // the raw view has no adjacent "layer walked", but the render does — the
      // split can even fall MID-word in BOTH words at once, so the prefilter must
      // strip the markup delimiters before testing, not require either word whole.
      // 再構成した文章では再結合されるインラインのマークアップで 2 語が分割されている。生のビューには隣接した
      // 「layer walked」はないが、描画にはある。分割は両方の語の「途中」で同時に起こることもあるので、事前フィルターは
      // どちらかの語が完全な形であることを求めるのではなく、判定前にマークアップの区切りを除かなければならない。
      'Layer *walked*: toctou', // emphasis boundary between the words （2 語の間の強調の境界）
      'Layer [walked: toctou](/u)', // link boundary between the words （2 語の間のリンクの境界）
      'La*yer* walked: toctou', // emphasis MID-word in "layer" （「layer」の途中の強調）
      'Layer wal*ked*: toctou', // emphasis MID-word in "walked" （「walked」の途中の強調）
      'La*yer* wal*ked*: toctou', // BOTH words split mid-word （両方の語を途中で分割）
    ]) {
      expect([...parseLayerReceipts(q)]).toEqual(['toctou']);
    }
    // A variation selector (U+FE0F) is folded only by `\p{Variation_Selector}` —
    // not `\p{Cf}` — so this fold-dependent carve-out (VS just before a real break)
    // discriminates that member: dropping it would reject a genuine receipt.
    // 異体字セレクター（U+FE0F）は `\p{Cf}` ではなく `\p{Variation_Selector}` によってのみ畳み込まれる。
    // この畳み込みに依存する例外（本物の改行の直前の異体字セレクター）はその要素を判別する。外すと本物の受領を拒否してしまう。
    expect([
      ...parseLayerReceipts('Layer walked: toctou&#65039;  \nmore'),
    ]).toEqual(['toctou']);
    // The combining grapheme joiner (U+034F) — the one enumerated non-`\p{Cf}`
    // member of the fold class — renders as nothing, so a marker wearing it is a
    // real receipt. Pin it: dropping U+034F from the class silently loses this.
    // 結合書記素結合子（U+034F）は、畳み込み対象のうち `\p{Cf}` に含まれない唯一の列挙要素で、何も表示されない。
    // したがってそれを含む受領行は本物の受領である。これを固定する。U+034F を外すとこの例を黙って失う。
    expect([
      ...parseLayerReceipts(
        'Layer walked: lexing — real\nLayer walked&#847;: toctou',
      ),
    ]).toEqual(['lexing', 'toctou']);
  });

  it('credits a marker rendered as VISIBLE prose in any block, not just a paragraph', () => {
    // The source-line scanner this replaced anchored on the raw line and so was
    // blind to a marker GitHub renders as visible prose inside a heading, a table
    // cell, or via an HTML entity. Reading the rendered token stream corrects
    // that: each of these IS a real, visible receipt, so it counts. (Corroboration
    // — identity + territory read — is the separate gate against parroted ones.)
    //
    // 日本語
    // これが置き換えた「ソース行」の走査器は生の行に固定していたため、見出し・表のセル・HTML 文字参照によって
    // GitHub が見える文章として描画する受領行を見落としていた。描画後のトークン列を読むことでそれを正す。
    // 以下はいずれも本物の見える受領なので数える（オウム返しへの対策である、識別情報と担当範囲を読んだかの
    // 裏付けは別のゲートで行う）。
    const visible = [
      '## Layer walked: toctou', // ATX heading text （ATX 見出しのテキスト）
      '| Layer walked: toctou | x |\n| --- | --- |', // table cell （表のセル）
      'Layer walked: &#x74;octou', // entity id, decoded to `toctou` by the render （文字参照の ID は描画時に `toctou` へ復号される）
    ];
    for (const q of visible)
      expect([...parseLayerReceipts(q)]).toEqual(['toctou']);
    // The interior of a multi-line HTML open tag is raw markup, never prose.
    // 複数行にわたる HTML 開始タグの内側は生のマークアップであり、文章ではない。
    expect(
      parseLayerReceipts('<a\n    Layer walked: toctou\n    >x</a>').size,
    ).toBe(0);
  });

  it('requires the colon — a colon-less shape is not a receipt', () => {
    // Relaxing the mandatory colon would let colon-less parrot prose parse as a
    // receipt, and that is the credit/release direction.
    // 必須のコロンを緩めると、コロンのないオウム返しの文章が受領として解析されてしまう。それは認定・解除の方向の誤りである。
    expect(
      parseLayerReceipts('Layer walked scope-propagation — no colon').size,
    ).toBe(0);
  });

  it('captures a digit-bearing id without truncating it', () => {
    // Not a shipped shell layer, but the id capture must not silently truncate a
    // digit a programmatic caller's taxonomy might use (`[a-z][a-z0-9-]*`).
    // 出荷済みのシェルの層ではないが、プログラムから呼び出す側の分類表が使い得る数字（`[a-z][a-z0-9-]*`）を、
    // ID の取り込みで黙って切り捨ててはならない。
    const custom = [
      { id: 'phase2', label: 'x', briefHint: 'x', signals: ['zzz'] },
    ];
    expect([
      ...parseLayerReceipts('Layer walked: phase2 — ok', custom),
    ]).toEqual(['phase2']);
  });
});

// 【補足】layerCoverage / uncoveredLayers: 複数の監査返答をまとめ、どの層に受領があり、どの層が未確認
// （＝まだ確認の義務が残る）かを計算する。keywordFallback は受領行導入前の記録を評価するための推定機能。
describe('layerCoverage', () => {
  it('marks a layer covered by its receipt (finding or clean), and lists the rest as owed', () => {
    const returns = [
      // A receipt whose note records a finding — coverage is the marker, not the
      // finding; a marker-less finding would not count the layer.
      // 指摘を記録した受領。網羅の根拠は指摘ではなく受領行である。受領行のない指摘ではその層を数えない。
      'Layer walked: lexing — a trailing `# comment` swallows the mutating git command.',
      // A dry receipt that names one deep layer, marker on its own line.
      // 深い層を 1 つ挙げた、指摘なしの受領。受領行は独立した行にある。
      [
        'No issues found — re-walked the evaluator.',
        'Layer walked: scope-propagation — cwd threads back correctly.',
      ].join('\n'),
    ];
    const cov = layerCoverage(returns);
    expect(cov.covered['lexing']).toBe(true);
    expect(cov.covered['scope-propagation']).toBe(true);
    // The layers nobody walked are exactly what a "two dry rounds" stop would hide.
    // 誰も確認しなかった層こそ、「2 ラウンド連続で指摘なし」という停止条件が隠してしまうものである。
    expect(cov.uncovered).toEqual([
      'expansion',
      'resolution-order',
      'inheritance',
      'toctou',
    ]);
  });

  // 【補足】トークンの層（lexing）だけを確認した実行では状態の層が未確認のまま残る、PR #8687 と同じ形の再現。
  it('a token-only run leaves the state layers uncovered — the #8687 shape', () => {
    const tokenOnly = [
      'Layer walked: lexing — glob and `-oc` bundle both denied.',
      'Layer walked: lexing — backtick substitution denied.',
    ];
    expect(uncoveredLayers(tokenOnly)).toContain('scope-propagation');
    expect(uncoveredLayers(tokenOnly)).toContain('resolution-order');
  });

  it('a fully-receipted run owes nothing', () => {
    const full = SHELL_MODEL_LAYERS.map(
      (l) => `Layer walked: ${l.id} — examined, clear.`,
    );
    expect(layerCoverage(full).uncovered).toEqual([]);
  });

  it('keyword fallback estimates coverage on marker-less (baseline) transcripts', () => {
    // A pre-brief auditor return with no marker but prose that names the concept.
    // 指示書が受領行を求める前の監査返答。受領行はないが、概念を挙げた文章はある。
    const baseline = [
      'The guard fails open on a trailing comment token and a glob.',
      'A command substitution `$(…)` inherits set -a but does not propagate back.',
    ];
    // Structured-only: nothing is receipted, so everything reads as owed.
    // 構造化された受領だけで判定すると何も受領されていないので、すべてが未確認になる。
    expect(layerCoverage(baseline).uncovered.length).toBe(
      SHELL_MODEL_LAYERS.length,
    );
    // With the fallback on, the prose is credited approximately.
    // フォールバックを有効にすると、文章から近似的に網羅を認める。
    const est = layerCoverage(baseline, { keywordFallback: true });
    expect(est.covered['lexing']).toBe(true);
    expect(est.covered['expansion']).toBe(true);
    expect(est.covered['inheritance']).toBe(true);
  });
});

// 【補足】inferLayersFromProse: 受領行がない文章から、層ごとのシグナル語で網羅を推定する補助機能のテスト。
// 一般的な語では推定せず、引用中のシグナルも数えないことを確かめる。
describe('inferLayersFromProse', () => {
  it('is signal-specific, not a catch-all', () => {
    // A generic all-clear names no layer concept, so it infers nothing.
    // 一般的な「問題なし」の文は層の概念を挙げていないので、何も推定しない。
    expect(
      inferLayersFromProse('No issues found — re-read the whole diff.').size,
    ).toBe(0);
    // Generic review vocabulary must not infer a layer either, or the keyword
    // estimate would credit coverage to any prose that mentions the diff.
    // 一般的なレビューの語彙からも層を推定してはならない。さもないとキーワードによる推定が、差分に言及しただけの文章にも網羅を認めてしまう。
    expect(
      inferLayersFromProse(
        'Reviewed the changed files and the diff thoroughly.',
      ).size,
    ).toBe(0);
  });

  it('does not infer a layer from a signal that lives in quoted text', () => {
    // The `--infer` estimate skips fenced code and blockquotes exactly as the
    // structured parser does — a signal quoted, not used, credits nothing.
    // `--infer` の推定は、構造化パーサーと同様にフェンスコードと引用ブロックを飛ばす。使われたのではなく引用されたシグナルは何も認めない。
    const quoted = [
      '```',
      'a command substitution $(…) inherits set -a',
      '```',
      '> export -f is imported by a child shell',
    ].join('\n');
    expect(inferLayersFromProse(quoted).size).toBe(0);
  });

  it('shares the receipt parser quotation view — an inline-code signal is dropped', () => {
    // Moving to the token authority made an inline code span quoted for this
    // estimate too. The only difference between these two is the backticks, so a
    // signal named in a code span infers nothing where the bare token infers a
    // layer. That can UNDER-count a layer the auditor did name — but that only
    // owes MORE (fail-safe), acceptable for a non-authoritative guess.
    //
    // 日本語
    // トークンを基準とする判定に移ったことで、この推定でもインラインのコードスパンが引用扱いになった。
    // 以下の 2 つの違いはバッククォートだけで、コードスパンで挙げたシグナルは何も推定しないが、裸のトークンは層を推定する。
    // 監査者が実際に挙げた層を少なく数えることはあり得るが、それは義務を「多く」するだけ（安全側の失敗）なので、
    // 権威のない推定としては許容できる。
    expect(
      inferLayersFromProse('the guard mishandles set -a expansion').size,
    ).toBeGreaterThan(0);
    expect(
      inferLayersFromProse('the guard mishandles `set -a` expansion').size,
    ).toBe(0);
  });
});

// 【補足】owedLayerDimensions: 未確認の層を、レビュー結果の網羅性の開示に使う「上限（cap）項目」の文字列に変換する。
// MODELED_SYSTEM_DOMAIN は、計画のマニフェストでこの層監査を要求する領域を示す定数で、ゲート（layer-audit-gate.ts）がこれを参照する。
describe('owedLayerDimensions', () => {
  it('turns each unwalked layer into a self-explained cap entry', () => {
    const owed = owedLayerDimensions([
      'Layer walked: lexing — glob denied.',
      'Layer walked: expansion — $(…) denied.',
    ]);
    // The four unwalked layers, each a reverse-audit cap line.
    // 確認されなかった 4 つの層が、それぞれ逆監査の上限の行になる。
    expect(owed).toHaveLength(4);
    expect(owed.some((e) => e.includes('scope-propagation'))).toBe(true);
    for (const e of owed)
      expect(e).toMatch(
        /^reverse-audit layer coverage — the .+ was never walked$/,
      );
    // The prefix is deliberately NOT the bare `reverse audit — ` an orchestrator
    // writes for a whiffed scope: that one would be shadowed by compose-review's
    // `reverse audit` coverage subject in the caller-echo dedup.
    // 接頭辞は、オーケストレーターが空振りの範囲について書く素の `reverse audit — ` とは意図的に変えている。
    // それと同じだと、呼び出し側の重複除去で compose-review の `reverse audit` 網羅項目に隠されてしまう。
    for (const e of owed) expect(e.startsWith('reverse audit — ')).toBe(false);
  });

  it('owes nothing when every layer was walked', () => {
    const full = SHELL_MODEL_LAYERS.map(
      (l) => `Layer walked: ${l.id} — clear.`,
    );
    expect(owedLayerDimensions(full)).toEqual([]);
  });

  it('exports the manifest domain sentinel the gate keys on', () => {
    expect(MODELED_SYSTEM_DOMAIN).toBe('modeled-executable-system');
  });
});
