/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The two halves this command is made of, tested separately: the parsers (what
// counts as a Test Plan, what counts as a claim) and the rulings (what the tree
// says about each claim). The rulings are where a regression is expensive —
// every `contradicted` verdict becomes a note on someone's pull request, so the
// negative cases (a path that legitimately exists untouched, a count from a
// suite this review did not run) carry as much weight here as the positives.
// このコマンドを、Test Plan や主張を識別する解析と、ツリーの状態から各主張を判定する処理に分けて検証する。
// contradicted は必ず誰かの PR への指摘になる。
// 変更していない既存パスや、今回実行しなかったスイートの件数など、指摘すべきでない場合も同じ重みで扱う。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yargs, { type Argv } from 'yargs';

// The Aone half of the platform registry — mocked so the body-fetch routing
// tests never reach a real `a1`. importOriginal keeps parseRemoteUrl and the
// write-path exports the registry module re-exports untouched. The auth
// gate is mocked with it: the Aone route runs it before any fetch, and a
// real one would exec the machine's actual a1.
// プラットフォームレジストリの Aone 側をモックし、本文取得の振り分けテストで実際の a1 を起動しないようにする。
// importOriginal により parseRemoteUrl と再エクスポートする書き込み用の機能は実物を保つ。
// Aone が取得前に呼ぶ認証チェックも、マシン上の a1 を実行するのでモックする。
const { aoneFetchMetaMock, aoneEnsureAuthMock } = vi.hoisted(() => ({
  aoneFetchMetaMock: vi.fn(),
  aoneEnsureAuthMock: vi.fn(),
}));
vi.mock('./lib/platform/aone.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./lib/platform/aone.js')>();
  return {
    ...actual,
    aoneReader: {
      ...actual.aoneReader,
      getFetchMeta: aoneFetchMetaMock,
      ensureAuthenticated: aoneEnsureAuthMock,
    },
  };
});

// The gh seam — `gh` is the one export that reaches a real `gh pr view`, and
// it is a plain function on a frozen ESM namespace, so observing it needs a
// module mock rather than a spy. `...actual` is load-bearing: the handler
// harness below saves and restores the host through the REAL getGhHost /
// setGhHost, so mocking those would break it (and asserting on them would be
// a false red — the harness itself calls them).
// 実際に gh pr view を呼ぶエクスポートは gh だけ。
// 凍結された ESM 名前空間の通常の関数なので、呼び出しを観測するにはモジュールをモックする。
// 後のハンドラーのテストは実物の getGhHost と setGhHost でホストを保存・復元するため、…actual で引き継ぐ。
// これらをモックするとテストの準備が壊れ、呼び出しを禁じれば準備自体で失敗する。
const { ghCallMock } = vi.hoisted(() => ({
  ghCallMock: vi.fn(() => ''),
}));
vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/gh.js')>();
  return {
    ...actual,
    gh: ghCallMock,
  };
});

import {
  testPlanCommand,
  extractTestPlanSection,
  extractClaims,
  observedTestCounts,
  npmScriptOf,
  platformBodyFetcher,
  fetchPrBody,
  runTestPlan,
  type TestPlanClaim,
  type TestPlanArgs,
} from './test-plan.js';
import { getGhHost, setGhHost } from './lib/gh.js';
import type { BuildTestReport } from './build-test.js';

describe('extractTestPlanSection', () => {
  it('finds a `## Test Plan` heading and stops at the next same-level heading', () => {
    const s = extractTestPlanSection(
      '## Summary\n\nfixes it\n\n## Test Plan\n\n- ran `npm test`\n\n## Risk\n\nlow\n',
    );
    expect(s?.heading).toBe('## Test Plan');
    expect(s?.content).toBe('- ran `npm test`');
  });

  it('keeps sub-headings deeper than its own level', () => {
    const s = extractTestPlanSection(
      '## Test Plan\n\n### Unit\n\n`npm test`\n\n### E2E\n\nmanual\n\n## Risk\n\nlow',
    );
    expect(s?.content).toContain('### Unit');
    expect(s?.content).toContain('### E2E');
    expect(s?.content).not.toContain('## Risk');
  });

  it('stops at a HIGHER-level heading too', () => {
    const s = extractTestPlanSection(
      '### Test Plan\n\nran it\n\n## Risk\n\nlow',
    );
    expect(s?.content).toBe('ran it');
  });

  it('accepts the bold form and the Chinese headings', () => {
    expect(
      extractTestPlanSection('**Test Plan**\n\nran it\n\n**Risk**\n\nlow')
        ?.content,
    ).toBe('ran it');
    expect(
      extractTestPlanSection('## 测试计划\n\n跑了 `npm test`')?.content,
    ).toBe('跑了 `npm test`');
  });

  it('does not end the section on a `#` inside a fenced block', () => {
    // The regression this guards: a repro script's shebang read as a heading,
    // truncating the Test Plan to its first line.
    // 再現スクリプトのシバンを見出しと解釈し、Test Plan が先頭行で切れる不具合の再発を防ぐ。
    const s = extractTestPlanSection(
      '## Test Plan\n\n```bash\n#!/usr/bin/env bash\n# build first\nnpm run build\n```\n\ndone\n\n## Risk\n\nlow',
    );
    expect(s?.content).toContain('npm run build');
    expect(s?.content).toContain('done');
    expect(s?.content).not.toContain('low');
  });

  it('tracks fence markers: a ``` line inside a ~~~ fence does not close it', () => {
    const s = extractTestPlanSection(
      '## Test Plan\n\n~~~\n```\n# still fenced\nnpm test\n```\n~~~\n\nafter\n\n## Risk\n\nlow',
    );
    expect(s?.content).toContain('after');
    expect(s?.content).not.toContain('low');
  });

  it('finds a heading whose name is PREFIXED, not anchored', () => {
    // This repo's own PR template writes `## Reviewer Test Plan`. An anchored
    // pattern found neither it nor `## Reviewer 测试计划`, so the command
    // reported "no Test Plan section" on exactly the PRs it was built for.
    // このリポジトリ自身のPRテンプレートの見出しは「Reviewer Test Plan」。
    // 見出しの先頭に固定したパターンではこれも「Reviewer 测试计划」も見つからず、対象として想定したPRで「テスト計画の節がない」と報告していた。
    expect(
      extractTestPlanSection('## Reviewer Test Plan\n\nran it')?.content,
    ).toBe('ran it');
    expect(
      extractTestPlanSection('## Reviewer 测试计划\n\n跑了它')?.content,
    ).toBe('跑了它');
    expect(
      extractTestPlanSection('## Manual QA / Testing\n\nran it')?.content,
    ).toBe('ran it');
  });

  it('scans a hostile unclosed-bold line in linear time', () => {
    // Reviewed live on this PR: the old bold pattern backtracked
    // catastrophically (3.2s at 3,000 spaces) on `**` + whitespace with no
    // closer — a line an untrusted PR body controls. A regression here does
    // not fail an assertion; it hangs the test into vitest's timeout.
    const hostile = `## Summary\n\n**${' '.repeat(50_000)}\nplain text`;
    expect(extractTestPlanSection(hostile)).toBeNull();
  });

  it('does not end the section on a spaceless # line (ATX rule)', () => {
    // `#8176`, `#tag`, an unfenced `#!/bin/bash` are prose, not headings.
    // #8176、#tag、コードフェンスの外の #!/bin/bash は通常の本文として扱う。
    const s = extractTestPlanSection(
      '## Test Plan\n\nsee #8176\n#!/usr/bin/env bash\nmore\n### done here\n\n## Risk\n\nx',
    );
    expect(s?.content).toContain('#!/usr/bin/env bash');
    expect(s?.content).toContain('more');
    expect(s?.content).not.toContain('## Risk');
  });

  it('returns null when there is no Test Plan section', () => {
    expect(extractTestPlanSection('## Summary\n\njust a change')).toBeNull();
  });
});

