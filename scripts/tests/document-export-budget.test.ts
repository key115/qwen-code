/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話記録のエクスポート文書をブラウザで開いて検査する重いゲートテスト
// integration-tests/chat-transcript-document.test.ts が使う「処理時間の上限（予算 budget）」を守るためのテスト。
// 1. documentExportBudgetMs()（integration-tests/document-export-budget.js）が、実行環境に応じて
//    60 秒 / 180 秒の上限を返すことを検証する。
// 2. ゲート本体のソースコードを文字列として読み、予算の配線・アサーション・計測区間がそのまま残っているかを
//    正規表現の「ピン（pin）」で検査する。ゲート本体は PR の CI では一部のレーンでしか動かないため、
//    誰かが「不安定だから」と予算チェックを外す（revert する）と気付けない。それを毎 PR で走る
//    test:scripts で安価に検出する「仕掛け線（tripwire）」である。
// 3. コメントアウトでピンをすり抜けられないよう、TypeScript コンパイラ API でコメント部分を空白に置き換えてから照合する。

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  createSourceFile,
  getLeadingCommentRanges,
  getTrailingCommentRanges,
  type Node,
  ScriptTarget,
} from 'typescript';
import { describe, expect, it } from 'vitest';
import { documentExportBudgetMs } from '../../integration-tests/document-export-budget.js';

// The browser gate that consumes these budgets runs on both runner classes:
// ci.yml's PR-gated web_shell_e2e_smoke shard 1 selects the shared self-hosted
// ARM64 pool or ubuntu-latest, and e2e.yml's nightly leg runs on ubuntu-latest.
// Only the self-hosted pool measured the overruns, so the tier decision is
// pinned here, where test:scripts collects it on every PR.
//
// 日本語
// これらの予算を使うブラウザゲートは、両方の種類のランナーで動く: ci.yml の PR ゲート
// web_shell_e2e_smoke のシャード 1 は共有セルフホスト ARM64 プールか ubuntu-latest を選び、
// e2e.yml の夜間実行は ubuntu-latest で動く。予算超過が計測されたのはセルフホストプールだけなので、
// どちらの段階（tier）の予算にするかの判断を、毎 PR で test:scripts が拾うここに固定する。
// 【補足】import.meta.dirname は Node 20.11+ で使える、ESM で __dirname に相当する値。
const repoRoot = resolve(import.meta.dirname, '../..');
const gateSource = readFileSync(
  join(repoRoot, 'integration-tests/chat-transcript-document.test.ts'),
  'utf8',
);
const integrationConfigSource = readFileSync(
  join(repoRoot, 'integration-tests/vitest.config.ts'),
  'utf8',
);

// Blank comments using the parser's own trivia ranges so a commented-out
// copy of a pinned line cannot satisfy the pin. A raw createScanner walk is
// not safe here: it does not rescan the `}` of a `${...}` substitution as a
// template token (the parser calls reScanTemplateToken), so on the gate's
// interpolated RENDERER_URL / RENDERER_CSS_URL templates it desyncs and
// blanks none of the comments after them. A /\*[\s\S]*?\*\// regex is not
// safe either: the gate's page.route('**/*') glob contains "/*", which a
// blanket regex reads as a comment opener, blanking the rest of the file and
// swallowing the real assertion. Newlines survive so line anchors keep their
// line structure.
//
// 日本語
// パーサー自身のトリビア（trivia: 空白やコメントなど構文に属さない部分）の範囲を使ってコメントを空白化する。
// これにより、ピン留めした行をコメントアウトしたコピーがピンを満たしてしまうことを防ぐ。
// 生の createScanner による走査はここでは安全ではない: `${...}` 置換の `}` をテンプレートのトークンとして
// 再スキャンしない（パーサーは reScanTemplateToken を呼ぶ）ため、ゲートの補間付きテンプレート
// RENDERER_URL / RENDERER_CSS_URL のところで同期がずれ、それ以降のコメントを 1 つも空白化しない。
// /\*[\s\S]*?\*\// のような正規表現も安全ではない: ゲートの page.route('**/*') のグロブには "/*" が含まれ、
// 大雑把な正規表現はそれをコメント開始と読んで、ファイルの残り全部を空白化し本物のアサーションまで飲み込む。
// 改行は残すので、行頭アンカー（^）は元の行構造を保ったまま使える。
// 【補足】手順: (1) TypeScript で構文木を作る (2) 全ノード（句読点トークン含む）の前後のコメント範囲を集める
// (3) 位置順に並べ、各範囲内の改行以外の文字を空白に置き換える。文字数も変わらない。
function blankComments(source: string): string {
  const sourceFile = createSourceFile(
    'pinned-source.ts',
    source,
    ScriptTarget.Latest,
    true,
  );
  const ranges: { pos: number; end: number }[] = [];
  const collect = (node: Node) => {
    ranges.push(...(getLeadingCommentRanges(source, node.pos) ?? []));
    ranges.push(...(getTrailingCommentRanges(source, node.end) ?? []));
    // getChildren, not forEachChild: punctuation tokens own trivia too (a
    // block comment before a call's closing paren is leading trivia of the
    // CloseParenToken), and forEachChild never visits them.
    // forEachChild ではなく getChildren を使う: 句読点トークンもトリビアを持つ（呼び出しの閉じ括弧の前の
    // ブロックコメントは CloseParenToken の先行トリビア）が、forEachChild はそれらを訪問しない。
    for (const child of node.getChildren()) collect(child);
  };
  collect(sourceFile);
  // Comments after the last statement are leading trivia of the EOF token;
  // collect it explicitly in case the child walk ever skips it.
  // 最後の文より後のコメントは EOF トークンの先行トリビアになる。子の走査が万一それを飛ばしても大丈夫なよう、明示的に集める。
  const eof = sourceFile.getChildAt(sourceFile.getChildCount() - 1);
  ranges.push(...(getLeadingCommentRanges(source, eof.pos) ?? []));
  ranges.sort((a, b) => a.pos - b.pos);
  let out = '';
  let last = 0;
  for (const { pos, end } of ranges) {
    // 【補足】同じコメントが先行・後続トリビアの両方で重複して集まることがあるため、処理済み範囲は飛ばす。
    if (pos < last) continue;
    out +=
      source.slice(last, pos) + source.slice(pos, end).replace(/[^\n]/g, ' ');
    last = end;
  }
  return out + source.slice(last);
}

