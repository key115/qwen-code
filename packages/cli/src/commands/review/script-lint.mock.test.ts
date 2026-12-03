/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The gated tests in script-lint.test.ts need a real `shellcheck` and never run
// actionlint/hadolint (not installed in CI). These inject a fake tool runner so
// all three linters' JSON normalisation, the fail-closed paths (a checker that
// errors is not a clean file), and the context-line classification are pinned
// with no binary present.
//
// 日本語
// script-lint.test.ts の条件付きテストは本物の `shellcheck` を必要とし、actionlint/hadolint は
// （CI にインストールされていないため）一度も実行しない。こちらは偽のツール実行器（tool runner）を注入し、
// 3 つのリンターすべての JSON 正規化、fail-closed の経路（エラーになったチェッカーはクリーンなファイルではない）、
// コンテキスト行の分類を、バイナリが一切なくても固定（pin）する。
//
// 【補足】このファイルの役割: script-lint.ts の runScriptLint() / buildToolInvocation() の単体テスト（モック版）。
// - runScriptLint() は第 2 引数に ToolRunner（リンター呼び出し関数）を受け取れる（依存性注入）。
//   ここでは本物の spawnSync の代わりに「決まった JSON を返す関数」を渡し、出力の解釈ロジックだけを検証する。
// - 検証の柱は 5 つ: (1) ツール出力の正規化、(2) 失敗時に「問題なし」扱いしない fail-closed、
//   (3) inDiff（その指摘がこの PR で追加された行か）の判定、(4) ワークツリー外パスの拒否、
//   (5) レポートと diff の結び付け（diffHash）、およびリンター設定の隔離（PR 側の設定で指摘を消させない）。
// - レポートは compose-review.ts の scriptLintGate() が読み、最終的なレビュー判定に反映される。

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  statSync,
  symlinkSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  runScriptLint,
  buildToolInvocation,
  type ToolRun,
  type ToolRunner,
  type LintTool,
} from './script-lint.js';

// Spy on the real spawnSync (the default runner is injected away in these
// tests, so the only spawn left is runScriptLint's own `git show` for the
// merge-base config). The M15 regression needs to observe that a non-hex
// merge base never reaches git AT ALL — git rejecting the malformed option
// on its own is the same observable as the guard refusing it, which is
// exactly how the guard's mutation survived (PR #16001 review, round 4).
//
// 日本語
// 本物の spawnSync をスパイ（spy）する（既定の実行器はこれらのテストでは注入により置き換えられているので、
// 残る spawn は runScriptLint 自身がマージベースの設定を取るための `git show` だけ）。M15 の回帰テストは、
// 16 進数でないマージベースが「そもそも git に届かない」ことを観測する必要がある。git が不正なオプションを
// 自分で拒否するのは、ガードが拒否するのと外から見て同じ結果になる。まさにそのせいでガードを消すミューテーション
// （mutation）が生き残っていた（PR #16001 のレビュー、ラウンド 4）。
//
// 【補足】vi.mock は import より先に巻き上げ（hoist）られて実行される。importOriginal で本物のモジュールを取り、
// spawnSync だけを「本物を呼びつつ呼び出し履歴を記録する」vi.fn で包んでいる。動作は変えずに呼び出しを観測するのが目的。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, spawnSync: vi.fn(actual['spawnSync'] as never) };
});

// A per-test temp dir, set up and torn down by hooks — NOT inline `fresh()`/`clean()`
// calls. A failing `expect` throws before any inline cleanup would run and leaks the
// dir; `afterEach` runs regardless, so the teardown is leak-proof.
//
// 日本語
// テストごとの一時ディレクトリは、インラインの `fresh()`/`clean()` 呼び出しではなくフックで作成・削除する。
// `expect` が失敗すると例外が投げられ、インラインの後片付けが実行される前に抜けてディレクトリが残ってしまう。
// `afterEach` は失敗しても必ず走るので、後片付けが漏れない（Java の JUnit の @AfterEach と同じ発想）。
// 【補足】beforeEach では spawnSync モックの呼び出し履歴もクリアし、テスト間で git 呼び出し回数が混ざらないようにする。
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'script-lint-mock-'));
  vi.mocked(spawnSync).mockClear();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A runner that returns the same canned result for whichever tool is asked. （どのツールを要求されても同じ固定結果を返す実行器。失敗系の検証に使う。） */
function fixedRunner(res: ToolRun): ToolRunner {
  return () => res;
}
/** A runner that returns shellcheck-style json1 findings on the given lines. （指定行に shellcheck の json1 形式の指摘を返す実行器。shellcheck 以外は「未インストール」扱い。） */
function shellcheckRunner(
  comments: Array<{ line: number; code: number; level: string }>,
): ToolRunner {
  return (tool: LintTool): ToolRun =>
    tool === 'shellcheck'
      ? {
          kind: 'ok',
          stdout: JSON.stringify({
            comments: comments.map((c) => ({ ...c, message: 'msg' })),
          }),
        }
      : { kind: 'missing' };
}

/**
 * Write a worktree file + a plan pointing at it with the given plan fields.
 *
 * 日本語
 * ワークツリーにファイルを書き、それを指す plan（指定したフィールド付き）を書き出す。
 * 【補足】plan.json は本来 `qwen review` の前段（lib/diff-plan.ts 周辺）が生成する「変更ファイル一覧」。
 * ここでは files[].hunks（変更範囲）などを extra で自由に差し込み、最小構成の plan を偽造している。
 */
function setup(
  path: string,
  content: string,
  extra: Record<string, unknown> = {},
): { plan: string; worktree: string } {
  const abs = join(dir, path);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
  const planPath = join(dir, 'plan.json');
  writeFileSync(
    planPath,
    JSON.stringify({ files: [{ path, kind: 'source', ...extra }] }),
  );
  return { plan: planPath, worktree: dir };
}

/** One actionlint diagnostic in the measured 1.7.12 `-format '{{json .}}'`
 *  shape: a JSON ARRAY of `{message, filepath, line, column, kind, snippet,
 *  end_column}` objects — `kind`, not `error_kind`, is the class field.
 *
 *  日本語
 *  実測した actionlint 1.7.12 の `-format '{{json .}}'` 形式の診断を返す実行器。出力は
 *  `{message, filepath, line, column, kind, snippet, end_column}` オブジェクトの JSON「配列」で、
 *  分類フィールドは `error_kind` ではなく `kind`。 */