describe('extractClaims', () => {
  it('picks commands and paths out of code spans', () => {
    const claims = extractClaims(
      'Ran `npm run build` and `npm test --workspace=packages/cli`.\nAdded `packages/cli/src/a.test.ts`.',
    );
    expect(claims).toContainEqual({ kind: 'command', text: 'npm run build' });
    expect(claims).toContainEqual({
      kind: 'command',
      text: 'npm test --workspace=packages/cli',
    });
    expect(claims).toContainEqual({
      kind: 'path',
      text: 'packages/cli/src/a.test.ts',
    });
  });

  it('reads fenced blocks, stripping prompts and trailing comments', () => {
    const claims = extractClaims(
      '```bash\n$ npm run lint   # should be clean\n```',
    );
    expect(claims).toContainEqual({ kind: 'command', text: 'npm run lint' });
  });

  it('emits ONE count claim for one statement, not one per overlapping pattern', () => {
    const claims = extractClaims('All 471 tests passed.').filter(
      (c) => c.kind === 'count',
    );
    expect(claims).toHaveLength(1);
    expect(claims[0].text).toBe('471 tests passed');
  });

  it('does not extract a Test Files file-count line as a test-count claim', () => {
    // A pasted vitest summary nests 'Test Files  3 passed (3)' above
    // 'Tests  157 passed (157)'. The file-count line must not produce a
    // count claim — it would always 'differs' against the real test count.
    // 貼り付けた vitest の集計では Test Files の3ファイルと Tests の157テストが別々の行に並ぶ。
    // ファイル数を主張として拾えば、実際のテスト数と比較して毎回 differs になってしまう。
    const claims = extractClaims(
      'Test Files  3 passed (3)\n     Tests  157 passed (157)',
    ).filter((c) => c.kind === 'count');
    expect(claims).toHaveLength(1);
    expect(claims[0].text).toContain('157');
  });

  it('does not extract the MIXED file-count shape either', () => {
    // The shape a runner prints the moment any file fails — which is when a
    // summary actually gets pasted into a Test Plan. The label is no longer
    // adjacent to the number it qualifies, so an adjacency rule lets `44`
    // through as a test count and the note reads `claimed 44, observed 1323`.
    // ファイルが1つでも失敗すると、実行結果はこの形式になる。
    // 集計を計画に貼るのはまさにこういうときで、ラベルと数値は隣接しなくなる。
    // 隣接だけで判断すると44ファイルをテスト数として拾い、「申告44件、観測1323件」と報告してしまう。
    const claims = extractClaims(
      'Test Files  1 failed | 44 passed (45)\n     Tests  2 failed | 1323 passed (1325)',
    ).filter((c) => c.kind === 'count');
    expect(claims.map((c) => c.text)).toEqual(['1323 passed']);
  });

  it('does not extract jest Test Suites counts as test counts', () => {
    // Same rule, jest's spelling: every number after the label counts suites.
    // Jest の表記でも規則は同じ。
    // ラベル以降の数値はすべてスイートの件数。
    const claims = extractClaims(
      'Test Suites: 1 failed, 44 passed, 45 total\nTests:       2 failed, 1323 passed, 1325 total',
    ).filter((c) => c.kind === 'count');
    expect(claims.map((c) => c.text)).toEqual(['1323 passed']);
  });

  it('keeps a bare count on a line that never named files', () => {
    // The mask is per-line: blanking to end of line must not swallow a
    // legitimate count that follows on the NEXT one.
    // マスクの範囲はその行の末尾まで。
    // 次の行にある正当な件数は残す。
    const claims = extractClaims('Test Files  3 passed\n471 passed').filter(
      (c) => c.kind === 'count',
    );
    expect(claims.map((c) => c.text)).toEqual(['471 passed']);
  });

  it('emits one claim per distinct count', () => {
    const claims = extractClaims(
      'core: 1135 passed, desktop: 41 passed',
    ).filter((c) => c.kind === 'count');
    expect(claims.map((c) => c.text)).toEqual(['1135 passed', '41 passed']);
  });

  it('reads a count stated in the future tense', () => {
    // `expect all four files and 471 tests to pass` — the shape PR #8176 used,
    // and the claim this command exists to check.
    // PR #8176 では、4ファイルすべてと471テストの合格を見込むという形で書かれた。
    // このコマンドが確認したい主張に当たる。
    const claims = extractClaims(
      'expect all four files and 471 tests to pass',
    ).filter((c) => c.kind === 'count');
    expect(claims.map((c) => c.text)).toEqual(['471 tests to pass']);
  });

  it('reads comma-grouped thousands as the full count', () => {
    // "2,239 passed" is a claim of 2239 — `\b(\d+)` claimed the tail after the
    // last comma and the review carried a false `239 passed` note (PR #12250).
    // 「2,239 passed」は2239件を示す。
    // 従来のパターンは最後のカンマ以降を拾い、レビューで「239 passed」と誤って報告していた（PR #12250）。
    const claims = extractClaims(
      '2,239 passed\nexpect 1,234 tests to pass\nTests: 12,345 passed',
    ).filter((c) => c.kind === 'count');
    // Claim order is pattern order (future-tense, runner-summary, bare), not
    // position order — the overlap claim keeps one statement to one claim.
    // 主張は出現順ではなく、未来形、ランナー集計、数値のみのパターン順に並ぶ。
    // 重なる範囲を処理済みにして、1文を1件の主張として数える。
    expect(claims.map((c) => c.text)).toEqual([
      '1,234 tests to pass',
      'Tests: 12,345 passed',
      '2,239 passed',
    ]);
  });

  it('does not read a comma-grouped PR number as a count', () => {
    // The grouped count is claimed whole; the PR number next to it is not
    // (red before the fix: the count claimed as `239 passed`). A `#`-prefixed
    // reference beside the pass word is not a count either (`#13,881`).
    // 桁区切り付きの件数全体を拾い、隣の PR 番号を除く。
    // 修正前は239件として失敗した。
    // 合格を表す語の隣でも、#13,881 のような参照は件数に含めない。
    const claims = extractClaims('See PR 1,234 — 2,239 passed').filter(
      (c) => c.kind === 'count',
    );
    expect(claims.map((c) => c.text)).toEqual(['2,239 passed']);
    expect(
      extractClaims('CI on #13,881 passed').filter((c) => c.kind === 'count'),
    ).toEqual([]);
  });

  it('does not claim the tail of a malformed grouped number', () => {
    // The lookbehind is the guard: without it `1,23 passed` claims
    // `23 passed` at the comma's word boundary. The future-tense pattern
    // carries the same guard (deleting it there alone otherwise greens).
    // 後読み条件を外すと、不正な桁区切りの後ろだけを拾い、1,23 passed を23件として数える。
    // 未来形のパターンにも同じ条件が必要で、そちらだけを削っても他の検証は通ってしまう。
    expect(
      extractClaims('1,23 passed').filter((c) => c.kind === 'count'),
    ).toEqual([]);
    expect(
      extractClaims('1,2345 passed').filter((c) => c.kind === 'count'),
    ).toEqual([]);
    expect(
      extractClaims('1,23 tests to pass').filter((c) => c.kind === 'count'),
    ).toEqual([]);
    expect(
      extractClaims('1,2345 specs to pass').filter((c) => c.kind === 'count'),
    ).toEqual([]);
  });

  it('does not glue a count onto the tail of a preceding numeric token', () => {
    // A numeric token joins its digits with punctuation — a timestamp `:`,
    // a date `-`, a version `.`, a ratio `/`, a sum `+`; the grouped
    // alternative would otherwise open a new group there (`30,471`). The
    // lookbehind keys on a digit before any separator, so these stay silent —
    // fail-closed beats a fabricated figure.
    // 時刻のコロン、日付のハイフン、バージョンのピリオド、比のスラッシュ、和のプラス記号は、1つの数値表現の中の数字をつなぐ。
    // 区切り直前が数字かを後読みで確認し、その途中から30,471などを件数として拾わない。
    // 確かめられない件数は報告しない。
    expect(
      extractClaims('2026-10-11T12:00:30,471 passed').filter(
        (c) => c.kind === 'count',
      ),
    ).toEqual([]);
    expect(
      extractClaims('2026-10-11,471 passed').filter((c) => c.kind === 'count'),
    ).toEqual([]);
    expect(
      extractClaims('1.5,239 passed').filter((c) => c.kind === 'count'),
    ).toEqual([]);
    expect(
      extractClaims('2,239/2,500 passed').filter((c) => c.kind === 'count'),
    ).toEqual([]);
    expect(
      extractClaims('12/30,471 passed').filter((c) => c.kind === 'count'),
    ).toEqual([]);
    expect(
      extractClaims('ratio 3/4,471 passed').filter((c) => c.kind === 'count'),
    ).toEqual([]);
    expect(
      extractClaims('1,239+2,500 passed').filter((c) => c.kind === 'count'),
    ).toEqual([]);
  });

  it('still reads a count after an unspaced separator comma', () => {
    // `1 failed,471 passed` — the comma is a segment separator, not a
    // grouping comma; `observedTestCounts` reads the same line, so the claim
    // side must not go silent on it. A letter before the separator is the
    // other half of the guard's pass case (`Tests:2,239`).
    // 1 failed,471 passed のカンマは集計項目の区切り。
    // observedTestCounts もこの行を読むので、主張側でも件数を拾う。
    // Tests:2,239 のように区切り直前が文字の場合も通す。
    const claims = extractClaims('Tests: 1 failed,471 passed').filter(
      (c) => c.kind === 'count',
    );
    expect(claims.map((c) => c.text)).toEqual(['471 passed']);
    expect(
      extractClaims('Tests:2,239 passed')
        .filter((c) => c.kind === 'count')
        .map((c) => c.text),
    ).toEqual(['2,239 passed']);
  });

  it('pulls path arguments out of a repro command', () => {
    const claims = extractClaims(
      '```bash\nnpx vitest run src/a.test.ts src/b.test.ts\n```',
    );
    expect(claims).toContainEqual({ kind: 'path', text: 'src/a.test.ts' });
    expect(claims).toContainEqual({ kind: 'path', text: 'src/b.test.ts' });
  });

  it('resolves a repro command path against its leading `cd`', () => {
    // Unresolved, `src/telemetry/loggers.test.ts` does not exist at the repo
    // root and every one of these becomes a false `contradicted` note.
    // 基準ディレクトリを解決しなければ、リポジトリ直下には src/telemetry/loggers.test.ts がないため、すべて誤って contradicted になる。
    const claims = extractClaims(
      '`cd packages/core && npx vitest run src/telemetry/loggers.test.ts`',
    );
    // The cd TARGET is claimed (running `cd` proves the dir must exist) —
    // filtered only through the static exclusion list, not the evidence bar.
    // cd を実行するには移動先が存在しなければならないので、移動先自体も主張になる。
    // ここでは静的な除外リストだけを適用し、パスとみなす追加の根拠は要求しない。
    expect(claims).toContainEqual({ kind: 'path', text: 'packages/core' });
    expect(claims).toContainEqual({
      kind: 'path',
      text: 'packages/core/src/telemetry/loggers.test.ts',
    });
    expect(claims).not.toContainEqual({
      kind: 'path',
      text: 'src/telemetry/loggers.test.ts',
    });
  });

  it('excludes a cd base under .qwen/ or build output from path claims', () => {
    // The cd base is a directory the Test Plan tells the reader to CREATE
    // (.qwen/) or gitignored build output (dist/) — absent at the reviewed
    // commit by construction, the same exclusion isPathClaim applies to tokens.
    // cd の基準は、計画に作成を指示された .qwen/ や、Git の追跡対象外のビルド出力 dist/。
    // いずれも対象コミットに最初から存在しないため、isPathClaim がトークンに適用するものと同じ除外規則を使う。
    const qwen = extractClaims('`cd .qwen/tmp/review-pr-9 && npm test`');
    expect(qwen.filter((c) => c.kind === 'path')).toEqual([]);

    const dist = extractClaims('`cd dist/foo && npm test`');
    expect(dist.filter((c) => c.kind === 'path')).toEqual([]);
  });

  it('still extracts a normal cd base as a path claim', () => {
    const claims = extractClaims(
      '`cd packages/core && npx vitest run src/a.test.ts`',
    );
    expect(claims).toContainEqual({ kind: 'path', text: 'packages/core' });
  });

  it('extracts no path from a `cd` shape it cannot resolve', () => {
    // Rather than guess a base and file a wrong note.
    // 基準を推測して誤った指摘を出さないため。
    expect(
      extractClaims(
        '`for d in a b; do cd $d && npx vitest run src/x.test.ts; done`',
      ),
    ).toEqual([]);
  });

  it('does not read a Test FILES summary as a test-count claim', () => {
    expect(
      extractClaims('Test Files  45 passed (45)').filter(
        (c) => c.kind === 'count',
      ),
    ).toEqual([]);
    expect(
      extractClaims('Tests  100 passed').filter((c) => c.kind === 'count'),
    ).toHaveLength(1);
  });

  it('does not read prose inside a quoted argument as a path', () => {
    // `-t 'covers write/edit tools'` is a test-name filter, not a path claim.
    // -t の引用符内にある covers write/edit tools はテスト名のフィルターで、パスについての主張に含めない。
    const claims = extractClaims(
      "`npx vitest run src/a.test.ts -t 'covers write/edit tools'`",
    );
    expect(claims).toContainEqual({ kind: 'path', text: 'src/a.test.ts' });
    expect(
      claims
        .filter((c) => c.kind === 'path')
        .some((c) => c.text.includes('write/edit')),
    ).toBe(false);
  });

  it('bails on path-rebasing flags like --root, as it does on cd', () => {
    // `--root ./integration-tests` rebases relative paths like `cd` does;
    // resolving them against the repo root files false `contradicted` notes.
    // --root ./integration-tests は cd と同様に相対パスの基準を変える。
    // リポジトリ直下から解決すると誤って contradicted になる。
    const claims = extractClaims(
      '`npx vitest run --root ./integration-tests sdk-typescript/perm.test.ts`',
    );
    expect(
      claims
        .filter((c) => c.kind === 'path')
        .some((c) => c.text.includes('sdk-typescript')),
    ).toBe(false);
  });

  it('bails on the inline --root=./dir form too, not only --root ./dir', () => {
    // The inline `=` form rebases paths exactly like the spaced one; before this
    // bail it extracted them as repo-root-relative and filed false `contradicted`.
    // イコールでつなぐ指定でも、空白で区切る場合と同様にパスの基準が変わる。
    // ここで処理を打ち切る以前はリポジトリ直下からの相対パスと解釈して、誤って contradicted にしていた。
    const claims = extractClaims(
      '`npx vitest run --root=./integration-tests src/b.test.ts`',
    );
    expect(
      claims
        .filter((c) => c.kind === 'path')
        .some((c) => c.text.includes('src/b.test.ts')),
    ).toBe(false);
  });

  it('still reads a positional path after an inline --flag=value', () => {
    // `--reporter=verbose` carries its value in the same token and does NOT
    // consume the next one, so the file after it is still a path claim. The old
    // skip treated it as the flag's value and silently dropped the path.
    // --reporter=verbose は同じトークンの中で値を指定しているので、次のファイルはパスの主張になる。
    // 以前はそのファイルをフラグの値として読み飛ばし、報告から落としていた。
    const claims = extractClaims(
      '`npx vitest run --reporter=verbose src/a.test.ts`',
    );
    expect(claims).toContainEqual({ kind: 'path', text: 'src/a.test.ts' });
  });

  it('does not read a bare parenthesised number as a count', () => {
    expect(
      extractClaims('Follows up on (#8176).').filter((c) => c.kind === 'count'),
    ).toEqual([]);
  });

  it('does not treat prose or a bare word in backticks as a path or command', () => {
    expect(extractClaims('The `status` field is now authoritative.')).toEqual(
      [],
    );
  });

  it('skips unified-diff headers pasted into the Test Plan', () => {
    // The template's Evidence section invites pasting diffs; their a/ b/
    // prefixes are not path claims about the reviewed tree.
    // テンプレートの Evidence 節には差分を貼れる。
    // その a/ と b/ の接頭辞はレビュー対象ツリーのパスを表す主張には含めない。
    const claims = extractClaims(
      [
        '```diff',
        'diff --git a/packages/cli/src/foo.ts b/packages/cli/src/foo.ts',
        '--- a/packages/cli/src/foo.ts',
        '+++ b/packages/cli/src/foo.ts',
        '@@ -1,3 +1,4 @@',
        '+added line',
        '```',
      ].join('\n'),
    );
    expect(claims.filter((c) => c.kind === 'path')).toEqual([]);
  });

  it('does not extract a gitignored build-output path as a claim', () => {
    // dist/ is absent at the reviewed commit by construction — a Test Plan
    // naming it is telling the reader to build, not claiming the commit ships it.
    // dist/ はビルドで作るため、対象コミットにはもともと存在しない。
    // 計画に名前があれば読者にビルドを促しているのであって、コミットへの同梱を主張してはいない。
    const claims = extractClaims(
      'Run `node packages/cli/dist/index.js --yolo`',
    );
    expect(
      claims
        .filter((c) => c.kind === 'path')
        .some((c) => c.text.includes('dist/')),
    ).toBe(false);
  });
});