const gateCode = blankComments(gateSource);
const integrationConfigCode = blankComments(integrationConfigSource);

// Source-shape tripwires for the obvious reverts, not proof that the gate
// executes the budget: a sufficiently creative rewrite can still slip past,
// and the browser gate itself remains the end-to-end check. Line-start
// anchored on comment-blanked source so a commented-out copy cannot satisfy
// a pin; the \s* / ,? tolerance still absorbs the reflow and trailing comma
// Prettier emits for a long call or argument. Shared with the acceptance
// fixtures below so those cases witness these exact patterns.
//
// 日本語
// 明らかな revert を検知するためのソース形状の仕掛け線であり、ゲートが予算を実際に実行することの証明ではない:
// 十分に工夫された書き換えならすり抜けられるし、エンドツーエンドの確認はあくまでブラウザゲート自身である。
// コメントを空白化したソースに対して行頭アンカーで照合するので、コメントアウトしたコピーではピンを満たせない。
// \s* と ,? の許容は、長い呼び出しや引数に対して Prettier が行う折り返しと末尾カンマを吸収する。
// 下の受け入れ用フィクスチャでも同じパターンを共有し、まさにこのパターンを検証させている。
// 【補足】以下の各 *_PIN はゲートのソースに「必ず存在すべき形」（FOCUS_PIN と CASE_OPTIONS_PIN は「存在してはならない形」）。
const WIRING_PIN =
  /^const MAX_DOCUMENT_DURATION_MS = documentExportBudgetMs\(\s*process\.env,?\s*\);/m;