function actionlintRunner(
  entries: Array<{ line: number; kind: string; message?: string }>,
): ToolRunner {
  return (tool: LintTool): ToolRun =>
    tool === 'actionlint'
      ? {
          kind: 'ok',
          stdout: JSON.stringify(
            entries.map((e) => ({
              message: e.message ?? 'msg',
              filepath: '.github/workflows/ci.yml',
              line: e.line,
              column: 1,
              kind: e.kind,
              snippet: '',
              end_column: 2,
            })),
          ),
        }
      : { kind: 'missing' };
}

// 【補足】各リンター（actionlint / hadolint / shellcheck）の JSON 出力を、共通の LintFinding
// （line / code / level / inDiff）へ正しく変換できるかを検証するグループ。出力形式がツールごとに違うため、
// ここが壊れると指摘が消えたり行番号がずれたりして、ゲート判定が誤る。
describe('runScriptLint — tool JSON normalisation (injected runner)', () => {
  it('runs actionlint and gates its workflow-level diagnostics; the shell portion stays deferred', () => {
    // The #15974 shape: an `expression` diagnostic (runner context in
    // jobs.env) is a workflow-level check — it gates like any lint finding.
    // The old whole-file deferral never ran the tool at all.
    //
    // 日本語
    // #15974 の形: `expression` 診断（jobs.env で runner コンテキストを使った）はワークフロー単位のチェックで、
    // 通常のリント指摘と同じくゲートに効く。以前の「ファイル丸ごと見送り」ではツール自体が一度も実行されなかった。
    // 【補足】vi.fn で実行器を包み、どんな引数で呼ばれたか（toHaveBeenCalledWith）も検証している。
    const runner = vi.fn(
      actionlintRunner([
        {
          line: 8,
          kind: 'expression',
          message: 'context "runner" is not allowed here',
        },
      ]),
    );
    const { plan, worktree } = setup(
      '.github/workflows/ci.yml',
      'name: CI\non: push\njobs: {}\n',
      { hunks: [{ newStart: 8, newEnd: 8 }] },
    );
    const r = runScriptLint({ plan, worktree }, runner);
    // No mergeBaseSha in this plan → no base config (undefined third arg);
    // the fourth arg is the worktree root the linter must run inside.
    // （訳）この plan には mergeBaseSha がない → ベース設定なし（第 3 引数は undefined）。
    // 第 4 引数はリンターをその内側で実行すべきワークツリーのルート。
    expect(runner).toHaveBeenCalledWith(
      'actionlint',
      expect.any(String),
      undefined,
      resolve(worktree),
    );
    expect(r.checked).toHaveLength(1);
    expect(r.checked[0].tool).toBe('actionlint');
    expect(r.checked[0].findings[0]).toMatchObject({
      line: 8,
      code: 'expression',
      level: 'error',
      inDiff: true,
    });
    expect(r.ok).toBe(false);
    // The file is in BOTH channels: checked (workflow-level) and deferred
    // (the embedded shell, which the invocation disables).
    // （訳）このファイルは両方の区分に入る: checked（ワークフロー単位のチェック）と deferred（埋め込みシェル。
    // 呼び出し時に無効化している部分）。reasonZh は中国語の説明文で、レポートの中国語版本文に使われる。
    expect(r.deferred).toHaveLength(1);
    expect(r.deferred[0].tool).toBe('actionlint');
    expect(r.deferred[0].reason).toContain('ran workflow-level checks');
    expect(r.deferred[0].reason).not.toContain('not linted');
    expect(r.deferred[0].reasonZh).toBe(
      'actionlint 已运行 workflow 级检查；内嵌 run: shell 延迟处理（源映射尚未支持）',
    );
    expect(r.skipped).toEqual([]);
  });

  it('a clean actionlint array still discloses the shell deferral', () => {
    // 【補足】指摘ゼロ（空配列）でも「埋め込みシェルは未チェック」という deferred の開示は消えないことを確認する。
    // 消えると、シェル部分までチェック済みだと誤解される。
    const { plan, worktree } = setup(
      '.github/workflows/ci.yml',
      'name: CI\non: push\njobs: {}\n',
      { hunks: [{ newStart: 1, newEnd: 3 }] },
    );
    const r = runScriptLint({ plan, worktree }, actionlintRunner([]));
    expect(r.checked).toHaveLength(1);
    expect(r.checked[0].findings).toEqual([]);
    expect(r.deferred).toHaveLength(1);
    expect(r.ok).toBe(true);
  });

  it('routes embedded-language kinds to the deferral, never to a finding (version-skew backstop)', () => {
    // The integrations are disabled at invocation, so these kinds should not
    // appear — but if a version emits them anyway, they are the deferred
    // portion (run:-key anchors, flattened severity), not gate findings.
    //
    // 日本語
    // 埋め込み言語の連携は呼び出し時に無効化しているので、これらの kind（shellcheck / pyflakes）は出ないはず。
    // それでもバージョン差で出てきた場合は、見送り部分（行番号が `run:` キーに付き、重大度も平坦化されている）として扱い、
    // ゲートの指摘にはしない（バージョン差異への最後の防御）。
    const { plan, worktree } = setup(
      '.github/workflows/ci.yml',
      'name: CI\non: push\njobs: {}\n',
      { hunks: [{ newStart: 8, newEnd: 8 }] },
    );
    const r = runScriptLint(
      { plan, worktree },
      actionlintRunner([
        { line: 8, kind: 'shellcheck' },
        { line: 9, kind: 'pyflakes' },
      ]),
    );
    expect(r.checked).toHaveLength(1);
    expect(r.checked[0].findings).toEqual([]);
    expect(r.deferred).toHaveLength(1);
    expect(r.ok).toBe(true);
  });

  it.each([
    ['a non-array root', '{"message":"oops"}'],
    ['an entry without a line', '[{"kind":"expression","message":"m"}]'],
    ['an entry without a kind', '[{"line":3,"message":"m"}]'],
    ['a null entry', '[null]'],
  ])('fails closed on %s in actionlint output', (_label, stdout) => {
    // Dropping one malformed diagnostic could drop the blocker that makes a
    // workflow unloadable — the whole file errors instead.
    //
    // 日本語
    // 壊れた診断を 1 件だけ捨てると、ワークフローを読み込めなくする致命的な指摘まで捨てかねない。
    // そこで代わりにファイル全体を errored（失敗）にする。
    // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest 相当）。%s にラベルが入る。
    const { plan, worktree } = setup(
      '.github/workflows/ci.yml',
      'name: CI\non: push\njobs: {}\n',
      { hunks: [{ newStart: 1, newEnd: 3 }] },
    );
    const r = runScriptLint(
      { plan, worktree },
      fixedRunner({ kind: 'ok', stdout }),
    );
    expect(r.checked).toEqual([]);
    expect(r.errored).toHaveLength(1);
    expect(r.errored[0].tool).toBe('actionlint');
    expect(r.errored[0].reason).toContain('unparseable');
    expect(r.ok).toBe(false);
  });

  it('an uninstalled actionlint is skipped (unreviewed), not deferred', () => {
    // The deferral is the SHELL PORTION of a run that happened. A tool that
    // never ran checked nothing — the same fail-closed state shellcheck gets,
    // which the gate caps an Approve on.
    //
    // 日本語
    // deferred（見送り）は「実際に実行された」チェックのうちのシェル部分を指す。一度も実行されなかったツールは何もチェックして
    // いないので、shellcheck と同じ fail-closed 状態（skipped）になり、ゲートは Approve（承認）を出さないよう上限をかける。
    const { plan, worktree } = setup(
      '.github/workflows/ci.yml',
      'name: CI\non: push\njobs: {}\n',
      { hunks: [{ newStart: 1, newEnd: 3 }] },
    );
    const r = runScriptLint(
      { plan, worktree },
      fixedRunner({ kind: 'missing' }),
    );
    expect(r.checked).toEqual([]);
    expect(r.deferred).toEqual([]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].tool).toBe('actionlint');
    expect(r.skipped[0].reason).toContain('not installed');
  });

  it('normalises hadolint output (code + level preserved)', () => {
    // 【補足】hadolint（Dockerfile 用リンター）の出力から、ルール ID（DL3006）と重大度がそのまま残ることを確認する。
    // ファイル名 `Dockerfile` から hadolint が選ばれる点も間接的に検証している。
    const runner = fixedRunner({
      kind: 'ok',
      stdout: JSON.stringify([
        { line: 3, code: 'DL3006', level: 'warning', message: 'tag the image' },
      ]),
    });
    const { plan, worktree } = setup(
      'Dockerfile',
      'FROM alpine\nRUN echo hi\n',
      {
        hunks: [{ newStart: 3, newEnd: 3 }],
      },
    );
    const r = runScriptLint({ plan, worktree }, runner);
    expect(r.checked[0].tool).toBe('hadolint');
    expect(r.checked[0].findings[0]).toMatchObject({
      code: 'DL3006',
      level: 'warning',
      line: 3,
      inDiff: true,
    });
    expect(r.ok).toBe(false);
  });

  it('normalises shellcheck json1 (SC-prefixed code, info blocks)', () => {
    // 【補足】shellcheck は code を数値（2086）で返すので、`SC2086` 形式に変換されることを確認する。
    // また info レベルの指摘でも追加行上なら ok=false（ブロック）になる。
    const { plan, worktree } = setup('x.sh', '#!/bin/bash\nrm $X\n', {
      hunks: [{ newStart: 2, newEnd: 2 }],
    });
    const r = runScriptLint(
      { plan, worktree },
      shellcheckRunner([{ line: 2, code: 2086, level: 'info' }]),
    );
    expect(r.checked[0].findings[0]).toMatchObject({
      code: 'SC2086',
      level: 'info',
      inDiff: true,
    });
    expect(r.ok).toBe(false);
  });
});