describe('observedTestCounts', () => {
  const report = (outputs: string[]): BuildTestReport =>
    ({
      test: outputs.map((output) => ({
        command: 'npm test',
        exitCode: 0,
        seconds: 1,
        timedOut: false,
        output,
      })),
    }) as BuildTestReport;

  it('reads the vitest summary', () => {
    expect(
      observedTestCounts(report(['\n Tests  472 passed (472)\n'])),
    ).toEqual([472]);
  });

  it('reads the jest summary', () => {
    expect(
      observedTestCounts(report(['Tests:       12 passed, 12 total'])),
    ).toEqual([12]);
  });

  it('reads a summary interleaved with ANSI color codes', () => {
    // What a real color-enabled pipe delivers — the codes sit BETWEEN tokens,
    // so a token-level regex without the strip finds nothing. From a live
    // review of PR #8176.
    // 色付きのパイプが実際に返す形式。
    // 制御シーケンスはトークン間に入るため、先に取り除かないとトークンを対象とする正規表現では一致しない。
    // PR #8176 のレビューで確認した。
    expect(
      observedTestCounts(
        report([
          'Tests\x1b[2m  \x1b[22m\x1b[1m\x1b[31m3 failed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[1m\x1b[32m1132 passed\x1b[39m\x1b[22m (1135)',
        ]),
      ),
    ).toEqual([1132]);
  });

  it('reads a summary that also reports failures', () => {
    expect(
      observedTestCounts(report(['Tests  1 failed | 40 passed (41)'])),
    ).toEqual([40]);
  });

  it('reads comma-grouped thousands in a summary', () => {
    expect(observedTestCounts(report(['Tests  2,239 passed (2,239)']))).toEqual(
      [2239],
    );
    expect(
      observedTestCounts(
        report(['Tests:  1 failed, 2,239 passed, 2,240 total']),
      ),
    ).toEqual([2239]);
  });

  it('reads a grouped count in a non-passed summary segment', () => {
    // The segment class is widened too: a grouped `failed` count must not make
    // the whole line unparseable and silently drop the observed count.
    // 集計項目の数値にも桁区切りを許す。
    // 失敗数にカンマがあるだけで行全体の解析に失敗し、観測した件数が消えてはいけない。
    expect(
      observedTestCounts(
        report(['Tests  1,234 failed | 2,345 passed (3,579)']),
      ),
    ).toEqual([2345]);
  });

  it('reads a three-segment summary (failed | skipped | passed)', () => {
    expect(
      observedTestCounts(
        report(['Tests  2 failed | 3 skipped | 40 passed (45)']),
      ),
    ).toEqual([40]);
  });

  it('sums the summaries within one command and keeps commands separate', () => {
    expect(
      observedTestCounts(
        report([
          'Tests  10 passed (10)\nTests  5 passed (5)',
          'Tests  41 passed (41)',
        ]),
      ),
    ).toEqual([15, 41]);
  });

  it('returns nothing when there is no report and when no count was printed', () => {
    expect(observedTestCounts(null)).toEqual([]);
    expect(observedTestCounts(report(['no summary here']))).toEqual([]);
  });
});