const CASE_CEILING_PIN = /^\s*MAX_DOCUMENT_DURATION_MS \+ 30_000,?\s*\);/m;
// it.skip( / describe.skip( is the cheapest deflake rollback and leaves every
// other line verbatim; pin the enabled opening through the callback and the
// first body statement, with the case title quoted verbatim from the gate, so
// an options-object skip, a curried it.skipIf(cond)(, or an early-return first
// statement all break the pin.
// it.skip( / describe.skip( は最も手軽な「不安定対策の巻き戻し」で、他の行は一字一句そのまま残る。
// そこで、有効な状態の開始部分をコールバックと本体の最初の文まで、ケースのタイトルをゲートから一字一句
// 引用して固定する。これにより、オプションオブジェクトによる skip、カリー化された it.skipIf(cond)(、
// 先頭での早期 return のいずれもピンを壊す。
const CASE_OPENING_PIN =
  /^\s*it\(\s*'opens, searches, copies, and prints the maximum document with its pinned npm runtime',?\n\s*async \(\) => \{\n {6}const exportDocument = createMaximumDocument\(\);/m;
const DESCRIBE_OPENING_PIN =
  /^\s*describe\('ExportTranscriptDocument browser gate',/m;
// vitest honours a { skip } options object as the second argument and silently
// drops the trailing timeout, so the ceiling pin would keep matching a dead
// literal; no case in the gate may carry such an options key.
// vitest は第 2 引数の { skip } オプションオブジェクトを尊重し、末尾のタイムアウトを黙って捨てる。
// そのため上限のピンは死んだリテラルに一致し続けてしまう。ゲートのどのケースもそうしたオプションキーを持ってはならない。
const CASE_OPTIONS_PIN = /\{\s*(?:skip|only|todo|skipIf|runIf)\s*:/;
// The budget assertion is anchored to its immediate neighbours at the case
// body's exact indentation, so relocating it, wrapping it in a block, or
// re-indenting the whole block under a dead condition all break the pin.
// 予算のアサーションは、ケース本体のちょうどのインデントで直前・直後の行に固定される。そのため、
// 移動させる、ブロックで包む、実行されない条件の下にブロックごと字下げし直す、のいずれもピンを壊す。
const BUDGET_ASSERTION_PIN =
  /^ {6}await expectConnectSrcCspEnforced\(page\);\n {6}expect\(durationMs\)\.toBeLessThan\(MAX_DOCUMENT_DURATION_MS\);\n {6}const heapDeltaBytes = Math\.max\(0, heapAfter - heapBefore\);/m;
// The measured window the assertion reads: both ends are anchored to their
// immediate neighbours at the case body's exact indentation, so zeroing the
// measurement, moving either end, or commenting them out all break the pins.
// アサーションが読む計測区間: 両端ともケース本体のちょうどのインデントで隣接行に固定されるので、
// 計測値をゼロにする、どちらかの端を動かす、コメントアウトする、のいずれもピンを壊す。
const WINDOW_START_PIN =
  /^ {6}const probe = await installNetworkAndCspProbe\(page\);\n {6}const startedAt = nodePerformance\.now\(\);\n {6}const heapBefore = await page\.evaluate\(/m;
const WINDOW_END_PIN =
  /^ {6}\);\n {6}const durationMs = nodePerformance\.now\(\) - startedAt;$/m;
// No focus/skip/todo modifier anywhere in the gate: it.only( on a sibling
// case silently drops the maximum-document case on local runs (CI unset),
// and the opening pins only see the case's own opening.
// ゲートのどこにも focus/skip/todo 修飾子があってはならない: 兄弟ケースに it.only( があると、
// ローカル実行（CI 未設定）で最大文書のケースが黙って外れる。開始部分のピンはそのケース自身の開始しか見ない。
const FOCUS_PIN = /^\s*(?:it|describe|test)\s*\.\s*(?:only|skip|todo)\s*\(/m;

describe('document export budgets', () => {
  // 【補足】セルフホスト以外（ローカル・GitHub ホスト）では厳しい 60 秒の上限のままであることを確認する。
  it('keeps the tight 60s ceiling off the shared self-hosted pool', () => {
    expect(documentExportBudgetMs({})).toBe(60_000);
    expect(documentExportBudgetMs({ CI: 'true' })).toBe(60_000);
    expect(
      documentExportBudgetMs({
        CI: 'true',
        RUNNER_ENVIRONMENT: 'github-hosted',
      }),
    ).toBe(60_000);
  });

  it('widens the ceiling on the self-hosted pool that measured the overruns', () => {
    const budget = documentExportBudgetMs({
      RUNNER_ENVIRONMENT: 'self-hosted',
    });
    expect(budget).toBe(180_000);
    // The pool's real CI environment carries both markers.
    // プールの実際の CI 環境では両方の目印（CI と RUNNER_ENVIRONMENT）が付いている。
    expect(
      documentExportBudgetMs({ CI: 'true', RUNNER_ENVIRONMENT: 'self-hosted' }),
    ).toBe(180_000);
    // The per-case timeout (budget + 30s slack) outranks the suite default,
    // so the budget assertion is the one that reports a wedged run. The
    // literal comparison documents that the widened budget still fits under
    // the suite's five-minute default. Literal, not the imported config: the
    // config derives testTimeout from the ambient TB_TIMEOUT_MINUTES, which
    // would make this config-free lane depend on the caller's shell (same
    // shape as ready-prompt-budget.test.ts).
    // ケースごとのタイムアウト（予算 + 30 秒の余裕）はスイートの既定値より優先されるため、固まった実行を
    // 報告するのは予算のアサーションの方になる。リテラルとの比較は、広げた予算がスイートの既定の 5 分に
    // まだ収まることを記録している。インポートした設定ではなくリテラルにする理由: 設定は testTimeout を
    // 環境の TB_TIMEOUT_MINUTES から導出するため、この設定非依存のレーンが呼び出し側のシェルに依存してしまう
    // （ready-prompt-budget.test.ts と同じ形）。
    expect(budget).toBeLessThan(300_000);
    // The literal is only correct while the integration default stays five
    // minutes; pin both halves of the derivation so lowering the '5'
    // fallback or changing the arithmetic reddens here and both ceilings
    // move together.
    // このリテラルが正しいのは、結合テストの既定値が 5 分のままである間だけである。導出の両側を固定し、
    // フォールバックの '5' を下げたり計算式を変えたりしたらここが赤になり、両方の上限が一緒に動くようにする。
    expect(integrationConfigCode).toMatch(
      /Number\(process\.env\['TB_TIMEOUT_MINUTES'\] \|\| '5'\)/,
    );
    expect(integrationConfigCode).toMatch(
      /const testTimeoutMs = timeoutMinutes \* 60 \* 1000;/,
    );
  });

  it('wires the resolved budget into the browser gate and its case ceiling', () => {
    // These lines are invisible to every PR-gated lane when reverted: the
    // gate itself only runs in web_shell_e2e_smoke shard 1 and the
    // schedule-only nightly leg, where a healthy render sits well under either
    // ceiling. These tripwires give the obvious reverts a ~0ms witness through
    // test:scripts, which runs on every PR.
    // これらの行は revert されても、PR ゲートのどのレーンからも見えない: ゲート自体は web_shell_e2e_smoke の
    // シャード 1 と、スケジュール実行のみの夜間レーンでしか動かず、そこでは健全な描画はどちらの上限にも
    // 十分収まる。これらの仕掛け線は、毎 PR で走る test:scripts を通じて、明らかな revert に約 0ms の検証を与える。
    expect(gateCode).toMatch(WIRING_PIN);
    expect(gateCode).toMatch(CASE_CEILING_PIN);
    // The case and its describe must stay enabled: skipping them leaves every
    // other pin matching while the gate stops running at all.
    // ケースとその describe は有効なままでなければならない: スキップすると、他のピンは全部一致したまま
    // ゲートがまったく動かなくなる。
    expect(gateCode).toMatch(CASE_OPENING_PIN);
    expect(gateCode).toMatch(DESCRIBE_OPENING_PIN);
    // The assertion that consumes the budget: a deflake round that deletes it
    // (with the now-unused startedAt/durationMs/nodePerformance locals) would
    // leave the gate enforcing only the case timeout, reporting a bare
    // "Test timed out" instead of the budget.
    // 予算を消費するアサーション: 不安定対策の一環でこれを（使われなくなった startedAt/durationMs/
    // nodePerformance のローカル変数ごと）削除すると、ゲートはケースのタイムアウトしか強制しなくなり、
    // 予算超過ではなく素っ気ない "Test timed out" を報告するようになる。
    expect(gateCode).toMatch(BUDGET_ASSERTION_PIN);
    // The measured window must stay intact: zeroing durationMs or moving
    // startedAt turns the budget assertion into a tautology without touching
    // any line above.
    // 計測区間は無傷でなければならない: durationMs をゼロにしたり startedAt を動かしたりすると、
    // 上のどの行にも触れずに予算のアサーションが常に真（トートロジー）になってしまう。
    expect(gateCode).toMatch(WINDOW_START_PIN);
    expect(gateCode).toMatch(WINDOW_END_PIN);
    // No focus/skip/todo modifier anywhere in the gate, and no options-object
    // skip/only/todo key on any case.
    // ゲートのどこにも focus/skip/todo 修飾子がなく、どのケースにもオプションオブジェクトの skip/only/todo キーがないこと。
    expect(gateCode).not.toMatch(FOCUS_PIN);
    expect(gateCode).not.toMatch(CASE_OPTIONS_PIN);
  });

  it('does not witness a commented-out revert of the wiring', () => {
    // Acceptance fixtures for the pin mechanism: each revert shape below must
    // match no pin on comment-blanked source. Removing an anchor, the comment
    // blanking, or a neighbouring line turns the matching assertion red.
    // ピンの仕組み自体の受け入れ用フィクスチャ: 以下の各 revert の形は、コメント空白化後のソースで
    // どのピンにも一致してはならない。アンカー・コメント空白化・隣接行のどれかを取り除くと、対応するアサーションが赤になる。
    const commentedOut = [
      '// const MAX_DOCUMENT_DURATION_MS = documentExportBudgetMs(process.env);',
      'const MAX_DOCUMENT_DURATION_MS = 60_000;',
      '    // MAX_DOCUMENT_DURATION_MS + 30_000,',
      '  );',
      '      // expect(durationMs).toBeLessThan(MAX_DOCUMENT_DURATION_MS);',
    ].join('\n');
    expect(blankComments(commentedOut)).not.toMatch(WIRING_PIN);
    expect(blankComments(commentedOut)).not.toMatch(CASE_CEILING_PIN);
    expect(blankComments(commentedOut)).not.toMatch(BUDGET_ASSERTION_PIN);

    // /* */ shape: the pinned lines travel inside a block comment. The raw
    // text still satisfies the line anchors (the hole the blanking closes);
    // the blanked copy must not.
    // /* */ の形: ピン留めした行がブロックコメントの中に入っている。生のテキストは依然として行頭アンカーを
    // 満たす（これが空白化で塞ぐ穴）が、空白化したコピーは満たしてはならない。
    const blockCommented = [
      '/*',
      'const MAX_DOCUMENT_DURATION_MS = documentExportBudgetMs(process.env);',
      '*/',
      'const MAX_DOCUMENT_DURATION_MS = 60_000;',
      '/*',
      '    MAX_DOCUMENT_DURATION_MS + 30_000,',
      '  );',
      '*/',
    ].join('\n');
    expect(blockCommented).toMatch(WIRING_PIN);
    expect(blockCommented).toMatch(CASE_CEILING_PIN);
    expect(blankComments(blockCommented)).not.toMatch(WIRING_PIN);
    expect(blankComments(blockCommented)).not.toMatch(CASE_CEILING_PIN);

    // Interpolated-template shape: a blanking mechanism that desyncs on the
    // `}` of a `${...}` substitution (as a raw scanner walk does) passes the
    // fixtures above but fails here. The gate's RENDERER_URL templates are
    // the real-world instance of this shape.
    // 補間付きテンプレートの形: `${...}` 置換の `}` で同期がずれる空白化の仕組み（生のスキャナー走査がそう）は、
    // 上のフィクスチャは通るがここで失敗する。ゲートの RENDERER_URL テンプレートが、この形の実例である。
    const templateThenComment = [
      'const t = `x${y}z`;',
      '/*',
      'const MAX_DOCUMENT_DURATION_MS = documentExportBudgetMs(process.env);',
      '*/',
      'const MAX_DOCUMENT_DURATION_MS = 60_000;',
    ].join('\n');
    expect(templateThenComment).toMatch(WIRING_PIN);
    expect(blankComments(templateThenComment)).not.toMatch(WIRING_PIN);

    // it.skip( / describe.skip( shape: only the opening pins can see it.
    // it.skip( / describe.skip( の形: これを検知できるのは開始部分のピンだけ。
    const skippedCase = [
      '  it.skip(',
      "    'opens, searches, copies, and prints the maximum document with its pinned npm runtime',",
      '    async () => {',
      '      const exportDocument = createMaximumDocument();',
      '    },',
      '    MAX_DOCUMENT_DURATION_MS + 30_000,',
      '  );',
    ].join('\n');
    expect(skippedCase).not.toMatch(CASE_OPENING_PIN);
    expect(skippedCase.replace('it.skip(', 'it(')).toMatch(CASE_OPENING_PIN);
    const skippedDescribe =
      "describe.skip('ExportTranscriptDocument browser gate', () => {});";
    expect(skippedDescribe).not.toMatch(DESCRIBE_OPENING_PIN);

    // Options-object skip: vitest honours { skip } as the second argument and
    // silently drops the trailing timeout; the negative options pin must see
    // it, and the curried / early-return shapes must break the opening pin.
    // オプションオブジェクトによる skip: vitest は第 2 引数の { skip } を尊重し、末尾のタイムアウトを黙って捨てる。
    // 否定側のオプションピンはこれを検知しなければならず、カリー化や早期 return の形は開始部分のピンを壊さなければならない。
    const optionsSkip = [
      '  it(',
      "    'opens, searches, copies, and prints the maximum document with its pinned npm runtime',",
      "    { skip: process.env.RUNNER_ENVIRONMENT === 'self-hosted' },",
      '    async () => {',
      '      const exportDocument = createMaximumDocument();',
      '    },',
      '    MAX_DOCUMENT_DURATION_MS + 30_000,',
      '  );',
    ].join('\n');
    expect(optionsSkip).toMatch(CASE_OPTIONS_PIN);
    const curriedSkipIf = skippedCase.replace('it.skip(', 'it.skipIf(false)(');
    expect(curriedSkipIf).not.toMatch(CASE_OPENING_PIN);
    const earlyReturn = skippedCase
      .replace('it.skip(', 'it(')
      .replace(
        '      const exportDocument = createMaximumDocument();',
        '      if (!process.env.CI) return;\n      const exportDocument = createMaximumDocument();',
      );
    expect(earlyReturn).not.toMatch(CASE_OPENING_PIN);

    // Focus-marker shape: the negative gate assertion must see it.only( /
    // it.todo( on any case, not just the maximum-document case's opening.
    // フォーカス修飾子の形: 否定側のゲートアサーションは、最大文書ケースの開始部分だけでなく、
    // どのケースの it.only( / it.todo( も検知しなければならない。
    const focusedCase = "  it.only('a sibling case', async () => {});";
    expect(focusedCase).toMatch(FOCUS_PIN);
    const todoCase = "  it.todo('a sibling case');";
    expect(todoCase).toMatch(FOCUS_PIN);

    // Commented-out measured window, trailing-opener shape: the block comment
    // opens at the END of the preceding code line, so it is trailing trivia
    // of that statement — the leading scan alone does not collect it. The raw
    // fixture still matches each pin (the pinned lines stay consecutive);
    // only blanking kills the match, so these fixtures witness the trailing
    // half of blankComments, not just adjacency.
    // 計測区間のコメントアウト（末尾で開く形）: ブロックコメントが直前のコード行の「末尾」で開くので、
    // それはその文の後続トリビアになり、先行トリビアの走査だけでは集められない。生のフィクスチャは依然として
    // 各ピンに一致する（ピン留めした行は連続したまま）。一致を消せるのは空白化だけなので、これらのフィクスチャは
    // 単なる隣接性ではなく、blankComments の後続トリビア側の処理を検証している。
    const windowStartTrailing = [
      '      const html = renderExportTranscriptDocumentToHtml(exportDocument); /*',
      '      const probe = await installNetworkAndCspProbe(page);',
      '      const startedAt = nodePerformance.now();',
      '      const heapBefore = await page.evaluate(',
      '*/',
    ].join('\n');
    expect(windowStartTrailing).toMatch(WINDOW_START_PIN);
    expect(blankComments(windowStartTrailing)).not.toMatch(WINDOW_START_PIN);
    const windowEndTrailing = [
      '      const heapAfter = await readHeap(); /*',
      '      );',
      '      const durationMs = nodePerformance.now() - startedAt;',
      '*/',
    ].join('\n');
    expect(windowEndTrailing).toMatch(WINDOW_END_PIN);
    expect(blankComments(windowEndTrailing)).not.toMatch(WINDOW_END_PIN);

    // Brace-wrapped / relocated assertion shapes: the neighbourhood anchor
    // must see the assertion only between its two neighbours at the case
    // body's indentation.
    // ブレースで包む / 移動させる形: 近傍アンカーは、ケース本体のインデントで 2 つの隣接行の間にあるときだけ
    // アサーションを認めなければならない。
    const neighbours = [
      '      await expectConnectSrcCspEnforced(page);',
      '      expect(durationMs).toBeLessThan(MAX_DOCUMENT_DURATION_MS);',
      '      const heapDeltaBytes = Math.max(0, heapAfter - heapBefore);',
    ].join('\n');
    expect(neighbours).toMatch(BUDGET_ASSERTION_PIN);
    const braceWrapped = [
      '      await expectConnectSrcCspEnforced(page);',
      '      {',
      '        expect(durationMs).toBeLessThan(MAX_DOCUMENT_DURATION_MS);',
      '      }',
      '      const heapDeltaBytes = Math.max(0, heapAfter - heapBefore);',
    ].join('\n');
    expect(braceWrapped).not.toMatch(BUDGET_ASSERTION_PIN);
    const blockWrapped = [
      '      if (false) {',
      '        await expectConnectSrcCspEnforced(page);',
      '        expect(durationMs).toBeLessThan(MAX_DOCUMENT_DURATION_MS);',
      '        const heapDeltaBytes = Math.max(0, heapAfter - heapBefore);',
      '      }',
    ].join('\n');
    expect(blockWrapped).not.toMatch(BUDGET_ASSERTION_PIN);
    const relocated =
      'expect(durationMs).toBeLessThan(MAX_DOCUMENT_DURATION_MS);';
    expect(relocated).not.toMatch(BUDGET_ASSERTION_PIN);

    // The line-start anchor still matters after blanking: a copy inside a
    // string literal is not a comment, and only the anchor rejects it.
    // 空白化の後でも行頭アンカーは重要である: 文字列リテラル内のコピーはコメントではないので、それを弾けるのはアンカーだけ。
    const stringCopy =
      'const note = "const MAX_DOCUMENT_DURATION_MS = documentExportBudgetMs(process.env);";';
    expect(stringCopy).not.toMatch(WIRING_PIN);
    const ceilingStringCopy =
      'const note = "MAX_DOCUMENT_DURATION_MS + 30_000, );";';
    expect(ceilingStringCopy).not.toMatch(CASE_CEILING_PIN);

    // Newline preservation is load-bearing: the line anchors correspond to
    // the real file's line structure, so blanking must keep every newline
    // (and the length). A multi-line comment is the shape that distinguishes
    // preserving newlines from collapsing them; the gate's own comments are
    // all single-line, so this fixture must be synthetic.
    // 改行の保持は重要な役割を担う: 行頭アンカーは実ファイルの行構造に対応しているので、空白化は
    // すべての改行（と長さ）を保たなければならない。改行を保つか潰すかを区別できるのは複数行コメントの形だが、
    // ゲート自身のコメントはすべて 1 行なので、このフィクスチャは人工的に作る必要がある。
    const multiLineComment = [
      'const a = 1;',
      '/*',
      ' * comment',
      ' */',
      'const b = 2;',
    ].join('\n');
    const blankedMulti = blankComments(multiLineComment);
    expect(blankedMulti).toHaveLength(multiLineComment.length);
    expect(blankedMulti.split('\n')).toHaveLength(
      multiLineComment.split('\n').length,
    );

    // The \s* / ,? tolerance must keep absorbing Prettier reflow.
    // \s* / ,? の許容は、Prettier の折り返しを吸収し続けなければならない。
    const reflowedWiring =
      'const MAX_DOCUMENT_DURATION_MS = documentExportBudgetMs(\n  process.env,\n);';
    expect(reflowedWiring).toMatch(WIRING_PIN);
  });

  it('does not witness comment-shaped reverts of the real gate source', () => {
    // Synthetic fixtures cannot see a blanking mechanism that desyncs on the
    // gate's interpolated template literals: drive the real source through
    // each comment-shaped rollback instead. For the single-line pins the raw
    // mutant must still match — the blanked copy is what the pin sees, so
    // blanking is the only defense.
    // 人工のフィクスチャでは、ゲートの補間付きテンプレートリテラルで同期がずれる空白化の仕組みを検知できない。
    // そこで実際のソースに対して、コメントによる各種の巻き戻しを適用して検証する。1 行のピンについては、
    // 生の変異体（mutant）は依然として一致しなければならない —— ピンが見るのは空白化したコピーなので、
    // 守りは空白化だけ、ということを示すためである。
    // 【補足】replaceOnce は、置換元の文字列がソース中にちょうど 1 回だけ存在することを確かめてから置き換える。
    // ゲート側のコードが変わってアンカーが見つからなくなったら、ここで分かりやすく失敗する。
    const replaceOnce = (src: string, from: string, to: string): string => {
      const i = src.indexOf(from);
      expect(i, `anchor present: ${from.slice(0, 40)}`).toBeGreaterThanOrEqual(
        0,
      );
      expect(src.indexOf(from, i + 1), 'anchor unique').toBe(-1);
      return src.slice(0, i) + to + src.slice(i + from.length);
    };
    const blockComment = (s: string) => '/*\n' + s + '\n*/';

    const wiring =
      'const MAX_DOCUMENT_DURATION_MS = documentExportBudgetMs(process.env);';
    const ceiling = '    MAX_DOCUMENT_DURATION_MS + 30_000,\n  );';
    const assertion =
      '      expect(durationMs).toBeLessThan(MAX_DOCUMENT_DURATION_MS);';
    const title =
      "    'opens, searches, copies, and prints the maximum document with its pinned npm runtime',";
    const caseOpening =
      '  it(\n' +
      title +
      '\n    async () => {\n      const exportDocument = createMaximumDocument();';
    const describeOpening =
      "describe('ExportTranscriptDocument browser gate', () => {";

    // Wiring commented out, literal restored.
    // 配線をコメントアウトし、固定リテラルに戻した形。
    const wiringRevert = replaceOnce(
      gateSource,
      wiring,
      blockComment(wiring) + '\nconst MAX_DOCUMENT_DURATION_MS = 60_000;',
    );
    expect(wiringRevert).toMatch(WIRING_PIN);
    expect(blankComments(wiringRevert)).not.toMatch(WIRING_PIN);

    // Derived ceiling commented out.
    // 予算から導出した上限をコメントアウトした形。
    const ceilingRevert = replaceOnce(
      gateSource,
      ceiling,
      blockComment(ceiling),
    );
    expect(ceilingRevert).toMatch(CASE_CEILING_PIN);
    expect(blankComments(ceilingRevert)).not.toMatch(CASE_CEILING_PIN);

    // Parseable ceiling revert: the argument and the original closer are
    // commented out in place and a fresh closer keeps the call valid, so the
    // block comment is leading trivia of the closing paren token — which a
    // forEachChild walk never visits.
    // 構文として有効なままの上限 revert: 引数と元の閉じ括弧をその場でコメントアウトし、新しい閉じ括弧で
    // 呼び出しを有効に保つ。するとブロックコメントは閉じ括弧トークンの先行トリビアになり、
    // forEachChild による走査ではそこに到達しない。
    const ceilingRevertWithCloser = replaceOnce(
      gateSource,
      ceiling,
      blockComment(ceiling) + '\n  );',
    );
    expect(ceilingRevertWithCloser).toMatch(CASE_CEILING_PIN);
    expect(blankComments(ceilingRevertWithCloser)).not.toMatch(
      CASE_CEILING_PIN,
    );

    // Budget assertion commented out.
    // 予算のアサーションをコメントアウトした形。
    const assertionRevert = replaceOnce(
      gateSource,
      assertion,
      blockComment(assertion),
    );
    expect(blankComments(assertionRevert)).not.toMatch(BUDGET_ASSERTION_PIN);

    // Partial rollback: assertion and ceiling commented out, wiring intact.
    // 部分的な巻き戻し: アサーションと上限をコメントアウトし、配線はそのまま。
    const partialRevert = replaceOnce(
      assertionRevert,
      ceiling,
      blockComment(ceiling),
    );
    expect(blankComments(partialRevert)).not.toMatch(BUDGET_ASSERTION_PIN);
    expect(blankComments(partialRevert)).not.toMatch(CASE_CEILING_PIN);

    // Case really skipped, with a commented-out copy of the enabled opening
    // left behind to tempt the opening pin.
    // ケースを本当にスキップし、開始部分のピンを惑わせるために有効な開始部分のコメントアウトしたコピーを残した形。
    const skippedCaseRevert = replaceOnce(
      gateSource,
      caseOpening,
      blockComment(caseOpening) + '\n  it.skip(\n' + title,
    );
    expect(skippedCaseRevert).toMatch(CASE_OPENING_PIN);
    expect(blankComments(skippedCaseRevert)).not.toMatch(CASE_OPENING_PIN);

    // Same shape for the describe opening.
    // describe の開始部分についても同じ形。
    const skippedDescribeRevert = replaceOnce(
      gateSource,
      describeOpening,
      blockComment(describeOpening) +
        "\ndescribe.skip('ExportTranscriptDocument browser gate', () => {",
    );
    expect(skippedDescribeRevert).toMatch(DESCRIBE_OPENING_PIN);
    expect(blankComments(skippedDescribeRevert)).not.toMatch(
      DESCRIBE_OPENING_PIN,
    );

    // Measured window commented out via trailing openers: each block comment
    // opens at the end of the preceding code line, so the pinned lines stay
    // consecutive in the raw mutant (both pins still match) and only blanking
    // kills the match — the same shape as the synthetic trailing fixtures.
    // 計測区間を末尾で開くコメントでコメントアウトした形: 各ブロックコメントは直前のコード行の末尾で開くため、
    // 生の変異体ではピン留めした行が連続したまま（両方のピンが一致する）で、一致を消せるのは空白化だけ ——
    // 人工の末尾フィクスチャと同じ形である。
    const windowRevert = replaceOnce(
      replaceOnce(
        replaceOnce(
          replaceOnce(
            gateSource,
            '      const page = await browser.newPage();\n      const probe = await installNetworkAndCspProbe(page);\n      const startedAt = nodePerformance.now();',
            '      const page = await browser.newPage(); /*\n      const probe = await installNetworkAndCspProbe(page);\n      const startedAt = nodePerformance.now();',
          ),
          '      const heapBefore = await page.evaluate(',
          '      const heapBefore = await page.evaluate(\n*/',
        ),
        '          ).memory?.usedJSHeapSize ?? 0,\n      );\n      const durationMs = nodePerformance.now() - startedAt;',
        '          ).memory?.usedJSHeapSize ?? 0, /*\n      );\n      const durationMs = nodePerformance.now() - startedAt;',
      ),
      '      const durationMs = nodePerformance.now() - startedAt;',
      '      const durationMs = nodePerformance.now() - startedAt;\n*/',
    );
    expect(windowRevert).toMatch(WINDOW_START_PIN);
    expect(windowRevert).toMatch(WINDOW_END_PIN);
    expect(blankComments(windowRevert)).not.toMatch(WINDOW_START_PIN);
    expect(blankComments(windowRevert)).not.toMatch(WINDOW_END_PIN);
  });
});