// 【補足】リンターが起動失敗・シグナル終了・想定外の終了コードなどで失敗したとき、「指摘なし＝クリーン」と
// 誤判定せず errored として報告することを検証する（fail-closed: 疑わしければ失敗側に倒す）。
describe('runScriptLint — fail closed (a crashed checker is not clean)', () => {
  // 【補足】`as Array<[string, ToolRun]>` はタプル型への型アサーション。kind: 'error' を文字列リテラル型として
  // 扱わせ、ToolRun ユニオン型に適合させるために必要。
  it.each([
    [
      'a spawn error (EACCES)',
      { kind: 'error', reason: 'shellcheck failed to run: EACCES' },
    ],
    ['a signal', { kind: 'error', reason: 'shellcheck was killed by SIGKILL' }],
    [
      'an unexpected status',
      { kind: 'error', reason: 'shellcheck exited 2: boom' },
    ],
  ] as Array<[string, ToolRun]>)(
    'reports %s as errored, not ok',
    (_label, res) => {
      const { plan, worktree } = setup('x.sh', '#!/bin/bash\nrm $X\n', {
        hunks: [{ newStart: 2, newEnd: 2 }],
      });
      const r = runScriptLint({ plan, worktree }, fixedRunner(res));
      expect(r.checked).toEqual([]);
      expect(r.errored).toHaveLength(1);
      expect(r.errored[0].tool).toBe('shellcheck');
      expect(r.ok).toBe(false);
      expect(r.note).toContain('failed to lint');
    },
  );

  it('treats non-empty UNPARSEABLE output as errored, not a clean file', () => {
    // A runner that "succeeded" but printed junk before/instead of JSON — a
    // version skew, a deprecation notice. Fail closed, do not record `checked`.
    // （訳）実行器は「成功」したが、JSON の前に、あるいは JSON の代わりにゴミを出力した場合（バージョン差、
    // 非推奨の警告など）。fail-closed にして `checked` には記録しない。
    const { plan, worktree } = setup('x.sh', '#!/bin/bash\nrm $X\n', {
      hunks: [{ newStart: 2, newEnd: 2 }],
    });
    const r = runScriptLint(
      { plan, worktree },
      fixedRunner({ kind: 'ok', stdout: 'Warning: deprecated\nnot json' }),
    );
    expect(r.checked).toEqual([]);
    expect(r.errored).toHaveLength(1);
    expect(r.errored[0].reason).toContain('unparseable');
    expect(r.ok).toBe(false);
  });
});