describe('npmScriptOf', () => {
  it('reads the script name past `run` and past a workspace flag', () => {
    expect(npmScriptOf('npm run build')).toBe('build');
    expect(npmScriptOf('npm test --workspace=packages/cli')).toBe('test');
    expect(npmScriptOf('npm run test:unit')).toBe('test:unit');
  });

  it("never rules bun test against the scripts table — it is bun's built-in runner", () => {
    expect(npmScriptOf('bun test')).toBeNull();
    expect(npmScriptOf('bun run lint')).toBe('lint'); // the run form still rules（run 形式は引き続き判定する。）
  });

  it('bails on a CHAINED cd instead of joining against the first hop', () => {
    // `cd a && cd b && vitest run x.test.ts` once produced `a/x.test.ts`.
    // cd を2回つなぐ例では、以前は x.test.ts の場所を a/x.test.ts と誤認していた。
    expect(
      extractClaims('`cd a && cd packages/b && npx vitest run src/x.test.ts`'),
    ).toEqual([]);
  });

  it('closes a fence only on its own marker inside codeSpans', () => {
    // A ~~~ line inside a ``` block ended the span early — lines after it
    // fell OUT of the fence and were lost to span extraction entirely.
    // バッククォート3個のブロック内のチルダ3個で誤ってフェンスを閉じていた。
    // その後の行はブロックの外に出た扱いになり、抽出から漏れていた。
    const claims = extractClaims(
      '```bash\nnpx vitest run src/real.test.ts\n~~~\nnpx vitest run src/inside.test.ts\n```',
    );
    expect(claims).toContainEqual({ kind: 'path', text: 'src/real.test.ts' });
    // Still inside the ``` block, so still extracted:
    // まだバッククォートのブロック内なので、この行も抽出する。
    expect(claims).toContainEqual({ kind: 'path', text: 'src/inside.test.ts' });
  });

  it('is null for every npm builtin outside the run form and script aliases', () => {
    // The denylist knew four verbs; npm has ~fifty. Each of the rest became a
    // false `no package defines this script` on a correct Test Plan.
    // 拒否リストは4つの動詞しか扱わず、npm の組み込みは約50個ある。
    // それ以外の動詞では、正しい計画でもスクリプトを定義するパッケージがないと誤って指摘していた。
    for (const c of [
      'npm audit',
      'npm ls --workspaces',
      'npm pack',
      'npm publish --dry-run',
      'npm view qwen-code version',
      'npm outdated',
      'yarn add left-pad',
    ]) {
      expect(npmScriptOf(c)).toBeNull();
    }
    expect(npmScriptOf('npm test')).toBe('test'); // the aliases still rule（別名も引き続き判定する。）
    expect(npmScriptOf('npm run test:unit')).toBe('test:unit');
  });

  it('is null when a FLAG precedes the script — never a false script name', () => {
    // `--workspace` used to be the capture, and end-to-end that posted
    // `no package defines this script` on a correct Test Plan.
    // 以前は --workspace 自体をスクリプト名として拾い、正しい計画にスクリプトを定義するパッケージがないと指摘していた。
    expect(npmScriptOf('npm --workspace=packages/cli run build')).toBeNull();
    expect(npmScriptOf('npm -w packages/cli run test')).toBeNull();
    expect(npmScriptOf('yarn --cwd packages/cli build')).toBeNull();
  });

  it('is null for npm verbs that are not scripts, and for non-npm runners', () => {
    expect(npmScriptOf('npm ci')).toBeNull();
    expect(npmScriptOf('npm install')).toBeNull();
    expect(npmScriptOf('make build')).toBeNull();
  });

  it('does not truncate a run-less `yarn test:unit` to `test`', () => {
    // `\b` matched at the `:`, so a correct `test:unit` claim was ruled against
    // the wrong script; anchored to a full token, it falls through to unchecked.
    // コロンの位置で単語境界に一致し、正しい test:unit の主張を別のスクリプト名で判定していた。
    // トークン全体に一致させると、この場合は unchecked に進む。
    expect(npmScriptOf('yarn test:unit')).toBeNull();
    expect(npmScriptOf('pnpm test:e2e')).toBeNull();
    // The bare alias and the `run` form are unchanged.
    // 引数なしの別名と run を使う形式の扱いは従来どおり。
    expect(npmScriptOf('yarn test')).toBe('test');
    expect(npmScriptOf('yarn run test:unit')).toBe('test:unit');
  });
});

