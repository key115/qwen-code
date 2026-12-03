/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: report.ts の単体テスト。report.ts は差分の分割計画（diff-plan.ts の buildDiffPlan の結果）に
// ファイルごとの行数・「重い（heavy）」判定・追加行の範囲・リネーム元・選択の識別情報（selection）・予算（budget）を加えた
// 「計画レポート」を組み立て（buildPlanReport）、ページ分けして読める JSON 文字列に整形する（stringifyPlanReport）。
// 本番では fetch-pr.ts・capture-local.ts・plan-diff.ts などの差分取得コマンドが呼び、結果を計画ファイルとして書き出す。
// buildPlanReport の第 2 引数 postImageLines は「変更後のファイル行数を返す関数」で、テストでは固定値を返す関数を注入する。

import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { buildDiffPlan } from './diff-plan.js';
import {
  buildPlanReport,
  displayAnchor,
  stringifyPlanReport,
} from './report.js';
import { selectionDrift } from './selection.js';
import { makeDiff } from './test-utils.js';

/** A diff that edits an existing file: `ctx` context lines then `add` new ones. */
// 既存ファイルを編集する差分。
// 文脈行 ctx 行の後に、新規の add 行を置く。
function editFile(path: string, ctx: number, add: number): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${ctx} +1,${ctx + add} @@`,
    ...Array.from({ length: ctx }, (_, i) => ` old ${i}`),
    ...Array.from({ length: add }, (_, i) => `+new ${i}`),
    '',
  ].join('\n');
}

/**
 * Plan and report over ONE diff text.
 *
 * `buildPlanReport` now records what its plan was computed from (see
 * lib/selection.ts), so the text has to reach both halves. Threading it through
 * a single parameter is what keeps these tests unable to describe a plan with
 * another plan's identity — the confusion the recorded identity exists to catch
 * in production.
 */
// 1 つの差分テキストから計画とレポートを作る。
// buildPlanReport は計画の算出元を記録するため（lib/selection.ts）、両方に同じテキストを渡す。
// 引数を 1 つにすれば、本番で検出したい「別の計画の識別情報を付ける」取り違えが、テストの組み立て自体には入り込まない。
function planReportOf(
  diff: string,
  postImageLines: ((p: string) => number) | null,
) {
  return buildPlanReport(buildDiffPlan(diff, 400), postImageLines, {}, diff);
}

// 【補足】buildPlanReport が各ファイルのメタデータと計画全体の情報を正しく記録するかを検証する。
describe('buildPlanReport', () => {
  // 【補足】リネームされたファイルには renameFrom（旧パス）を記録し、されていないファイルにはキー自体を付けないことを確認。
  // 文字列化（stringifyPlanReport）を経ても値が残ることも検証する。
  it('records the old path of a rename, and nothing for a file that was not renamed', () => {
    // build-test reads it to keep every suite whole across a rename.
    // build-test はこれを読み、名前変更を含むときに各テストスイートを丸ごと実行する。
    const rename =
      [
        'diff --git a/old.ts b/new.ts',
        'similarity index 95%',
        'rename from old.ts',
        'rename to new.ts',
        '--- a/old.ts',
        '+++ b/new.ts',
        '@@ -1 +1 @@',
        '-a',
        '+b',
      ].join('\n') + '\n';
    const report = planReportOf(rename + editFile('src/a.ts', 3, 2), () => 3);
    expect(report.files.map((f) => [f.path, f.renameFrom])).toEqual([
      ['new.ts', 'old.ts'],
      ['src/a.ts', undefined],
    ]);
    expect(Object.keys(report.files[1])).not.toContain('renameFrom');
    expect(JSON.parse(stringifyPlanReport(report)).files[0].renameFrom).toBe(
      'old.ts',
    );
  });

  // 【補足】注入した関数にファイルパスを渡して変更後の行数を得て、そこから変更前の行数を逆算することを確認。
  it('resolves the post-image through the injected dependency', () => {
    const asked: string[] = [];
    const report = planReportOf(editFile('src/a.ts', 3, 2), (p) => {
      asked.push(p);
      return 1000;
    });
    expect(asked).toEqual(['src/a.ts']);
    expect(report.files[0].fileLines).toBe(1000);
    // pre = post - added + removed
    // 変更前の行数 ＝ 変更後の行数 − 追加行数 ＋ 削除行数。
    expect(report.files[0].preLines).toBe(998);
  });

  // 【補足】heavy は「変更前から十分大きいファイル」かつ「変更量が基準超え」の両方を満たすときだけ true になることを確認。
  it('flags a heavy file, using the injected line count', () => {
    // 900 added lines into a file that ends up 1 000 long: it existed at 100
    // lines, so it is not "large enough before" — not heavy.
    // 900 行追加して変更後に 1,000 行となるファイルは、変更前は 100 行。
    // 変更前のサイズの条件を満たさず、重い変更に該当しない。
    const diff = editFile('src/a.ts', 3, 900);
    expect(planReportOf(diff, () => 1000).files[0].heavy).toBe(false);
    // Same change into a file that ends up 6 000 long: it existed at 5 100,
    // and 900 changed lines clears the volume threshold.
    // 同じ変更で最終的に 6,000 行となる場合、変更前も 5,100 行あり、変更量 900 行も基準を超える。
    expect(planReportOf(diff, () => 6000).files[0].heavy).toBe(true);
  });

  // 【補足】行数を解決する関数が null（ツリーがない）の場合、行数 0・heavy なし・addedRanges なしになることを確認。
  it('treats a null resolver as "no tree to read", so nothing is heavy', () => {
    // `plan-diff` has a bare diff file and no ref. It must not guess.
    // plan-diff に渡るのは差分ファイルだけで ref がないため、推測しない。
    const report = planReportOf(makeDiff('src/big.ts', 2000), null);
    expect(report.files[0].fileLines).toBe(0);
    expect(report.files[0].preLines).toBe(0);
    expect(report.files[0].heavy).toBe(false);
    expect(report.files[0].addedRanges).toBeUndefined();
  });

  // 【補足】バイナリファイルについては行数解決関数を呼ばず、binary: true・heavy: false になることを確認。
  it('never asks the resolver about a binary file', () => {
    const diff = [
      'diff --git a/logo.png b/logo.png',
      'index 1111111..2222222 100644',
      'Binary files a/logo.png and b/logo.png differ',
    ].join('\n');
    const asked: string[] = [];
    const report = planReportOf(diff, (p) => {
      asked.push(p);
      return 500;
    });
    expect(asked).toEqual([]);
    expect(report.files[0].binary).toBe(true);
    expect(report.files[0].heavy).toBe(false);
  });

  // 【補足】差分解析で求めた wrapperSignal（キャッシュ層などのラッパー的な変更を示す信号）がレポートに引き継がれることを確認。
  it('carries the wrapper signal through — the 1e roster gate reads the report, not the diff', () => {
    // All three capture commands spread `buildPlanReport`, so the field the
    // diff parser computed rides into every plan the roster can read.
    // 3 つの差分取得コマンドはどれも buildPlanReport の結果を展開するので、差分解析で算出したフィールドを担当者一覧が読むすべての計画に引き継ぐ。
    expect(planReportOf(editFile('src/a.ts', 3, 2), null).wrapperSignal).toBe(
      false,
    );
    expect(
      planReportOf(makeDiff('src/caching-layer.ts', 20), null).wrapperSignal,
    ).toBe(true);
  });

  // 【補足】追加行の範囲（addedRanges）は heavy なファイルにだけ出力され、軽いファイルでは省略される（レポートを小さく保つ）ことを確認。
  it('emits addedRanges only on heavy files', () => {
    const diff =
      editFile('src/heavy.ts', 3, 900) + makeDiff('src/light.ts', 20);
    const report = planReportOf(diff, (p) =>
      p === 'src/heavy.ts' ? 6000 : 30,
    );
    const heavy = report.files.find((f) => f.path === 'src/heavy.ts')!;
    const light = report.files.find((f) => f.path === 'src/light.ts')!;
    expect(heavy.heavy).toBe(true);
    expect(heavy.addedRanges).toBeDefined();
    expect(light.heavy).toBe(false);
    expect(light.addedRanges).toBeUndefined();
  });

  // 【補足】削除だけのハンク（変更後の行数 0）は、コメントを付けられる範囲（hunks）から除外されることを確認。
  it('omits pure-deletion hunks from the anchorable ranges', () => {
    // Nothing can be anchored on the right side of a `+N,0` hunk; offering it
    // to Step 7 earns a 422 that sinks the whole review.
    // +N,0 のハンクでは変更後の側に位置を割り当てられない。
    // ステップ 7 に渡せば 422 でレビュー全体の投稿に失敗する。
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '+added',
      '@@ -10,2 +11,0 @@',
      '-gone1',
      '-gone2',
      '',
    ].join('\n');
    const report = planReportOf(diff, () => 100);
    expect(report.files[0].hunks).toEqual([{ newStart: 1, newEnd: 2 }]);
  });

  // 【補足】heavy なファイルには差分テキスト中の行範囲（diffRange）を記録し、担当者が削除行を読めるようにすることを確認。
  it('gives a heavy file its own diff range, so deletions are visible', () => {
    // An invariant agent reads the post-change file, where a removed
    // `clearTimeout()` leaves nothing behind. This range points it at the `-`
    // lines that are the only evidence the call ever existed.
    // 不変条件の担当者が読む変更後のファイルには、削除された clearTimeout() は残っていない。
    // この範囲はかつて呼び出しがあったことを示す唯一の証拠である削除行を指す。
    const diff = editFile('src/heavy.ts', 3, 900);
    const report = planReportOf(diff, () => 6000);
    const f = report.files[0];
    expect(f.heavy).toBe(true);
    expect(f.diffRange).toEqual({
      startLine: 1,
      endLine: diff.trimEnd().split('\n').length,
    });
  });

  // 【補足】heavy でないファイルには diffRange を付けないことを確認。
  it('withholds the diff range from files no invariant agent will read', () => {
    const report = planReportOf(makeDiff('src/a.ts', 20), () => 30);
    expect(report.files[0].heavy).toBe(false);
    expect(report.files[0].diffRange).toBeUndefined();
  });

  // 【補足】ソース・テスト・文書・生成物ごとの差分行数と、チャンク配列（同一参照）を計画からそのまま引き継ぐことを確認。
  // toBe は参照の同一性（Java の ==）、toEqual は内容の等価性（equals 相当）を比較する。
  it('carries the per-kind topology counts through unchanged', () => {
    const diff =
      makeDiff('src/a.ts', 10) +
      makeDiff('src/a.test.ts', 20) +
      makeDiff('docs/g.md', 30) +
      makeDiff('package-lock.json', 40);
    const plan = buildDiffPlan(diff, 400);
    // Called directly, not through `planReportOf`: the last assertion is a
    // REFERENCE check — the report must pass the plan's own `chunks` array
    // through rather than copy it — and a helper that builds its own plan
    // would compare two equal-but-distinct arrays and always fail.
    // planReportOf を通さず直接呼ぶ。
    // 最後は参照の一致を確かめ、計画自身の chunks 配列をコピーせずレポートに渡したことを検証する。
    // 別途計画を生成するヘルパーでは、内容が同じでも別々の配列を比較してしまい、常に失敗する。
    const report = buildPlanReport(plan, () => 100, {}, diff);
    expect(report.srcDiffLines).toBe(plan.srcDiffLines);
    expect(report.testDiffLines).toBe(plan.testDiffLines);
    expect(report.docsDiffLines).toBe(plan.docsDiffLines);
    expect(report.generatedDiffLines).toBe(plan.generatedDiffLines);
    expect(report.chunks).toBe(plan.chunks);
  });

  // 【補足】selection.sourceArtifactSha256 が、計画の元になった差分テキストそのものの SHA-256 であることを確認。
  it('records the diff text digest as the source-artifact identity', () => {
    // The write side of the drift check: `selectionDrift` re-hashes the diff
    // on disk and compares it to this field, so the field must be the digest
    // of the VERY text the plan was chunked from. Wiring
    // `buildSelectionIdentity` to any other input compiles fine and would
    // surface only as drift false-positives on every real run.
    // ずれを検出する仕組みの書き込み側。
    // selectionDrift はディスクの差分を再ハッシュしてこのフィールドと比べるため、計画の分割に実際に使ったテキストのダイジェストでなければならない。
    // buildSelectionIdentity に別の入力を渡しても型検査は通り、実行のたびに誤ってずれを検出することになる。
    const diff = editFile('src/a.ts', 3, 2);
    const report = planReportOf(diff, () => 1000);
    expect(report.selection.sourceArtifactSha256).toBe(
      createHash('sha256').update(diff, 'utf8').digest('hex'),
    );
  });

  // 【補足】書き出した計画を JSON として読み戻し、selection.ts の selectionDrift（ずれ検査）が null（ずれなし）を返すこと、
  // チャンク境界を変えるとずれとして検出することを、書き込みから読み取りまで通して確認する。
  it('writes an identity its own reader accepts, through the plan file', () => {
    // Writer to reader, end to end: every other test of the reader builds the
    // identity by hand, and every other test of the writer checks only the
    // text digest — so an identity recorded over the wrong chunk list passed
    // them all, and would have reported "the plan was edited" on every plan
    // every capture command writes.
    // 書き込みから読み取りまでを通して確かめる。
    // 他の読み取りテストは識別情報を手作りし、書き込みテストはテキストのダイジェストだけを検査するので、別のチャンク一覧を使っても通過していた。
    // その状態では各取得コマンドが作ったすべての計画が「編集された」と判定される。
    const diff =
      editFile('src/heavy.ts', 3, 900) + makeDiff('src/light.ts', 20);
    const report = planReportOf(diff, () => 30);
    expect(report.chunks.length).toBeGreaterThan(1);
    const onDisk = JSON.parse(stringifyPlanReport(report)) as typeof report;
    expect(selectionDrift(onDisk.selection, diff, onDisk.chunks)).toBeNull();
    // …and it is a real check: the same identity refuses a moved boundary.
    // 同じ識別情報を使っても、チャンクの境界を動かせば実際に拒否される。
    expect(
      selectionDrift(onDisk.selection, diff, onDisk.chunks.slice(1)),
    ).toMatch(/chunk boundaries do not match/);
  });

  // 【補足】budget.candidateFloor（low effort 時に再走査を義務づける指摘候補数の下限）が、
  // 変更ファイル数と上限 4（budget.ts の MAX_CANDIDATE_FLOOR）の小さい方になることを確認。
  it('records the low-effort candidate floor from changed-file count', () => {
    const fiveFiles = Array.from({ length: 5 }, (_, i) =>
      makeDiff(`src/file-${i}.ts`, 2),
    ).join('');
    const report = buildPlanReport(
      buildDiffPlan(fiveFiles, 400),
      () => 2,
      {},
      fiveFiles,
    );
    expect(report.files).toHaveLength(5);
    expect(report.budget.candidateFloor).toBe(4);

    const oneDiff = makeDiff('src/only.ts', 2);
    const oneFile = buildPlanReport(
      buildDiffPlan(oneDiff, 400),
      () => 2,
      {},
      oneDiff,
    );
    expect(oneFile.budget.candidateFloor).toBe(1);
  });
});

// 【補足】stringifyPlanReport は JSON をインデント付きで出力しつつ、小さな範囲オブジェクトだけを 1 行に畳む独自の整形を行う。
// 読み戻しで元と一致すること、ページ分けできる行数を保つこと、サイズが小さいこと、パス中の範囲風文字列を誤変換しないことを検証する。
describe('stringifyPlanReport', () => {
  // 【補足】整形後の文字列を JSON.parse すると元のオブジェクトと等しくなる（情報を失わない）ことを確認。
  it('round-trips: the collapsed text parses back to the same object', () => {
    const diff =
      editFile('src/heavy.ts', 3, 900) + makeDiff('src/light.ts', 20);
    const report = planReportOf(diff, (p) =>
      p === 'src/heavy.ts' ? 6000 : 30,
    );
    expect(JSON.parse(stringifyPlanReport(report))).toEqual(report);
  });

  it('keeps every range on one line, and stays pageable', () => {
    const report = planReportOf(editFile('src/heavy.ts', 3, 900), () => 6000);
    const text = stringifyPlanReport(report);
    // Not one giant line: `read_file` pages at line boundaries, so a compact
    // one-line report could never be paged at all.
    // 巨大な 1 行にしない。
    // read_file は行の区切りでページ分けするため、レポートが 1 行だけだと分割して読めない。
    expect(text.split('\n').length).toBeGreaterThan(10);
    // No range is split across lines.
    // 1 つの範囲が複数行に分かれることはない。
    expect(text).not.toMatch(/\{\s*\n\s*"start":/);
    expect(text).not.toMatch(/\{\s*\n\s*"newStart":/);
    expect(text).toMatch(/\{ "start": \d+, "end": \d+ \}/);
    expect(text).toMatch(/\{ "newStart": \d+, "newEnd": \d+ \}/);
  });

  // 【補足】以前使っていた JSON.stringify(report, null, 2)（2 スペースのインデント）より出力が小さいことを確認。
  it('is smaller than the indenting serializer it replaced', () => {
    const report = planReportOf(editFile('src/heavy.ts', 3, 900), () => 6000);
    const collapsed = stringifyPlanReport(report).length;
    const indented = JSON.stringify(report, null, 2).length + 1;
    expect(collapsed).toBeLessThan(indented);
  });

  it('never mistakes a path for a range', () => {
    // A path that spells a range. JSON escapes its quotes, so the collapse
    // patterns — which require unescaped quotes — cannot touch it.
    // 範囲のような文字列を含むパス。
    // JSON は引用符をエスケープするので、未エスケープの引用符を必要とする圧縮パターンはパスの中身に一致しない。
    const weird = 'src/{ "newStart": 1, "newEnd": 2 }.ts';
    const diff = [
      `diff --git "a/${weird}" "b/${weird}"`,
      '--- /dev/null',
      `+++ "b/${weird}"`,
      '@@ -0,0 +1,1 @@',
      '+x',
      '',
    ].join('\n');
    const report = planReportOf(diff, () => 1);
    const parsed = JSON.parse(stringifyPlanReport(report)) as typeof report;
    expect(parsed.files[0].path).toBe(weird);
  });
});

// 【補足】displayAnchor は表示用にアンカー（コミット SHA などの識別子）を短縮する。
// 16 進のオブジェクト ID らしい長さのものだけを 12 文字に切り、それ以外のラベルはそのまま表示する。
describe('displayAnchor', () => {
  it('truncates sha-shaped labels and renders every other label whole', () => {
    const sha40 = 'a'.repeat(40);
    expect(displayAnchor(sha40)).toBe('a'.repeat(12));
    expect(displayAnchor('A'.repeat(64))).toHaveLength(12);
    // The regression it exists for: a 12-char slice printed `content-verd`
    // in the summary line and in every brief.
    // 対象となった不具合。
    // 先頭 12 文字で切ると要約行と各指示書に content-verd と表示されていた。
    expect(displayAnchor('content-verdicts')).toBe('content-verdicts');
    // A local round's state id is a 64-hex sha256 — truncating it is right.
    // ローカルラウンドの状態 ID は 16 進 64 桁の SHA-256 なので短縮してよい。
    expect(displayAnchor('f'.repeat(64))).toHaveLength(12);
    // Too short to be an object id: rendered whole rather than mangled.
    // オブジェクト ID としては短すぎるため、途中で切らず全体を表示する。
    expect(displayAnchor('abc123')).toBe('abc123');
  });
});
