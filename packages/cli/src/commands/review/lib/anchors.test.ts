/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: anchors.ts（レビュー指摘の位置を、エージェントが数えた行番号ではなく
// 引用したコード片（snippet / anchor）から差分上の行番号に解決するモジュール）のユニットテスト。
// 対象の関数と主な呼び出し元:
//   - collectNewSideLines: 差分の 1 ファイル分から「変更後（new side）の行」だけを行番号付きで集める。
//   - resolveAnchor / resolveAnchors: スニペットを行番号に解決する（resolve-anchors.ts から呼ばれる）。
//   - validateNewSideAnchors: 手入力の行番号が新側ハンク内にあるかを投稿前に検証する（submit.ts の Aone 投稿経路）。
// GitHub は 1 件でもハンク外の行にコメントがあるとレビュー全体を 422 で拒否するため、
// 「曖昧なときは推測せず unmatched を返す」ことを多くのテストで固定している。
// 差分はすべて文字列で組み立てたフィクスチャで、モックは使わない。

import { describe, it, expect } from 'vitest';
import { parseDiff } from './diff-plan.js';
import {
  collectNewSideLines,
  resolveAnchor,
  resolveAnchors,
  validateNewSideAnchors,
} from './anchors.js';

/**
 * A diff of `src/pay.ts` whose single hunk starts at new-side line 10.
 *
 * Line numbering, so the expectations below are checkable by eye:
 *   10  ` function pay(amt) {`      context
 *   11  `+  if (amt < 0) return;`   added
 *   12  `+  charge(amt);`           added
 *   13  ` }`                        context
 *
 * 日本語
 * 新側の 10 行目から始まる単一ハンクを持つ `src/pay.ts` の差分。
 * 下の期待値を目で確認できるよう、行番号を示す:
 *   10 コンテキスト行、11・12 追加行、13 コンテキスト行（`-  charge(amt);` は削除行なので新側の番号を持たない）。
 */
const PAY_DIFF = [
  'diff --git a/src/pay.ts b/src/pay.ts',
  'index 1111111..2222222 100644',
  '--- a/src/pay.ts',
  '+++ b/src/pay.ts',
  '@@ -10,3 +10,4 @@',
  ' function pay(amt) {',
  '-  charge(amt);',
  '+  if (amt < 0) return;',
  '+  charge(amt);',
  ' }',
  '',
].join('\n');

// 【補足】差分文字列を parseDiff（diff-plan.ts）で解析し、指定パスのファイルの新側行を集めるテスト用ヘルパー。
// `!` は非 null アサーション演算子（TypeScript 固有。find が undefined を返さないとコンパイラに伝える）。
function lines(diff: string, path: string) {
  const file = parseDiff(diff).files.find((f) => f.path === path)!;
  return collectNewSideLines(diff, file);
}