describe('runTestPlan', () => {
  let dir: string;

  const plan = (files: string[]) => {
    const p = join(dir, 'plan.json');
    writeFileSync(
      p,
      JSON.stringify({
        files: files.map((path) => ({ path, kind: 'source' })),
        diffPathAbsolute: join(dir, 'diff.txt'),
      }),
    );
    return p;
  };

  const run = (
    body: string,
    files: string[] = [],
    buildTest?: BuildTestReport,
  ) => {
    let btPath: string | undefined;
    if (buildTest) {
      btPath = join(dir, 'bt.json');
      writeFileSync(btPath, JSON.stringify(buildTest));
    }
    return runTestPlan(
      {
        plan: plan(files),
        pr: '1',
        repo: 'o/r',
        worktree: dir,
        buildTest: btPath,
      },
      () => body,
    );
  };

  const verdictOf = (claims: TestPlanClaim[], text: string) =>
    claims.find((c) => c.text === text)?.verdict;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qwen-test-plan-'));
    writeFileSync(join(dir, 'diff.txt'), 'diff');
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        workspaces: ['packages/*'],
        scripts: { build: 'tsc', test: 'vitest' },
      }),
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reports a missing Test Plan as absent, not as a finding', () => {
    const r = run('## Summary\n\nno plan here');
    expect(r.found).toBe(false);
    expect(r.claims).toEqual([]);
    expect(r.note).toMatch(/no Test Plan section/);
  });

  it('distinguishes a failed body fetch from an absent Test Plan', () => {
    const r = runTestPlan(
      { plan: plan([]), pr: '1', repo: 'o/r', worktree: dir },
      () => {
        throw new Error('gh: not authenticated');
      },
    );
    expect(r.found).toBe(false);
    expect(r.note).toMatch(/could not be fetched/);
    expect(r.note).toMatch(/not authenticated/);
  });

  it('binds the report to the diff it ran against', () => {
    expect(run('## Test Plan\n\nran it').diffHash).toMatch(/^[0-9a-f]{64}$/);
  });

  describe('path claims', () => {
    it('reproduces a path the diff changes', () => {
      const r = run('## Test Plan\n\nAdded `packages/cli/src/a.test.ts`', [
        'packages/cli/src/a.test.ts',
      ]);
      expect(verdictOf(r.claims, 'packages/cli/src/a.test.ts')).toBe(
        'reproduces',
      );
    });

    it('reproduces a path that exists but the diff does not touch', () => {
      // A Test Plan may legitimately say "ran the existing suite at X".
      // 計画には、既存スイートをあるパスで実行したという妥当な記載もある。
      mkdirSync(join(dir, 'packages/core/src'), { recursive: true });
      writeFileSync(join(dir, 'packages/core/src/old.test.ts'), '');
      const r = run('## Test Plan\n\nRan `packages/core/src/old.test.ts`');
      expect(verdictOf(r.claims, 'packages/core/src/old.test.ts')).toBe(
        'reproduces',
      );
    });

    it('contradicts a path that is in neither the diff nor the tree', () => {
      const r = run('## Test Plan\n\nAdded `packages/cli/src/ghost.test.ts`');
      const claim = r.claims.find(
        (c) => c.text === 'packages/cli/src/ghost.test.ts',
      );
      expect(claim?.verdict).toBe('contradicted');
      expect(claim?.observed).toBe('no such file or directory');
    });

    it('ignores a line suffix when resolving a path', () => {
      mkdirSync(join(dir, 'packages/cli/src'), { recursive: true });
      writeFileSync(join(dir, 'packages/cli/src/a.ts'), '');
      const r = run('## Test Plan\n\nSee `packages/cli/src/a.ts:42`');
      expect(verdictOf(r.claims, 'packages/cli/src/a.ts:42')).toBe(
        'reproduces',
      );
    });

    it('claims a slash token as a path only with EVIDENCE it is one', () => {
      // This PR's own Test Plan produced two false `contradicted` notes before
      // this bar: `QwenLM/qwen-code` (a --repo slug) and `.qwen/tmp/review-…`
      // (a path the reader is told to CREATE). A bare two-segment token with
      // no extension is a slug or a ref far more often than a directory.
      // この条件を導入する前は、この PR 自身の計画の --repo の値 QwenLM/qwen-code と、読者に作成を指示した .qwen/tmp/review-… を誤って contradicted と判定した。
      // 接頭辞や拡張子のない2要素は、ディレクトリよりリポジトリの識別名や Git 参照であることが多い。
      const r = run(
        '## Test Plan\n\nRun `gh pr view 1 --repo QwenLM/qwen-code`, ' +
          'check `origin/main`, create `.qwen/tmp/review-pr-1/x.json`, ' +
          'then read `packages/cli/` and `./run.sh`',
      );
      const texts = r.claims.map((c) => c.text);
      expect(texts).not.toContain('QwenLM/qwen-code'); // flag value AND slug（フラグの値かつリポジトリの識別名。）
      expect(texts).not.toContain('origin/main'); // ref, no extension（拡張子のない Git 参照。）
      expect(texts.some((t) => t.startsWith('.qwen/'))).toBe(false); // temp root（一時ディレクトリのルート。）
      expect(texts).not.toContain('packages/cli/'); // bare dir, no evidence（ディレクトリ名だけで、パスとみなせる根拠がない。）
      expect(texts).toContain('./run.sh'); // explicit ./ prefix qualifies（明示的な ./ があるのでパスとして扱う。）
    });

    it('does not claim the VALUE of a flag inside a repro command', () => {
      const r = run(
        '## Test Plan\n\n`docker compose -f infra/docker-compose.yml up`',
      );
      expect(r.claims.map((c) => c.text)).not.toContain(
        'infra/docker-compose.yml',
      );
    });

    it('does not rule on a path that escapes the repo root', () => {
      const r = run('## Test Plan\n\nWrote `../other/x.ts`');
      expect(verdictOf(r.claims, '../other/x.ts')).toBe('unchecked');
    });

    it('sheds no claims from a pasted unified diff in an Evidence block', () => {
      // The PR template invites pasting logs/diffs INSIDE the Test Plan;
      // `+++ b/<path>` once became a contradicted claim on a correct body.
      // PR テンプレートでは計画の中にログや差分を貼れる。
      // 以前は差分の +++ 行にある b/ 付きのパスまで主張と解釈し、正しい本文に contradicted を付けていた。
      const r = run(
        '## Test Plan\n\n```diff\ndiff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n```',
      );
      expect(r.claims).toEqual([]);
    });

    it('sheds no claim from a pasted diff BODY line with a path shape', () => {
      // `-packages/old/gone.ts` matched PATH_RE (its class admits -/+) and
      // ruled a false contradicted on a realistic pasted diff.
      // PATH_RE は先頭のプラス・マイナス記号を許すため、貼り付けた差分の削除行もパスに一致し、実際にあり得る差分で誤って contradicted を付けていた。
      const r = run(
        '## Test Plan\n\n```diff\ndiff --git a/s.ts b/s.ts\n--- a/s.ts\n+++ b/s.ts\n@@ -1,2 +1,2 @@\n-packages/old/gone.ts\n+packages/new/added.ts\n```',
      );
      expect(r.claims).toEqual([]);
    });

    it('a gitignored file that EXISTS still rules reproduces, and says which kind', () => {
      // build-test may have produced it earlier in this worktree; the ignore
      // guard only ever downgrades a would-be contradiction. The NOTE is the
      // part a reader acts on: an ignored file that is present is something
      // this run produced, not state at the reviewed commit, and collapsing
      // both cases onto one sentence retires that distinction silently.
      // この作業ツリーで先に build-test が生成していた可能性がある。
      // Git の除外設定を調べるのは、本来なら矛盾扱いになるものの判定を弱めるためだけ。
      // 読者が対応を決める根拠は説明文で、追跡対象外の生成物が手元にある場合と、コミットに含まれる場合とを同じ文にまとめると区別が伝わらない。
      execFileSync('git', ['init', '-q'], { cwd: dir });
      writeFileSync(join(dir, '.gitignore'), 'artifacts/\n');
      mkdirSync(join(dir, 'artifacts'), { recursive: true });
      writeFileSync(join(dir, 'artifacts/report.json'), '{}');
      const r = run('## Test Plan\n\nWrote `artifacts/report.json`');
      const claim = r.claims.find((c) => c.text === 'artifacts/report.json');
      expect(claim?.verdict).toBe('reproduces');
      expect(claim?.note).toContain('gitignored');
      expect(claim?.note).toContain('this run produced');
    });

    it('a TRACKED file that exists says it is state at the reviewed commit', () => {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src/kept.ts'), 'export {};\n');
      const r = run('## Test Plan\n\nSee `src/kept.ts`');
      const claim = r.claims.find((c) => c.text === 'src/kept.ts');
      expect(claim?.verdict).toBe('reproduces');
      expect(claim?.note).toBe(
        'exists at the reviewed commit (the diff does not change it)',
      );
    });

    it('sheds no claim at all for a well-known build directory', () => {
      // `dist/` is on the static exclusion list, so the claim never forms.
      // dist/ は静的な除外リストにあるため、主張自体が抽出されない。
      const r = run('## Test Plan\n\nRun `node dist/index.js`');
      expect(r.claims.find((c) => c.text === 'dist/index.js')).toBeUndefined();
    });

    it('rules a gitignored path OUTSIDE the static list unchecked', () => {
      // The check-ignore backstop covers ignored dirs the list cannot name.
      // リストに列挙しきれない除外ディレクトリは check-ignore で拾う。
      execFileSync('git', ['init', '-q'], { cwd: dir });
      writeFileSync(join(dir, '.gitignore'), 'artifacts/\n');
      const r = run('## Test Plan\n\nWrote `artifacts/report.json`');
      const claim = r.claims.find((c) => c.text === 'artifacts/report.json');
      expect(claim?.verdict).toBe('unchecked');
      expect(claim?.note).toContain('gitignored');
    });

    it('never extracts an absolute path as a repo claim', () => {
      // `/tmp/out/log.json` is a real thing to write in a Test Plan and is not
      // a statement about the repository — it must produce no claim at all.
      // /tmp/out/log.json は計画に実際に登場し得る出力先だが、リポジトリについての記述ではない。
      // 主張自体を生成しないことを確かめる。
      expect(extractClaims('Wrote `/tmp/out/log.json`')).toEqual([]);
    });
  });

  describe('command claims', () => {
    it('reproduces a script the manifests define', () => {
      const r = run('## Test Plan\n\nRan `npm run build`');
      expect(verdictOf(r.claims, 'npm run build')).toBe('reproduces');
    });

    it('finds a script defined by a workspace package, not just the root', () => {
      mkdirSync(join(dir, 'packages/cli'), { recursive: true });
      writeFileSync(
        join(dir, 'packages/cli/package.json'),
        JSON.stringify({ name: '@x/cli', scripts: { 'test:e2e': 'vitest' } }),
      );
      const r = run('## Test Plan\n\nRan `npm run test:e2e`');
      expect(verdictOf(r.claims, 'npm run test:e2e')).toBe('reproduces');
    });

    it('contradicts a script no package defines', () => {
      const r = run('## Test Plan\n\nRan `npm run test:ghost`');
      const claim = r.claims.find((c) => c.text === 'npm run test:ghost');
      expect(claim?.verdict).toBe('contradicted');
      expect(claim?.observed).toBe('no package defines this script');
    });

    it('reproduces a script defined only by a nameless-but-parseable member', () => {
      // A nameless member lands in `skipped`, but its manifest PARSES — the
      // scripts table is fully readable (scripts need no `name` to enumerate),
      // so the ruling uses the evidence it holds rather than declaring the
      // whole table unreadable.
      // 名前のないメンバーは skipped に入るが、マニフェストは解析できる。
      // スクリプトの列挙に name は不要で一覧をすべて読めるので、その証拠を判定に使う。
      mkdirSync(join(dir, 'packages/nameless'), { recursive: true });
      writeFileSync(
        join(dir, 'packages/nameless/package.json'),
        JSON.stringify({ scripts: { 'test:ghost': 'vitest' } }),
      );
      const r = run('## Test Plan\n\nRan `npm run test:ghost`');
      const claim = r.claims.find((c) => c.text === 'npm run test:ghost');
      expect(claim?.verdict).toBe('reproduces');
    });

    it('contradicts a fabricated script even when a nameless member exists', () => {
      // Every manifest parses — the script table is complete — so a positive
      // absence is sound; `unchecked` is reserved for genuinely unreadable
      // manifests.
      // 全マニフェストを解析できたので、スクリプト一覧は完全で、不在を確定できる。
      // unchecked は実際に読めないマニフェストがある場合に限る。
      mkdirSync(join(dir, 'packages/nameless'), { recursive: true });
      writeFileSync(
        join(dir, 'packages/nameless/package.json'),
        JSON.stringify({ scripts: { 'test:ghost': 'vitest' } }),
      );
      const r = run('## Test Plan\n\nRan `npm run test:nonexistent`');
      const claim = r.claims.find((c) => c.text === 'npm run test:nonexistent');
      expect(claim?.verdict).toBe('contradicted');
    });

    it('rules unchecked — not contradicted — when only an unreadable manifest could define the script', () => {
      // A manifest that does not PARSE proves nothing about its scripts, so
      // the ruling must not assert a positive absence from a table it was
      // told may be incomplete.
      // 解析できないマニフェストのスクリプトは分からない。
      // 不完全な可能性のある一覧から、スクリプトが存在しないとは断定しない。
      mkdirSync(join(dir, 'packages/broken'), { recursive: true });
      writeFileSync(join(dir, 'packages/broken/package.json'), '{ not json');
      const r = run('## Test Plan\n\nRan `npm run test:ghost`');
      const claim = r.claims.find((c) => c.text === 'npm run test:ghost');
      expect(claim?.verdict).toBe('unchecked');
      expect(claim?.note).toContain('packages/broken');
    });

    it('rules unchecked when the workspace globs use a shape the walker does not model', () => {
      // `packages/**` lands in NEITHER `packages` nor `skipped` — the table
      // may be silently incomplete, so a positive absence would be unsound.
      // packages/** は packages にも skipped にも入らない。
      // 欠落に気づかず不完全な一覧を使う可能性があるため、存在しないとは断定できない。
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'r',
          workspaces: ['packages/**'],
          scripts: { build: 'exit 0' },
        }),
      );
      mkdirSync(join(dir, 'packages/cli'), { recursive: true });
      writeFileSync(
        join(dir, 'packages/cli/package.json'),
        JSON.stringify({ name: '@x/cli', scripts: { 'test:unit': 'vitest' } }),
      );
      const r = run('## Test Plan\n\nRan `npm run test:unit`');
      expect(verdictOf(r.claims, 'npm run test:unit')).toBe('unchecked');
    });

    it('models ./-prefixed workspace globs like their bare form', () => {
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'r',
          workspaces: ['./packages/*'],
          scripts: { build: 'exit 0' },
        }),
      );
      mkdirSync(join(dir, 'packages/cli'), { recursive: true });
      writeFileSync(
        join(dir, 'packages/cli/package.json'),
        JSON.stringify({ name: '@x/cli', scripts: { 'test:unit': 'vitest' } }),
      );
      const r = run('## Test Plan\n\nRan `npm run test:unit`');
      expect(verdictOf(r.claims, 'npm run test:unit')).toBe('reproduces');
    });

    it("prefers this review's own exit code over the manifest lookup", () => {
      const bt = {
        build: [
          {
            command: 'npm run build',
            exitCode: 1,
            seconds: 3,
            timedOut: false,
            output: 'TS2307',
          },
        ],
        test: [],
      } as unknown as BuildTestReport;
      const r = run('## Test Plan\n\nRan `npm run build`', [], bt);
      const claim = r.claims.find((c) => c.text === 'npm run build');
      expect(claim?.verdict).toBe('contradicted');
      expect(claim?.observed).toBe('exit 1');
    });

    it("rules a clean exit from this review's own run as reproduces", () => {
      // The exit-1 case above pins one ternary arm; this pins the other, so a
      // swap of the two arms cannot pass both tests.
      // 上の終了コード1のケースで三項演算子の一方を、ここでもう一方を検証する。
      // 両者を入れ替えれば、両方のテストが通ることはない。
      const bt = {
        build: [
          {
            command: 'npm run build',
            exitCode: 0,
            seconds: 3,
            timedOut: false,
            output: '',
          },
        ],
        test: [],
      } as unknown as BuildTestReport;
      const r = run('## Test Plan\n\nRan `npm run build`', [], bt);
      const claim = r.claims.find((c) => c.text === 'npm run build');
      expect(claim?.verdict).toBe('reproduces');
      expect(claim?.observed).toBe('exit 0');
    });

    it("matches this review's workspace-scoped run of the plan's bare command", () => {
      // build-test runs `npm run build --workspace=...`; the plan names the bare
      // `npm run build`. An exact-string match misses it and falls through to the
      // manifest, which would report `reproduces` even though the build failed.
      // build-test はワークスペース指定付きの npm run build を実行し、計画には npm run build だけがある。
      // 文字列の完全一致では見逃してマニフェストの確認に進み、ビルドが失敗したのに reproduces になってしまう。
      const bt = {
        build: [
          {
            command: 'npm run build --workspace="packages/cli"',
            exitCode: 1,
            seconds: 3,
            timedOut: false,
            output: 'TS2307',
          },
        ],
        test: [],
      } as unknown as BuildTestReport;
      const r = run('## Test Plan\n\nRan `npm run build`', [], bt);
      const claim = r.claims.find((c) => c.text === 'npm run build');
      expect(claim?.verdict).toBe('contradicted');
      expect(claim?.observed).toBe('exit 1');
    });

    it('settles a test claim by a related run, read as the suite it stands in for', () => {
      const report = (exitCode: number, whole?: number) =>
        ({
          build: [],
          test: [
            ...(whole === undefined
              ? []
              : [
                  {
                    command: 'npm test --workspace="packages/core"',
                    exitCode: whole,
                    seconds: 3,
                    timedOut: false,
                    output: '',
                  },
                ]),
            {
              command:
                'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "src/a.ts"',
              exitCode,
              seconds: 3,
              timedOut: false,
              output: '',
            },
          ],
        }) as unknown as BuildTestReport;
      const claim = (text: string, bt: BuildTestReport) =>
        run(`## Test Plan\n\nRan \`${text}\``, [], bt).claims.find(
          (c) => c.text === text,
        );
      // A failed related run contradicts, alone or beside a green whole one.
      // 対象を絞った実行で失敗すれば、単独でも全体の成功結果と並んでいても contradicted になる。
      for (const bt of [report(1), report(1, 0)]) {
        expect(claim('npm test', bt)).toMatchObject({
          verdict: 'contradicted',
          observed: 'exit 1',
          note: 'this review ran the tests related to the diff (vitest related) and they failed',
        });
      }
      expect(
        claim('npm test --workspace="packages/cli"', report(1)),
      ).toMatchObject({ verdict: 'contradicted', observed: 'exit 1' });
      // A green one says it ran a part, never that it ran the suite.
      // 対象を絞った実行の成功から言えるのは、一部を実行したところまで。
      expect(claim('npm test', report(0))).toMatchObject({
        verdict: 'reproduces',
        observed: 'exit 0',
        note: 'this review ran only its tests related to the diff (vitest related), in packages/cli, and they passed',
      });
      expect(claim('npm test', report(0, 0))?.note).toBe(
        // The whole-suite run settled the claim: the narrowed run beside it
        // is not what the verdict rests on, so the note must not say it was.
        // 判定の根拠はスイート全体の実行。
        // 併記された絞り込み実行が根拠であるかのような説明を出してはいけない。
        'this review ran it',
      );
      // A claim no suite command settles is not one a related run settles.
      // どのスイートのコマンドでも判定できない主張を、関連テストだけの実行で判定することもできない。
      expect(claim('npm run test:e2e', report(1))?.note).not.toContain(
        'this review ran',
      );
      expect(
        claim('npm test --workspace="packages/other"', report(1))?.note,
      ).not.toContain('this review ran');
    });

    it('does not settle a claim by a related run that found no test', () => {
      // vitest related exits 0 when it collects nothing; that run executed no
      // test, so it certifies nothing about the claimed suite.
      // vitest related は収集対象が空でも終了コード0になる。
      // この実行ではテストが1件も走っておらず、申告されたスイートについて何も裏付けない。
      const bt = {
        build: [],
        test: [
          {
            command:
              'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "src/a.ts"',
            exitCode: 0,
            seconds: 3,
            timedOut: false,
            output: 'No test files found, exiting with code 0',
          },
        ],
      } as unknown as BuildTestReport;
      const claim = run('## Test Plan\n\nRan `npm test`', [], bt).claims.find(
        (c) => c.text === 'npm test',
      );
      expect(claim?.observed).toBeUndefined();
      expect(claim?.note).not.toContain('this review ran');
      expect(claim?.note).toBe('`test` is a defined script');
    });

    it('does not let an npm related run settle a pnpm or yarn claim', () => {
      // The review ran npm, not the claimed package manager: its exit code is
      // no evidence for `pnpm test` / `yarn test`.
      // レビューで実行したのは npm。
      // 別のパッケージマネージャーである pnpm test や yarn test の主張を、その終了コードで裏付けることはできない。
      const bt = {
        build: [],
        test: [
          {
            command:
              'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "src/a.ts"',
            exitCode: 0,
            seconds: 3,
            timedOut: false,
            output: '',
          },
        ],
      } as unknown as BuildTestReport;
      for (const claimText of ['pnpm test', 'yarn test']) {
        const claim = run(
          `## Test Plan\n\nRan \`${claimText}\``,
          [],
          bt,
        ).claims.find((c) => c.text === claimText);
        expect(claim?.note).not.toContain('this review ran');
        expect(claim?.observed).toBeUndefined();
        expect(claim?.note).toBe('`test` is a defined script');
      }
    });

    it('does not rule on a command killed by the deadline', () => {
      // A timeout is an infrastructure result, never a defect in the PR.
      // タイムアウトは実行基盤側の結果として扱い、PR の欠陥に数えない。
      const bt = {
        build: [
          {
            command: 'npm run build',
            exitCode: null,
            seconds: 120,
            timedOut: true,
            output: '',
          },
        ],
        test: [],
      } as unknown as BuildTestReport;
      const r = run('## Test Plan\n\nRan `npm run build`', [], bt);
      // Falls through to the manifest lookup, which defines `build`.
      // 続いてマニフェストを調べると build が定義されている。
      expect(verdictOf(r.claims, 'npm run build')).toBe('reproduces');
    });

    it('does not rule on a non-npm runner', () => {
      const r = run('## Test Plan\n\nRan `make check`');
      expect(verdictOf(r.claims, 'make check')).toBe('unchecked');
    });

    it('rules a bare command contradicted when ANY scoped run failed', () => {
      // build-test records one scoped command per package and does not stop on
      // failure; the first match could be the green package that sorted first,
      // stating the opposite of the authoritative `ok: false`.
      // build-test は各パッケージに対して個別のコマンドを記録し、失敗後も続行する。
      // 並び順で最初に一致したパッケージが成功しているだけかもしれず、それを使うと、全体の確定結果 ok: false と逆になる。
      const bt = {
        build: [],
        test: [
          {
            command: 'npm test --workspace="packages/a"',
            exitCode: 0,
            seconds: 1,
            timedOut: false,
            output: '',
          },
          {
            command: 'npm test --workspace="packages/b"',
            exitCode: 1,
            seconds: 1,
            timedOut: false,
            output: 'fail',
          },
        ],
      } as unknown as BuildTestReport;
      const r = run('## Test Plan\n\nRan `npm test`', [], bt);
      const claim = r.claims.find((c) => c.text === 'npm test');
      expect(claim?.verdict).toBe('contradicted');
      expect(claim?.observed).toBe('exit 1');
    });

    it('finds a root-only script when the root defines no build/test', () => {
      // `readRootPackage` returns null when the root has neither build nor test,
      // which used to drop a root-only `lint` and rule a correct claim contradicted.
      // ルートに build も test もないと readRootPackage は null を返す。
      // 以前はこれでルートにしかない lint が漏れ、正しい主張を矛盾扱いしていた。
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          workspaces: ['packages/*'],
          scripts: { lint: 'eslint .' },
        }),
      );
      mkdirSync(join(dir, 'packages/cli'), { recursive: true });
      writeFileSync(
        join(dir, 'packages/cli/package.json'),
        JSON.stringify({ name: '@x/cli', scripts: { build: 'tsc' } }),
      );
      const r = run('## Test Plan\n\nRan `npm run lint`');
      expect(verdictOf(r.claims, 'npm run lint')).toBe('reproduces');
    });
  });

  describe('count claims', () => {
    const withCounts = (...counts: number[]) =>
      ({
        build: [],
        test: counts.map((n) => ({
          command: 'npm test',
          exitCode: 0,
          seconds: 1,
          timedOut: false,
          output: `Tests  ${n} passed (${n})`,
        })),
      }) as unknown as BuildTestReport;

    it('says a differing count may come from a suite the review narrowed', () => {
      const bt = {
        build: [],
        test: [
          {
            command:
              'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "src/a.ts"',
            exitCode: 0,
            seconds: 3,
            timedOut: false,
            output: '      Tests  312 passed (312)',
          },
        ],
        relatedTests: ['packages/cli'],
      } as unknown as BuildTestReport;
      const claim = run(
        '## Test Plan\n\n1351 tests passed',
        [],
        bt,
      ).claims.find((c) => c.kind === 'count');
      expect(claim?.verdict).toBe('differs');
      expect(claim?.note).toContain(
        'in packages/cli, this review ran only the tests related to the diff',
      );
      // A related run the deadline killed printed no count, so it is not what
      // the differing number was measured against.
      // 期限切れで終了した関連テストの実行は件数を出していない。
      // 数値の差を測った根拠にはできない。
      const killed = run('## Test Plan\n\n1351 tests passed', [], {
        ...bt,
        test: [
          {
            command: 'npm test --workspace="packages/core"',
            exitCode: 0,
            seconds: 3,
            timedOut: false,
            output: '      Tests  472 passed (472)',
          },
          {
            command:
              'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "src/a.ts"',
            exitCode: null,
            seconds: 60,
            timedOut: true,
            output: '',
          },
        ],
      } as unknown as BuildTestReport).claims.find((c) => c.kind === 'count');
      expect(killed?.verdict).toBe('differs');
      expect(killed?.note).not.toContain('related to the diff');
    });

    it('says a matching count came from a narrowed run', () => {
      const bt = {
        build: [],
        test: [
          {
            command:
              'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "src/a.ts"',
            exitCode: 0,
            seconds: 3,
            timedOut: false,
            output: '      Tests  312 passed (312)',
          },
        ],
      } as unknown as BuildTestReport;
      const claim = run('## Test Plan\n\n312 tests passed', [], bt).claims.find(
        (c) => c.kind === 'count',
      );
      expect(claim?.verdict).toBe('reproduces');
      expect(claim?.note).toContain(
        'in packages/cli, this review ran only the tests related to the diff',
      );
    });

    it('renders the root suite as the root package, not a bare dot', () => {
      const bt = {
        build: [],
        test: [
          {
            command:
              'npm exec --workspace="packages/cli" --yes=false -- vitest related --run "src/a.ts"',
            exitCode: 0,
            seconds: 3,
            timedOut: false,
            output: '      Tests  312 passed (312)',
          },
          {
            command: 'npm exec --yes=false -- vitest related --run "a.ts"',
            exitCode: 0,
            seconds: 3,
            timedOut: false,
            output: '      Tests  9 passed (9)',
          },
        ],
      } as unknown as BuildTestReport;
      const claim = run(
        '## Test Plan\n\n1351 tests passed',
        [],
        bt,
      ).claims.find((c) => c.kind === 'count');
      expect(claim?.note).toContain('the root package');
      expect(claim?.note).not.toContain('in .,');
    });

    it('reproduces a count a suite in this review reported', () => {
      const r = run('## Test Plan\n\n471 tests passed', [], withCounts(471));
      expect(verdictOf(r.claims, '471 tests passed')).toBe('reproduces');
    });

    it('reproduces a comma-grouped claim against an ungrouped observed count', () => {
      // Runners print `2239`; humans paste `2,239`. Same number, same verdict.
      // ランナーは2239と出力し、人は2,239と貼り付ける。
      // 同じ数値なので判定は一致する。
      const r = run('## Test Plan\n\n2,239 passed', [], withCounts(2239));
      expect(verdictOf(r.claims, '2,239 passed')).toBe('reproduces');
    });

    it('reports a mismatch as `differs`, NOT as a contradiction', () => {
      // The whole point: 471 vs 472 may be two different suites, and this
      // command cannot tell. It must never become a blocker.
      // 471件と472件は別々のスイートの件数かもしれず、ここでは区別できない。
      // この差だけで承認を妨げない。
      const r = run('## Test Plan\n\n471 tests passed', [], withCounts(472));
      const claim = r.claims.find((c) => c.text === '471 tests passed');
      expect(claim?.verdict).toBe('differs');
      expect(claim?.observed).toBe('472 passed');
      expect(r.claims.some((c) => c.verdict === 'contradicted')).toBe(false);
    });

    it('is unchecked when no suite reported a count', () => {
      const r = run('## Test Plan\n\n471 tests passed');
      expect(verdictOf(r.claims, '471 tests passed')).toBe('unchecked');
    });
  });

  it('summarises the verdicts in its note', () => {
    const r = run(
      '## Test Plan\n\nAdded `src/ghost.ts`, ran `npm run build`, 9 tests passed',
    );
    expect(r.note).toMatch(/1 contradicted/);
    expect(r.note).toMatch(/1 reproduced/);
    expect(r.note).toMatch(/1 unchecked/);
  });
});