// 【補足】inDiff（この PR が追加した行の指摘か）の判定は、plan の hunk 範囲（前後の未変更コンテキスト行を含む）
// ではなく、diff を実際にパースして得た「+ で始まる追加行」で行うことを検証する。
// これを誤ると、PR と無関係な既存の問題で PR がブロックされる（偽陽性）。
describe('runScriptLint — inDiff uses added lines, not hunk context', () => {
  it('does NOT block on a finding that lands on a context line', () => {
    // The diff ADDS line 4 (`echo new`); line 3 (`rm $X`) is unchanged context
    // inside the same hunk. A pre-existing SC2086 on line 3 must not be this PR's.
    // （訳）diff が「追加」したのは 4 行目（`echo new`）で、3 行目（`rm $X`）は同じ hunk 内の未変更コンテキスト行。
    // 3 行目にもともとある SC2086 をこの PR の責任にしてはいけない。
    // 【補足】plan に diffPathAbsolute を後から書き足し、runScriptLint に本物の diff をパースさせている。
    const diff = [
      'diff --git a/x.sh b/x.sh',
      'index 1111111..2222222 100644',
      '--- a/x.sh',
      '+++ b/x.sh',
      '@@ -1,4 +1,5 @@',
      ' #!/bin/bash',
      ' set -e',
      ' rm $X',
      '+echo new',
      ' echo done',
      '',
    ].join('\n');
    const diffPath = join(dir, 'pr.diff');
    writeFileSync(diffPath, diff);
    const { plan, worktree } = setup(
      'x.sh',
      '#!/bin/bash\nset -e\nrm $X\necho new\necho done\n',
      { hunks: [{ newStart: 1, newEnd: 5 }] }, // context-inclusive hunk （コンテキスト行込みの hunk）
    );
    const planObj = JSON.parse(readFileSync(plan, 'utf8'));
    planObj.diffPathAbsolute = diffPath;
    writeFileSync(plan, JSON.stringify(planObj));

    const r = runScriptLint(
      { plan, worktree },
      shellcheckRunner([{ line: 3, code: 2086, level: 'info' }]),
    );
    const sc = r.checked[0].findings.find((f) => f.code === 'SC2086');
    expect(sc).toBeDefined();
    expect(sc!.line).toBe(3);
    expect(sc!.inDiff).toBe(false); // line 3 is context, not an added line （3 行目は追加行ではなくコンテキスト）
    expect(r.ok).toBe(true);
  });

  it('a path the PARSED diff does not mention is inDiff:false, not context-hunk true', () => {
    // The diff adds line 2 of a.sh only. b.sh is in the plan (a finding on it) but
    // absent from the diff — so its finding must be inDiff:false (nothing added for
    // it), NOT promoted via b.sh's context-inclusive plan hunks. Regression guard for
    // the false-positive-blocker the `?? hunksOf` fallback could produce.
    //
    // 日本語
    // diff は a.sh の 2 行目だけを追加する。b.sh は plan には載っている（指摘も出る）が diff には現れない。
    // よって b.sh の指摘は inDiff:false（追加行が無い）でなければならず、b.sh の plan hunk（コンテキスト込み）を
    // 根拠に true に格上げしてはいけない。`?? hunksOf`（diff に無ければ plan の hunk を使う）フォールバックが
    // 生みうる「偽陽性のブロッカー」に対する回帰防止。
    const diff = [
      'diff --git a/a.sh b/a.sh',
      '--- a/a.sh',
      '+++ b/a.sh',
      '@@ -1,1 +1,2 @@',
      ' #!/bin/bash',
      '+rm $X',
      '',
    ].join('\n');
    const diffPath = join(dir, 'pr.diff');
    writeFileSync(diffPath, diff);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.sh'), '#!/bin/bash\nrm $X\n');
    writeFileSync(join(dir, 'b.sh'), '#!/bin/bash\nrm $Y\n');
    const planPath = join(dir, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        diffPathAbsolute: diffPath,
        files: [
          { path: 'a.sh', kind: 'source', hunks: [{ newStart: 2, newEnd: 2 }] },
          // b.sh is NOT in the diff; its plan hunks would (wrongly) cover line 2.
          // （訳）b.sh は diff に無い。plan の hunk を使うと（誤って）2 行目が範囲に入ってしまう。
          { path: 'b.sh', kind: 'source', hunks: [{ newStart: 2, newEnd: 2 }] },
        ],
      }),
    );
    const r = runScriptLint(
      { plan: planPath, worktree: dir },
      shellcheckRunner([{ line: 2, code: 2086, level: 'info' }]),
    );
    const a = r.checked.find((c) => c.path === 'a.sh')!;
    const b = r.checked.find((c) => c.path === 'b.sh')!;
    expect(a.findings[0].inDiff).toBe(true); // added line — blocks （追加行なのでブロックする）
    expect(b.findings[0].inDiff).toBe(false); // not in the parsed diff — must not block （パースした diff に無いのでブロックしてはいけない）
  });
});

// 【補足】plan のパスは PR 由来で信頼できない入力。`../` やシンボリックリンクでワークツリーの外を指すパスを
// リントすると、外部ファイルの内容を「チェック済み」と証明してしまう。そうしたパスを skipped にして、
// 実行器を一切呼ばないことを検証する（実行器は呼ばれたら例外を投げるように作ってある）。
describe('runScriptLint — refuses a path that escapes the worktree', () => {
  it('records an outside-worktree path as skipped, never stats or lints it', () => {
    // 【補足】`../escape.sh` のような親ディレクトリへ抜けるパスは、ファイルの存在確認すらせず skipped にする。
    const planPath = join(dir, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        // `..` escape: resolves to the parent of the worktree.
        // （訳）`..` による脱出: ワークツリーの親ディレクトリに解決される。
        files: [{ path: '../escape.sh', kind: 'source' }],
      }),
    );
    const runner = () => {
      throw new Error('runner must not be called for an out-of-worktree path');
    };
    const r = runScriptLint({ plan: planPath, worktree: dir }, runner);
    expect(r.checked).toEqual([]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].reason).toContain('outside the worktree');
    // The body's "Not reviewed:" wrapper already says the file went
    // unchecked — a "not linted" tail here posted the phrase twice.
    // （訳）本文の「Not reviewed:」という枠がすでに未チェックであることを伝えるので、ここに「not linted」を
    // 付けると同じ言い回しが 2 回投稿されてしまう。
    expect(r.skipped[0].reason).not.toContain('not linted');
  });

  it('refuses a path whose ANCESTOR is a symlink out of the worktree (lexical is not enough)', () => {
    // `evil/` is a symlink to a directory outside the worktree that holds a real
    // `x.sh`. `evil/x.sh` passes the lexical `startsWith` check but its canonical
    // path is outside — `realpathSync` must catch it, or the linter reads external
    // content and the trusted report certifies it.
    //
    // 日本語
    // `evil/` はワークツリー外のディレクトリ（本物の `x.sh` がある）へのシンボリックリンク。`evil/x.sh` は
    // 文字列上の `startsWith` チェックは通るが、正規化した実パスは外側にある。`realpathSync` で捕まえないと、
    // リンターが外部の内容を読み、信頼されたレポートがそれを証明してしまう。
    const outside = mkdtempSync(join(tmpdir(), 'sl-outside-'));
    writeFileSync(join(outside, 'x.sh'), '#!/bin/bash\nrm $X\n');
    symlinkSync(outside, join(dir, 'evil')); // dir/evil -> outside （dir/evil が外側を指す）
    const planPath = join(dir, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({ files: [{ path: 'evil/x.sh', kind: 'source' }] }),
    );
    const runner = () => {
      throw new Error('runner must not be called for a symlink-escaped path');
    };
    const r = runScriptLint({ plan: planPath, worktree: dir }, runner);
    rmSync(outside, { recursive: true, force: true });
    expect(r.checked).toEqual([]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].reason).toContain('outside the worktree');
    expect(r.skipped[0].reason).not.toContain('not linted');
  });
});