// 【補足】collectNewSideLines: 追加行とコンテキスト行に新側の行番号を振り、削除行を飛ばすこと、
// 新側の行が 0 のハンクや「\ No newline at end of file」行で行番号がずれないことを検証する。
describe('collectNewSideLines', () => {
  it('numbers added and context lines, and skips removed ones', () => {
    expect(lines(PAY_DIFF, 'src/pay.ts')).toEqual([
      { newLine: 10, text: 'function pay(amt) {', added: false },
      { newLine: 11, text: '  if (amt < 0) return;', added: true },
      { newLine: 12, text: '  charge(amt);', added: true },
      { newLine: 13, text: '}', added: false },
    ]);
  });

  it('yields nothing for a pure-deletion hunk', () => {
    // `@@ -3,2 +2,0 @@` occupies no new-side line. GitHub 422s any right-side
    // comment anchored in one, so there must be nothing here to match.
    // `@@ -3,2 +2,0 @@` は新側の行を 1 行も持たない。GitHub はこのようなハンクに付けた右側（RIGHT）コメントを
    // 422 で拒否するので、ここで一致させる候補は 1 つも存在してはならない。
    const diff = [
      'diff --git a/d.ts b/d.ts',
      '--- a/d.ts',
      '+++ b/d.ts',
      '@@ -3,2 +2,0 @@',
      '-const gone = 1;',
      '-const alsoGone = 2;',
      '',
    ].join('\n');
    expect(lines(diff, 'd.ts')).toEqual([]);
  });

  it('yields nothing for a `+N,0` hunk even when its body is malformed', () => {
    // The test above passes whether or not the `newCount === 0` guard exists —
    // a body of pure `-` lines produces nothing either way. This one actually
    // exercises the guard.
    //
    // The diff under review is untrusted input: it is whatever the PR author
    // wrote. A hunk header claiming no new-side lines whose body nonetheless
    // carries a context line is not something git emits, but it is something a
    // diff can *contain*. Walking it would mint a new-side line number inside a
    // hunk GitHub believes has no right side — and GitHub answers that anchor
    // with a 422 that takes the entire review down, Criticals included.
    //
    // 日本語
    // 上のテストは `newCount === 0` のガードの有無に関係なく通る（`-` 行だけの本文はどちらでも何も生まない）。
    // このテストが実際にそのガードを検証する。
    //
    // レビュー対象の差分は信頼できない入力で、PR 作成者が書いた内容そのものである。新側の行数 0 を名乗るハンク
    // ヘッダーの本文にコンテキスト行があるのは git が出力しない形だが、差分には「含まれ得る」。それをたどると
    // GitHub が右側を持たないと見なすハンク内で新側の行番号を作ってしまい、GitHub はそのアンカーに 422 を返して
    // Critical を含むレビュー全体を失敗させる。
    const diff = [
      'diff --git a/d.ts b/d.ts',
      '--- a/d.ts',
      '+++ b/d.ts',
      '@@ -3,2 +2,0 @@',
      '-const gone = 1;',
      ' stillHere();',
      '',
    ].join('\n');
    expect(lines(diff, 'd.ts')).toEqual([]);
  });

  // 【補足】`\` で始まる行（末尾改行なしの注記）は差分の本文行ではないため、行番号を進めてはいけないことを検証する。
  it('does not let `\\ No newline at end of file` advance the cursor', () => {
    const diff = [
      'diff --git a/n.ts b/n.ts',
      '--- a/n.ts',
      '+++ b/n.ts',
      '@@ -1,1 +1,2 @@',
      ' first',
      '+second',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    expect(lines(diff, 'n.ts')).toEqual([
      { newLine: 1, text: 'first', added: false },
      { newLine: 2, text: 'second', added: true },
    ]);
  });
});

// 【補足】resolveAnchor: 1 つのスニペットを新側の行番号に解決する中核関数のテスト群。
// 解決の段階（tier）は exact-added → exact-context → loose（インデント無視）→ substring（行内の部分一致）と弱くなる。
// エージェントの申告行番号（claim）は候補が複数あるときの絞り込みにだけ使い、`drift` に申告とのずれを記録する。
describe('resolveAnchor', () => {
  const hay = () => lines(PAY_DIFF, 'src/pay.ts');

  it('resolves a single added line to its real number', () => {
    const r = resolveAnchor(hay(), '  if (amt < 0) return;');
    expect(r).toMatchObject({
      status: 'resolved',
      line: 11,
      startLine: 11,
      tier: 'exact-added',
      matchCount: 1,
      ambiguous: false,
    });
  });

  it("corrects the agent's line number instead of trusting it", () => {
    // The whole point. The agent read the diff, miscounted, and said 42.
    // これがこの仕組みの要点。エージェントは差分を読み、数え間違えて 42 と申告した。
    const r = resolveAnchor(hay(), '  if (amt < 0) return;', 42);
    expect(r.status).toBe('resolved');
    expect(r.line).toBe(11);
    expect(r.drift).toBe(31);
  });

  it('scores a correctly-counted multi-line anchor as zero drift', () => {
    // `drift` is measured against `startLine`, not `line`. An agent names the
    // FIRST line of the code it is talking about; `line` is the LAST line of
    // the match, because that is where GitHub hangs a multi-line comment.
    // Comparing the claim to `line` scores a perfectly-counted three-line
    // anchor as "off by two" — and a dogfood run on PR #6754 duly reported 8 of
    // 12 findings as "corrected" when every one of the agents had been exactly
    // right. The metric was wrong, not the agents.
    //
    // 日本語
    // `drift` は `line` ではなく `startLine` を基準に測る。エージェントは話題にしているコードの「最初の」行を
    // 示すが、`line` は一致範囲の「最後の」行である（GitHub は複数行コメントを末尾の行に付けるため）。
    // 申告を `line` と比べると、正しく数えた 3 行のアンカーが「2 行ずれ」と採点される。実際に PR #6754 での
    // 試験運用では、全エージェントが正確だったのに 12 件中 8 件を「補正済み」と報告した。誤っていたのは
    // エージェントではなく指標の方だった。
    const r = resolveAnchor(
      hay(),
      '  if (amt < 0) return;\n  charge(amt);',
      11, // the agent said 11, and 11 is where the snippet starts （エージェントは 11 と申告し、スニペットも 11 行目から始まる）
    );
    expect(r).toMatchObject({ startLine: 11, line: 12 });
    expect(r.drift).toBe(0);
  });

  it('spans a multi-line snippet, anchoring on its last line', () => {
    // GitHub hangs an inline comment off the END of a range.
    // GitHub はインラインコメントを範囲の「末尾」に付ける。
    const r = resolveAnchor(hay(), '  if (amt < 0) return;\n  charge(amt);');
    expect(r).toMatchObject({ status: 'resolved', startLine: 11, line: 12 });
  });

  // 【補足】エージェントが差分からコピーした際に先頭の `+` 記号まで含めても、全行に `+` があれば記号を除いて解決できる。
  it('accepts a snippet copied with its `+` markers', () => {
    const r = resolveAnchor(hay(), '+  if (amt < 0) return;\n+  charge(amt);');
    expect(r).toMatchObject({ status: 'resolved', startLine: 11, line: 12 });
  });

  it('accepts a whole hunk region copied verbatim, markers and all', () => {
    // "Copy VERBATIM from the diff" invites an agent to bring the marker column
    // with it — `+` lines interleaved with ` ` context and `-` deletions. That
    // is not an all-`+` snippet, so the marker-stripped reading above did not
    // fire, and the raw one cannot match because the markers survive even the
    // loose trim. The region used to resolve as unmatched.
    //
    // The new side of a diff region IS its `+` and ` ` lines with the marker
    // column dropped and the `-` lines removed, and those are consecutive in the
    // post-change file — so this is an exact reconstruction, not a fuzzy one.
    //
    // 日本語
    // 「差分から逐語的にコピーせよ」という指示は、記号の列ごとコピーすることを招く。`+` 行に ` ` の
    // コンテキスト行と `-` の削除行が混在するので「全行が `+`」のスニペットではなく、上の記号除去の読み方は働かない。
    // 記号が残るので緩い比較（trim）でも生の読み方は一致せず、以前はこの範囲が unmatched になっていた。
    //
    // 差分の範囲の新側とは、記号の列を除いた `+` 行と ` ` 行（`-` 行は除く）そのもので、変更後のファイルでは
    // 連続している。したがってこれは曖昧な推測ではなく、正確な再構成である。
    const r = resolveAnchor(
      hay(),
      ' function pay(amt) {\n-  charge(amt);\n+  if (amt < 0) return;\n+  charge(amt);',
    );
    expect(r).toMatchObject({
      status: 'resolved',
      startLine: 10, // ` function pay(amt) {` （コンテキスト行 ` function pay(amt) {`）
      line: 12, // `+  charge(amt);` （追加された行 `+  charge(amt);`）
    });
  });

  it('does not eat the first character of ordinary indented code', () => {
    // Every line of indented code begins with a space, which is also a diff
    // marker. The hunk-region reading must not fire on it — requiring at least
    // one `+` line is what keeps `  const a = 1;` from becoming ` const a = 1;`.
    // インデントされたコードの各行は空白で始まり、空白は差分の記号でもある。ハンク範囲としての読み方を
    // ここで発動させてはならない。`+` 行が少なくとも 1 行あることを条件にしているから、`  const a = 1;` が
    // ` const a = 1;` に化けずに済む。
    const r = resolveAnchor(hay(), '  if (amt < 0) return;\n  charge(amt);');
    expect(r).toMatchObject({
      status: 'resolved',
      startLine: 11,
      tier: 'exact-added',
    });
  });

  it('does not strip a leading `+` that is real code', () => {
    // `+x` as a line of code must not be read as a diff marker. Only a snippet
    // whose every line carries one gets the marker-stripped reading.
    // コードとしての `+x` 行を差分の記号と読んではならない。記号を除いて読むのは、全行に記号があるスニペットだけ。
    const diff = [
      'diff --git a/m.ts b/m.ts',
      '--- a/m.ts',
      '+++ b/m.ts',
      '@@ -1,0 +1,2 @@',
      '++value;',
      '+normal();',
      '',
    ].join('\n');
    const r = resolveAnchor(lines(diff, 'm.ts'), '+value;');
    expect(r).toMatchObject({
      status: 'resolved',
      line: 1,
      tier: 'exact-added',
    });
  });

  // 【補足】インデントを無視した一致（loose-added）にフォールバックした場合は、tier でそのことを報告する。
  it('falls back to indentation-insensitive matching, and says so', () => {
    const r = resolveAnchor(hay(), 'if (amt < 0) return;');
    expect(r).toMatchObject({
      status: 'resolved',
      line: 11,
      tier: 'loose-added',
    });
  });

  // 【補足】変更されていないコード（コンテキスト行）を引用した場合も exact-context として解決できる。
  it('matches a context line when the anchor quotes unchanged code', () => {
    const r = resolveAnchor(hay(), 'function pay(amt) {');
    expect(r).toMatchObject({
      status: 'resolved',
      line: 10,
      tier: 'exact-context',
    });
  });

  it('sees a context twin of an added line instead of hiding it', () => {
    // Searching added lines first and returning on the first hit reported
    // `matchCount: 1, ambiguous: false` for a snippet that also sits on a
    // context line — a tie the resolver never saw rather than a tie it broke.
    // When the agent's claim points at the context copy, that "unambiguous"
    // answer is the wrong line, delivered with full confidence.
    //
    // 日本語
    // 追加行を先に探して最初の一致で返していた実装は、コンテキスト行にも同じ文があるスニペットに
    // `matchCount: 1, ambiguous: false` と報告していた。これは解決器が判断した同点ではなく、見えていなかった同点である。
    // エージェントの申告がコンテキスト側の写しを指していれば、その「曖昧さのない」答えは自信満々の誤った行になる。
    const diff = [
      'diff --git a/t.ts b/t.ts',
      '--- a/t.ts',
      '+++ b/t.ts',
      '@@ -10,2 +10,3 @@',
      ' flush();', // context, line 10 （コンテキスト行、10 行目）
      ' other();', // context, line 11 （コンテキスト行、11 行目）
      '+flush();', // added,   line 12 （追加された行、12 行目）
      '',
    ].join('\n');
    const hayT = lines(diff, 't.ts');

    // The agent said 10 — it means the context copy, and gets it.
    // 10 と申告した場合は、コンテキスト側の写しを指していると見なし、そちらに解決する。
    expect(resolveAnchor(hayT, 'flush();', 10)).toMatchObject({
      line: 10,
      matchCount: 2,
      ambiguous: true,
      tier: 'exact-context',
    });
    // It said 12 — it means the added copy.
    // 12 と申告した場合は追加側の写しを指す。
    expect(resolveAnchor(hayT, 'flush();', 12)).toMatchObject({
      line: 12,
      matchCount: 2,
      tier: 'exact-added',
    });
  });

  it('prefers the candidate that touches the change, not the one made only of it', () => {
    // `run.every(added)` asked "is this run ENTIRELY new code?" — and a two-line
    // anchor spanning a context line and the added line under it is not, so it
    // was classed as "context", indistinguishable from a wholly-unchanged
    // duplicate elsewhere in the file. The added-preference then could not tell
    // them apart and gave up. What matters is which candidate *touches* the diff.
    //
    // 日本語
    // `run.every(added)` は「この連続範囲が『すべて』新しいコードか」を問うていた。コンテキスト行とその下の
    // 追加行にまたがる 2 行アンカーはそうではないので「コンテキスト」に分類され、ファイル内の別の場所にある
    // 全く変更のない重複と区別できなかった。その結果、追加行優先の規則が両者を見分けられずに諦めていた。
    // 重要なのは、どちらの候補が差分に「触れている」かである。
    const diff = [
      'diff --git a/m.ts b/m.ts',
      '--- a/m.ts',
      '+++ b/m.ts',
      '@@ -10,4 +10,5 @@',
      ' guard();', // 10  ┐ construct A — wholly unchanged （構造 A — 全く変更なし）
      ' run();', //     11  ┘
      ' other();', // 12
      ' guard();', // 13  ┐ construct B — contains the changed line （構造 B — 変更行を含む）
      '+run();', //     14  ┘
      '',
    ].join('\n');

    const r = resolveAnchor(lines(diff, 'm.ts'), 'guard();\nrun();');
    expect(r).toMatchObject({
      status: 'resolved',
      startLine: 13,
      line: 14,
      matchCount: 2,
    });
  });

  it('prefers an exact added match over an exact context match', () => {
    // The same text on both a context line (earlier) and an added line. An
    // anchor is meant to quote added code, so the added hit must win even
    // though the context one comes first in the file.
    // 同じ文がコンテキスト行（先）と追加行の両方にある。アンカーは追加コードを引用するためのものなので、
    // ファイル内でコンテキスト行が先に現れても追加行の一致を優先しなければならない。
    const diff = [
      'diff --git a/p.ts b/p.ts',
      '--- a/p.ts',
      '+++ b/p.ts',
      '@@ -1,2 +1,3 @@',
      ' dup();',
      ' other();',
      '+dup();',
      '',
    ].join('\n');
    const r = resolveAnchor(lines(diff, 'p.ts'), 'dup();');
    expect(r).toMatchObject({ line: 3, tier: 'exact-added' });
  });

  // 【補足】同じ文が複数の追加行にある場合、エージェントの申告行番号に最も近い候補を選ぶ。申告がなければ選ばずに拒否する。
  it("breaks a tie with the agent's claimed line", () => {
    const diff = [
      'diff --git a/r.ts b/r.ts',
      '--- a/r.ts',
      '+++ b/r.ts',
      '@@ -1,0 +1,5 @@',
      '+await tick();',
      '+a();',
      '+b();',
      '+await tick();',
      '+c();',
      '',
    ].join('\n');
    const hayR = lines(diff, 'r.ts');

    // `await tick();` is at lines 1 and 4. The agent said "around 5".
    // `await tick();` は 1 行目と 4 行目にある。エージェントは「5 行目あたり」と申告した。
    const near = resolveAnchor(hayR, 'await tick();', 5);
    expect(near).toMatchObject({ line: 4, matchCount: 2, ambiguous: true });

    // With no claim to steer by, there is nothing left to choose with — and
    // first-wins is not a choice, it is a coin flip with a confident face. It
    // used to return line 1 as `resolved`. Refuse instead: an unmatched finding
    // is loud and recoverable (a Critical still reaches the body), while a
    // comment posted on the wrong one of two identical lines is neither.
    //
    // 日本語
    // 申告がなければ選ぶ手がかりは何もない。最初の一致を採るのは選択ではなく、自信ありげな顔をしたコイン投げである。
    // 以前は 1 行目を `resolved` として返していた。代わりに拒否する。unmatched の指摘は目立ち回復可能だが
    // （Critical なら本文には届く）、同じ 2 行のうち誤った方に投稿したコメントはどちらでもない。
    const blind = resolveAnchor(hayR, 'await tick();');
    expect(blind.status).toBe('unmatched');
    expect(blind.reason).toContain('more than one place');
  });

  it('refuses when the claim lands exactly between two candidates', () => {
    // A `reduce` that keeps the incumbent on a tie silently prefers the earlier
    // match — and "earlier" is not a reason. With matches at 10 and 12 and a
    // claim of 11, nothing distinguishes them, and answering 10 with a straight
    // face attaches a blocker to whichever occurrence happened to come first.
    //
    // 日本語
    // 同点なら既存の値を保持する `reduce` は、暗黙に先の一致を選ぶ。しかし「先にある」ことは理由にならない。
    // 一致が 10 行目と 12 行目、申告が 11 行目なら両者を区別するものはなく、10 と答えるのは、たまたま先に
    // 現れた方にブロッカー（重大な指摘）を付けることになる。
    const diff = [
      'diff --git a/e.ts b/e.ts',
      '--- a/e.ts',
      '+++ b/e.ts',
      '@@ -10,0 +10,3 @@',
      '+flush();', // 10 （10 行目）
      '+other();',
      '+flush();', // 12 （12 行目）
      '',
    ].join('\n');
    const hayE = lines(diff, 'e.ts');

    const tie = resolveAnchor(hayE, 'flush();', 11);
    expect(tie.status).toBe('unmatched');
    expect(tie.reason).toContain('more than one place');

    // One step nearer either way and the claim does distinguish them.
    // 申告がどちらかへ 1 行でも近ければ、両者を区別できる。
    expect(resolveAnchor(hayE, 'flush();', 10)).toMatchObject({ line: 10 });
    expect(resolveAnchor(hayE, 'flush();', 12)).toMatchObject({ line: 12 });
  });

  it('does not let a weaker reading rescue an ambiguous faithful one', () => {
    // The worst shape this resolver can take: most confident exactly where it is
    // most wrong. Two added lines whose code is `+value;` make the faithful
    // reading of the anchor `+value;` ambiguous — and the marker-stripped reading
    // then matches the unrelated `value;` *uniquely*, returning it as
    // `matchCount: 1, ambiguous: false`. A blocker lands on a line the finding
    // has nothing to do with, with every signal saying it is certain.
    //
    // A stronger interpretation that is undecided outranks a weaker one that is
    // sure.
    //
    // 日本語
    // この解決器が取り得る最悪の形は、最も誤っている場所で最も自信を持つことである。コードが `+value;` の
    // 追加行が 2 行あると、アンカー `+value;` の忠実な読み方は曖昧になる。すると記号を除いた読み方が無関係な
    // `value;` に「一意に」一致し、`matchCount: 1, ambiguous: false` として返してしまう。指摘と無関係な行に、
    // すべての信号が確実だと示す形でブロッカーが付く。
    //
    // 決めきれない強い解釈は、確信している弱い解釈より優先する。
    const diff = [
      'diff --git a/v.ts b/v.ts',
      '--- a/v.ts',
      '+++ b/v.ts',
      '@@ -1,0 +1,3 @@',
      '++value;', // line 1, code: `+value;` （1 行目、コードは `+value;`）
      '++value;', // line 2, code: `+value;`  → faithful match is ambiguous （2 行目、コードは `+value;` → 忠実な一致が曖昧になる）
      '+value;', // line 3, code: `value;`   → the marker-stripped guess （3 行目、コードは `value;` → 記号を除いた推測）
      '',
    ].join('\n');

    const r = resolveAnchor(lines(diff, 'v.ts'), '+value;');
    expect(r.status).toBe('unmatched');
    expect(r.line).toBeUndefined();
  });

  it('will not choose between two indentation-stripped candidates', () => {
    // Loose matching exists so a mangled indent does not lose a finding. It must
    // not become a way to *choose* an indent: in Python or YAML the nesting level
    // IS the semantics, and picking one of several stripped candidates is picking
    // which block the finding is about.
    //
    // A claimed line does NOT rescue this, which is why the refusal is its own
    // guard rather than a consequence of having nothing to tie-break with. For an
    // *exact* snippet the claim is a second independent signal and is trusted
    // (see the tie-break test above). For a loose one the snippet has already
    // been shown not to be verbatim, so the claim would be the only signal left —
    // and it would be deciding a semantic question it has no view of. Quote more
    // lines instead.
    //
    // 日本語
    // 緩い一致は、インデントが崩れても指摘を失わないためにある。インデントを「選ぶ」手段になってはならない。
    // Python や YAML ではネストの深さそのものが意味であり、インデントを除いた複数の候補から 1 つを選ぶのは、
    // 指摘がどのブロックについてのものかを選ぶことに等しい。
    //
    // 申告行番号でもこれは救われない。だからこの拒否は「同点を崩す材料がない」ことの結果ではなく、独立した
    // ガードになっている。「完全一致」のスニペットなら申告は独立した 2 つ目の信号として信頼する（上の同点テスト参照）。
    // 緩い一致ではスニペットが逐語的でないことが既に判明しており、申告は残る唯一の信号になってしまい、
    // 判断材料を持たない意味上の問題を決めることになる。代わりにより多くの行を引用すること。
    const diff = [
      'diff --git a/y.py b/y.py',
      '--- a/y.py',
      '+++ b/y.py',
      '@@ -10,0 +10,4 @@',
      '+    if a:',
      '+        log()', // line 11 （11 行目）
      '+    else:',
      '+        log()', // line 13 （13 行目）
      '',
    ].join('\n');
    const hayY = lines(diff, 'y.py');

    const blind = resolveAnchor(hayY, 'log()');
    expect(blind.status).toBe('unmatched');
    expect(blind.reason).toContain('more than one place');

    // And with a claim landing exactly on one of them — still refused.
    // 申告がどちらか一方にちょうど一致しても、やはり拒否する。
    const claimed = resolveAnchor(hayY, 'log()', 11);
    expect(claimed.status).toBe('unmatched');
    expect(claimed.reason).toContain('more than one place');
  });

  it('does not let a marker guess also be an indentation guess', () => {
    // Stripping a `+` column is already an inference about what the agent meant
    // to type. Allowing that inference to *then* match loosely stacks two
    // guesses, and the result looks exactly like a confident answer. A snippet
    // that is neither verbatim nor correctly marked is not resolvable; say so.
    // `+` 列を除くこと自体が、エージェントが何を入力するつもりだったかの推測である。その推測の「上に」さらに
    // 緩い一致を許すと推測が 2 段重なり、結果は自信のある答えとまったく同じに見える。逐語的でも正しく記号付き
    // でもないスニペットは解決できないので、そう報告する。
    const diff = [
      'diff --git a/z.ts b/z.ts',
      '--- a/z.ts',
      '+++ b/z.ts',
      '@@ -1,0 +1,2 @@',
      '+    const deep = compute();',
      '+    return deep;',
      '',
    ].join('\n');
    // Markers copied, AND the indentation mangled. Either alone resolves; both
    // together must not.
    // 記号をコピーし、かつインデントも崩れている。どちらか一方なら解決できるが、両方同時には解決してはならない。
    const r = resolveAnchor(lines(diff, 'z.ts'), '+const deep = compute();');
    expect(r.status).toBe('unmatched');

    // The same snippet with its real indentation resolves through the marker
    // reading, which is what keeps that reading worth having.
    // 本来のインデントを保った同じスニペットは記号除去の読み方で解決できる。それがこの読み方を残す価値である。
    const ok = resolveAnchor(
      lines(diff, 'z.ts'),
      '+    const deep = compute();',
    );
    expect(ok).toMatchObject({ status: 'resolved', line: 1 });
  });

  it('will not join two lines that are not consecutive in the file', () => {
    // Adjacent in the collected array (they are both added), but separated by a
    // hunk gap in the actual file. A snippet is a contiguous run of source, and
    // matching across the gap would anchor a comment on code that never sat
    // together.
    //
    // 日本語
    // 集めた配列の上では（どちらも追加行なので）隣接しているが、実際のファイルではハンクの間で離れている。
    // スニペットはソースの連続した範囲であり、間をまたいで一致させると、並んでいたことのないコードにコメントを付けてしまう。
    const diff = [
      'diff --git a/g.ts b/g.ts',
      '--- a/g.ts',
      '+++ b/g.ts',
      '@@ -1,0 +1,1 @@',
      '+const first = 1;',
      '@@ -50,0 +60,1 @@',
      '+const second = 2;',
      '',
    ].join('\n');
    const hayG = lines(diff, 'g.ts');
    expect(hayG.map((l) => l.newLine)).toEqual([1, 60]);

    expect(
      resolveAnchor(hayG, 'const first = 1;\nconst second = 2;').status,
    ).toBe('unmatched');
    // Each on its own still resolves.
    // それぞれ単独なら解決できる。
    expect(resolveAnchor(hayG, 'const second = 2;')).toMatchObject({
      line: 60,
    });
  });

  it('refuses a snippet quoting a REMOVED line', () => {
    // Deleted code has no line on the right-hand side of the diff, which is the
    // only side GitHub anchors on. Better unmatched than anchored on a
    // neighbour that happens to sit where the deletion used to be.
    // 削除されたコードは差分の右側（GitHub がアンカーに使う唯一の側）に行を持たない。削除された位置に
    // たまたまある隣の行に付けるより、unmatched にする方がよい。
    const r = resolveAnchor(hay(), '  charge(amt);\n}'); // `-  charge(amt);` + `}` （`-  charge(amt);` と `}` を引用）
    // The `+  charge(amt);` line is real, and it IS followed by `}` — so this
    // one legitimately resolves against the added copy, at 12-13.
    // `+  charge(amt);` 行は実在し、その次は確かに `}` である。したがってこれは追加側の写しの 12〜13 行目に正当に解決する。
    expect(r).toMatchObject({ status: 'resolved', startLine: 12, line: 13 });

    // A line that exists ONLY on the removed side has nowhere to go.
    // 削除側にしか存在しない行には付ける場所がない。
    const removedOnly = [
      'diff --git a/x.ts b/x.ts',
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -1,2 +1,1 @@',
      '-const removed = true;',
      ' kept();',
      '',
    ].join('\n');
    expect(
      resolveAnchor(lines(removedOnly, 'x.ts'), 'const removed = true;').status,
    ).toBe('unmatched');
  });

  // 【補足】空白だけのアンカーは理由「anchor is empty」で拒否する。
  it('rejects an empty anchor', () => {
    expect(resolveAnchor(hay(), '   \n  ')).toMatchObject({
      status: 'unmatched',
      reason: 'anchor is empty',
    });
  });
});

// 【補足】部分一致（substring）フォールバックのテスト群。SKILL.md のように 1 段落が数 KB の 1 行になっている
// ファイルでは行全体の一致が使えないので、行の途中の断片を含む行に解決する。誤一致を防ぐため、
// 最短長（MIN_SUBSTRING_LENGTH = 12 文字）、複数行への一致時の拒否、空白正規化後の曖昧さの拒否などを検証する。
describe('resolveAnchor — the substring fallback (KB-long lines)', () => {
  // A file whose paragraphs are single multi-KB lines — SKILL.md is one —
  // defeats every whole-line tier: the quote IS in the diff, inside a line.
  // The natural anchor there is a mid-line fragment, and containment is what
  // places it, at the containing line.
  // 段落全体が数 KB の 1 行になっているファイル（SKILL.md がその例）では、行全体を比べる段階はすべて失敗する。
  // 引用は確かに差分の中、ただし行の内側にある。そこでの自然なアンカーは行の途中の断片であり、
  // 包含関係（containment）で、それを含む行に位置付ける。
  const PARAGRAPH =
    'The resolver turns each quoted snippet into a line number, because a ' +
    'line number the model counted out by hand is not something the pipeline ' +
    'can trust, and a derived number is strictly better evidence than an ' +
    'asserted one. A mid-line fragment is the natural anchor shape here.';

  const diff = [
    'diff --git a/SKILL.md b/SKILL.md',
    '--- a/SKILL.md',
    '+++ b/SKILL.md',
    '@@ -1,0 +1,2 @@',
    '+# Heading',
    `+${PARAGRAPH}`,
    '',
  ].join('\n');
  const hay = () => lines(diff, 'SKILL.md');

  it('resolves a mid-line fragment to the containing added line', () => {
    const r = resolveAnchor(
      hay(),
      'a derived number is strictly better evidence than an asserted one',
    );
    expect(r).toMatchObject({
      status: 'resolved',
      line: 2,
      startLine: 2,
      tier: 'substring-added',
      matchCount: 1,
      ambiguous: false,
    });
  });

  it('reports the containing line when it is a context line', () => {
    const contextDiff = [
      'diff --git a/SKILL.md b/SKILL.md',
      '--- a/SKILL.md',
      '+++ b/SKILL.md',
      '@@ -1,2 +1,2 @@',
      ' # Heading',
      ` ${PARAGRAPH}`,
      '',
    ].join('\n');
    const r = resolveAnchor(
      lines(contextDiff, 'SKILL.md'),
      'the natural anchor shape here',
    );
    expect(r).toMatchObject({
      status: 'resolved',
      line: 2,
      tier: 'substring-context',
    });
  });

  it('keeps a whole-line quote exact — the fallback is the LAST tier', () => {
    const r = resolveAnchor(hay(), PARAGRAPH);
    expect(r).toMatchObject({
      status: 'resolved',
      line: 2,
      tier: 'exact-added',
    });
  });

  it('leaves a short fragment unmatched — too little text to place a line', () => {
    // Below MIN_SUBSTRING_LENGTH a fragment sits inside half the lines a diff
    // renders; matching it would be noise with a confident face. The probes
    // sit on the boundary so the floor's value is the value under test: an
    // 11-char contained fragment refuses, the 12-char one resolves.
    //
    // 日本語
    // MIN_SUBSTRING_LENGTH 未満の断片は、差分に表示される行の半分に含まれてしまう。一致させてもノイズに
    // 自信を装わせるだけである。境界の両側で調べることで下限値そのものを検証する。
    // 11 文字の断片は拒否され、12 文字の断片は解決される。
    expect(resolveAnchor(hay(), 'strictly')).toMatchObject({
      status: 'unmatched',
    });
    expect(resolveAnchor(hay(), 'strictly be')).toMatchObject({
      status: 'unmatched',
    });
    expect(resolveAnchor(hay(), 'strictly bet')).toMatchObject({
      status: 'resolved',
      line: 2,
      tier: 'substring-added',
    });
  });

  it('says a too-short fragment sits inside a hunk line when it does', () => {
    // The generic absence reason claims the quote appears nowhere — false for
    // an accurate fragment refused only for its length — and Step 7 keys its
    // recovery to re-attribution, when the only remedy is a longer quote.
    // 一般的な「存在しない」理由は引用がどこにもないと主張するが、長さだけを理由に拒否された正確な断片には当てはまらない。
    // しかも Step 7 は理由に応じて回復手段を選ぶので、実際の対処は「より長く引用すること」なのに、
    // 誤って別ファイルへの割り当て直しに向かってしまう。
    const r = resolveAnchor(hay(), 'strictly be');
    expect(r.status).toBe('unmatched');
    expect(r.reason).toContain('too short to place a line');
    expect(r.reason).toContain('longer');

    // A snippet that genuinely appears nowhere keeps the absence reason.
    // 本当にどこにもないスニペットは「存在しない」理由のままにする。
    const absent = resolveAnchor(hay(), 'quoted from some other file entirely');
    expect(absent.status).toBe('unmatched');
    expect(absent.reason).toContain('does not appear in any hunk');
    // …and names the fragment tier it now covers. The pre-PR wording lacked
    // this clause, so a revert to it stays green on the assertion above
    // alone — pin the distinguishing part, or a reason that never mentions
    // the fragment shape misdirects Step 7's recovery back to re-attribution.
    // さらに、新たに対応した断片の段階に言及すること。PR 以前の文言にはこの節がなく、上のアサーションだけでは
    // 元に戻しても通ってしまう。区別できる部分を固定しないと、断片の形に触れない理由が Step 7 の回復を
    // 割り当て直しへ誤誘導する。
    expect(absent.reason).toContain('nor as a fragment inside one');
  });

  it('does not fall back for a multi-line snippet', () => {
    // A fragment of the paragraph plus the heading cannot sit inside one
    // line, and the marker readings get no containment guess stacked on them.
    // 段落の断片と見出しを合わせたものは 1 行に収まらず、記号除去の読み方にも包含の推測は重ねない。
    const r = resolveAnchor(hay(), '# Heading\nThe resolver turns each');
    expect(r.status).toBe('unmatched');
  });

  it('refuses a fragment contained in several lines, unless a claim decides', () => {
    const phrase = 'the same repeated phrase appears in this review twice';
    const repeatDiff = [
      'diff --git a/d.md b/d.md',
      '--- a/d.md',
      '+++ b/d.md',
      '@@ -1,0 +1,3 @@',
      `+first line that carries ${phrase} in it`,
      '+an unrelated line',
      `+second line that carries ${phrase} in it`,
      '',
    ].join('\n');
    const hayR = lines(repeatDiff, 'd.md');

    const blind = resolveAnchor(hayR, phrase);
    expect(blind.status).toBe('unmatched');
    expect(blind.reason).toContain('more than one hunk line');
    // The prefix above is shared with the whitespace-collapse refusal; Step 7
    // string-matches the clause that distinguishes this shape to pick its
    // recovery, so pin that clause too — a rewording must turn this red.
    // 上の接頭辞は空白正規化による拒否と共通である。Step 7 は回復方法を選ぶためにこの形を区別する節を
    // 文字列一致で調べるので、その節も固定する。文言を変えたらここが失敗しなければならない。
    expect(blind.reason).toContain('nothing distinguishes them');

    const claimed = resolveAnchor(hayR, phrase, 3);
    expect(claimed).toMatchObject({
      status: 'resolved',
      line: 3,
      matchCount: 2,
      ambiguous: true,
    });
  });

  it('counts one line once even when the fragment repeats inside it', () => {
    // The fragment appears twice in the SAME line; that is one place the
    // comment can hang, not an ambiguity.
    // 断片が「同じ」行の中に 2 回現れる場合、コメントを付けられる場所は 1 つであり、曖昧さではない。
    const repeatDiff = [
      'diff --git a/r.md b/r.md',
      '--- a/r.md',
      '+++ b/r.md',
      '@@ -1,0 +1,1 @@',
      '+review the charge(amt) call; then review the charge(amt) call again',
      '',
    ].join('\n');
    const r = resolveAnchor(
      lines(repeatDiff, 'r.md'),
      'review the charge(amt) call',
    );
    expect(r).toMatchObject({
      status: 'resolved',
      line: 1,
      matchCount: 1,
      ambiguous: false,
    });
  });

  // 【補足】連続する空白を 1 つにまとめてから比べ、それで一意に定まる場合だけ解決する。
  it('matches after whitespace collapse, but only when that is the only place', () => {
    const r = resolveAnchor(hay(), 'a  derived   number is strictly better');
    expect(r).toMatchObject({
      status: 'resolved',
      line: 2,
      tier: 'substring-added',
    });
  });

  it('refuses a fragment contained in several lines only after whitespace collapse', () => {
    // Two-sided mirror of the loose-tier guard: the collapsed reading earns
    // its place only when it is the ONLY place. The same phrase once with a
    // double space, once with a triple — realistic inside KB-long Markdown
    // lines — is two candidates after collapse, and choosing between
    // whitespace variants would be a guess posted as a normal resolution.
    //
    // 日本語
    // インデント無視の段階のガードを対にしたもの。空白をまとめた読み方が採用されるのは、それが「唯一の」場所に
    // なるときだけ。同じ句が一方は空白 2 つ、もう一方は 3 つで現れる（数 KB の Markdown 行では現実的）と、
    // まとめた後は候補が 2 つになる。空白の違いから 1 つを選ぶのは、推測を通常の解決として投稿することになる。
    const wsDiff = [
      'diff --git a/w.md b/w.md',
      '--- a/w.md',
      '+++ b/w.md',
      '@@ -1,0 +1,2 @@',
      '+one  two three four five six',
      '+one   two three four five six',
      '',
    ].join('\n');
    const hayW = lines(wsDiff, 'w.md');

    const blind = resolveAnchor(hayW, 'one two three four five');
    expect(blind.status).toBe('unmatched');
    expect(blind.reason).toContain('whitespace is normalised');

    // A claim landing exactly on one of them does not rescue the guess.
    // 申告がどちらか一方にちょうど一致しても、推測は救われない。
    const claimed = resolveAnchor(hayW, 'one two three four five', 2);
    expect(claimed.status).toBe('unmatched');
    expect(claimed.reason).toContain('whitespace is normalised');
  });

  it('carries the drift measurement like any other tier', () => {
    const r = resolveAnchor(
      hay(),
      'the natural anchor shape here',
      9, // the agent miscounted; the fragment is on line 2 （エージェントの数え間違い。断片は 2 行目にある）
    );
    expect(r).toMatchObject({ status: 'resolved', line: 2, drift: 7 });
  });

  it('forgives a copied `+` marker on a mid-line fragment', () => {
    // The whole-line tiers forgive the marker column ("not a mistake worth
    // failing over"); the containment tier must too, for the exact shape it
    // was built for — the opening clause of an added KB-long line quoted as
    // it renders in the diff, marker included.
    //
    // 日本語
    // 行全体の段階は記号の列を許容する（「失敗させるほどの間違いではない」）。包含の段階も、まさに想定した形
    // ――差分に表示されたとおり記号付きで引用された、数 KB の追加行の冒頭部分――については許容しなければならない。
    const r = resolveAnchor(hay(), '+The resolver turns each quoted snippet');
    expect(r).toMatchObject({
      status: 'resolved',
      line: 2,
      tier: 'substring-added',
    });
  });

  it('does not let the marker retry also be an indentation guess', () => {
    // The retry is mid-line containment only: a marker-stripped fragment
    // whose containing line equals it modulo surrounding whitespace is an
    // indentation guess stacked on a marker guess — the stack the whole-line
    // tiers refuse, and containment of `x` inside ` x` IS containment
    // functioning as that guess.
    //
    // 日本語
    // 再試行は行の途中での包含に限る。記号を除いた断片が、それを含む行と前後の空白を除いて等しいなら、それは
    // 記号の推測に重ねたインデントの推測である。行全体の段階が拒否する重ね方であり、` x` の中に `x` が含まれる
    // という包含は、まさにその推測として働いてしまう。
    const indented = [
      'diff --git a/z2.ts b/z2.ts',
      '--- a/z2.ts',
      '+++ b/z2.ts',
      '@@ -1,0 +1,1 @@',
      '+    const deep = compute();',
      '',
    ].join('\n');
    const r = resolveAnchor(
      lines(indented, 'z2.ts'),
      '+const deep = compute();',
    );
    expect(r.status).toBe('unmatched');
    // The refusal is right; the REASON must be too. The quote IS in the hunk
    // — refused by policy, not absent — and Step 7 keys its recovery to the
    // reason: the generic absence one would re-attribute the file when the
    // remedy is to quote the line verbatim, with its indentation.
    //
    // 日本語
    // 拒否は正しいが、その「理由」も正しくなければならない。引用はハンク内に「ある」（存在しないのではなく
    // 方針で拒否された）。Step 7 は理由に応じて回復するので、一般的な「存在しない」理由だとファイルの割り当て直しに
    // 向かうが、実際の対処はインデントを含めて行を逐語的に引用することである。
    expect(r.reason).toContain('indentation is normalised');
    expect(r.reason).toContain('verbatim');
    expect(r.reason).not.toContain('does not appear in any hunk');
  });

  it('refuses the marker retry when a policy-dropped equal line coexists with a containment line', () => {
    // The diff adds a line that EQUALS the marker-stripped fragment modulo
    // whitespace and an unrelated line that merely CONTAINS it. Before the
    // refusal, the retry dropped the equal line as a lineGuess and resolved
    // the fragment to the containment line at `matchCount: 1, ambiguous:
    // false` — a confidently posted misplacement where the old contract was a
    // loud unmatched. The equal-line reading stays alive, so refuse.
    //
    // 日本語
    // 差分には、記号を除いた断片と空白以外は「等しい」行と、それを「含む」だけの無関係な行の両方が追加されている。
    // この拒否を入れる前は、再試行が等しい行を行の推測として捨て、断片を含む方の行に
    // `matchCount: 1, ambiguous: false` で解決していた。以前の仕様なら目立つ unmatched だったものが、自信を持って
    // 誤った位置に投稿されていた。等しい行という読み方が生きている以上、拒否する。
    const stacked = [
      'diff --git a/x.ts b/x.ts',
      '--- a/x.ts',
      '+++ b/x.ts',
      '@@ -1,0 +1,2 @@',
      '+ const x = 1;',
      '+review const x = 1; here',
      '',
    ].join('\n');
    const hayX = lines(stacked, 'x.ts');
    const blind = resolveAnchor(hayX, '+const x = 1;');
    expect(blind.status).toBe('unmatched');
    expect(blind.reason).toContain('verbatim');
    // A claim on the equal line does not rescue the containment reading.
    // 等しい行を指す申告があっても、包含による読み方は救われない。
    const claimed = resolveAnchor(hayX, '+const x = 1;', 1);
    expect(claimed.status).toBe('unmatched');
    expect(claimed.reason).toContain('verbatim');
  });

  it('does not prescribe a longer stretch of a whole line the marker retry guessed at', () => {
    // `+return x;` for actual ` return x;` — the stacked marker+indentation
    // guess under 12 characters. The containment check used to report the
    // fragment as sitting inside a hunk line and prescribe a longer stretch,
    // but the whole line IS 10 characters: there is no longer stretch, and
    // quotes that DO place the line exist. The shape must refuse the same
    // way at every length.
    //
    // 日本語
    // 実際は ` return x;` の行に対する `+return x;` は、12 文字未満で記号とインデントの推測を重ねた形である。
    // 包含チェックは以前、断片がハンク行の内側にあると報告して「より長い範囲を引用せよ」と指示していたが、
    // 行全体が 10 文字しかないのでより長い範囲は存在せず、行を特定できる引用は別にある。
    // この形は長さに関係なく同じ方法で拒否しなければならない。
    const shortDiff = [
      'diff --git a/s.ts b/s.ts',
      '--- a/s.ts',
      '+++ b/s.ts',
      '@@ -1,0 +1,1 @@',
      '+ return x;',
      '',
    ].join('\n');
    const hayS = lines(shortDiff, 's.ts');
    const r = resolveAnchor(hayS, '+return x;');
    expect(r.status).toBe('unmatched');
    expect(r.reason).not.toContain('longer stretch');
    expect(r.reason).toContain('verbatim');

    // The quotes that DO place the line.
    // 行を正しく特定できる引用。
    expect(resolveAnchor(hayS, ' return x;')).toMatchObject({
      status: 'resolved',
      tier: 'exact-added',
    });
    expect(resolveAnchor(hayS, 'return x;')).toMatchObject({
      status: 'resolved',
      tier: 'loose-added',
    });
  });

  it('measures the substring floor on the collapsed needle, not its padding', () => {
    // The collapsed matching pass abstracts away the very whitespace the
    // floor counts: `a  b  c  d  e` is 13 characters as quoted, but its
    // collapsed core `a b c d e` is 9 — below the floor the plainly-quoted
    // core is refused for. The same core must not be noise or a posted
    // anchor depending only on its internal padding.
    //
    // 日本語
    // 空白をまとめて比べる段階は、下限が数える空白そのものを取り除く。`a  b  c  d  e` は引用のままなら 13 文字だが、
    // まとめた中身 `a b c d e` は 9 文字で、普通に引用すれば拒否される下限を下回る。同じ中身が、内部の空白の
    // 詰め方だけでノイズにも投稿アンカーにもなってはならない。
    const paddedDiff = [
      'diff --git a/p.md b/p.md',
      '--- a/p.md',
      '+++ b/p.md',
      '@@ -1,0 +1,1 @@',
      '+x a b c d e y',
      '',
    ].join('\n');
    const hayP = lines(paddedDiff, 'p.md');
    const padded = resolveAnchor(hayP, 'a  b  c  d  e');
    expect(padded.status).toBe('unmatched');
    expect(padded.reason).toContain('too short to place a line');
    expect(resolveAnchor(hayP, 'a b c d e').status).toBe('unmatched');
  });

  it('does not let an empty marker-stripped reading sit inside every line', () => {
    // A bare `+` is an added blank line quoted with its marker. The
    // marker-stripped reading reduces to the empty string, and
    // `''.includes('')` is true of every line — containment would claim
    // presence in this file and prescribe a longer stretch of a line the
    // snippet does not sit in. The honest absence reason — possibly the
    // wrong file — is the only productive recovery.
    //
    // 日本語
    // 単独の `+` は、記号付きで引用した追加の空行である。記号を除くと空文字列になり、`''.includes('')` はどの行でも
    // true なので、包含はこのファイルに存在すると主張し、スニペットが含まれていない行のより長い範囲を指示してしまう。
    // 正直な「存在しない」理由（ファイル違いの可能性）だけが、生産的な回復につながる。
    const r = resolveAnchor(hay(), '+');
    expect(r.status).toBe('unmatched');
    expect(r.reason).toContain('does not appear in any hunk');
  });
});

it('does not throw on a candidate set past the argument-spread limit', () => {
  // `Math.min(...cands.map(dist))` turns every candidate into a function
  // argument; a diff with enough repeated lines crosses the engine limit and
  // throws a RangeError that takes the whole batch down. 200 000 identical
  // added lines, one claim: a loop must survive it.
  //
  // 日本語
  // `Math.min(...cands.map(dist))` は候補をすべて関数の引数に展開する。同じ行が大量にある差分では
  // エンジンの引数数の上限を超え、RangeError を投げてバッチ全体を失敗させる。20 万行の同一追加行と
  // 1 つの申告で検証し、ループによる実装がこれに耐えることを確かめる。
  const N = 200_000;
  const body = Array.from({ length: N }, () => '+dup();').join('\n');
  const diff = [
    'diff --git a/big.ts b/big.ts',
    '--- a/big.ts',
    '+++ b/big.ts',
    `@@ -1,0 +1,${N} @@`,
    body,
    '',
  ].join('\n');
  const hay = lines(diff, 'big.ts');
  // A claim in the middle: many candidates are equidistant, so it resolves to
  // `unmatched` — but it must get there without a RangeError.
  // 申告を中央に置くと等距離の候補が多数あるので unmatched に解決されるが、RangeError なしでそこに至らなければならない。
  expect(() => resolveAnchor(hay, 'dup();', N / 2)).not.toThrow();
});

// 【補足】resolveAnchors: 複数の指摘をまとめて解決するバッチ版。ファイルごとに新側の行を集め、
// 差分にないファイルは unmatched にし、申告行（claimedLine）と計算した行（line）を別々に保持することを検証する。
describe('resolveAnchors (batch)', () => {
  it('resolves against the right file and reports one that is not in the diff', () => {
    const out = resolveAnchors(PAY_DIFF, [
      { id: 'a', path: 'src/pay.ts', anchor: '  charge(amt);', line: 99 },
      { id: 'b', path: 'src/ghost.ts', anchor: 'anything()' },
    ]);

    expect(out[0]).toMatchObject({
      id: 'a',
      status: 'resolved',
      line: 12,
      claimedLine: 99,
      drift: 87,
    });
    expect(out[1]).toMatchObject({ id: 'b', status: 'unmatched' });
    expect(out[1].reason).toContain('not in the diff');
  });

  it("keeps the agent's claim and the computed line as separate numbers", () => {
    // They are two different facts, and the correction is only visible while
    // both survive. An earlier draft spread them onto the same key and the
    // claim vanished.
    // これらは別々の事実で、両方が残っている間だけ補正が見える。以前の草稿は両者を同じキーに展開して申告が消えていた。
    const [r] = resolveAnchors(PAY_DIFF, [
      { id: 'a', path: 'src/pay.ts', anchor: '  charge(amt);', line: 3 },
    ]);
    expect(r.claimedLine).toBe(3);
    expect(r.line).toBe(12);
  });

  it('never resolves to a line outside a hunk — the 422 guarantee', () => {
    // GitHub rejects the entire review with a 422 if any comment's line falls
    // outside every hunk of its file. Every candidate line is collected from
    // inside a hunk, so this holds by construction; assert it anyway, because
    // it is the property the whole design is for.
    //
    // 日本語
    // どれかのコメントの行がそのファイルのすべてのハンクの外にあると、GitHub はレビュー全体を 422 で拒否する。
    // 候補行はすべてハンクの内側から集めるので構造上これは成り立つが、設計全体の目的となる性質なので、あえて検証する。
    const file = parseDiff(PAY_DIFF).files[0];
    const anchors = ['function pay(amt) {', '  if (amt < 0) return;', '}'];

    for (const anchor of anchors) {
      const r = resolveAnchor(lines(PAY_DIFF, 'src/pay.ts'), anchor);
      expect(r.status).toBe('resolved');
      const inSomeHunk = file.hunks.some(
        (h) => h.newCount > 0 && r.line! >= h.newStart && r.line! <= h.newEnd,
      );
      expect(inSomeHunk).toBe(true);
    }
  });
});

/**
 * Two hunks in one file (new-side [1-4] and [22-23]) plus a pure-deletion
 * file — the shapes the Aone anchor gate must tell apart: in-hunk anchors,
 * the gap between hunks, and a file whose every hunk occupies no new-side
 * line. The second header is byte-exact git output: after the +1 delta of
 * the first hunk, a count-0 insertion after old line 20 occupies new-side
 * lines 22-23 (`git diff -U0` probed in a scratch repo replicating these
 * shapes) — the fixture must teach the count-0 geometry git actually emits.
 *
 * 日本語
 * 1 ファイル内の 2 つのハンク（新側 [1-4] と [22-23]）と、削除だけのファイル。Aone のアンカー検証が
 * 区別しなければならない形（ハンク内のアンカー、ハンク間の隙間、全ハンクが新側の行を持たないファイル）を表す。
 * 2 つ目のヘッダーは git の出力とバイト単位で一致する。最初のハンクで +1 ずれた後、旧 20 行目の後ろへの
 * 行数 0 の挿入は新側 22〜23 行目を占める（同じ形を再現した作業用リポジトリで `git diff -U0` により確認）。
 * フィクスチャは git が実際に出力する行数 0 のハンクの位置関係を反映していなければならない。
 */
const MULTI_DIFF = [
  'diff --git a/multi.ts b/multi.ts',
  'index 1111111..2222222 100644',
  '--- a/multi.ts',
  '+++ b/multi.ts',
  '@@ -1,3 +1,4 @@',
  ' a',
  '+x',
  ' b',
  ' c',
  '@@ -20,0 +22,2 @@',
  '+y',
  '+z',
  'diff --git a/gone.ts b/gone.ts',
  'index 3333333..4444444 100644',
  '--- a/gone.ts',
  '+++ b/gone.ts',
  '@@ -3,2 +2,0 @@',
  '-p',
  '-q',
  '',
].join('\n');

// 【補足】validateNewSideAnchors: Aone（GitHub 以外のコードレビュー基盤）への書き込み経路で使う検証。
// Aone はハンク外の行でもエラーなく投稿してしまう（＝黙って誤った位置に付く）ため、投稿前にこのゲートで
// 「行が 1 つの新側ハンク内にあるか」「side が RIGHT か」「整数か」「範囲が逆転していないか」を判定する。
describe('validateNewSideAnchors — the Aone write-path gate', () => {
  it('accepts a line inside a new-side hunk', () => {
    const [v] = validateNewSideAnchors(PAY_DIFF, [
      { path: 'src/pay.ts', line: 11 },
    ]);
    expect(v).toEqual({ valid: true });
  });

  it.each([10, 12, 13])(
    'accepts context and end lines of the hunk (%i)',
    (line) => {
      const [v] = validateNewSideAnchors(PAY_DIFF, [
        { path: 'src/pay.ts', line },
      ]);
      expect(v.valid).toBe(true);
    },
  );

  it.each([9, 14, 9999])(
    'refuses a line outside every hunk (%i) — the silent-misanchor class',
    (line) => {
      // The platform posts these without error (probed on a scratch MR);
      // the gate is the only check that catches them.
      // プラットフォームはこれらをエラーなしで投稿してしまう（作業用 MR で確認済み）。このゲートが唯一の検出手段である。
      const [v] = validateNewSideAnchors(PAY_DIFF, [
        { path: 'src/pay.ts', line },
      ]);
      expect(v.valid).toBe(false);
      expect(v.reason).toContain('sits in no new-side hunk');
    },
  );

  it('refuses a file the diff does not touch', () => {
    const [v] = validateNewSideAnchors(PAY_DIFF, [
      { path: 'src/other.ts', line: 11 },
    ]);
    expect(v.valid).toBe(false);
    expect(v.reason).toContain('file is not in the diff');
  });

  // 【補足】side が RIGHT（新側）以外なら、大小文字の違いや末尾の空白があっても拒否する（旧側にはアンカーを付けられない）。
  it.each(['LEFT', 'left', 'RIGHT '])(
    'refuses a declared non-RIGHT side (%s) — the old side cannot be anchored',
    (side) => {
      const [v] = validateNewSideAnchors(PAY_DIFF, [
        { path: 'src/pay.ts', line: 11, side },
      ]);
      expect(v.valid).toBe(false);
      expect(v.reason).toContain('non-RIGHT side');
    },
  );

  it('refuses a non-RIGHT start_side too', () => {
    const [v] = validateNewSideAnchors(PAY_DIFF, [
      { path: 'src/pay.ts', line: 12, startLine: 11, startSide: 'LEFT' },
    ]);
    expect(v.valid).toBe(false);
    expect(v.reason).toContain('non-RIGHT side');
  });

  it('treats an absent or explicit RIGHT side as the default', () => {
    const verdicts = validateNewSideAnchors(PAY_DIFF, [
      { path: 'src/pay.ts', line: 11 },
      { path: 'src/pay.ts', line: 11, side: 'RIGHT' },
    ]);
    expect(verdicts.every((v) => v.valid)).toBe(true);
  });

  it('treats an explicit null side as ABSENT (defaults to RIGHT), not old-side', () => {
    // A JSON `null` side is the model's idiom for an absent optional
    // field — a documented recurring shape in this pipeline — not a
    // declaration. Reading it as "declared non-RIGHT" relocates a
    // perfectly anchorable in-hunk comment; it must default to RIGHT.
    //
    // 日本語
    // JSON の `null` の side は、モデルが省略可能なフィールドを空にするときの書き方（このパイプラインで繰り返し
    // 見られる既知の形）であり、宣言ではない。これを「RIGHT 以外を宣言した」と読むと、ハンク内に正しく付けられる
    // コメントを本文へ移してしまうので、既定の RIGHT として扱わなければならない。
    const verdicts = validateNewSideAnchors(PAY_DIFF, [
      { path: 'src/pay.ts', line: 11, side: null },
      { path: 'src/pay.ts', line: 12, startLine: 11, startSide: null },
    ]);
    expect(verdicts.every((v) => v.valid)).toBe(true);
  });

  it('accepts a multi-line range inside ONE hunk', () => {
    const [v] = validateNewSideAnchors(PAY_DIFF, [
      { path: 'src/pay.ts', line: 12, startLine: 11 },
    ]);
    expect(v.valid).toBe(true);
  });

  it('accepts an equal-boundary range — start_line === line is a shape GitHub itself produces', () => {
    // Guards the `>` in the reversed-range check: mutated to `>=`, a
    // shape-clean equal-boundary comment would be refused as ending
    // before it begins, demoting a Critical from an inline post to a
    // body relocation with no failing test to surface it.
    //
    // 日本語
    // 範囲の逆転チェックの `>` を守るテスト。`>=` に変異させると、形の正しい境界が等しいコメントが
    // 「始まる前に終わる」として拒否され、Critical がインライン投稿から本文への移動に格下げされても、
    // それを示す失敗するテストがなくなる。
    const [v] = validateNewSideAnchors(PAY_DIFF, [
      {
        path: 'src/pay.ts',
        line: 12,
        startLine: 12,
        side: 'RIGHT',
        startSide: 'RIGHT',
      },
    ]);
    expect(v).toEqual({ valid: true });
  });

  it('refuses a multi-line range that spills past the hunk', () => {
    const [v] = validateNewSideAnchors(PAY_DIFF, [
      { path: 'src/pay.ts', line: 15, startLine: 12 },
    ]);
    expect(v.valid).toBe(false);
    expect(v.reason).toContain('sits in no single new-side hunk');
  });

  it('accepts a line in either hunk, but no range ACROSS them', () => {
    const [inFirst, inSecond, across] = validateNewSideAnchors(MULTI_DIFF, [
      { path: 'multi.ts', line: 3 },
      { path: 'multi.ts', line: 22 },
      { path: 'multi.ts', line: 21, startLine: 3 },
    ]);
    expect(inFirst.valid).toBe(true);
    expect(inSecond.valid).toBe(true);
    expect(across.valid).toBe(false);
  });

  it('refuses every line of a pure-deletion file — it has no new side', () => {
    // The probe's P2b shape: a deleted line's OLD number still maps to
    // SOMETHING on the new side of the file, so only the hunk check can
    // tell them apart.
    //
    // 日本語
    // 調査での P2b の形。削除行の「旧」行番号も新側のどこかの行に対応してしまうので、両者を区別できるのはハンクの検査だけである。
    const [v] = validateNewSideAnchors(MULTI_DIFF, [
      { path: 'gone.ts', line: 3 },
    ]);
    expect(v.valid).toBe(false);
    expect(v.reason).toContain('sits in no new-side hunk');
  });

  it('refuses the clamped position INSIDE a pure-deletion hunk — the newCount guard', () => {
    // gone.ts's `@@ -3,2 +2,0 @@` parses to newStart=2, newCount=0,
    // newEnd=2 (clamped). Line 3 sits outside the clamped range with or
    // without the guard, so it cannot witness it; line 2 sits INSIDE
    // [newStart, newEnd] and is rejected ONLY by the `newCount > 0` guard.
    // Deleting that guard flips this to valid — an off-diff anchor passing.
    //
    // 日本語
    // gone.ts の `@@ -3,2 +2,0 @@` は newStart=2, newCount=0, newEnd=2（切り詰め後）と解析される。3 行目は
    // ガードの有無に関係なく切り詰めた範囲の外なので証拠にならない。2 行目は [newStart, newEnd] の「内側」にあり、
    // `newCount > 0` のガードだけが拒否する。このガードを消すとこれが valid になり、差分外のアンカーが通ってしまう。
    const [v] = validateNewSideAnchors(MULTI_DIFF, [
      { path: 'gone.ts', line: 2 },
    ]);
    expect(v.valid).toBe(false);
    expect(v.reason).toContain('sits in no new-side hunk');
  });

  it('refuses a non-integer line — a fraction is not a postable anchor', () => {
    // 11.5 sits inside the hunk's span, but it is not a whole line; the
    // platform would post it nowhere meaningful. The gate must reject the
    // input domain, not certify it against the hunk range.
    //
    // 日本語
    // 11.5 はハンクの範囲内にあるが整数の行ではなく、プラットフォームは意味のある場所に投稿できない。
    // ゲートはハンクの範囲と照合して認めるのではなく、入力の定義域そのものを拒否しなければならない。
    const [v] = validateNewSideAnchors(PAY_DIFF, [
      { path: 'src/pay.ts', line: 11.5 },
    ]);
    expect(v.valid).toBe(false);
    expect(v.reason).toContain('positive whole number');
  });

  it('refuses a non-integer startLine too', () => {
    const [v] = validateNewSideAnchors(PAY_DIFF, [
      { path: 'src/pay.ts', line: 12, startLine: 10.5 },
    ]);
    expect(v.valid).toBe(false);
    expect(v.reason).toContain('positive whole number');
  });

  it('refuses a reversed range even when both numbers sit in hunks', () => {
    // With hunks [1-4] and [21-22], {line:10, startLine:21} sets lo=21,
    // hi=10; lo > hi degenerates the containment test and line 10 — the
    // GAP between the hunks — would certify. The range ends before it
    // begins; reject the domain before the hunk scan.
    //
    // 日本語
    // ハンクが [1-4] と [21-22] のとき、{line:10, startLine:21} は lo=21, hi=10 となる。lo > hi では包含判定が
    // 退化し、ハンク間の「隙間」にある 10 行目が認められてしまう。範囲が始まる前に終わっているので、
    // ハンクの走査より前に定義域として拒否する。
    const [v] = validateNewSideAnchors(MULTI_DIFF, [
      { path: 'multi.ts', line: 10, startLine: 21 },
    ]);
    expect(v.valid).toBe(false);
    expect(v.reason).toContain('ends before it begins');
  });

  // 【補足】入力の順番どおりに 1 件ずつ判定結果（verdict）を返すことを検証する。
  it('validates a batch positionally, one verdict per check', () => {
    const verdicts = validateNewSideAnchors(PAY_DIFF, [
      { path: 'src/pay.ts', line: 11 },
      { path: 'src/pay.ts', line: 9999 },
      { path: 'nope.ts', line: 1 },
    ]);
    expect(verdicts).toHaveLength(3);
    expect(verdicts.map((v) => v.valid)).toEqual([true, false, false]);
  });
});