describe('platformBodyFetcher — the body fetch routes through the platform reader', () => {
  // The gap this closes: the body fetch used to be `gh pr view` always, so
  // on an Aone target the Test Plan went unchecked on EVERY run. Routed
  // through the reader, the MR description (already in the reader's fetch
  // metadata) backs it — no new API surface.
  // 以前は本文を常に gh pr view で取得し、Aone の計画は毎回未確認になっていた。
  // プラットフォーム別の読み取り処理に通し、すでに取得メタデータに入っている MR の説明を使えば、新しい API は不要。
  beforeEach(() => {
    aoneFetchMetaMock.mockReset();
    // A leaking throwing implementation (the refused-gate test below) would
    // arm every later fetcher construction in this file.
    // 後の認証拒否テストの例外を投げる実装を残すと、このファイルの以降の取得処理の生成でも引き続き例外を投げてしまう。
    aoneEnsureAuthMock.mockReset();
  });

  it('routes an Aone host at the reader: the MR description', () => {
    aoneFetchMetaMock.mockReturnValue({ body: '## Test Plan\n\nran it' });
    const fetcher = platformBodyFetcher('gitlab.alibaba-inc.com');
    expect(fetcher('maxcompute/odps_src', '29295886')).toBe(
      '## Test Plan\n\nran it',
    );
    expect(aoneFetchMetaMock).toHaveBeenCalledWith(
      29295886,
      'maxcompute/odps_src',
    );
  });

  it('the web host is Aone too — one platform under two host names', () => {
    aoneFetchMetaMock.mockReturnValue({ body: 'x' });
    expect(platformBodyFetcher('code.alibaba-inc.com')('g/p', '7')).toBe('x');
  });

  it('an absent description degrades to an empty body, not a fetch failure', () => {
    // An MR with no description is a legal shape — it reads as "no Test
    // Plan section", the same as a body-less PR on GitHub, never as a
    // failed fetch.
    // 説明のない MR も有効。
    // 本文のない GitHub PR と同じく「Test Plan 節なし」と扱い、取得失敗にはしない。
    aoneFetchMetaMock.mockReturnValue({});
    expect(platformBodyFetcher('gitlab.alibaba-inc.com')('g/p', '7')).toBe('');
  });

  it('refuses a malformed MR id before any platform call', () => {
    const fetcher = platformBodyFetcher('gitlab.alibaba-inc.com');
    expect(() => fetcher('g/p', 'not-a-number')).toThrow(TypeError);
    expect(() => fetcher('g/p', '0')).toThrow(TypeError);
    // Non-decimal spellings a bare `Number()` would admit — '0x10' is MR
    // 16, not an error; the decimal-shape gate refuses them all.
    // Number() は十進整数以外の表記も受け付け、たとえば 0x10 はエラーにならず MR 16 を指す。
    // 十進数字の形式チェックでこれらをすべて退ける。
    expect(() => fetcher('g/p', '0x10')).toThrow(TypeError);
    expect(() => fetcher('g/p', '1e3')).toThrow(TypeError);
    expect(() => fetcher('g/p', ' 7 ')).toThrow(TypeError);
    // A past-2^53 id would double-round to a DIFFERENT MR — isSafeInteger
    // (the pipeline's isDiffLine gate) rejects it instead.
    // 2^53 を超える ID は丸めで別の MR を指しかねない。
    // パイプラインの isDiffLine と同じく isSafeInteger で拒否する。
    expect(() => fetcher('g/p', '9007199254740993')).toThrow(TypeError);
    expect(aoneFetchMetaMock).not.toHaveBeenCalled();
  });

  it('routes a non-Aone host at the GitHub fetcher (behavior unchanged)', () => {
    expect(platformBodyFetcher('github.com')).toBe(fetchPrBody);
    // The GitHub arm keeps its historical degrade — no auth gate.
    // GitHub 側は従来どおり認証チェックを挟まず、失敗時は判定を弱める。
    expect(aoneEnsureAuthMock).not.toHaveBeenCalled();
  });

  it('runs the auth gate BEFORE any fetch — a refused gate throws at fetcher construction', () => {
    // Every other a1-backed flow gates first; a standalone invocation on a
    // missing/stale/logged-out a1 must fail with the actionable message,
    // not exit 0 into the generic "could not be fetched" note.
    // a1 を使うほかの処理と同様、最初に利用可能かを確認する。
    // 単独実行でも a1 が未導入、古い、未ログインのときは、対処方法を示して失敗する。
    // 終了コード0と一般的な取得失敗の説明だけで済ませない。
    aoneEnsureAuthMock.mockImplementation(() => {
      throw new Error('a1 CLI not found on PATH — install the `a1` CLI first.');
    });
    expect(() => platformBodyFetcher('gitlab.alibaba-inc.com')).toThrow(
      /a1 CLI not found on PATH/,
    );
    expect(aoneFetchMetaMock).not.toHaveBeenCalled();
  });

  it('passes the gate when the a1 is fresh and authed', () => {
    platformBodyFetcher('gitlab.alibaba-inc.com');
    expect(aoneEnsureAuthMock).toHaveBeenCalledTimes(1);
  });

  describe('end to end through runTestPlan', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'qwen-test-plan-aone-'));
      writeFileSync(join(dir, 'diff.txt'), 'diff');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const planFile = (files: string[]) => {
      const p = join(dir, 'plan.json');
      writeFileSync(
        p,
        JSON.stringify({
          files: files.map((path) => ({ path, kind: 'source' })),
          diffPathAbsolute: join(dir, 'diff.txt'),
        }),
      );
      return p;
    };

    it('rules on an MR description exactly as it rules on a PR body', () => {
      aoneFetchMetaMock.mockReturnValue({
        body: '## Test Plan\n\nAdded `packages/cli/src/a.test.ts`',
      });
      const r = runTestPlan(
        {
          plan: planFile(['packages/cli/src/a.test.ts']),
          pr: '29295886',
          repo: 'maxcompute/odps_src',
          worktree: dir,
        },
        platformBodyFetcher('gitlab.alibaba-inc.com'),
      );
      expect(r.found).toBe(true);
      expect(r.claims).toHaveLength(1);
      expect(r.claims[0].verdict).toBe('reproduces');
    });

    it('a failed a1 fetch degrades to the unchecked note, same as a failed gh fetch', () => {
      aoneFetchMetaMock.mockImplementation(() => {
        throw new Error('Command failed: a1 repo mr view\nnot logged in');
      });
      const r = runTestPlan(
        {
          plan: planFile([]),
          pr: '7',
          repo: 'g/p',
          worktree: dir,
        },
        platformBodyFetcher('gitlab.alibaba-inc.com'),
      );
      expect(r.found).toBe(false);
      expect(r.note).toMatch(/could not be fetched/);
    });
  });
});