// 【補足】レポートに「どの diff に対して実行したか」を表す diffHash（diff ファイル内容の sha256）を刻むことを検証する。
// compose-review.ts 側は現在の diff を再ハッシュして比較し、一致しない（古い）レポートを拒否する。
// また `--diff` オプションで別の diff を与えた場合に、ハッシュと追加行の範囲の両方がそれに切り替わることも確認する。
describe('runScriptLint — the report is bound to the diff it ran against', () => {
  it('stamps the report with a sha256 of the plan diff (the freshness key)', () => {
    // This is the headline of the staleness guard: the report carries a hash of the
    // diff it reviewed, so `compose-review` can re-hash the plan's current diff and
    // reject a stale report. Content, not HEAD — correct for a PR and for local
    // uncommitted work alike. Drop the stamp and this fails; a stale report would
    // then certify new code.
    //
    // 日本語
    // これが古いレポート対策（staleness guard）の要: レポートはレビューした diff のハッシュを持つので、
    // `compose-review` は plan の現在の diff を再ハッシュして古いレポートを拒否できる。HEAD ではなく内容を使うので、
    // PR でもローカルの未コミット作業でも正しく働く。この刻印を外すとこのテストが失敗する。外したままだと、
    // 古いレポートが新しいコードを「チェック済み」と証明してしまう。
    const diff = 'diff --git a/x.sh b/x.sh\n@@ -0,0 +1 @@\n+rm $X\n';
    const diffPath = join(dir, 'pr.diff');
    writeFileSync(diffPath, diff);
    const { plan, worktree } = setup('x.sh', '#!/bin/bash\nrm $X\n', {
      hunks: [{ newStart: 1, newEnd: 1 }],
    });
    const planObj = JSON.parse(readFileSync(plan, 'utf8'));
    planObj.diffPathAbsolute = diffPath;
    writeFileSync(plan, JSON.stringify(planObj));

    const r = runScriptLint(
      { plan, worktree },
      shellcheckRunner([{ line: 1, code: 2086, level: 'info' }]),
    );
    const expected = createHash('sha256')
      .update(readFileSync(diffPath))
      .digest('hex');
    expect(r.diffHash).toBe(expected);
  });

  it('leaves diffHash undefined when the plan carries no readable diff', () => {
    // No `diffPathAbsolute` on the plan → nothing to hash. `compose-review` treats an
    // absent hash as unverifiable and fails closed, so undefined is the honest value.
    // （訳）plan に `diffPathAbsolute` が無い → ハッシュする対象が無い。`compose-review` はハッシュが無いと
    // 検証不能として fail-closed にするので、undefined が正直な値。
    const { plan, worktree } = setup('x.sh', '#!/bin/bash\nrm $X\n', {
      hunks: [{ newStart: 1, newEnd: 1 }],
    });
    const r = runScriptLint(
      { plan, worktree },
      shellcheckRunner([{ line: 1, code: 2086, level: 'info' }]),
    );
    expect(r.diffHash).toBeUndefined();
  });

  it('--diff overrides the plan diff for BOTH the hash and the added-line ranges', () => {
    // The re-anchor refresh channel (PR #16001 review): the plan stays fenced
    // at the old head while the lint recomputes against the new head's diff.
    // The old diff adds line 1 (the buggy line); the new diff adds line 2
    // instead — a finding on line 1 must read as pre-existing against the NEW
    // diff, and the report must hash the NEW diff, not the plan's.
    //
    // 日本語
    // 再アンカー（re-anchor）時の更新経路（PR #16001 のレビュー）: plan は古い head に固定されたまま、リントは新しい
    // head の diff に対して再計算する。古い diff は 1 行目（バグのある行）を追加し、新しい diff は代わりに 2 行目を追加する。
    // 1 行目の指摘は新しい diff に対しては既存のものと読まれねばならず、レポートは plan の diff ではなく新しい diff を
    // ハッシュしなければならない。
    const oldDiff = 'diff --git a/x.sh b/x.sh\n@@ -0,0 +1 @@\n+rm $X\n';
    const newDiff =
      'diff --git a/x.sh b/x.sh\n@@ -1,1 +1,2 @@\n #!/bin/bash\n+echo added\n';
    const oldPath = join(dir, 'old.diff');
    const newPath = join(dir, 'new.diff');
    writeFileSync(oldPath, oldDiff);
    writeFileSync(newPath, newDiff);
    const { plan, worktree } = setup('x.sh', '#!/bin/bash\nrm $X\n', {
      hunks: [{ newStart: 1, newEnd: 1 }],
    });
    const planObj = JSON.parse(readFileSync(plan, 'utf8'));
    planObj.diffPathAbsolute = oldPath;
    writeFileSync(plan, JSON.stringify(planObj));

    const r = runScriptLint(
      { plan, worktree, diff: newPath },
      shellcheckRunner([{ line: 1, code: 2086, level: 'info' }]),
    );
    const expected = createHash('sha256')
      .update(readFileSync(newPath))
      .digest('hex');
    expect(r.diffHash).toBe(expected);
    // Line 1 is NOT an added line of the new diff — the range override took.
    // （訳）1 行目は新しい diff の追加行ではない — 範囲の上書きが効いている。
    expect(r.checked[0].findings[0].inDiff).toBe(false);
    expect(r.ok).toBe(true);
  });

  it('--diff with an unreadable path leaves no hash (the gate fails closed)', () => {
    // 【補足】存在しない diff を渡したら diffHash は undefined。ゲート側はそれを「検証不能」として失敗扱いにする。
    const { plan, worktree } = setup('x.sh', '#!/bin/bash\nrm $X\n', {
      hunks: [{ newStart: 1, newEnd: 1 }],
    });
    const r = runScriptLint(
      { plan, worktree, diff: join(dir, 'does-not-exist.diff') },
      shellcheckRunner([{ line: 1, code: 2086, level: 'info' }]),
    );
    expect(r.diffHash).toBeUndefined();
  });

  it('an EMPTY refresh diff is a successful parse: no promotion from the old plan hunks', () => {
    // PR #16001 review, round 3, the maintainer's exact shape: the base already
    // carries SC2086 on line 3, the new head reverts the PR's only change, and
    // `git diff base newHead` is exactly zero bytes. The empty diff parses to
    // zero added ranges — a pre-existing finding must stay inDiff:false, not
    // fall back to the OLD plan's context-inclusive hunks and become a blocker
    // the gate accepts as fresh (the empty diff has a valid hash).
    //
    // 日本語
    // PR #16001 のレビュー、ラウンド 3 でメンテナーが示した形そのもの: ベースはすでに 3 行目に SC2086 を持ち、
    // 新しい head は PR の唯一の変更を元に戻しており、`git diff base newHead` はちょうど 0 バイト。空の diff は
    // 追加範囲ゼロとしてパースされる。既存の指摘は inDiff:false のままでなければならず、古い plan の
    // コンテキスト込み hunk にフォールバックしてブロッカーになってはいけない（空 diff にも有効なハッシュがあるので、
    // ゲートはそれを新鮮なレポートとして受け入れてしまう）。
    // 【補足】要点は「空文字列 = 読めなかった」と混同しないこと。空 diff は正常にパースされた結果である。
    const emptyDiff = join(dir, 'empty.diff');
    writeFileSync(emptyDiff, '');
    const { plan, worktree } = setup('x.sh', '#!/bin/bash\nset -e\nrm $X\n', {
      hunks: [{ newStart: 1, newEnd: 3 }], // old plan covers the buggy line （古い plan はバグ行を範囲に含む）
    });
    const r = runScriptLint(
      { plan, worktree, diff: emptyDiff },
      shellcheckRunner([{ line: 3, code: 2086, level: 'info' }]),
    );
    // sha256 of the empty string — a VALID hash, so the gate reads the report
    // as fresh; the classification is what must be right.
    // （訳）空文字列の sha256 — 有効なハッシュなので、ゲートはレポートを新鮮と読む。だから分類こそが正しくなければならない。
    expect(r.diffHash).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(r.checked[0].findings[0].inDiff).toBe(false);
    expect(r.ok).toBe(true);
  });

  it('a deletions-only refresh diff also adds nothing (parsed, zero additions)', () => {
    // 【補足】削除行（`-`）しかない diff も追加行ゼロとしてパースされ、古い plan の hunk に戻らないことを確認する。
    const delDiff = join(dir, 'del.diff');
    writeFileSync(
      delDiff,
      'diff --git a/x.sh b/x.sh\n@@ -1,2 +1 @@\n #!/bin/bash\n-rm $X\n',
    );
    const { plan, worktree } = setup('x.sh', '#!/bin/bash\n', {
      hunks: [{ newStart: 1, newEnd: 2 }],
    });
    const r = runScriptLint(
      { plan, worktree, diff: delDiff },
      shellcheckRunner([{ line: 1, code: 2086, level: 'info' }]),
    );
    expect(r.diffHash).toBeDefined();
    expect(r.checked[0].findings[0].inDiff).toBe(false);
    expect(r.ok).toBe(true);
  });
});