describe('the handler wiring — the integration point of the Aone fix', () => {
  // Nothing else in this file exercises testPlanCommand.handler: a revert
  // to `runTestPlan(args)` (or a dropped `args.host`) would silently
  // restore the pre-#9619 gh-direct body fetch on Aone targets while every
  // test above stays green. Sibling suites pin their handlers the same way
  // (comment-status.test.ts, pr-context.test.ts) — drive the real one.
  // このファイルで testPlanCommand.handler を通すのはここだけ。
  // 呼び出しが runTestPlan(args) に戻ったり args.host が抜けたりすると、他のテストが通ったまま Aone が #9619 より前の gh 直接取得に戻る。
  // 同様の comment-status.test.ts や pr-context.test.ts と同じく、実際のハンドラーを呼ぶ。
  let dir: string;
  let savedGhHost: string | undefined;

  beforeEach(() => {
    aoneFetchMetaMock.mockReset();
    aoneEnsureAuthMock.mockReset();
    dir = mkdtempSync(join(tmpdir(), 'qwen-test-plan-handler-'));
    writeFileSync(join(dir, 'diff.txt'), 'diff');
    savedGhHost = getGhHost();
    process.exitCode = undefined;
  });
  afterEach(() => {
    setGhHost(savedGhHost);
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const argv = () =>
    ({
      plan: (() => {
        const p = join(dir, 'plan.json');
        writeFileSync(
          p,
          JSON.stringify({
            files: [{ path: 'packages/cli/src/a.test.ts', kind: 'source' }],
            diffPathAbsolute: join(dir, 'diff.txt'),
          }),
        );
        return p;
      })(),
      pr: '29295886',
      repo: 'maxcompute/odps_src',
      worktree: dir,
      out: join(dir, 'report.json'),
      host: 'gitlab.alibaba-inc.com',
    }) as never;

  it('an Aone --host routes the body through the reader, gates first, and never touches gh', async () => {
    aoneFetchMetaMock.mockReturnValue({
      body: '## Test Plan\n\nAdded `packages/cli/src/a.test.ts`',
    });
    await testPlanCommand.handler?.(argv());
    const report = JSON.parse(
      readFileSync(join(dir, 'report.json'), 'utf8'),
    ) as { found: boolean; claims: Array<{ verdict: string }> };
    // The verdict is reachable ONLY through the Aone fetcher's body — the
    // default fetchPrBody (gh pr view) never runs in this path.
    // この判定は Aone の取得処理が返す本文からのみ到達できる。
    // この経路では既定の fetchPrBody（gh pr view）を実行しない。
    expect(report.found).toBe(true);
    expect(report.claims[0].verdict).toBe('reproduces');
    expect(aoneEnsureAuthMock).toHaveBeenCalledTimes(1);
    expect(aoneFetchMetaMock).toHaveBeenCalledWith(
      29295886,
      'maxcompute/odps_src',
    );
    // The "never touches gh" half of this pin's title. The two assertions
    // above are satisfied by the reader alone, so an added `gh pr view`
    // fallback (a dropped args.host, a handler reverted to runTestPlan)
    // would still leave them green — only this one observes the gh seam.
    // Targeted at `gh` itself, NOT getGhHost/setGhHost: the harness in this
    // describe calls the real getGhHost/setGhHost to save and restore the
    // host, so asserting on those would fail on the harness's own call.
    // 「gh を使わない」というテスト名の条件を検証する。
    // 上の2つの表明は読み取り処理だけで成立するため、args.host の欠落などで gh pr view にフォールバックしても検出できない。
    // 準備がホストを保存・復元する際に呼ぶ getGhHost と setGhHost ではなく、gh 自身を監視する。
    expect(ghCallMock).not.toHaveBeenCalled();
  });

  it('a refused gate fails the command (exit 1) with the actionable message, before any fetch', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    aoneEnsureAuthMock.mockImplementation(() => {
      throw new Error(
        'a1 0.1.89 is older than the 0.1.90 this review provider requires',
      );
    });
    await testPlanCommand.handler?.(argv());
    expect(process.exitCode).toBe(1);
    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('older than the 0.1.90'),
    );
    expect(aoneFetchMetaMock).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'report.json'))).toBe(false);
    stderrSpy.mockRestore();
  });
});