describe('runScriptLint — the merge-base sha fence is observable (M15)', () => {
  // The round-3 injection test asserted only that no config reached the
  // runner — an observable git's own option rejection produces too, so
  // deleting the hex guard survived the suite (mutation M15). These pin the
  // fence DIRECTLY: a non-hex merge base must never spawn git at all, while
  // a well-shaped (but nonexistent) one must — the guard, not git, is the
  // thing under test.
  //
  // 日本語
  // ラウンド 3 の注入テストは「設定が実行器に届かない」ことだけを確認していたが、それは git 自身のオプション拒否でも
  // 同じように観測される。そのため 16 進数チェックのガードを削除してもテストが通ってしまった（ミューテーション M15）。
  // こちらはガード（fence）を直接固定する: 16 進数でないマージベースは git を一切起動してはならず、形の正しい
  // （ただし存在しない）ものは起動しなければならない。検証対象は git ではなくガードそのもの。
  // 【補足】mergeBaseSha は plan 経由の外部入力。`--output=/tmp/pwned` のような値が `git show` の引数に入ると
  // オプションとして解釈され（引数インジェクション）、任意のファイルに書き込まれる恐れがある。
  // planWithBase はワークフローファイルの plan に mergeBaseSha を書き足すヘルパー、gitCalls は spawnSync の
  // 呼び出し履歴から git の呼び出しだけを抜き出すヘルパー。
  function planWithBase(base: unknown): { plan: string; worktree: string } {
    const { plan, worktree } = setup(
      '.github/workflows/ci.yml',
      'name: CI\non: push\njobs: {}\n',
      { hunks: [{ newStart: 1, newEnd: 3 }] },
    );
    const planObj = JSON.parse(readFileSync(plan, 'utf8'));
    planObj.mergeBaseSha = base;
    writeFileSync(plan, JSON.stringify(planObj));
    return { plan, worktree };
  }
  const okRunner: ToolRunner = () => ({ kind: 'ok', stdout: '[]' });
  const gitCalls = () =>
    vi.mocked(spawnSync).mock.calls.filter((c) => c[0] === 'git');

  it('a non-hex merge base never reaches git', () => {
    const { plan, worktree } = planWithBase('--output=/tmp/pwned');
    runScriptLint({ plan, worktree }, okRunner);
    expect(gitCalls()).toHaveLength(0);
  });

  it('a hex-shaped merge base DOES reach git (positive control)', () => {
    // 40 hex chars, no such object in the fixture's non-repo dir: git runs
    // and fails, the config degrades to {} — but the spawn happened, so a
    // mutation that deletes the guard cannot hide behind git's rejection.
    // （訳）40 桁の 16 進数だが、フィクスチャの（リポジトリでない）ディレクトリにそのオブジェクトは無い: git は起動して失敗し、
    // 設定は {} に縮退する。それでも spawn は起きているので、ガードを消すミューテーションが git の拒否の陰に隠れられない。
    const { plan, worktree } = planWithBase('a'.repeat(40));
    runScriptLint({ plan, worktree }, okRunner);
    expect(gitCalls()).toHaveLength(1);
    expect(gitCalls()[0][1]).toEqual([
      '-C',
      worktree,
      'show',
      `${'a'.repeat(40)}:.github/actionlint.yaml`,
    ]);
  });
});

describe('buildToolInvocation — config isolation (a PR config cannot suppress its own findings)', () => {
  // Each defence is load-bearing security: without it a PR can add a linter config
  // that silences the exact finding the gate blocks on. Asserted on the invocation
  // itself, so it holds with no binary installed and cannot regress silently.
  //
  // 日本語
  // 各防御はセキュリティ上欠かせない: これが無いと、PR がリンター設定を追加して、ゲートがブロックの根拠にする
  // まさにその指摘を黙らせられる。呼び出し内容（argv / env）そのものに対して検証するので、バイナリが無くても成立し、
  // 気付かないうちに退行することもない。
  // 【補足】buildToolInvocation() は spawn せずに「起動する引数と環境変数」だけを組み立てて返す関数。
  it('shellcheck runs with --norc, ignoring a PR-added .shellcheckrc', () => {
    // 【補足】`--norc` は .shellcheckrc を読まない指定。PR が `disable=SC2086` 等を書いた .shellcheckrc を足しても無視される。
    const { argv } = buildToolInvocation('shellcheck', '/w/x.sh');
    expect(argv).toContain('--norc');
  });

  it('actionlint disables the embedded integrations (the deferred portion must not depend on PATH)', () => {
    // `-shellcheck=` / `-pyflakes=` — the same form scripts/lint.js runs. With
    // them, the workflow-level checks give the same answer whether or not the
    // reviewer's machine happens to have shellcheck/pyflakes installed; the
    // shell portion is deferred uniformly. Drop them and a machine WITH
    // shellcheck starts emitting the run:-key-anchored diagnostics the split
    // exists to keep out of the gate.
    //
    // 日本語
    // `-shellcheck=` / `-pyflakes=`（scripts/lint.js と同じ形）。これがあれば、レビュアーのマシンにたまたま
    // shellcheck/pyflakes が入っているかどうかに関係なく、ワークフロー単位のチェックは同じ結果になり、シェル部分は
    // 一律に見送られる。外すと、shellcheck の入ったマシンでは `run:` キーに行番号が付いた診断が出始め、
    // それをゲートから締め出すための分割が意味を失う。
    const { argv } = buildToolInvocation('actionlint', '/w/ci.yml');
    expect(argv).toContain('-shellcheck=');
    expect(argv).toContain('-pyflakes=');
  });

  it('actionlint runs against a private neutral config, not the PR-added .github/actionlint.yaml', () => {
    // The PR #16001 review's Critical: without -config-file, actionlint
    // auto-loads the reviewed repo's config, and a PR-added ignore-all rule
    // suppresses every diagnostic. The argv must carry a private mkdtemp
    // config whose content is the explicit empty config — never a path inside
    // the reviewed tree, never a predictable tmpdir name.
    //
    // 日本語
    // PR #16001 レビューの Critical 指摘: -config-file が無いと actionlint はレビュー対象リポジトリの設定を自動で読み、
    // PR が追加した「すべて無視」ルールが全診断を抑止してしまう。argv には、中身が明示的な空設定である専用の
    // mkdtemp 設定ファイルを渡さねばならない。レビュー対象ツリー内のパスや、予測可能な tmpdir 名であってはならない。
    // 【補足】`mode & 0o777` で権限ビットだけを取り出し、親ディレクトリが 0700（所有者のみアクセス可）であることを確認。
    // 予測可能・他者書き込み可能な場所だと、攻撃者が先回りして設定ファイルを置ける。
    const { argv } = buildToolInvocation('actionlint', '/w/ci.yml');
    const ci = argv.indexOf('-config-file');
    expect(ci).toBeGreaterThanOrEqual(0);
    const cfg = argv[ci + 1];
    expect(readFileSync(cfg, 'utf8')).toBe('{}\n');
    expect(cfg).not.toBe(join(tmpdir(), 'actionlint.yaml'));
    if (process.platform !== 'win32') {
      expect(statSync(dirname(cfg)).mode & 0o777).toBe(0o700);
    }
  });

  it('actionlint private config holds the merge-base content when one is given', () => {
    // The trust boundary (round 3): the private file copies the BASE config —
    // maintainer-merged compatibility knowledge — never the head's. Different
    // base contents get different private files (the cache is content-keyed).
    //
    // 日本語
    // 信頼境界（ラウンド 3）: 専用ファイルにはベース側の設定（メンテナーがマージ済みの互換性知識）をコピーし、
    // head 側（PR 側）の設定は決して使わない。ベースの内容が違えば専用ファイルも別になる（キャッシュは内容をキーにする）。
    const base = "self-hosted-runner:\n  labels:\n    - 'ecs-qwen'\n";
    const { argv } = buildToolInvocation('actionlint', '/w/ci.yml', base);
    const cfg = argv[argv.indexOf('-config-file') + 1];
    expect(readFileSync(cfg, 'utf8')).toBe(base);
    const other = buildToolInvocation('actionlint', '/w/ci.yml', '{}\n');
    const cfg2 = other.argv[other.argv.indexOf('-config-file') + 1];
    expect(cfg2).not.toBe(cfg);
    expect(readFileSync(cfg2, 'utf8')).toBe('{}\n');
  });

  it('actionlint carries exactly the two trusted compatibility exceptions scripts/lint.js runs', () => {
    // Custom self-hosted runner labels (the ECS fleets this repo routes to)
    // and the environment.deployment schema lag (this repo's own workflows
    // use the key). Reviewer-controlled constants — the PR cannot add a third.
    //
    // 日本語
    // 独自のセルフホストランナーのラベル（このリポジトリが振り分ける ECS 群）と、environment.deployment の
    // スキーマ追従遅れ（このリポジトリ自身のワークフローがこのキーを使う）。レビュアー側が管理する定数なので、
    // PR が 3 つ目を追加することはできない。
    // 【補足】argv から `-ignore` の直後の要素を集めている。`.filter((a): a is string => ...)` は型ガード付きの
    // filter で、結果の型を (string | null)[] から string[] に絞り込む TypeScript の書き方。
    const { argv } = buildToolInvocation('actionlint', '/w/ci.yml');
    const ignores = argv
      .map((a, i) => (a === '-ignore' ? argv[i + 1] : null))
      .filter((a): a is string => a !== null);
    expect(ignores).toEqual([
      'label ".+" is unknown',
      'unexpected key "deployment" for "environment" section',
    ]);
  });

  // 【補足】SHELLCHECK_OPTS 環境変数は shellcheck にオプションを追加注入できるので、子プロセスの環境から取り除く。
  it('drops SHELLCHECK_OPTS from the env even when the process has a hostile one set', () => {
    const prev = process.env['SHELLCHECK_OPTS'];
    // 【補足】プロセスの環境変数を一時的に書き換え、finally で必ず元に戻す（他のテストへ漏らさないため）。
    process.env['SHELLCHECK_OPTS'] = '--severity=error'; // would hide info-level SC2086 （info レベルの SC2086 を隠してしまう設定）
    try {
      const { env } = buildToolInvocation('shellcheck', '/w/x.sh');
      expect(env['SHELLCHECK_OPTS']).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env['SHELLCHECK_OPTS'];
      else process.env['SHELLCHECK_OPTS'] = prev;
    }
  });

  it('isolates hadolint via --config pointing at a neutral (ignored: []) config', () => {
    // hadolint 2.14.0 reads `--config` (and a cwd `.hadolint.yaml`), NOT any env var,
    // so isolation must be on the CLI: a private config with no `ignored:` rules, so a
    // PR-added `.hadolint.yaml` cannot suppress findings. The content is a valid
    // `ignored: []` — an empty file would be rejected by `--config`.
    //
    // 日本語
    // hadolint 2.14.0 が読むのは `--config`（と cwd の `.hadolint.yaml`）であり、環境変数は読まない。だから隔離は
    // コマンドライン上で行う必要がある: `ignored:` ルールを持たない専用設定を渡し、PR が追加した `.hadolint.yaml` で
    // 指摘を抑止できないようにする。中身は有効な `ignored: []`。空ファイルは `--config` に拒否される。
    const { argv, env } = buildToolInvocation('hadolint', '/w/Dockerfile');
    const ci = argv.indexOf('--config');
    expect(ci).toBeGreaterThanOrEqual(0);
    expect(readFileSync(argv[ci + 1], 'utf8')).toBe('ignored: []\n');
    // and NOT via HADOLINT_CONFIG — the env channel the binary ignores
    // （訳）そして HADOLINT_CONFIG 経由ではない — バイナリが無視する環境変数の経路
    expect(env['HADOLINT_CONFIG']).toBeUndefined();
  });

  it('scrubs inherited HADOLINT_* vars so a reviewer env cannot suppress findings', () => {
    // hadolint 2.14 merges HADOLINT_IGNORE / HADOLINT_OVERRIDE_* / HADOLINT_CONFIG
    // from the env WITH --config. An inherited one must not reach the child (and this
    // is also what keeps the HADOLINT_CONFIG assertion above hermetic under CI).
    //
    // 日本語
    // hadolint 2.14 は環境変数の HADOLINT_IGNORE / HADOLINT_OVERRIDE_* / HADOLINT_CONFIG を --config と「合成」する。
    // 継承した値が子プロセスに届いてはいけない（これは、上の HADOLINT_CONFIG の検証を CI 環境に左右されない
    // 密閉（hermetic）なものに保つ役割も果たしている）。
    const saved: Record<string, string | undefined> = {};
    for (const k of ['HADOLINT_IGNORE', 'HADOLINT_CONFIG', 'HADOLINT_NOFAIL']) {
      saved[k] = process.env[k];
      process.env[k] = 'hostile';
    }
    try {
      const { env } = buildToolInvocation('hadolint', '/w/Dockerfile');
      expect(Object.keys(env).filter((k) => k.startsWith('HADOLINT_'))).toEqual(
        [],
      );
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('the --config path is a fresh 0700 mkdtemp path, not a predictable name', () => {
    // The config is a file hadolint READS, so a predictable path is a suppression
    // vector (plant an `ignored:` config there). It must live in a private 0700
    // mkdtemp dir, never a fixed `tmpdir()` name. Revert to a fixed name and the
    // 0700-parent assertion fails.
    //
    // 日本語
    // 設定は hadolint が「読む」ファイルなので、予測可能なパスは抑止の攻撃経路になる（そこに `ignored:` 設定を仕込める）。
    // 必ず専用の 0700 の mkdtemp ディレクトリに置き、固定の `tmpdir()` 名にはしない。固定名に戻すと、
    // 親ディレクトリが 0700 であるという検証が失敗する。
    const { argv } = buildToolInvocation('hadolint', '/w/Dockerfile');
    const cfg = argv[argv.indexOf('--config') + 1];
    expect(cfg).not.toBe(join(tmpdir(), 'qwen-review-hadolint-empty.yaml'));
    // POSIX mode bits only — Windows has no owner/group/other distinction.
    // （訳）POSIX の権限ビットのみ — Windows には所有者/グループ/その他の区別が無い。
    if (process.platform !== 'win32') {
      expect(statSync(dirname(cfg)).mode & 0o777).toBe(0o700);
    }
  });

  it('carries the spawn timeout as an asserted bound (not a buried literal)', () => {
    // The wall-clock bound `runTool` puts on the spawn. Drop it and a crafted script
    // that hangs a linter blocks the review until the outer CI job timeout.
    // （訳）`runTool` が spawn に課す実時間の上限（ここでは 120 秒）。外すと、リンターを固まらせるよう細工された
    // スクリプトが、外側の CI ジョブのタイムアウトまでレビューを止めてしまう。
    expect(buildToolInvocation('shellcheck', '/w/x.sh').timeoutMs).toBe(
      120_000,
    );
  });
});