describe('the CLI option contract', () => {
  // Every test above calls `runTestPlan` with a hand-built args object, which is
  // exactly how the flag-name bug got in: yargs' camel-case expansion turns
  // `--build-test` into `buildTest`, and a field named `build_test` reads
  // `undefined` on every real invocation — silently downgrading every count
  // claim to `unchecked` while the whole suite stayed green.
  //
  // So this test does not assert the parsed shape and stop; asserting yargs
  // produces `buildTest` would still pass if `runTestPlan` read some other name.
  // It feeds the PARSED object straight into `runTestPlan` and asserts on a
  // verdict only reachable when the build-test report was actually loaded.
  // 上のテストはすべて手作りの引数を runTestPlan に渡す。
  // このため、yargs が --build-test を buildTest に展開するのに build_test を読んでしまい、実行時だけ全件数が unchecked になる問題を見逃した。
  // ここではパース結果の形だけで終えず、それを直接 runTestPlan に渡し、build-test レポートを読んだ場合にしか得られない判定を確かめる。
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qwen-test-plan-cli-'));
    writeFileSync(join(dir, 'diff.txt'), 'diff');
    writeFileSync(
      join(dir, 'plan.json'),
      JSON.stringify({ files: [], diffPathAbsolute: join(dir, 'diff.txt') }),
    );
    writeFileSync(
      join(dir, 'bt.json'),
      JSON.stringify({
        build: [],
        test: [
          {
            command: 'npm test',
            exitCode: 0,
            seconds: 1,
            timedOut: false,
            output: 'Tests  472 passed (472)',
          },
        ],
      }),
    );
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('parses --build-test into the field runTestPlan actually reads', () => {
    const parsed = (testPlanCommand.builder as (y: Argv) => Argv)(
      yargs([]),
    ).parseSync([
      '--plan',
      join(dir, 'plan.json'),
      '--pr',
      '8176',
      '--repo',
      'o/r',
      '--worktree',
      dir,
      '--build-test',
      join(dir, 'bt.json'),
    ]) as unknown as TestPlanArgs;

    const report = runTestPlan(
      parsed,
      () => '## Test Plan\n\n471 tests passed',
    );
    // `differs` is reachable ONLY if the build-test report was loaded and its
    // 472 compared against the claimed 471. A dropped flag yields `unchecked`.
    // differs には、build-test レポートを読み込んで観測値472と申告値471を比較して初めて到達する。
    // フラグが落ちると unchecked になる。
    expect(report.claims.map((c) => c.verdict)).toEqual(['differs']);
    expect(report.claims[0].observed).toBe('472 passed');
  });
});
