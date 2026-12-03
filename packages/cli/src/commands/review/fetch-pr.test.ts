/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen review fetch-pr` サブコマンド（./fetch-pr.ts）の単体テスト。
// fetch-pr は /review スキルの Step 1 で LLM が実行し、PR の取得・ワークツリー作成・差分の取得・
// チャンク分割計画（plan）の JSON レポート書き出しを 1 回で行う。このテストは主に次を検証する:
//   - classifyHeavy（./lib/heavy.ts）: 大幅に書き換えられた「重い」ファイルの判定
//   - コマンドハンドラ（fetchPrCommand.handler）が書き出すレポートの内容（fetchedAt/host、締め切り予算、
//     prebuild、リース（lease）によるロック、--since による増分レビュー、--resume など）
//   - 引数・PR メタデータ（baseRefName 等）に対するセキュリティ上の拒否（コマンドインジェクション対策）
//   - countDiffChangedLines / computeDiffStats / isEmptyDiff / resolveIncrementalAnchor 等の純粋関数
// node:fs・node:child_process・gh/git ラッパーをすべてモック化し、実際のファイル書き込みや
// git/gh 実行を行わずに「どの順でどの副作用が起きるか」「レポートに何が書かれるか」を観測する。
// 【補足】afterEach / afterAll は vitest から import していないが、packages/cli/vitest.config.ts の
// `globals: true` 設定によりグローバルとして使える。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import type { Argv, CommandModule } from 'yargs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  fetchPrCommand,
  countDiffChangedLines,
  computeDiffStats,
  isEmptyDiff,
  isCollapsedFromUpstream,
  resolveIncrementalAnchor,
  type AnchorProbe,
} from './fetch-pr.js';
import {
  clearReviewWorktreeLease,
  clearReviewWorktreeLeaseIfOwned,
  createReviewWorktreeLease,
  readReviewWorktreeLease,
  reviewLeaseHeldByAnotherSession,
  recordReviewWorktreeLeaseMergeBase,
  restoreReviewWorktreeLeaseMergeBase,
} from '../../services/review-worktree-lease.js';
import * as environment from '../../config/environment.js';
import { classifyHeavy } from './lib/heavy.js';
import {
  DEADLINE_ENV,
  hasReviewDeadline,
  DEFAULT_DEADLINE_SECONDS,
  RESERVE_ENV,
  COMPOSE_FLOOR_ENV,
} from './lib/deadline.js';
import { PREBUILD_BUDGET_S, PREBUILD_ENV } from './lib/prebuild.js';
import type { MergeBaseResult } from './lib/merge-base.js';
import { buildRoleBrief } from './agent-prompt.js';
import { PARSE_ARGS_REPORT, tmpFile, worktreePath } from './lib/paths.js';
import { buildDiffPlan } from './lib/diff-plan.js';
import { buildPlanReport } from './lib/report.js';
import { operatorReviewSettings } from './lib/review-settings.js';
import { makeDiff } from './lib/test-utils.js';
import { requiredAgents } from './lib/roster.js';

// 【補足】classifyHeavy（./lib/heavy.ts）は、1 ファイルが「重い（heavy）」書き換えかを判定する。
// heavy と判定されたファイルには、チャンク単位のレビューに加えて、ファイル全体の不変条件（invariant）を
// 確認するエージェントが追加で割り当てられる【推測】。判定に使う主な値:
//   rewriteRatio = changedLines / fileLines（小数第 2 位に丸めて報告）
//   preLines（変更前の行数）が十分大きいこと、binary でないこと、kind が 'source' であること。
// 以下のテストは実際の PR の数値を使って、閾値（比率 0.40、量の閾値、既存ファイルの最小行数 300）の境界を固定する。
describe('classifyHeavy', () => {
  // 既存ファイルの大幅な書き換え（比率 0.65）は heavy と判定されることを確認。
  it('flags a substantially rewritten existing file', () => {
    // PR #6457's QQChannel.ts: 1551 -> 2643 lines, 1714 changed.
    // PR #6457 の QQChannel.ts: 1551 行 → 2643 行、変更 1714 行。
    const r = classifyHeavy({
      preLines: 1551,
      fileLines: 2643,
      changedLines: 1714,
      binary: false,
      kind: 'source',
    });
    expect(r.rewriteRatio).toBe(0.65);
    expect(r.heavy).toBe(true);
  });

  it('does NOT flag a brand-new file, whose ratio is 1.0 by definition', () => {
    // A new file is not a *rewrite*, and its chunk agents already own every
    // line of it. PR #6457 added events.test.ts (1535 lines) this way.
    //
    // 日本語
    // 新規ファイルは「書き換え」ではなく、そのすべての行はすでにチャンク担当エージェントが受け持っている。
    // PR #6457 は events.test.ts（1535 行）をこの形で追加した。
    // 【補足】preLines: 0（変更前に存在しない）なら比率が 1.0 でも heavy にしないことを検証する。
    const r = classifyHeavy({
      preLines: 0,
      fileLines: 1535,
      changedLines: 1535,
      binary: false,
      kind: 'source',
    });
    expect(r.rewriteRatio).toBe(1);
    expect(r.heavy).toBe(false);
  });

  it('does NOT flag a small file even at a high ratio', () => {
    // types.ts: 42 -> 113 lines, 75 changed. Ratio 0.66, but a chunk agent
    // holds the whole thing; a whole-file invariant pass adds nothing.
    //
    // 日本語
    // types.ts: 42 行 → 113 行、変更 75 行。比率は 0.66 だが、1 つのチャンク担当エージェントが
    // ファイル全体を把握できるので、ファイル全体の不変条件チェックを追加しても得るものがない。
    const r = classifyHeavy({
      preLines: 42,
      fileLines: 113,
      changedLines: 75,
      binary: false,
      kind: 'source',
    });
    expect(r.rewriteRatio).toBe(0.66);
    expect(r.heavy).toBe(false);
  });

  it('does NOT flag a big file with a modest edit', () => {
    // send.test.ts: 1787 -> 2170 lines, 449 changed. Ratio 0.21.
    // send.test.ts: 1787 行 → 2170 行、変更 449 行。比率 0.21（大きいファイルへの控えめな編集は heavy ではない）。
    expect(
      classifyHeavy({
        preLines: 1787,
        fileLines: 2170,
        changedLines: 449,
        binary: false,
        kind: 'source',
      }).heavy,
    ).toBe(false);
  });

  it('flags a very large edit even when the ratio stays low', () => {
    // 900 changed lines in a 6000-line file: ratio 0.15, but the edit is big
    // enough that its new lines interact across the file.
    //
    // 日本語
    // 6000 行のファイルで 900 行の変更: 比率は 0.15 だが、編集量が大きいので新しい行同士が
    // ファイル全体にわたって相互作用しうる（比率とは別の「量」の閾値で heavy になる）。
    const r = classifyHeavy({
      preLines: 5800,
      fileLines: 6000,
      changedLines: 900,
      binary: false,
      kind: 'source',
    });
    expect(r.rewriteRatio).toBe(0.15);
    expect(r.heavy).toBe(true);
  });

  it('flags a renamed-and-rewritten file', () => {
    // `preLines` is derived as `fileLines - added + removed`, not measured with
    // `git show <base>:<newpath>` — that path does not exist at the base for a
    // rename, would report 0, and would classify a wholesale rewrite as light.
    //
    // 日本語
    // `preLines` は `git show <base>:<newpath>` で測るのではなく `fileLines - added + removed` で導出する。
    // リネームの場合、そのパスは base に存在しないので 0 と報告され、全面的な書き換えを
    // 「軽い」と誤判定してしまうためである。
    const fileLines = 2000;
    const added = 1400;
    const removed = 900;
    const preLines = fileLines - added + removed; // 1500
    expect(preLines).toBe(1500);
    const r = classifyHeavy({
      preLines,
      fileLines,
      changedLines: added + removed,
      binary: false,
      kind: 'source',
    });
    expect(r.heavy).toBe(true);
  });

  // バイナリファイルは行単位のレビューができないため、変更量にかかわらず heavy にしない。
  it('never flags a binary blob', () => {
    expect(
      classifyHeavy({
        preLines: 5000,
        fileLines: 0,
        changedLines: 5000,
        binary: true,
        kind: 'source',
      }).heavy,
    ).toBe(false);
  });

  it('never flags a deleted file, which has no post-image to read', () => {
    // 900 changed lines clears the volume threshold, but the invariant agents
    // are told to read the post-change file — and there isn't one. Launching
    // three of them against nothing is pure waste.
    //
    // 日本語
    // 変更 900 行は量の閾値を超えるが、不変条件エージェントは変更後のファイルを読むよう指示されており、
    // 削除されたファイルにはそれが存在しない。存在しないものに対して 3 体も起動するのはまったくの無駄である。
    const r = classifyHeavy({
      preLines: 900,
      fileLines: 0,
      changedLines: 900,
      binary: false,
      kind: 'source',
    });
    expect(r.rewriteRatio).toBe(0);
    expect(r.heavy).toBe(false);
  });

  it('never flags a test or generated file', () => {
    // The invariant checklist is about a long-lived stateful object. A heavily
    // rewritten test file has no fields, timers, or error taxonomy to check,
    // and three whole-file agents on it would be spent for nothing.
    //
    // 日本語
    // 不変条件のチェックリストは、長く生存する状態を持つオブジェクトを対象にしている。
    // 大幅に書き換えられたテストファイルには確認すべきフィールド・タイマー・エラー分類がなく、
    // ファイル全体を見るエージェント 3 体を割り当てても無駄になる。
    // 【補足】`as const` は Java にない構文で、リテラル型（'source' 等）と readonly を保ったまま推論させる。
    const heavyShape = {
      preLines: 1800,
      fileLines: 2600,
      changedLines: 1700,
      binary: false,
    } as const;
    expect(classifyHeavy({ ...heavyShape, kind: 'source' }).heavy).toBe(true);
    expect(classifyHeavy({ ...heavyShape, kind: 'test' }).heavy).toBe(false);
    expect(classifyHeavy({ ...heavyShape, kind: 'generated' }).heavy).toBe(
      false,
    );
  });

  it('compares the exact ratio, not the rounded one', () => {
    const base = {
      preLines: 300,
      fileLines: 1000,
      binary: false,
      kind: 'source',
    } as const;
    expect(classifyHeavy({ ...base, changedLines: 400 }).heavy).toBe(true);
    // 399/1000 = 0.399 — below the 0.40 threshold, even though it *reports*
    // as 0.4. Rounding before comparing would wrongly flag it.
    //
    // 日本語
    // 399/1000 = 0.399 は、報告値としては 0.4 になるが閾値 0.40 を下回る。
    // 比較の前に丸めると誤って heavy にしてしまう。
    const just_under = classifyHeavy({ ...base, changedLines: 399 });
    expect(just_under.rewriteRatio).toBe(0.4);
    expect(just_under.heavy).toBe(false);
  });

  // 変更前の行数（preLines）が 300 未満なら heavy にしない境界（299 → false, 300 → true）を固定する。
  it('requires the file to have existed at a real size', () => {
    expect(
      classifyHeavy({
        preLines: 299,
        fileLines: 1000,
        changedLines: 900,
        binary: false,
        kind: 'source',
      }).heavy,
    ).toBe(false);
    expect(
      classifyHeavy({
        preLines: 300,
        fileLines: 1000,
        changedLines: 900,
        binary: false,
        kind: 'source',
      }).heavy,
    ).toBe(true);
  });
});

// 【補足】yargs の builder 関数が必要なオプションを登録しているかを、Argv のスタブで確認する。
// スタブは option() の呼び出し名を記録し、メソッドチェーンのため自分自身を返す。
describe('fetchPrCommand builder', () => {
  // GitHub Enterprise 向けのホスト指定（--host）がプロンプトの文章ではなく CLI フラグとして登録されていること。
  it('registers --host so Enterprise routing is a flag, not a prose instruction', () => {
    const opts: string[] = [];
    const stub = {
      positional: () => stub,
      option: (name: string) => {
        opts.push(name);
        return stub;
      },
    } as unknown as Argv;
    ((fetchPrCommand as CommandModule).builder as (y: Argv) => Argv)(stub);
    expect(opts).toContain('host');
    // The incremental anchor is a flag too — SKILL Step 1 passes it, so a
    // dropped registration would break every incremental review at parse time.
    //
    // 日本語
    // 増分レビューの起点（アンカー、--since）もフラグである。SKILL の Step 1 がこれを渡すので、
    // 登録が抜けるとすべての増分レビューが引数解析の時点で壊れる。
    expect(opts).toContain('since');
  });
});

// ---------------------------------------------------------------------------
// Producer half of the cleanup bypass-audit contract.
//
// `cleanup` reads `fetchedAt` / `host` back out of this report; if either is
// dropped in a refactor, `readAuditWindow` returns a skip and the audit turns
// off with output identical to a clean window. A tripwire whose off state is
// indistinguishable from its all-clear state is the one property worth a test.
// The run is steered down the lightest real path: merge-base unresolvable, so
// no diff capture, an empty plan, and the report write is the observable.
//
// 日本語
// cleanup のバイパス監査（bypass-audit）契約のうち「生成側（producer）」の半分。
//
// `cleanup` はこのレポートから `fetchedAt` / `host` を読み戻す。リファクタリングでどちらかが
// 落ちると `readAuditWindow` はスキップを返し、監査は「問題なし」のときと見分けのつかない出力のまま
// 無効になってしまう。「オフ状態」と「異常なし状態」が区別できない仕掛け線（tripwire）こそ、
// テストする価値のある性質である。
// 実行は実在する最も軽い経路に誘導する: merge-base が解決できないので差分取得はなく、plan は空で、
// 観測対象はレポートの書き込みになる。
// ---------------------------------------------------------------------------

// 【補足】vi.hoisted() は、ファイル先頭へ巻き上げ（hoist）られる vi.mock() のファクトリから参照できるよう、
// モック関数群を import より前に初期化するための仕組み。ここで作った vi.fn() を下の各 vi.mock() と
// 各テストの両方から使い、実装の差し替え（mockImplementation 等）や呼び出し履歴の検査を行う。
// 既定値は「何も存在しない（ENOENT）」「merge-base なし」「git 出力なし」という最も軽い経路になる。
const producerMocks = vi.hoisted(() => ({
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  readFileSync: vi.fn((_path?: unknown): string => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
  // Same fail-closed default as readFileSync: the widening's reader gates
  // on lstat BEFORE it reads, and a path nothing serves does not exist.
  // readFileSync と同じく安全側（fail-closed）の既定値: 範囲拡張（widening）の読み取り処理は読む前に
  // lstat で確認するので、どのモックも応答しないパスは「存在しない」扱いになる。
  lstatSync: vi.fn((_path?: unknown): { isFile: () => boolean } => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  }),
  // Identity by default: this fixture's filesystem holds no symlinks, so a
  // path's real location IS its lexical one and the widening reader's
  // containment passes. A test that wants an ESCAPE steers it per path.
  // 既定では恒等写像: このフィクスチャのファイルシステムにはシンボリックリンクがないので、実パスは
  // 字面上のパスそのものとなり、範囲拡張の読み取りの包含チェック（containment）は通る。
  // 外への脱出（ESCAPE）を試したいテストは、パスごとにこれを差し替える。
  realpathSync: vi.fn((path?: unknown): string => String(path)),
  gh: vi.fn(),
  git: vi.fn(),
  execFileSync: vi.fn(),
  refExists: vi.fn((..._refs: unknown[]): boolean => false),
  releaseWorktree: vi.fn(() => ({ existed: false, freed: true })),
  gitOpt: vi.fn((..._args: string[]): string | null => null),
  // The exit-status-aware probe as its own vi.fn: the default mapping (set
  // in beforeEach) can only produce exit 0 and the DEFINITIVE no (exit 1),
  // so a test that wants a git-surface-unavailable shape — an exit-128
  // fatal, a timeout kill's null status — overrides this.
  // 終了ステータスを返す git プローブ（gitProbe）専用の vi.fn。beforeEach で設定する既定の対応付けは
  // 終了コード 0 と「確定的な否（exit 1）」しか作れないので、git 自体が使えない状況
  // （exit 128 の致命的エラーや、タイムアウトで kill されて status が null になる場合）を試したい
  // テストはこれを上書きする。
  gitExit: vi.fn(),
  statSync: vi.fn((path?: unknown): { mtimeMs: number } | undefined =>
    String(path).endsWith('-fetch.json') ||
    String(path).endsWith('fetch-report.json')
      ? { mtimeMs: Date.parse('2026-08-13T00:00:00.000Z') }
      : undefined,
  ),
  gitRaw: vi.fn((..._args: string[]): Buffer => Buffer.from('')),
  resolveMergeBase: vi.fn(
    (..._args: unknown[]): MergeBaseResult => ({
      sha: null,
      baseFetchFailed: false,
    }),
  ),
  // Defaults to the REAL implementation (captured by the module mock below);
  // a test overrides it only to force the partition-failure path.
  // 既定では本物の実装（下のモジュールモックで取得したもの）を呼ぶ。
  // テストがこれを上書きするのは、分割（partition）失敗の経路を強制したいときだけ。
  buildDiffPlan: vi.fn(),
  actualBuildDiffPlan: undefined as unknown as (...a: unknown[]) => unknown,
  writeStderrLine: vi.fn(),
  // Admits by default, which is what the real one answers for every checkout
  // outside a review temp dir — the shape all but one of these tests are in.
  // The ordering test steers it to a refusal; nothing else touches it.
  // 既定では受け入れる（null を返す）。これは本物の実装がレビュー用一時ディレクトリの外にある
  // すべてのチェックアウトに対して返す値であり、1 つを除く全テストがこの状態にある。
  // 順序を検証するテストだけが拒否を返すよう誘導し、それ以外は触れない。
  untrustedRepositoryFrom: vi.fn((..._args: unknown[]): string | null => null),
  // The prebuild runs Agent 7's real build-test against the plan just
  // written; stubbed here because this suite's fs is a mock and the wiring —
  // when it runs, against what, and what lands in the plan — is the contract.
  // The cover gate beside it is exercised here but owned by prebuild.test.ts;
  // default-covered so the wiring tests run the prebuild they set the env
  // for, overridable for the skip path.
  // prebuild は、書き出したばかりの plan に対して Agent 7 の本物の build-test を実行する。
  // このスイートの fs はモックなのでスタブ化しており、契約として検証するのは配線
  // （いつ実行するか、何に対してか、plan に何が残るか）である。
  // 隣のカバー判定（prebuildCovered）もここで動くが、その所有者は prebuild.test.ts。
  // 既定は「カバーあり」として、環境変数を設定した配線テストが prebuild を実際に走らせるようにし、
  // スキップ経路のテストだけ上書きする。
  prebuildCovered: vi.fn(() => true),
  prebuildWorktree: vi.fn(),
}));

// 【補足】node:fs を部分モック化する。ESM では `import fs from 'node:fs'`（default）と
// `import { readFileSync } from 'node:fs'`（名前付き）の両方の経路があるため、両方に同じモックを入れる。
// statSync は fetch レポート系のパスだけ固定の mtime を返し、それ以外は本物にフォールバックする
// （statSyncThroughMock）。function 宣言は巻き上げられるので return より後に書いても参照できる。
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      mkdirSync: producerMocks.mkdirSync,
      lstatSync: producerMocks.lstatSync,
      realpathSync: producerMocks.realpathSync,
      readFileSync: producerMocks.readFileSync,
      writeFileSync: producerMocks.writeFileSync,
      statSync: statSyncThroughMock,
    },
    mkdirSync: producerMocks.mkdirSync,
    lstatSync: producerMocks.lstatSync,
    realpathSync: producerMocks.realpathSync,
    readFileSync: producerMocks.readFileSync,
    writeFileSync: producerMocks.writeFileSync,
    statSync: statSyncThroughMock,
  };
  function statSyncThroughMock(path?: unknown, ...rest: unknown[]) {
    const mocked = producerMocks.statSync(path);
    if (mocked !== undefined) return mocked;
    return (actual.statSync as (...a: unknown[]) => unknown)(path, ...rest);
  }
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    default: { ...actual, execFileSync: producerMocks.execFileSync },
    execFileSync: producerMocks.execFileSync,
  };
});

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStdoutLine: vi.fn(),
  writeStderrLine: producerMocks.writeStderrLine,
  // The settings fallback announces through the SAFE writer; this mock is a
  // partial one, so an export it does not list is a load-time failure for
  // every test in the file.
  // 設定のフォールバック処理は SAFE 版の書き込み関数で通知する。このモックは部分的なものなので、
  // ここに列挙していないエクスポートがあると、このファイルの全テストが読み込み時に失敗する。
  writeStderrLineSafe: producerMocks.writeStderrLine,
}));

vi.mock('../../services/review-worktree-lease.js', () => {
  const readReviewWorktreeLease = vi.fn(
    (_repositoryRoot: string, _target: string): unknown => null,
  );
  return {
    clearReviewWorktreeLease: vi.fn(),
    clearReviewWorktreeLeaseIfOwned: vi.fn(),
    createReviewWorktreeLease: vi.fn(),
    recordReviewWorktreeLeaseMergeBase: vi.fn(),
    restoreReviewWorktreeLeaseMergeBase: vi.fn(),
    readReviewWorktreeLease,
    // The found-at variant the held-lease refusal uses: delegate so the
    // `mockReturnValueOnce` steering above reaches both.
    // リース保持中の拒否処理が使う「見つかった場所」付きの版。上の readReviewWorktreeLease に委譲し、
    // テストでの `mockReturnValueOnce` による誘導が両方に届くようにする。
    readReviewWorktreeLeaseAt: (repositoryRoot: string, target: string) => {
      const lease = readReviewWorktreeLease(repositoryRoot, target);
      return lease
        ? {
            lease,
            path: `/qwen-home/review-state/repository-hash/qwen-review-lease-${target}.json`,
          }
        : null;
    },
    reviewLeaseHeldByAnotherSession: vi.fn((): boolean => false),
    reviewLeasePath: (_repositoryRoot: string, target: string) =>
      `/qwen-home/review-state/repository-hash/qwen-review-lease-${target}.json`,
  };
});

// 【補足】gh（GitHub CLI）ラッパーと git ラッパーをモック化し、外部プロセスを一切起動しない。
// gh() の戻り値（PR メタデータの JSON）は各テストの beforeEach / 本体で設定する。
vi.mock('./lib/gh.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/gh.js')>();
  return {
    ...actual,
    ensureAuthenticated: vi.fn(),
    gh: producerMocks.gh,
    setGhHost: vi.fn(),
  };
});

vi.mock('./lib/git.js', () => ({
  git: producerMocks.git,
  gitOpt: producerMocks.gitOpt,
  gitProbe: (...args: string[]) => producerMocks.gitExit(...args),
  gitRaw: producerMocks.gitRaw,
  gitWithInput: vi.fn((): string => ''),
  refExists: producerMocks.refExists,
  releaseWorktree: producerMocks.releaseWorktree,
}));

// PARTIAL: only the launch-directory gate is steered. The rest of this module
// — `sanitizedGitEnv`, `untrustedGitfile` — has to stay real, because the
// worktree gate is one of the things the report-assembly path exercises.
// 部分モック: 誘導するのは起動ディレクトリの判定（untrustedRepositoryFrom）だけ。
// このモジュールの残り（`sanitizedGitEnv`, `untrustedGitfile`）は本物のままにする必要がある。
// ワークツリーの判定は、レポート組み立て経路が実際に通る処理の 1 つだからである。
vi.mock('./lib/worktree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./lib/worktree.js')>()),
  untrustedRepositoryFrom: producerMocks.untrustedRepositoryFrom,
}));

vi.mock('./lib/merge-base.js', () => ({
  resolveMergeBase: producerMocks.resolveMergeBase,
}));

// The ledger append is the wiring under test here, not the ledger itself
// (run-ledger.test.ts owns that): a silently unwritten ledger would make a
// later --resume find no prior sessions and re-run everything.
// ここで検証するのは台帳（ledger）への追記という配線であり、台帳そのものではない
// （それは run-ledger.test.ts が担当）。台帳が黙って書かれないと、後の --resume が過去のセッションを
// 見つけられず、すべてを再実行してしまう。
vi.mock('./lib/run-ledger.js', async (importOriginal) => {
  // Take RESUME_MAX from the real module: hardcoding it here made the
  // production constant unfalsifiable — changing it shipped this suite green.
  // RESUME_MAX は本物のモジュールから取る。ここにハードコードすると本番の定数を変えても
  // このスイートが緑のまま通ってしまい、反証不能になっていた。
  const actual = await importOriginal<typeof import('./lib/run-ledger.js')>();
  return {
    ...actual,
    appendRunSession: vi.fn(),
    priorSessionIds: vi.fn(() => []),
    sessionEntryCount: vi.fn(() => 1),
    ledgerResumeCount: vi.fn(() => 0),
    readResumeMarker: vi.fn(() => ({
      schemaVersion: 1,
      resumes: [],
      restarts: [],
    })),
    recordResume: vi.fn(),
    recordRestart: vi.fn(),
  };
});

// The budget-hygiene branch runs in these tests; unmocked it performs REAL
// filesystem deletes against the hardcoded report path's record dir, and
// nothing could observe whether it ran.
// 予算の後片付け（budget-hygiene）分岐はこれらのテスト中に実行される。モックしないと、
// ハードコードされたレポートパスの記録ディレクトリに対して本物のファイル削除を行ってしまい、
// しかも実行されたかどうかを観測できない。
vi.mock('./lib/deadline.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/deadline.js')>();
  // Spread the real module so `DEADLINE_ENV` and the real deadline/round-cap
  // wiring the report-assembly suite exercises pass through; stub only the
  // budget-hygiene calls the resume suite asserts on. `hasReviewDeadline`
  // stays real — it reads `DEADLINE_ENV`, which is unset in the resume tests,
  // so it returns false there anyway.
  //
  // 日本語
  // 本物のモジュールを展開（spread）して、`DEADLINE_ENV` と、レポート組み立てスイートが通る本物の
  // 締め切り/ラウンド上限の配線をそのまま使う。スタブにするのは、resume スイートが検証する
  // 予算後片付けの呼び出しだけ。`hasReviewDeadline` は本物のまま。これは `DEADLINE_ENV` を読むが、
  // resume のテストでは未設定なので、いずれにせよ false を返す。
  return {
    ...actual,
    readBudgetStop: vi.fn(() => null),
    clearBudgetStop: vi.fn(),
    clearRoundStamps: vi.fn(),
  };
});
// 【補足】buildDiffPlan は本物の実装を producerMocks.actualBuildDiffPlan に保存し、モック側は
// beforeEach でそれへ委譲する。普段は本物どおりに動き、特定のテストだけ失敗を注入できる。
vi.mock('./lib/diff-plan.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lib/diff-plan.js')>();
  producerMocks.actualBuildDiffPlan = actual.buildDiffPlan as (
    ...a: unknown[]
  ) => unknown;
  return { ...actual, buildDiffPlan: producerMocks.buildDiffPlan };
});
vi.mock('./lib/prebuild.js', async (importOriginal) => {
  // `prebuildRequested` stays real: the env gate — and its refusal of a
  // .env-sourced value — is what the wiring tests below exercise.
  // `prebuildRequested` は本物のまま。環境変数による判定と、.env 由来の値を拒否する挙動こそ、
  // 下の配線テストが検証する対象だからである。
  const actual = await importOriginal<typeof import('./lib/prebuild.js')>();
  return {
    ...actual,
    prebuildCovered: producerMocks.prebuildCovered,
    prebuildWorktree: producerMocks.prebuildWorktree,
  };
});

// Hermetic against the ambient opt-in this same PR welds into CI's review
// sessions: post-merge every review-session shell inherits
// QWEN_REVIEW_PREBUILD=1, and every suite in this FILE that drives the
// handler passes the REAL env gate (the prebuild module mock keeps
// prebuildRequested real) before dereferencing the bare prebuildWorktree
// stub — so the scrub must cover the whole file, not one describe (R5-1).
// The prebuild describe re-sets the variable for the tests that are about
// it: its describe-level beforeEach runs after this file-level one.
//
// 日本語
// この PR 自身が CI のレビューセッションに組み込む環境変数のオプトイン（opt-in）の影響を受けないようにする
// （密閉性 hermetic の確保）。マージ後は、すべてのレビューセッションのシェルが QWEN_REVIEW_PREBUILD=1 を
// 継承する。このファイル内でハンドラを動かすすべてのスイートは、本物の環境変数判定
// （prebuild モジュールのモックは prebuildRequested を本物のまま残す）を通過したあと、中身のない
// prebuildWorktree スタブを呼び出してしまう。だから環境変数の除去は 1 つの describe ではなく
// ファイル全体に適用しなければならない（R5-1）。
// prebuild の describe は、それに関するテストのために変数を設定し直す。describe レベルの beforeEach は
// このファイルレベルの beforeEach の後に実行されるからである。
const ambientPrebuild = process.env['QWEN_REVIEW_PREBUILD'];
beforeEach(() => {
  delete process.env['QWEN_REVIEW_PREBUILD'];
});
afterAll(() => {
  if (ambientPrebuild === undefined) {
    delete process.env['QWEN_REVIEW_PREBUILD'];
  } else {
    process.env['QWEN_REVIEW_PREBUILD'] = ambientPrebuild;
  }
});

// 【補足】ここから下は fetchPrCommand.handler を実際に呼び出し、書き出された JSON レポート
// （/tmp/fetch-report.json への writeFileSync の引数）を解析して検証する大きなスイート。
// 各テストは producerMocks の挙動（gh のメタデータ、merge-base、git の出力など）を差し替えて
// 特定の経路に誘導する。
describe('fetch-pr report assembly', () => {
  const savedEnv: {
    sessionId?: string;
    promptId?: string;
    automatic?: string;
  } = {};

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks resets call history but NOT implementations, so a
    // mockReturnValue a prior test set would leak into a test that relies on
    // the default. Re-assert the defaults (no prior report → ENOENT, no
    // merge base → no diff) here so every test starts from a known state
    // regardless of order.
    //
    // 日本語
    // clearAllMocks は呼び出し履歴はリセットするが実装はリセットしない。そのため、前のテストが設定した
    // mockReturnValue が既定値を前提とするテストに漏れ出してしまう。ここで既定値
    // （過去のレポートなし → ENOENT、merge base なし → 差分なし）を設定し直し、実行順序に関係なく
    // すべてのテストが既知の状態から始まるようにする。
    producerMocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.lstatSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.refExists.mockReturnValue(false);
    producerMocks.untrustedRepositoryFrom.mockReturnValue(null);
    producerMocks.git.mockImplementation((...args: string[]) =>
      args[0] === 'rev-parse' ? 'f00df00df00d' : '',
    );
    producerMocks.gitOpt.mockImplementation(() => null);
    // The default exit-status mapping, expressed over gitOpt: a null answer
    // is the DEFINITIVE no (exit 1), which is what these fixtures mean.
    // 既定の終了ステータス対応付けを gitOpt の上に表現する: null の応答は「確定的な否」（exit 1）であり、
    // これらのフィクスチャが意図しているのはそれである。
    producerMocks.gitExit.mockImplementation((...args: string[]) => {
      const out = producerMocks.gitOpt(...args);
      return { out, status: out === null ? 1 : 0 };
    });
    producerMocks.gitRaw.mockImplementation(() => Buffer.from(''));
    producerMocks.resolveMergeBase.mockImplementation(() => ({
      sha: null,
      baseFetchFailed: false,
    }));
    producerMocks.buildDiffPlan.mockImplementation((...a: unknown[]) =>
      producerMocks.actualBuildDiffPlan(...a),
    );
    // Same reason as the rest: an implementation set by one test (the
    // ENOSPC case) survives clearAllMocks and would fail every later one.
    // 他と同じ理由: あるテスト（ENOSPC のケース）が設定した実装は clearAllMocks 後も残り、
    // それ以降のすべてのテストを失敗させてしまう。
    producerMocks.writeFileSync.mockImplementation(() => undefined);
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'main',
        baseRefOid: 'ba5e0f0ba5e0',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
      }),
    );
    // fetch-pr refuses to run without the lease identity (a lease-less run
    // would build the review state with no lock against concurrent
    // sessions), so every path this suite drives starts registered.
    // fetch-pr はリースの識別情報（セッション ID / プロンプト ID）なしでは実行を拒否する
    // （リースなしの実行は、並行するセッションに対するロックがないままレビュー状態を構築してしまうため）。
    // そこでこのスイートが通すすべての経路は、識別情報が登録された状態から始める。
    savedEnv.sessionId = process.env['QWEN_CODE_SESSION_ID'];
    savedEnv.promptId = process.env['QWEN_CODE_PROMPT_ID'];
    savedEnv.automatic = process.env['QWEN_REVIEW_AUTOMATIC'];
    delete process.env['QWEN_REVIEW_AUTOMATIC'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-self';
    process.env['QWEN_CODE_PROMPT_ID'] = 'prompt-now';
  });

  afterEach(() => {
    if (savedEnv.automatic === undefined)
      delete process.env['QWEN_REVIEW_AUTOMATIC'];
    else process.env['QWEN_REVIEW_AUTOMATIC'] = savedEnv.automatic;
    if (savedEnv.sessionId === undefined) {
      delete process.env['QWEN_CODE_SESSION_ID'];
    } else {
      process.env['QWEN_CODE_SESSION_ID'] = savedEnv.sessionId;
    }
    if (savedEnv.promptId === undefined) {
      delete process.env['QWEN_CODE_PROMPT_ID'];
    } else {
      process.env['QWEN_CODE_PROMPT_ID'] = savedEnv.promptId;
    }
  });

  /**
   * The identity these fixtures run as, on both sides of the same-model gate.
   *
   * A `--since` anchor is used only when `--since-model` matches the running
   * identity, so a test about ancestry or scoping has to agree on WHO
   * certified the anchor before it can be about anything else. Supplied by
   * default here rather than repeated in thirty call sites; the tests that
   * are ABOUT the gate pass their own `sinceModel` and set their own env.
   *
   * 日本語
   * これらのフィクスチャが実行時に名乗る識別情報で、同一モデル判定（same-model gate）の両側に使う。
   *
   * `--since` のアンカーは、`--since-model` が実行中の識別情報と一致する場合にのみ使われる。
   * したがって祖先関係やスコープについてのテストは、まず「誰がアンカーを認証したか」で
   * 一致していなければ何も検証できない。30 箇所の呼び出しで繰り返す代わりにここで既定値として与え、
   * 判定そのものを検証するテストは自分で `sinceModel` を渡し、環境変数も自分で設定する。
   */
  const CERTIFIER = 'fixture-model@1a2b3c4d';

  // 【補足】reportFor: テストの中心となるヘルパー。既定の引数（PR #42, acme/widgets, 出力先
  // /tmp/fetch-report.json）に extraArgs を上書きしてハンドラを実行し、最後に書かれたレポートを
  // JSON.parse して返す。--since 指定時に sinceModel が無ければ CERTIFIER を補う。
  // QWEN_CODE_MODEL_IDENTITY は try/finally で必ず元に戻す（他テストへの環境変数の漏れ防止）。
  async function reportFor(extraArgs: Record<string, unknown>) {
    const handler = fetchPrCommand.handler;
    if (!handler) throw new Error('fetch-pr handler missing');
    const savedIdentity = process.env['QWEN_CODE_MODEL_IDENTITY'];
    process.env['QWEN_CODE_MODEL_IDENTITY'] = CERTIFIER;
    try {
      await handler({
        _: [],
        $0: 'qwen',
        pr_number: '42',
        owner_repo: 'acme/widgets',
        remote: 'origin',
        out: '/tmp/fetch-report.json',
        maxChunkLines: 400,
        ...(extraArgs['since'] !== undefined && !('sinceModel' in extraArgs)
          ? { sinceModel: CERTIFIER }
          : {}),
        ...extraArgs,
      } as unknown as Parameters<typeof handler>[0]);
    } finally {
      if (savedIdentity === undefined) {
        delete process.env['QWEN_CODE_MODEL_IDENTITY'];
      } else {
        process.env['QWEN_CODE_MODEL_IDENTITY'] = savedIdentity;
      }
    }
    // findLast, not find: a test that drives two rounds must read the report
    // the SECOND one wrote, or it asserts against the first round's state.
    // find ではなく findLast を使う: 2 ラウンドを実行するテストは 2 回目が書いたレポートを読まないと、
    // 1 回目のラウンドの状態に対して検証してしまう。
    const call = producerMocks.writeFileSync.mock.calls.findLast(
      ([path]: unknown[]) => path === '/tmp/fetch-report.json',
    );
    if (!call) throw new Error('report was not written');
    return JSON.parse(String(call[1]));
  }

  /** What `publish()` actually wrote to the diff file, or null. （`publish()` が差分ファイルに実際に書いた内容。無ければ null） */
  function writtenDiff(): string | null {
    const call = producerMocks.writeFileSync.mock.calls.findLast(
      ([path]: unknown[]) => String(path).endsWith('diff.txt'),
    );
    return call ? String(call[1]) : null;
  }

  // 【補足】cleanup 監査契約の生成側: fetchedAt が解析可能な実時刻であり、Enterprise でなければ host が null。
  it('stamps fetchedAt as a real timestamp and host as null off-Enterprise', async () => {
    const before = Date.now();
    const report = await reportFor({});
    expect(report.host).toBeNull();
    const stamped = Date.parse(report.fetchedAt);
    expect(Number.isNaN(stamped)).toBe(false);
    expect(stamped).toBeGreaterThanOrEqual(before - 1000);
  });

  it('carries --host into the report for the cleanup audit to reuse', async () => {
    const report = await reportFor({ host: 'ghe.example.com' });
    expect(report.host).toBe('ghe.example.com');
  });

  it('refuses a symlinked .qwen/tmp before the lease, the worktree or the diff', async () => {
    // The entry guard runs first: a redirected scratch directory must not
    // cost a lease write, a `cleanStale`, a worktree, or a diff — every one
    // of them lands under it. The suite's fs is a mock, so the link is what
    // `lstat` reports for the two in-repo components.
    //
    // 日本語
    // 入口のガードが最初に実行される: リダイレクトされたスクラッチディレクトリ（.qwen/tmp がシンボリックリンク）
    // のせいで、リースの書き込み、`cleanStale`、ワークツリー、差分のいずれも発生してはならない。
    // どれもそのディレクトリの下に置かれるからである。このスイートの fs はモックなので、
    // リンクはリポジトリ内の 2 つの構成要素（.qwen と .qwen/tmp）に対する `lstat` の結果として表現する。
    // 【補足】シンボリックリンク攻撃で、レビュー用ファイルの書き込み先をリポジトリ外へ逸らされるのを防ぐ検証。
    producerMocks.lstatSync.mockImplementation((path?: unknown) => {
      const p = String(path);
      if (p === join('.qwen', 'tmp')) {
        return { isSymbolicLink: () => true } as unknown as ReturnType<
          typeof producerMocks.lstatSync
        >;
      }
      if (p === '.qwen') {
        return { isSymbolicLink: () => false } as unknown as ReturnType<
          typeof producerMocks.lstatSync
        >;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    const { createReviewWorktreeLease } = await import(
      '../../services/review-worktree-lease.js'
    );
    vi.mocked(createReviewWorktreeLease).mockClear();
    producerMocks.git.mockClear();
    await expect(reportFor({})).rejects.toThrow(
      /^fetch-pr: .*tmp is a symbolic link/s,
    );
    expect(vi.mocked(createReviewWorktreeLease)).not.toHaveBeenCalled();
    expect(
      producerMocks.git.mock.calls.some((c) => c.includes('worktree')),
    ).toBe(false);
    expect(
      producerMocks.writeFileSync.mock.calls.some(([path]) =>
        String(path).endsWith('diff.txt'),
      ),
    ).toBe(false);
  });

  it('withholds the cache candidate when the runtime published no identity', async () => {
    // A merge base, so the candidate block runs at all (the suite's default
    // is a base-less fetch, which never records pairs).
    // merge base を与えて、キャッシュ候補（cache candidate）のブロックがそもそも実行されるようにする
    // （このスイートの既定は base なしの取得で、その場合はペアを記録しない）。
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: 'b'.repeat(40),
      baseFetchFailed: false,
    });
    const said = () =>
      producerMocks.writeStderrLine.mock.calls
        .map((c) => String(c[0]))
        .join('\n');
    // Control first: under the fixture identity the block RUNS — it writes
    // the candidate, or names the write it could not make (this suite's fs
    // is a mock, so the real atomic write may have no directory to land in)
    // — and never withholds for the identity. The absence below is then the
    // guard's doing and not the fixture's.
    //
    // 日本語
    // まず対照実験: フィクスチャの識別情報のもとではブロックが実行される。候補を書くか、書けなかった旨を
    // 伝える（このスイートの fs はモックなので、本物のアトミック書き込みの書き込み先ディレクトリが
    // 無いかもしれない）。いずれにせよ識別情報を理由に保留することはない。
    // これにより、下で候補が無いことがフィクスチャのせいではなくガードの働きだと言える。
    producerMocks.writeStderrLine.mockClear();
    const control = await reportFor({});
    expect(
      control.cacheCandidatePath !== undefined ||
        /could not write the cache candidate/.test(said()),
    ).toBe(true);
    expect(said()).not.toContain('published no model identity');
    // An empty identity never compares equal — the gate reads it as a
    // mismatch and `cache-commit` refuses it — so announcing the candidate
    // would send Step 8 into a refusal with no branch, losing the round's
    // ledger with it. Withheld at the source, the absent field routes the
    // round to the hand-written fallback, which omits `lastModelId`.
    //
    // 日本語
    // 空の識別情報は決して一致しない。判定は不一致と読み、`cache-commit` はそれを拒否する。
    // そのため候補を通知すると Step 8 を分岐のない拒否に送り込み、そのラウンドの台帳まで失われる。
    // 発生源で保留すれば、フィールドが無いことでラウンドは `lastModelId` を省いた手書きの
    // フォールバックに回される。
    const savedModel = process.env['QWEN_CODE_MODEL'];
    process.env['QWEN_CODE_MODEL'] = '';
    try {
      producerMocks.writeStderrLine.mockClear();
      const handler = fetchPrCommand.handler;
      if (!handler) throw new Error('fetch-pr handler missing');
      const savedIdentity = process.env['QWEN_CODE_MODEL_IDENTITY'];
      process.env['QWEN_CODE_MODEL_IDENTITY'] = '';
      try {
        await handler({
          _: [],
          $0: 'qwen',
          pr_number: '42',
          owner_repo: 'acme/widgets',
          remote: 'origin',
          out: '/tmp/fetch-report.json',
          maxChunkLines: 400,
        } as unknown as Parameters<typeof handler>[0]);
      } finally {
        if (savedIdentity === undefined) {
          delete process.env['QWEN_CODE_MODEL_IDENTITY'];
        } else {
          process.env['QWEN_CODE_MODEL_IDENTITY'] = savedIdentity;
        }
      }
      const call = producerMocks.writeFileSync.mock.calls.findLast(
        ([path]: unknown[]) => path === '/tmp/fetch-report.json',
      );
      if (!call) throw new Error('report was not written');
      const report = JSON.parse(String(call[1])) as Record<string, unknown>;
      expect('cacheCandidatePath' in report).toBe(false);
      expect('reviewModelId' in report).toBe(false);
      expect(said()).toContain('published no model identity');
      // …and nothing was attempted: the withholding is at the source.
      // …そして書き込みも試みられていない: 保留は発生源で行われている。
      expect(said()).not.toContain('could not write the cache candidate');
    } finally {
      if (savedModel === undefined) delete process.env['QWEN_CODE_MODEL'];
      else process.env['QWEN_CODE_MODEL'] = savedModel;
    }
  });

  it('refuses a dash-leading baseRefName from the platform metadata', async () => {
    // The base ref is server-controlled and reaches git's argv through the
    // base fetch — a dash-leading name (`--upload-pack=<payload>` is
    // creatable by full-refname push) must die here, never inside git.
    //
    // 日本語
    // base ref はサーバー（GitHub）側が決める値で、base の fetch を通じて git の引数（argv）に渡る。
    // ダッシュで始まる名前（`--upload-pack=<payload>` は完全な ref 名での push で作成できる）は、
    // git の内部ではなくここで止めなければならない。
    // 【補足】ブランチ名を git のオプションとして解釈させる「引数インジェクション」攻撃への対策を検証する。
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: '--upload-pack=/tmp/evil',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
      }),
    );
    await expect(reportFor({})).rejects.toThrow(
      /refusing base ref "--upload-pack=\/tmp\/evil"/,
    );
    const reportCall = producerMocks.writeFileSync.mock.calls.find(
      ([path]) => path === '/tmp/fetch-report.json',
    );
    expect(reportCall).toBeUndefined();
  });

  it('refuses the refspec channel on baseRefName too (+ and colon)', async () => {
    // `--` ends option parsing, but a leading `+` or `src:dst` shape still
    // parses as a (force) refspec after it — same channels as
    // aone.fetchDiff's target guard.
    // `--` でオプション解析は終わるが、先頭の `+` や `src:dst` の形はその後でも（強制）refspec として
    // 解釈される。aone.fetchDiff のターゲットガードと同じ経路を塞ぐ。
    for (const baseRefName of ['+main', '+main:victim', 'src:dst']) {
      producerMocks.gh.mockReturnValue(
        JSON.stringify({
          headRefName: 'feat/x',
          headRefOid: 'f00df00df00d',
          baseRefName,
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          isCrossRepository: false,
          body: '',
        }),
      );
      await expect(reportFor({})).rejects.toThrow(/not a plain branch name/);
    }
  });

  it('refuses HEAD, rev-parse metasyntax, and the empty baseRefName', async () => {
    // `HEAD` fetches silently and merge-bases through the stale clone-time
    // symref; `main^` rev-parses to the WRONG base under a misdescribing
    // warning; the empty string degrades to a garbled diff-less fallback.
    // `HEAD` は黙って fetch され、clone 時点の古いシンボリック ref 経由で merge-base を取ってしまう。
    // `main^` は誤解を招く警告のもとで誤った base に解決される。空文字列は、差分のない壊れた
    // フォールバックに劣化する。
    for (const baseRefName of ['HEAD', 'main^', 'main~1', '']) {
      producerMocks.gh.mockReturnValue(
        JSON.stringify({
          headRefName: 'feat/x',
          headRefOid: 'f00df00df00d',
          baseRefName,
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          isCrossRepository: false,
          body: '',
        }),
      );
      await expect(reportFor({})).rejects.toThrow(/not a plain branch name/);
    }
  });

  it('refuses git pseudo-refs as baseRefName (allowlist)', async () => {
    // `FETCH_HEAD` resolves to the just-fetched PR head — merge-base(head,
    // head) = an EMPTY diff beside full-range metadata; `ORIG_HEAD` to an
    // arbitrary ancestor. Shape-legal, silently wrong — refused at the
    // metadata stage. Case-insensitively: on case-insensitive filesystems
    // (macOS/Windows defaults) `.git/fetch_head` folds onto the
    // `.git/FETCH_HEAD` the immediately-preceding fetch wrote.
    //
    // 日本語
    // `FETCH_HEAD` は直前に fetch した PR の head に解決されるので、merge-base(head, head) となり、
    // 全範囲のメタデータの隣に「空の差分」ができてしまう。`ORIG_HEAD` は任意の祖先に解決される。
    // 形式上は正しいが黙って誤るので、メタデータの段階で拒否する。大文字小文字は区別しない:
    // 大文字小文字を区別しないファイルシステム（macOS/Windows の既定）では、`.git/fetch_head` が
    // 直前の fetch が書いた `.git/FETCH_HEAD` と同一視されるためである。
    for (const baseRefName of [
      'FETCH_HEAD',
      'ORIG_HEAD',
      'MERGE_HEAD',
      'fetch_head',
      'orig_head',
      'head',
      // Legal branch names (check-ref-format --branch accepts them) that
      // resolve qualified refs the server controls as fetch/merge-base
      // arguments — refused like the pseudo-refs.
      // ブランチ名としては正当（check-ref-format --branch が受け入れる）だが、fetch/merge-base の引数として
      // サーバーが制御する完全修飾 ref に解決されてしまう名前。疑似 ref と同様に拒否する。
      'refs/heads/main',
      'refs/remotes/origin/HEAD',
    ]) {
      producerMocks.gh.mockReturnValue(
        JSON.stringify({
          headRefName: 'feat/x',
          headRefOid: 'f00df00df00d',
          baseRefName,
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          isCrossRepository: false,
          body: '',
        }),
      );
      await expect(reportFor({})).rejects.toThrow(/not a plain branch name/);
    }
  });

  it('a TAG-only base ref degrades to the disclosed baseFetchFailed state', async () => {
    // `git fetch origin -- v1.0` exits 0 writing only FETCH_HEAD when v1.0
    // is tag-only on the remote — the fetch "succeeds" yet no tracking ref
    // exists, and the bare-name fallback would merge-base against the
    // reviewer's LOCAL tag: a wrong-base diff with baseFetchFailed falsely
    // false. The probe requires the tracking ref, so the tag-only shape
    // lands in the DISCLOSED state instead.
    //
    // 日本語
    // リモートで v1.0 がタグとしてしか存在しない場合、`git fetch origin -- v1.0` は FETCH_HEAD だけを
    // 書いて終了コード 0 で終わる。fetch は「成功」するのに追跡 ref（tracking ref）は存在せず、
    // 素の名前へのフォールバックはレビュアーのローカルタグに対して merge-base を取ってしまう。
    // つまり base を誤った差分なのに baseFetchFailed が誤って false になる。プローブは追跡 ref の存在を
    // 必須とするので、タグのみの形は代わりに「開示された（baseFetchFailed=true）」状態に落ちる。
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'v1.0',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
      }),
    );
    // The fetch itself exits 0 (tag shape), but no `origin/v1.0` tracking
    // ref exists afterwards.
    // fetch 自体は終了コード 0（タグの形）だが、その後 `origin/v1.0` の追跡 ref は存在しない。
    producerMocks.gitOpt.mockImplementation((...args: string[]) =>
      args[0] === 'fetch' ? '' : null,
    );
    producerMocks.refExists.mockReturnValue(false);
    // Drive the seam the way the real resolveMergeBase does: the probe the
    // command passes must report the fetch as FAILED for the tag shape.
    // 本物の resolveMergeBase と同じように継ぎ目（seam）を動かす: コマンドが渡すプローブは、
    // タグの形の fetch を「失敗」と報告しなければならない。
    // 【補足】args[3] は fetch-pr.ts が resolveMergeBase に渡すプローブオブジェクト（fetch 関数を持つ）。
    producerMocks.resolveMergeBase.mockImplementation((...args: unknown[]) => {
      const probe = args[3] as { fetch: (r: string, b: string) => boolean };
      const ok = probe.fetch('origin', 'v1.0');
      return { sha: null, baseFetchFailed: !ok };
    });
    const report = await reportFor({});
    expect(report.baseFetchFailed).toBe(true);
  });

  it('the tracking-ref check is FULLY QUALIFIED (no origin/<name> shadow)', async () => {
    // A local tag or branch literally named `origin/v1.0` (slash-bearing
    // ref names are legal) satisfies an UNQUALIFIED refExists with no
    // tracking ref present — and such a tag is SERVER-CONTROLLED: a remote
    // carrying it auto-carries it into refs/tags/ at plain clone time. The
    // probe must check `refs/remotes/origin/<ref>` so the shadow cannot
    // satisfy it and silently move the base.
    //
    // 日本語
    // ローカルに文字どおり `origin/v1.0` という名前のタグやブランチ（スラッシュを含む ref 名は正当）があると、
    // 追跡 ref が無くても修飾なしの refExists を満たしてしまう。しかもそのようなタグはサーバーが制御できる:
    // それを持つリモートからは、通常の clone 時に refs/tags/ へ自動的に持ち込まれる。
    // プローブは `refs/remotes/origin/<ref>` を確認し、この偽物（shadow）で条件が満たされて
    // base が黙って変わることを防がなければならない。
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'v1.0',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
      }),
    );
    producerMocks.gitOpt.mockImplementation((...args: string[]) =>
      args[0] === 'fetch' ? '' : null,
    );
    const checked: string[] = [];
    producerMocks.refExists.mockImplementation((...refs: unknown[]) => {
      checked.push(String(refs[0]));
      return false;
    });
    producerMocks.resolveMergeBase.mockImplementation((...args: unknown[]) => {
      const probe = args[3] as { fetch: (r: string, b: string) => boolean };
      return { sha: null, baseFetchFailed: !probe.fetch('origin', 'v1.0') };
    });
    await reportFor({});
    expect(checked).toContain('refs/remotes/origin/v1.0');
    expect(checked).not.toContain('origin/v1.0');
  });

  it('the base fetch is an EXPLICIT branch refspec (no tag dwim)', async () => {
    // A bare-name fetch of a base that is also a tag name dwims onto the
    // TAG: exit 0, FETCH_HEAD-only, tracking ref untouched — the stale-base
    // state passing the freshness guard it never refreshed. The probe fetch
    // must name the branch source and the qualified tracking-ref
    // destination explicitly.
    //
    // 日本語
    // タグ名と同じ名前でもある base を素の名前で fetch すると、git の推測（dwim）でタグの方が選ばれる:
    // 終了コード 0、FETCH_HEAD のみ更新、追跡 ref は手つかず。つまり一度も更新していない鮮度チェックを
    // 古い base のまま通過してしまう。プローブの fetch は、取得元のブランチと完全修飾の追跡 ref の
    // 宛先を明示しなければならない（期待値: `+refs/heads/v1.0:refs/remotes/origin/v1.0`）。
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'v1.0',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
      }),
    );
    const fetched: string[][] = [];
    producerMocks.gitOpt.mockImplementation((...args: string[]) => {
      if (args[0] === 'fetch') fetched.push(args.slice(1));
      return args[0] === 'fetch' ? '' : null;
    });
    producerMocks.refExists.mockImplementation((...refs: unknown[]) => {
      void refs;
      return true;
    });
    producerMocks.resolveMergeBase.mockImplementation((...args: unknown[]) => {
      const probe = args[3] as { fetch: (r: string, b: string) => boolean };
      probe.fetch('origin', 'v1.0');
      return { sha: 'mb1', baseFetchFailed: false };
    });
    await reportFor({});
    expect(fetched).toEqual([
      ['origin', '--', '+refs/heads/v1.0:refs/remotes/origin/v1.0'],
    ]);
  });

  it('refuses a non-positive pr_number before any side effect', async () => {
    // `/^\d+$/` once admitted '0'; the guard promises a POSITIVE integer
    // and must reject before detection, auth, and the worktree lease.
    // かつて `/^\d+$/` は '0' を受け入れていた。ガードは「正の整数」を約束しており、
    // 検出・認証・ワークツリーのリースより前に拒否しなければならない。
    await expect(reportFor({ pr_number: '0' })).rejects.toThrow(
      /pr_number must be a positive integer, got "0"/,
    );
    expect(producerMocks.git).not.toHaveBeenCalled();
  });
  it('records the round cap its capture wiring writes — huge tier only with a clock (#9256)', async () => {
    // plan-diff and capture-local pin this wiring in their own handlers; the
    // fetch-pr side had no assertion because this harness steers the lightest
    // real path (no merge base → no diff). Override the two mocks that steer
    // it into a real diff instead: a resolvable merge base and a raw diff
    // buffer. A handler that forgot the deadline read — or the capture-time
    // tier call — would keep every budget unit test green and this one red.
    //
    // 日本語
    // plan-diff と capture-local はそれぞれのハンドラでこの配線を固定しているが、fetch-pr 側には
    // 検証がなかった。このテスト環境は最も軽い経路（merge base なし → 差分なし）へ誘導するからである。
    // そこで 2 つのモック（解決可能な merge base と、生の差分バッファ）を上書きし、本物の差分へ誘導する。
    // 締め切りの読み取りや、取得時の段階（tier）判定呼び出しを忘れたハンドラは、予算関連の単体テストを
    // すべて緑のままにしつつ、このテストだけを赤にする。
    // 【補足】huge（巨大）段階の差分では、時計（明示的な締め切り）が無ければ逆監査（reverse audit）ラウンドは 5、
    // 締め切りがあれば 3 に減ることを検証する。
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: 'beef0000',
      baseFetchFailed: false,
    });
    producerMocks.gitRaw.mockReturnValue(
      Buffer.from(makeDiff('src/huge.ts', 9000)),
    );

    const before = process.env[DEADLINE_ENV];
    try {
      delete process.env[DEADLINE_ENV];
      producerMocks.writeFileSync.mockClear();
      const noClock = await reportFor({});
      expect(noClock.srcDiffLines).toBeGreaterThanOrEqual(3000);
      expect(noClock.budget.reverseAuditRounds).toBe(5);

      // The default wall rides along, and is why the tier still reads 5: a
      // default is not an explicit clock.
      // 既定の締め切り時間（wall）も一緒に記録される。それでも段階が 5 のままなのは、
      // 既定値は明示的な時計ではないからである。
      expect(noClock.deadlineSeconds).toBe(DEFAULT_DEADLINE_SECONDS.huge);
      expect(noClock.deadlineSource).toBe('default');

      process.env[DEADLINE_ENV] = String(Math.floor(Date.now() / 1000) + 7200);
      producerMocks.writeFileSync.mockClear();
      const withClock = await reportFor({});
      expect(withClock.budget.reverseAuditRounds).toBe(3);
    } finally {
      if (before === undefined) delete process.env[DEADLINE_ENV];
      else process.env[DEADLINE_ENV] = before;
    }
  });
  it('records an explicit --deadline as a flag wall — and `none` as no wall', async () => {
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: 'beef0000',
      baseFetchFailed: false,
    });
    producerMocks.gitRaw.mockReturnValue(
      Buffer.from(makeDiff('src/huge.ts', 9000)),
    );
    // Isolate the reserve / compose-floor overrides too: the shell-priced
    // leg reads them from the ambient environment, and this repository's
    // own review job exports a reserve.
    // 予備時間（reserve）/ 最終組み立て下限（compose floor）の上書きも隔離する。シェルで価格付けされる
    // 判定（shell-priced leg）はそれらを周囲の環境変数から読み、このリポジトリ自身のレビュージョブは
    // reserve を export しているからである。
    const before = process.env[DEADLINE_ENV];
    const beforeReserve = process.env[RESERVE_ENV];
    const beforeFloor = process.env[COMPOSE_FLOOR_ENV];
    try {
      delete process.env[DEADLINE_ENV];
      delete process.env[RESERVE_ENV];
      delete process.env[COMPOSE_FLOOR_ENV];
      producerMocks.writeFileSync.mockClear();
      const flagged = await reportFor({ deadline: '120' });
      expect(flagged.deadlineSeconds).toBe(7200);
      expect(flagged.deadlineSource).toBe('flag');
      // The flag is an explicit clock: it flips the huge tier like the env.
      // フラグは明示的な時計: 環境変数と同様に huge 段階を切り替える（120 分 → 7200 秒）。
      expect(flagged.budget.reverseAuditRounds).toBe(3);

      producerMocks.writeFileSync.mockClear();
      const none = await reportFor({ deadline: 'none' });
      expect(none).not.toHaveProperty('deadlineSeconds');
      expect(none).not.toHaveProperty('deadlineSource');
      expect(none.budget.reverseAuditRounds).toBe(5);
    } finally {
      if (before === undefined) delete process.env[DEADLINE_ENV];
      else process.env[DEADLINE_ENV] = before;
      if (beforeReserve === undefined) delete process.env[RESERVE_ENV];
      else process.env[RESERVE_ENV] = beforeReserve;
      if (beforeFloor === undefined) delete process.env[COMPOSE_FLOOR_ENV];
      else process.env[COMPOSE_FLOOR_ENV] = beforeFloor;
    }
  });
  it('refuses a malformed --deadline before any side effect', async () => {
    await expect(reportFor({ deadline: 'soon' })).rejects.toThrow(
      /--deadline must be a whole number of minutes or `none`, got "soon"/,
    );
    // All three legs the production comment names: detection/auth (gh),
    // git, and the worktree lease — the destructive one (#9205).
    // 本番側のコメントが挙げる 3 つすべて: 検出/認証（gh）、git、そして破壊的な操作である
    // ワークツリーのリース（#9205）。
    expect(producerMocks.gh).not.toHaveBeenCalled();
    expect(producerMocks.git).not.toHaveBeenCalled();
    expect(vi.mocked(createReviewWorktreeLease)).not.toHaveBeenCalled();
  });
  it('refuses a --deadline this shell cannot hold a convergence under before any side effect, too', async () => {
    // The shell-priced bar is the second half of the same early check: a
    // wall the env-free rule admits (120 > 90) that this shell's reserve
    // override puts out of reach must fail here, not at the plan write
    // after detection, auth, the lease and the fetch have run.
    // The shell bar is skipped under an env epoch, and this repository's
    // own review job exports one — isolate it, or the case passes vacuously
    // there and fails here.
    //
    // 日本語
    // シェルで価格付けされる下限は、同じ早期チェックの後半である: 環境変数に依存しない規則では
    // 受け入れられる時間（120 > 90）でも、このシェルの reserve 上書きで届かなくなるなら、ここで失敗しなければ
    // ならない。検出・認証・リース・fetch が済んだ後の plan 書き込み時点で失敗してはいけない。
    // シェルの下限は環境変数のエポック（DEADLINE_ENV）があるとスキップされ、このリポジトリ自身の
    // レビュージョブはそれを export している。隔離しないと、あちらでは空疎に通り、こちらでは失敗する。
    const before = process.env[RESERVE_ENV];
    const beforeEpoch = process.env[DEADLINE_ENV];
    try {
      process.env[RESERVE_ENV] = '4800';
      delete process.env[DEADLINE_ENV];
      await expect(reportFor({ deadline: '120' })).rejects.toThrow(
        /shortest wall that can hold one here is 141 minutes/,
      );
      expect(producerMocks.gh).not.toHaveBeenCalled();
      expect(producerMocks.git).not.toHaveBeenCalled();
      expect(vi.mocked(createReviewWorktreeLease)).not.toHaveBeenCalled();
    } finally {
      if (before === undefined) delete process.env[RESERVE_ENV];
      else process.env[RESERVE_ENV] = before;
      if (beforeEpoch === undefined) delete process.env[DEADLINE_ENV];
      else process.env[DEADLINE_ENV] = beforeEpoch;
    }
  });

  // The lease is also a lock (#9205): a concurrent same-PR fetch-pr used to
  // stale-clean the holder's worktree before failing on, destroying it. The
  // refusal must precede every destructive step, including the lease write.
  // リースはロックでもある（#9205）: 同じ PR に対して並行して走った fetch-pr が、失敗する前に保持者の
  // ワークツリーを「古いもの」として掃除し、破壊していた。拒否はリースの書き込みを含む
  // すべての破壊的な手順より前に行わなければならない。
  // 【注意: 実装との差異】このコメントはリースロックについてのものだが、直後にあるのは prebuild の
  // describe で、リースロックのテストはその後ろの describe('lease lock') にある（配置のずれ）。
  // 【補足】prebuild の describe: QWEN_REVIEW_PREBUILD=1 のとき、plan を書いた後にワークツリーで
  // 依存のインストールとビルドを先に済ませ（prebuildWorktree）、結果を plan の dependencies に記録する配線を検証する。
  describe('prebuild (issue #10108)', () => {
    const OUT = '/tmp/fetch-report.json';
    const DEPS = {
      installed: true,
      built: true,
      note: '',
      report: tmpFile('pr-42', 'prebuild.json'),
      durationMs: 1234,
    };
    let savedPrebuild: string | undefined;

    beforeEach(() => {
      savedPrebuild = process.env['QWEN_REVIEW_PREBUILD'];
      process.env['QWEN_REVIEW_PREBUILD'] = '1';
      producerMocks.prebuildWorktree.mockReturnValue(DEPS);
      // Same reason as the defaults above: clearAllMocks keeps a
      // mockReturnValue the skip test below sets, so re-assert the
      // covered default every test starts from.
      // 上の既定値と同じ理由: clearAllMocks は下のスキップテストが設定する mockReturnValue を残すので、
      // すべてのテストの出発点である「カバーあり」の既定値を設定し直す。
      producerMocks.prebuildCovered.mockReturnValue(true);
    });

    afterEach(() => {
      if (savedPrebuild === undefined) {
        delete process.env['QWEN_REVIEW_PREBUILD'];
      } else {
        process.env['QWEN_REVIEW_PREBUILD'] = savedPrebuild;
      }
    });

    /** Every write of the plan, in order, parsed. （plan へのすべての書き込みを順番どおりに解析したもの） */
    function planWrites(): Array<Record<string, unknown>> {
      return producerMocks.writeFileSync.mock.calls
        .filter(([path]: unknown[]) => path === OUT)
        .map(([, body]: unknown[]) => JSON.parse(String(body)));
    }

    it('runs the prebuild against the fresh worktree and records it in the plan', async () => {
      const report = await reportFor({});
      expect(report.dependencies).toEqual(DEPS);
      // Agent 7's build-test reads the plan this command wrote, builds in
      // the worktree this command created, and writes beside the plan.
      // Agent 7 の build-test はこのコマンドが書いた plan を読み、このコマンドが作ったワークツリーで
      // ビルドし、plan の隣に結果を書く。
      expect(producerMocks.prebuildWorktree).toHaveBeenCalledTimes(1);
      expect(producerMocks.prebuildWorktree).toHaveBeenCalledWith({
        plan: OUT,
        worktree: worktreePath('42'),
        report: tmpFile('pr-42', 'prebuild.json'),
      });
    });

    it('writes the plan first, rewrites it with the outcome, and ledgers the FINAL write', async () => {
      await reportFor({});
      // build-test reads the plan for its file list, so the plan exists
      // before the prebuild runs; the outcome then lands in a rewrite.
      // build-test はファイル一覧を plan から読むので、plan は prebuild 実行前に存在する。
      // その後、結果は書き直し（2 回目の書き込み）に反映される。
      // 【補足】invocationCallOrder は vitest が全モック横断で振る通し番号で、呼び出し順序の検証に使う。
      const writes = planWrites();
      expect(writes).toHaveLength(2);
      expect(writes[0]).not.toHaveProperty('dependencies');
      expect(writes[1]).toHaveProperty('dependencies', DEPS);
      const [firstWrite, secondWrite] =
        producerMocks.writeFileSync.mock.invocationCallOrder.filter(
          (_order: number, i: number) =>
            producerMocks.writeFileSync.mock.calls[i][0] === OUT,
        );
      const prebuildOrder =
        producerMocks.prebuildWorktree.mock.invocationCallOrder[0];
      expect(prebuildOrder).toBeGreaterThan(firstWrite);
      expect(prebuildOrder).toBeLessThan(secondWrite);
      // The session ledger keys on the plan's mtime — the run epoch every
      // downstream fence reads through — so it must record the rewrite,
      // not the write the prebuild superseded.
      // セッション台帳は plan の mtime（下流のすべての柵 fence が読む「実行エポック」）をキーにするので、
      // prebuild で置き換えられた書き込みではなく、書き直しの方を記録しなければならない。
      const { appendRunSession } = await import('./lib/run-ledger.js');
      expect(vi.mocked(appendRunSession)).toHaveBeenCalledWith(OUT);
      expect(
        vi.mocked(appendRunSession).mock.invocationCallOrder[0],
      ).toBeGreaterThan(secondWrite);
    });

    it('is absent from the plan when the environment did not ask for it', async () => {
      delete process.env['QWEN_REVIEW_PREBUILD'];
      const report = await reportFor({});
      expect(report).not.toHaveProperty('dependencies');
      expect(producerMocks.prebuildWorktree).not.toHaveBeenCalled();
      // And the plan is written exactly once — byte-for-byte the pre-prebuild
      // fetch, for every local review.
      // そして plan はちょうど 1 回だけ書かれる。すべてのローカルレビューで、prebuild 導入前の fetch と
      // バイト単位で同じになる。
      expect(planWrites()).toHaveLength(1);
    });

    it('skips the prebuild and warns when the session-shell cover is absent', async () => {
      // The local shape: the opt-in is set, but no covering session
      // default is welded — a prebuild started under the built-in 120s
      // default dies mid-install with the whole fetch-pr call, so the
      // review degrades to the pre-prebuild flow instead.
      // ローカルの形: オプトインは設定されているが、それをカバーするセッションの既定値が組み込まれていない。
      // 組み込みの 120 秒の既定値のもとで始めた prebuild は、インストールの途中で fetch-pr 呼び出しごと
      // 強制終了されるので、代わりにレビューは prebuild 導入前の流れに劣化する（警告を出してスキップ）。
      producerMocks.prebuildCovered.mockReturnValue(false);
      const report = await reportFor({});
      expect(report).not.toHaveProperty('dependencies');
      expect(producerMocks.prebuildWorktree).not.toHaveBeenCalled();
      expect(planWrites()).toHaveLength(1);
      const line = producerMocks.writeStderrLine.mock.calls
        .map(([l]: unknown[]) => String(l))
        .find((l) => l.startsWith('Prebuild skipped:'));
      expect(line).toContain(PREBUILD_ENV);
    });

    it('skips the prebuild on an empty diff, where the skill stops before any agent runs', async () => {
      // A resolvable base whose range diffs to nothing: the capture
      // succeeds and is empty, which is the one shape `emptyDiff` accepts.
      // 解決可能な base だが、その範囲の差分が空: 取得は成功し中身は空。これが `emptyDiff` の
      // 受け入れる唯一の形である（スキルはエージェントを動かす前に停止するので prebuild は不要）。
      producerMocks.resolveMergeBase.mockReturnValue({
        sha: 'b'.repeat(40),
        baseFetchFailed: false,
      });
      const report = await reportFor({});
      expect(report.emptyDiff).toBe(true);
      expect(report).not.toHaveProperty('dependencies');
      expect(producerMocks.prebuildWorktree).not.toHaveBeenCalled();
    });

    it('announces the prebuild on stderr before the call, and the outcome after', async () => {
      // The call is a blocking prefix that emits nothing until it returns,
      // so the start line must precede it — a run killed mid-prebuild
      // otherwise ends its log at the plan write with no trace of where it
      // died. DEPS' 1234ms rounds to the 1s the success line quotes.
      //
      // 日本語
      // この呼び出しは戻るまで何も出力しないブロッキングな前処理なので、開始行はその前に出さなければ
      // ならない。そうしないと、prebuild の途中で kill された実行のログは plan の書き込みで終わり、
      // どこで止まったかの手がかりが残らない。DEPS の 1234ms は、成功行が示す 1s に丸められる。
      await reportFor({});
      const calls = producerMocks.writeStderrLine.mock.calls;
      const startIdx = calls.findIndex(([line]: unknown[]) =>
        String(line).startsWith('Prebuilding the worktree via build-test'),
      );
      expect(startIdx).toBeGreaterThanOrEqual(0);
      const prebuildOrder =
        producerMocks.prebuildWorktree.mock.invocationCallOrder[0];
      expect(
        producerMocks.writeStderrLine.mock.invocationCallOrder[startIdx],
      ).toBeLessThan(prebuildOrder);
      expect(String(calls[startIdx][0])).toContain(
        `(${PREBUILD_ENV}=1, budget ${PREBUILD_BUDGET_S}s)`,
      );
      const doneIdx = calls.findIndex(([line]: unknown[]) =>
        String(line).startsWith('Prebuilt the worktree in'),
      );
      expect(doneIdx).toBeGreaterThan(startIdx);
      expect(String(calls[doneIdx][0])).toBe(
        'Prebuilt the worktree in 1s: dependencies installed and the ' +
          "scoped build closure compiled; build-test's install is a no-op " +
          'on this tree.',
      );
    });

    // 不完全な prebuild（インストール失敗など）は note 付きで stderr に開示され、build-test が従来どおり自前で行うと伝えること。
    it('discloses an incomplete prebuild on stderr, with the note', async () => {
      producerMocks.prebuildWorktree.mockReturnValue({
        installed: false,
        built: false,
        note: 'npm ci exited 1',
        report: null,
        durationMs: 4321,
      });
      await reportFor({});
      const line = producerMocks.writeStderrLine.mock.calls
        .map(([l]: unknown[]) => String(l))
        .find((l) => l.startsWith('Prebuild did not complete in'));
      expect(line).toBe(
        'Prebuild did not complete in 4s (installed: false, built: false; ' +
          'npm ci exited 1); build-test installs and builds on its own ' +
          'path as before.',
      );
    });
  });

  // 【補足】リースロック: 同じ PR を別セッションがレビュー中なら、何も壊さずに分かりやすいエラーで拒否する。
  // foreignLease は「別セッション（session-other）が保持するリース」のフィクスチャ。
  describe('lease lock', () => {
    const foreignLease = {
      sessionId: 'session-other',
      promptId: 'prompt-other',
      target: 'pr-42',
      repositoryRoot: process.cwd(),
      worktreePath: '.qwen/tmp/review-pr-42',
      branch: 'qwen-review/pr-42',
    };

    it('refuses with an actionable error when another session holds the lease', async () => {
      vi.mocked(readReviewWorktreeLease).mockReturnValueOnce(foreignLease);
      vi.mocked(reviewLeaseHeldByAnotherSession).mockReturnValueOnce(true);

      await expect(reportFor({})).rejects.toThrow(
        'PR #42 is already being reviewed by another session ' +
          '(session session-other)',
      );
      // The lock must consult THIS PR's lease: mockReturnValueOnce is
      // argument-blind, so an unwired target leaves the race undetected.
      // ロックはこの PR のリースを参照しなければならない: mockReturnValueOnce は引数を見ないので、
      // ターゲットが正しく配線されていなくても競合は検出されないままになってしまう。
      expect(vi.mocked(readReviewWorktreeLease)).toHaveBeenCalledWith(
        process.cwd(),
        'pr-42',
      );
      // The decision must receive the lease that was read — same hazard, one
      // call over: an unwired `holder` makes the service return false for
      // every lease, silently disabling the lock.
      // 判定関数には読み取ったリースが渡されなければならない。1 つ隣の呼び出しで同じ危険がある:
      // `holder` が配線されていないと、サービスはすべてのリースに false を返し、ロックが黙って無効になる。
      expect(vi.mocked(reviewLeaseHeldByAnotherSession)).toHaveBeenCalledWith(
        foreignLease,
      );
      // Nothing was touched on the way out.
      // 抜ける途中で何にも触れていない。
      expect(vi.mocked(createReviewWorktreeLease)).not.toHaveBeenCalled();
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).not.toHaveBeenCalled();
      expect(producerMocks.git).not.toHaveBeenCalled();
      expect(producerMocks.gh).not.toHaveBeenCalled();
      expect(producerMocks.releaseWorktree).not.toHaveBeenCalled();
      expect(producerMocks.execFileSync).not.toHaveBeenCalled();
      expect(producerMocks.writeFileSync).not.toHaveBeenCalled();
    });

    // 保持者のセッションがもう存在しない場合に備え、エラーメッセージに削除すべきリースファイル名が含まれること。
    it('names the lease file to delete when the holder session is gone', async () => {
      vi.mocked(readReviewWorktreeLease).mockReturnValueOnce(foreignLease);
      vi.mocked(reviewLeaseHeldByAnotherSession).mockReturnValueOnce(true);

      await expect(reportFor({})).rejects.toThrow(
        'qwen-review-lease-pr-42.json',
      );
    });

    it('refuses a malformed pr_number before the gate, matching the lock to the destroyer', async () => {
      // The lease gate only engages `pr-\d+` targets, but `cleanStale`
      // destroys `worktreePath(prNumber)` for ANY input — `path.join`
      // normalizes `'5/.'` onto `review-pr-5`. Unvalidated, a malformed
      // number sails past the gate lease-less and deletes a live holder's
      // worktree (#9205 with the lock never engaged).
      //
      // 日本語
      // リースのゲートは `pr-\d+` 形式のターゲットにしか働かないが、`cleanStale` はどんな入力に対しても
      // `worktreePath(prNumber)` を破壊する。`path.join` は `'5/.'` を `review-pr-5` に正規化するからである。
      // 検証しなければ、不正な番号はリースなしでゲートを素通りし、生きている保持者のワークツリーを削除してしまう
      // （ロックが一度も働かない形の #9205）。つまり「ロックの対象」と「破壊する対象」を一致させる検証である。
      await expect(reportFor({ pr_number: '5/.' })).rejects.toThrow(
        'fetch-pr: pr_number must be a positive integer, got "5/."',
      );
      expect(producerMocks.releaseWorktree).not.toHaveBeenCalled();
      expect(producerMocks.git).not.toHaveBeenCalled();
      expect(producerMocks.gh).not.toHaveBeenCalled();
      expect(vi.mocked(createReviewWorktreeLease)).not.toHaveBeenCalled();
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).not.toHaveBeenCalled();
    });

    it('refuses a zero pr_number the regex disjunct alone accepts', async () => {
      // `'0'` matches `\d+`; only `Number(prNumber) <= 0` rejects it.
      // Unpinned, fetch-pr engages the gate for `pr-0` and stale-cleans
      // `review-pr-0` lease-less before the fetch fails.
      // `'0'` は `\d+` に一致し、それを拒否するのは `Number(prNumber) <= 0` だけ。これを固定しないと、
      // fetch-pr は `pr-0` に対してゲートを働かせ、fetch が失敗する前にリースなしで `review-pr-0` を
      // 古いものとして掃除してしまう。
      await expect(reportFor({ pr_number: '0' })).rejects.toThrow(
        'fetch-pr: pr_number must be a positive integer, got "0"',
      );
      expect(producerMocks.releaseWorktree).not.toHaveBeenCalled();
      expect(vi.mocked(createReviewWorktreeLease)).not.toHaveBeenCalled();
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).not.toHaveBeenCalled();
    });

    it('refuses to run when the lease cannot register for lack of identity', async () => {
      // A bare-terminal fetch-pr has neither id; the lease write no-ops on
      // them, and a lease-less run builds the whole review state with no
      // lock against concurrent sessions (#9205). Fail closed like the
      // takeover rule does.
      // 素のターミナルから実行した fetch-pr はどちらの ID も持たない。リースの書き込みはその場合何もせず、
      // リースなしの実行は並行セッションに対するロックなしでレビュー状態全体を構築してしまう（#9205）。
      // 引き継ぎ（takeover）規則と同じく、安全側に倒して失敗させる。
      delete process.env['QWEN_CODE_SESSION_ID'];
      delete process.env['QWEN_CODE_PROMPT_ID'];

      await expect(reportFor({})).rejects.toThrow('QWEN_CODE_SESSION_ID');

      expect(vi.mocked(readReviewWorktreeLease)).not.toHaveBeenCalled();
      expect(vi.mocked(createReviewWorktreeLease)).not.toHaveBeenCalled();
      expect(producerMocks.releaseWorktree).not.toHaveBeenCalled();
      expect(producerMocks.git).not.toHaveBeenCalled();
      expect(producerMocks.gh).not.toHaveBeenCalled();
    });

    it('lets the holding session re-fetch its own lease', async () => {
      // Ownership is per session, not per prompt: a later round re-fetches
      // while its own earlier prompt's lease is still on disk.
      // 所有権はプロンプト単位ではなくセッション単位: 後のラウンドは、自分の以前のプロンプトのリースが
      // まだディスク上にある状態で再取得する。
      vi.mocked(readReviewWorktreeLease).mockReturnValueOnce({
        ...foreignLease,
        sessionId: 'session-self',
        promptId: 'prompt-earlier',
      });
      vi.mocked(reviewLeaseHeldByAnotherSession).mockReturnValueOnce(false);

      await reportFor({});

      expect(vi.mocked(createReviewWorktreeLease)).toHaveBeenCalledTimes(1);
      // Pin the lease's ARGUMENTS — the service silently no-ops on a malformed
      // target or missing ids, so an unwired field writes nothing and voids
      // the lock with every other test still green.
      // リースの引数を固定する。サービスは不正なターゲットや ID 欠落のとき黙って何もしないので、
      // 配線されていないフィールドがあると何も書かれずロックが無効になり、他のテストはすべて緑のままになる。
      expect(vi.mocked(createReviewWorktreeLease)).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: 'session-self',
          promptId: 'prompt-now',
          target: 'pr-42',
          repositoryRoot: process.cwd(),
          // Through the REAL (unmocked) path helper, so the expectation
          // tracks the platform separator instead of pinning a POSIX
          // literal against it.
          // 本物の（モックしていない）パスヘルパーを通すので、期待値は POSIX 形式のリテラルに固定されず、
          // プラットフォームの区切り文字に追従する。
          worktreePath: worktreePath('42'),
          branch: 'qwen-review/pr-42',
        }),
      );
      // Success must NOT clear the lease: it persists so a concurrent session
      // cannot stale-clean this run's live worktree. A catch→finally refactor
      // would delete it here while every rollback test stays green.
      // 成功時はリースを消してはならない: 並行セッションがこの実行の生きたワークツリーを古いものとして
      // 掃除できないよう、リースは残り続ける。catch を finally に変えるリファクタリングをすると、
      // ロールバック系のテストはすべて緑のままで、ここでリースが削除されてしまう。
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).not.toHaveBeenCalled();
    });

    it('writes the lease before the stale-clean and the first git call', async () => {
      // The ordering IS the lock's window: session B starting while session A
      // sits inside the network-bound fetch must still see A's lease. Moving
      // the write after any destructive or network step (#9205's interleave)
      // keeps every other test green while widening that window.
      // refExists true so BOTH destructive legs of cleanStale run — the
      // branch deletion must also come after the lease is visible.
      //
      // 日本語
      // この順序こそがロックの有効範囲（window）: セッション A がネットワーク待ちの fetch 中にセッション B が
      // 始まっても、B は A のリースを見なければならない。書き込みを破壊的な手順やネットワーク処理の後へ
      // 移すと（#9205 の割り込み）、他のテストはすべて緑のままでその隙間が広がる。
      // refExists を true にして cleanStale の破壊的な 2 つの処理（ワークツリー解放とブランチ削除）を両方実行させる。
      // ブランチ削除もリースが見えるようになった後でなければならない。
      // 【補足】`!` は TypeScript の非 null アサーション（undefined でないと宣言する）。
      producerMocks.refExists.mockReturnValue(true);

      await reportFor({});

      const leaseOrder = vi.mocked(createReviewWorktreeLease).mock
        .invocationCallOrder[0]!;
      expect(leaseOrder).toBeLessThan(
        producerMocks.releaseWorktree.mock.invocationCallOrder[0]!,
      );
      expect(leaseOrder).toBeLessThan(
        producerMocks.git.mock.invocationCallOrder[0]!,
      );
      expect(leaseOrder).toBeLessThan(
        producerMocks.gitOpt.mock.invocationCallOrder[0]!,
      );
    });

    it('refuses a poisoned launch directory before the sweep and the fetch', async () => {
      // The launch directory is where every git command here without an
      // explicit `-C` finds its repository, and in the nested geometry that
      // directory sits inside the OUTER review's read-write mount. Gating only
      // the `worktree add` at step 4 left `cleanStale`'s force-remove and the
      // PR fetch resolving through the very pointer the gate distrusts — a
      // fetch through a planted repository loads its transport config and runs
      // it on the host.
      //
      // So the assertion is ordering, not just refusal: NOTHING may have run.
      // Not the lease read, not the sweep, not one git call.
      //
      // 日本語
      // 起動ディレクトリは、ここで明示的な `-C` を付けずに実行するすべての git コマンドがリポジトリを
      // 見つける場所であり、入れ子の構成ではそのディレクトリが外側のレビューの読み書き可能なマウントの中にある。
      // 手順 4 の `worktree add` だけを判定していたため、`cleanStale` の強制削除と PR の fetch は、
      // ゲートが信用しないまさにそのポインタ経由で解決されていた。仕込まれたリポジトリを通じた fetch は
      // その transport 設定を読み込み、ホスト上で実行してしまう。
      //
      // だから検証は拒否だけでなく順序である: 何も実行されていてはならない。
      // リースの読み取りも、掃除（sweep）も、git 呼び出し 1 つも。
      producerMocks.untrustedRepositoryFrom.mockReturnValue(
        'the launch dir resolves to an admin entry inside the review temp dir',
      );

      await expect(reportFor({})).rejects.toThrow(
        /refusing to review PR #42 from this directory/,
      );

      expect(producerMocks.untrustedRepositoryFrom).toHaveBeenCalledWith(
        process.cwd(),
      );
      expect(producerMocks.releaseWorktree).not.toHaveBeenCalled();
      expect(producerMocks.git).not.toHaveBeenCalled();
      // `gitRaw` is a git call too, and the scratch-directory guard makes one
      // (`ls-files -s -z`) and then creates `.qwen/tmp`. It answers an empty
      // listing under this suite's mock, so a guard placed ahead of the gate
      // runs silently and the refusal below it still fires — the message
      // assertion alone cannot see the order.
      // `gitRaw` も git 呼び出しであり、スクラッチディレクトリのガードはそれを 1 回（`ls-files -s -z`）行ってから
      // `.qwen/tmp` を作る。このスイートのモックでは空の一覧を返すので、ゲートより前に置かれたガードは
      // 黙って実行され、その後の拒否も発生する。メッセージの検証だけでは順序が見えない。
      expect(producerMocks.gitRaw).not.toHaveBeenCalled();
      expect(producerMocks.mkdirSync).not.toHaveBeenCalled();
      expect(producerMocks.execFileSync).not.toHaveBeenCalled();
      expect(vi.mocked(readReviewWorktreeLease)).not.toHaveBeenCalled();
      expect(vi.mocked(createReviewWorktreeLease)).not.toHaveBeenCalled();
    });
  });

  // A handled failure after the lease write must roll the lease back with the
  // rest of the state: the lock refuses any later session that finds another
  // session's lease, so one left behind blocks every later review of this PR
  // until it is deleted by hand.
  // リース書き込み後に処理された失敗は、他の状態と一緒にリースもロールバックしなければならない:
  // ロックは別セッションのリースを見つけた後続セッションをすべて拒否するので、取り残されたリースは
  // 手で削除されるまでこの PR の以後のレビューをすべてブロックしてしまう。
  describe('lease rollback on failure', () => {
    it('clears the lease when the PR fetch fails', async () => {
      producerMocks.git.mockImplementation(() => {
        throw new Error('network down');
      });

      await expect(reportFor({})).rejects.toThrow(
        'Failed to fetch PR #42 from remote "origin"',
      );
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).toHaveBeenCalledWith(
        process.cwd(),
        'pr-42',
        { sessionId: 'session-self', promptId: 'prompt-now' },
      );
    });

    it('keeps a pre-existing same-session lease when a re-fetch fails', async () => {
      // A drift restart enters holding its own earlier lease. A failure
      // must not delete it: the session is still mid-review, and dropping
      // the lock lets a session refused minutes earlier through the
      // emptied gate to stale-clean the live worktree (#9205).
      // ドリフト再起動（drift restart）は自分の以前のリースを保持したまま入ってくる。失敗してもそれを
      // 削除してはならない: セッションはまだレビュー途中であり、ロックを外すと数分前に拒否されたセッションが
      // 空になったゲートを通り抜け、生きたワークツリーを古いものとして掃除してしまう（#9205）。
      vi.mocked(readReviewWorktreeLease).mockReturnValueOnce({
        sessionId: 'session-self',
        promptId: 'prompt-earlier',
        target: 'pr-42',
        repositoryRoot: process.cwd(),
        worktreePath: worktreePath('42'),
        branch: 'qwen-review/pr-42',
      });
      vi.mocked(reviewLeaseHeldByAnotherSession).mockReturnValueOnce(false);
      producerMocks.git.mockImplementation(() => {
        throw new Error('network down');
      });

      await expect(reportFor({})).rejects.toThrow(
        'Failed to fetch PR #42 from remote "origin"',
      );
      expect(vi.mocked(clearReviewWorktreeLease)).not.toHaveBeenCalled();
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).not.toHaveBeenCalled();
    });

    it('clears the lease when the metadata fetch fails', async () => {
      producerMocks.gh.mockImplementation(() => {
        throw new Error('gh unavailable');
      });

      await expect(reportFor({})).rejects.toThrow(
        'Failed to fetch PR #42 metadata',
      );
      // Through `lib/git`'s gated wrapper, not a direct `execFileSync`: the
      // rollback runs from the launch directory, `branch -D` is a
      // reference-transaction hook channel, and an ungated spawn there executes
      // whatever hooks a planted pointer configures. The wrapper also carries
      // the sanitized env and the timeout the direct spawn lacked.
      // 直接の `execFileSync` ではなく `lib/git` のゲート付きラッパーを通す: ロールバックは起動ディレクトリで
      // 実行され、`branch -D` は reference-transaction フックが発火する経路であり、そこでゲートなしに
      // プロセスを起動すると、仕込まれたポインタが設定したフックが何でも実行されてしまう。
      // ラッパーは、直接起動に欠けていた無害化された環境変数とタイムアウトも備えている。
      expect(producerMocks.gitOpt).toHaveBeenCalledWith(
        'branch',
        '-D',
        'qwen-review/pr-42',
      );
      expect(producerMocks.execFileSync).not.toHaveBeenCalled();
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).toHaveBeenCalledWith(
        process.cwd(),
        'pr-42',
        { sessionId: 'session-self', promptId: 'prompt-now' },
      );
      // Teardown mirrors the acquisition window: the destructive branch
      // rollback first, the lease released LAST — a clear that lands before
      // `branch -D` lets another session through the emptied gate while the
      // deletion is still pending. Compare the FIRST clear: the outer catch's
      // second clear fires after the branch leg anyway.
      // 後片付けは取得時の順序を鏡写しにする: まず破壊的なブランチのロールバック、リースの解放は最後。
      // `branch -D` より前に解放すると、削除が保留中のまま別セッションが空のゲートを通り抜けてしまう。
      // 比較するのは最初の解放: 外側の catch による 2 回目の解放は、どのみちブランチ処理の後に起きる。
      expect(producerMocks.gitOpt.mock.invocationCallOrder[0]!).toBeLessThan(
        vi.mocked(clearReviewWorktreeLeaseIfOwned).mock.invocationCallOrder[0]!,
      );
    });

    it('records the resolved merge base host-side, fetch failure or not (R3-5, R3-7)', async () => {
      // The only production caller of the host-side anchor `base-tree` rules
      // on. The anchor has to belong to the capture that OWNS the plan:
      // skipping the record on a failed base fetch left a previous round's
      // value standing in the lease, and the anchor then AUTHENTICATED a plan
      // the mount had rewritten back to that stale sha.
      //
      // 日本語
      // `base-tree` が判断に使うホスト側アンカー（merge base）を記録する唯一の本番呼び出し元。
      // アンカーは plan を所有する取得（capture）に属していなければならない: base の fetch 失敗時に記録を
      // 省いていたため、前のラウンドの値がリースに残り、マウント側でその古い sha に書き戻された plan を
      // アンカーが「正当」と認めてしまっていた。
      const recorded = vi.mocked(recordReviewWorktreeLeaseMergeBase);

      producerMocks.resolveMergeBase.mockImplementation(() => ({
        sha: 'mb-resolved',
        baseFetchFailed: false,
      }));
      await reportFor({});
      // The session id is passed too, so a capture that lost the
      // acquisition race cannot write its base over the live review's lease.
      // セッション ID も渡すので、取得競争に負けた取得処理が、生きているレビューのリースに自分の base を
      // 上書きすることはできない。
      expect(recorded).toHaveBeenCalledWith(
        process.cwd(),
        'pr-42',
        'mb-resolved',
        expect.any(String),
        { stale: false },
      );

      // The failed-fetch round records too — WITH the capture's ruling that
      // the sha may be stale, which `base-tree` refuses on. Left in the plan
      // alone, that ruling was the reviewed code's to flip (R5-7); and it is
      // not a reason to leave the anchor pointing at someone else's round.
      // fetch に失敗したラウンドも記録する。ただし「sha が古いかもしれない」という取得側の判定
      // （stale: true、`base-tree` はこれを拒否する）を付ける。plan の中だけに置くと、その判定は
      // レビュー対象のコードが反転できてしまう（R5-7）。また、アンカーを他人のラウンドに向けたままにする理由にもならない。
      recorded.mockClear();
      producerMocks.resolveMergeBase.mockImplementation(() => ({
        sha: 'mb-stale',
        baseFetchFailed: true,
      }));
      await reportFor({});
      expect(recorded).toHaveBeenCalledWith(
        process.cwd(),
        'pr-42',
        'mb-stale',
        expect.any(String),
        { stale: true },
      );

      // No merge base at all: nothing to anchor, and nothing recorded.
      // merge base がまったく無い: アンカーにするものがなく、何も記録しない。
      recorded.mockClear();
      producerMocks.resolveMergeBase.mockImplementation(() => ({
        sha: null,
        baseFetchFailed: false,
      }));
      await reportFor({});
      expect(recorded).not.toHaveBeenCalled();
    });

    it('lets the step-4 launch-dir refusal propagate unwrapped, with no rollback', async () => {
      // The second ask sits OUTSIDE the try whose catch rolls the fetched ref
      // back. Thrown inside, the refusal was caught by that rollback, which
      // deleted the ref through the very pointer the refusal had just declared
      // untrusted — `branch -D` is a reference-transaction hook channel — and
      // then re-wrapped the refusal as `Failed to create worktree at …`,
      // indistinguishable from an infrastructure failure. Outside, it reaches
      // the lease rollback, which spawns no git at all, and the user unmangled.
      //
      // 日本語
      // 2 回目の確認は、取得した ref をロールバックする catch を持つ try の「外」にある。内側で投げていたときは、
      // 拒否がそのロールバックに捕まり、拒否が「信用できない」と宣言したばかりのポインタ経由で ref を削除し
      // （`branch -D` は reference-transaction フックの経路）、さらに拒否を `Failed to create worktree at …` として
      // 包み直していたため、インフラの失敗と区別がつかなかった。外側なら、git を一切起動しないリースの
      // ロールバックに到達し、利用者には加工されないまま届く。
      producerMocks.untrustedRepositoryFrom
        .mockReturnValueOnce(null) // the hoisted gate at the top of the run （実行冒頭に引き上げられたゲート）
        .mockReturnValueOnce(
          '/repo/.qwen/tmp/review-pr-42 resolves to an admin entry inside the review temp dir',
        );

      await expect(reportFor({})).rejects.toThrow(
        /^refusing to create a review worktree: /,
      );
      expect(producerMocks.gitOpt).not.toHaveBeenCalledWith(
        'branch',
        '-D',
        'qwen-review/pr-42',
      );
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).toHaveBeenCalled();
    });

    it('refuses the step-4 create when a symlinked ancestor of the worktree path survived the sweep (R27-9)', async () => {
      // `cleanStale`'s releaseWorktree DECLINES to free through a symlinked
      // ancestor — it prints a line and leaves the link standing — so "the
      // sweep just ran" is not proof the parent of `wt` is real. Without the
      // ancestor arm beside the launch-dir gate, `mkdirSync(dirname(wt))`
      // creates through the link and `git worktree add` checks the PR's code
      // out at the link's target: outside the review temp dir, where
      // `mountRootFor` answers null and the build/test phase runs
      // unsandboxed in a directory the planter chose.
      //
      // 日本語
      // `cleanStale` の releaseWorktree は、シンボリックリンクの祖先を経由した解放を拒否する（1 行出力して
      // リンクを残す）。したがって「掃除が終わった直後」は `wt` の親が本物である証拠にならない。
      // 起動ディレクトリのゲートの隣に祖先チェックがないと、`mkdirSync(dirname(wt))` はリンク経由で作成し、
      // `git worktree add` は PR のコードをリンク先にチェックアウトしてしまう: そこはレビュー用一時ディレクトリの
      // 外で、`mountRootFor` は null を返し、ビルド/テスト段階が仕込んだ者の選んだディレクトリで
      // サンドボックスなしに実行される。
      const tmpParent = join(process.cwd(), '.qwen', 'tmp');
      const linkStat = {
        isSymbolicLink: () => true,
        isFile: () => false,
      };
      producerMocks.lstatSync.mockImplementation((path?: unknown) => {
        if (String(path) === tmpParent) return linkStat;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });

      await expect(reportFor({})).rejects.toThrow(
        /refusing to create a review worktree at .*is a symlink/,
      );
      // Nothing was created through the link — no mkdir, no worktree add —
      // and the fetched ref survives the refusal for the next run's
      // cleanStale to sweep (the arm sits outside the rollback try).
      //
      // ONE mkdir, not none: the entry guard creates `.qwen/tmp` before any
      // of this, while the mock still answers ENOENT for the relative
      // spelling it asks about — the link this test plants is the one that
      // appears afterwards. Step 4's `mkdirSync(dirname(wt))` takes the very
      // same arguments, so the count is what tells them apart: a second call
      // is the create through the link.
      //
      // 日本語
      // リンク経由では何も作られていない（mkdir も worktree add もない）。取得した ref は拒否後も残り、
      // 次の実行の cleanStale が掃除する（このチェックはロールバックの try の外にある）。
      //
      // mkdir は 0 回ではなく 1 回: 入口のガードがこれらより前に `.qwen/tmp` を作る。そのときモックは、
      // 問い合わせられた相対パス表記に対してまだ ENOENT を返す。このテストが仕込むリンクは後から現れるものである。
      // 手順 4 の `mkdirSync(dirname(wt))` はまったく同じ引数を取るので、両者を区別するのは回数であり、
      // 2 回目の呼び出しがあればそれはリンク経由の作成である。
      expect(producerMocks.mkdirSync).toHaveBeenCalledTimes(1);
      expect(producerMocks.git).not.toHaveBeenCalledWith(
        'worktree',
        'add',
        expect.anything(),
        expect.anything(),
      );
      expect(producerMocks.gitOpt).not.toHaveBeenCalledWith(
        'branch',
        '-D',
        'qwen-review/pr-42',
      );
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).toHaveBeenCalled();
    });

    it('refuses the step-4 create when the link sits AT the worktree path (R32-11)', async () => {
      // The ancestor arm asked `dirname(wt)` and never `wt` itself, so a link
      // planted at the destination — the cheaper plant of the two — walked
      // straight through it. `releaseWorktree` unlinks a leaf link it can
      // reach, but `cleanStale` only WARNS when the release reports
      // `freed: false` (an EACCES on `.qwen/tmp` is enough) and runs on to
      // here; `mkdirSync(dirname(wt))` is then a no-op on the real parent and
      // `git worktree add wt ref` creates and checks out THROUGH the link —
      // measured on git 2.43, exit 0 with the tree in the external directory.
      //
      // 日本語
      // 祖先チェックは `dirname(wt)` だけを確認し `wt` 自体は見ていなかったので、宛先そのものに仕込まれた
      // リンク（2 つのうち安価な仕込み方）はそのまま素通りしていた。`releaseWorktree` は到達できる末端の
      // リンクを削除するが、`cleanStale` は解放が `freed: false` を報告しても警告するだけ（`.qwen/tmp` の
      // EACCES で十分起きる）でここまで進む。すると `mkdirSync(dirname(wt))` は本物の親に対して何もせず、
      // `git worktree add wt ref` はリンクを通して作成・チェックアウトする。git 2.43 で実測し、
      // 終了コード 0 で外部ディレクトリにツリーができた。
      const wt = join(process.cwd(), '.qwen', 'tmp', 'review-pr-42');
      const linkStat = {
        isSymbolicLink: () => true,
        isFile: () => false,
      };
      producerMocks.lstatSync.mockImplementation((path?: unknown) => {
        if (String(path) === wt) return linkStat;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });

      await expect(reportFor({})).rejects.toThrow(
        /refusing to create a review worktree at .*is a symlink/,
      );
      // The entry guard's mkdir only — see the ancestor test above.
      // 入口ガードの mkdir だけ。上の祖先テストを参照。
      expect(producerMocks.mkdirSync).toHaveBeenCalledTimes(1);
      expect(producerMocks.git).not.toHaveBeenCalledWith(
        'worktree',
        'add',
        expect.anything(),
        expect.anything(),
      );
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).toHaveBeenCalled();
    });

    it('clears the lease when the worktree add fails', async () => {
      producerMocks.git.mockImplementation((...args: string[]) => {
        if (args[0] === 'worktree') throw new Error('disk full');
        return args[0] === 'rev-parse' ? 'f00df00d' : '';
      });

      await expect(reportFor({})).rejects.toThrow(
        'Failed to create worktree at',
      );
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).toHaveBeenCalledWith(
        process.cwd(),
        'pr-42',
        { sessionId: 'session-self', promptId: 'prompt-now' },
      );
    });

    it('clears the lease when a post-worktree step fails (the report write)', async () => {
      // The rollback must reach EVERY throwing path after the lease write,
      // not only the wrapped catches: a run that dies on the final report
      // write exits non-zero while the lease persists, refusing every later
      // review of this PR until the file is deleted by hand.
      // ロールバックは、包まれた catch だけでなく、リース書き込み後に例外を投げうるすべての経路に届かなければ
      // ならない: 最後のレポート書き込みで死んだ実行は、リースを残したまま非 0 で終了し、ファイルが手で
      // 削除されるまでこの PR の以後のレビューをすべて拒否してしまう。
      producerMocks.writeFileSync.mockImplementationOnce(() => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      });

      await expect(reportFor({})).rejects.toThrow('ENOSPC');
      expect(vi.mocked(clearReviewWorktreeLeaseIfOwned)).toHaveBeenCalledWith(
        process.cwd(),
        'pr-42',
        { sessionId: 'session-self', promptId: 'prompt-now' },
      );
    });

    it('still surfaces the original cause when the lease rollback itself throws', async () => {
      // The rollback is best-effort (tryRemove): an un-removable lease file —
      // EACCES on a shared runner, EROFS on a read-only fs — must not mask the
      // failure that triggered the rollback, and the lease wedge it would
      // otherwise report is secondary to naming the real cause.
      // ロールバックはベストエフォート（tryRemove）: 削除できないリースファイル（共有ランナーでの EACCES、
      // 読み取り専用 fs での EROFS）が、ロールバックの引き金となった失敗を覆い隠してはならない。
      // リースが詰まることの報告は、本当の原因を示すことに比べれば二次的である。
      producerMocks.git.mockImplementation(() => {
        throw new Error('network down');
      });
      vi.mocked(clearReviewWorktreeLeaseIfOwned).mockImplementationOnce(() => {
        throw new Error('EACCES: permission denied, unlink lease');
      });

      await expect(reportFor({})).rejects.toThrow(
        'Failed to fetch PR #42 from remote "origin"',
      );
    });
  });

  it('preserves the earliest window opening across drift restarts of the same PR', async () => {
    // A drift restart reruns fetch-pr and overwrites this report; the audit
    // boundary must keep reaching back to the abandoned attempt's opening.
    // ドリフト再起動は fetch-pr を再実行してこのレポートを上書きする。監査の境界（auditSince）は、
    // 放棄された試行の開始時点まで遡り続けなければならない。
    producerMocks.readFileSync.mockReturnValue(
      JSON.stringify({
        prNumber: '42',
        fetchedAt: '2020-01-01T00:00:00.000Z',
      }),
    );
    const report = await reportFor({});
    expect(report.auditSince).toBe('2020-01-01T00:00:00.000Z');
    expect(report.fetchedAt).not.toBe('2020-01-01T00:00:00.000Z');
  });

  it('prefers a prior auditSince over its fetchedAt (the third-restart case)', async () => {
    // On a third restart the prior report already carries an auditSince
    // EARLIER than its own fetchedAt; that earliest opening must win, not the
    // prior fetchedAt. Seeds both so the auditSince-preference branch runs.
    // 3 回目の再起動では、前のレポートがすでに自身の fetchedAt より早い auditSince を持っている。
    // 勝つべきはその最も早い開始時点であり、前の fetchedAt ではない。両方を仕込んで auditSince 優先の分岐を通す。
    producerMocks.readFileSync.mockReturnValue(
      JSON.stringify({
        prNumber: '42',
        auditSince: '2020-01-01T00:00:00.000Z',
        fetchedAt: '2022-06-01T00:00:00.000Z',
      }),
    );
    const report = await reportFor({});
    expect(report.auditSince).toBe('2020-01-01T00:00:00.000Z');
  });

  it('does not inherit an extended-year forgery that sorts before today', async () => {
    // `'+275760-09-13…'` parses to the maximum Date yet sorts
    // lexicographically BEFORE any `'2026-…'` string — a string-compared
    // bound inherited exactly the far-future forgery it exists to reject,
    // and cleanup's `comments?since=<far future>` audit then returned
    // nothing. The bound compares numerically.
    // `'+275760-09-13…'` は Date の最大値として解析されるのに、辞書順ではどの `'2026-…'` 文字列よりも前に並ぶ。
    // 文字列比較の境界は、まさに拒否するための遠い未来の偽造値を引き継いでしまい、cleanup の
    // `comments?since=<遠い未来>` 監査は何も返さなかった。境界は数値で比較する。
    producerMocks.readFileSync.mockReturnValue(
      JSON.stringify({
        prNumber: '42',
        auditSince: '+275760-09-13T00:00:00.000Z',
        fetchedAt: '+275760-09-13T00:00:00.000Z',
      }),
    );
    const report = await reportFor({});
    expect(report.auditSince).toBe(report.fetchedAt);
  });

  // 同じパスに残っていた別 PR（#999）のレポートからは監査ウィンドウを引き継がないこと。
  it('does not inherit a window from a DIFFERENT PR left at the same path', async () => {
    producerMocks.readFileSync.mockReturnValue(
      JSON.stringify({
        prNumber: '999',
        fetchedAt: '2020-01-01T00:00:00.000Z',
      }),
    );
    const report = await reportFor({});
    expect(report.auditSince).toBe(report.fetchedAt);
  });

  it('warns (not silently resets) when a prior report exists but is corrupt', async () => {
    // A crash mid-write leaves truncated JSON. Silently resetting auditSince
    // would let a bypass write from the abandoned attempt escape the window.
    // 書き込み途中のクラッシュは途切れた JSON を残す。auditSince を黙ってリセットすると、放棄された試行での
    // バイパス書き込みが監査ウィンドウから漏れてしまう（だから警告を出す）。
    producerMocks.readFileSync.mockReturnValue('{"prNumber":"42","audit');
    const report = await reportFor({});
    expect(report.auditSince).toBe(report.fetchedAt); // best available （得られる最善の値）
    const warned = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .some((l) => l.includes('not valid JSON'));
    expect(warned).toBe(true);
  });

  // ---- the --since incremental branches, driven through the real handler ----
  // ---- --since による増分レビューの分岐を、本物のハンドラ経由で動かす ----
  // 【補足】増分レビュー: 前回レビュー済みのコミット（アンカー）から head までに変わったファイルだけに
  // レビュー範囲を絞る仕組み。ANCHOR/BASE は 40 桁の疑似 SHA。

  const ANCHOR = 'a'.repeat(40);
  const BASE = 'b'.repeat(40);
  /**
   * ONE coherent history across TWO files, because narrowing is per FILE:
   *
   *   base   a.ts [line, line2, line3, ctx, ctx2]   b.ts [x, y]
   *   anchor a.ts + `added`                          b.ts + `y2`
   *   head   a.ts + 200 bulk lines                   b.ts unchanged since anchor
   *
   * The round touches only `a.ts`, so the published scope is `a.ts`'s section
   * ENTIRE — both hunks, including the one the anchor round already covered —
   * and `b.ts` is dropped. The saving is the untouched file; over-inclusion
   * inside a touched file is the deliberate price of never dropping a hunk
   * two independent Myers alignments place differently.
   *
   * 日本語
   * 絞り込みはファイル単位なので、2 つのファイルにまたがる 1 つの一貫した履歴を用意する（上の図）。
   *
   * このラウンドで触れるのは `a.ts` だけなので、公開されるスコープは `a.ts` のセクション全体
   * （アンカー時点のラウンドでカバー済みのハンクも含む両方のハンク）で、`b.ts` は除外される。
   * 節約になるのは触れていないファイルである。触れたファイル内で余分に含めてしまうのは、2 つの独立した
   * Myers 差分アルゴリズムの位置合わせが異なる位置に置くハンクを決して落とさないための、意図的な代償である。
   */
  const FULL_DIFF = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,3 +1,4 @@',
    ' line',
    '+added',
    ' line2',
    ' line3',
    '@@ -50,2 +51,202 @@',
    ' ctx',
    ...Array.from({ length: 200 }, (_, i) => `+bulk ${i}`),
    ' ctx2',
    'diff --git a/b.ts b/b.ts',
    '--- a/b.ts',
    '+++ b/b.ts',
    '@@ -1,2 +1,2 @@',
    ' x',
    '+y2',
    '',
  ].join('\n');
  /** `anchor..head`: only `a.ts` changed since the anchor. （アンカー以降に変わったのは `a.ts` だけ） */
  const DELTA_DIFF = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -51,2 +51,202 @@',
    ' ctx',
    ...Array.from({ length: 200 }, (_, i) => `+bulk ${i}`),
    ' ctx2',
    '',
  ].join('\n');
  /** `a.ts`'s section whole; `b.ts` gone. （`a.ts` のセクションは丸ごと残り、`b.ts` は消える。） */
  const NARROWED = [
    'diff --git a/a.ts b/a.ts',
    '--- a/a.ts',
    '+++ b/a.ts',
    '@@ -1,3 +1,4 @@',
    ' line',
    '+added',
    ' line2',
    ' line3',
    '@@ -50,2 +51,202 @@',
    ' ctx',
    ...Array.from({ length: 200 }, (_, i) => `+bulk ${i}`),
    ' ctx2',
    '',
  ].join('\n');

  /**
   * The scope the default fixture yields: `a.ts` moved since the anchor, and
   * `b.ts` is a clean source file the widening weighed and passed over — it
   * imports nothing that changed.
   *
   * 日本語
   * 既定のフィクスチャが生むスコープ: `a.ts` はアンカー以降に変更されており、
   * `b.ts` は拡張（widening）判定で検討されたが除外されたクリーンなソースファ
   * イル（変更されたものを何も import していない）。
   */
  const SCOPE_A = {
    anchor: ANCHOR,
    deltaFiles: ['a.ts'],
    interaction: [],
    contextFileCount: 1,
  };
  /** Anchor at the merge base: the delta is the full range, so both moved. （アンカーをマージベースに置いた場合: 差分（delta）は全範囲と同じになるので、両方とも変更扱いになる。） */
  const SCOPE_AB = {
    anchor: BASE,
    deltaFiles: ['a.ts', 'b.ts'],
    interaction: [],
    contextFileCount: 0,
  };

  /** Serve the delta for `ANCHOR..head` and the full range for `BASE..head`. （`ANCHOR..head` には delta を、`BASE..head` には全範囲の差分を返すようにモックする。） */
  function servesBothRanges(full = FULL_DIFF, delta = DELTA_DIFF) {
    producerMocks.gitRaw.mockImplementation((...args: string[]) =>
      args.includes(`${ANCHOR}..f00df00df00d`)
        ? Buffer.from(delta)
        : args.includes(`${BASE}..f00df00df00d`)
          ? Buffer.from(full)
          : Buffer.from(''),
    );
  }

  /** gitOpt that vouches for ANCHOR as a commit behind the head. （ANCHOR を「head より前にあるコミット」として保証する gitOpt モックを設定する。） */
  function anchorIsValid() {
    producerMocks.gitOpt.mockImplementation((...args: string[]) =>
      args[0] === 'cat-file' || args[0] === 'merge-base'
        ? ''
        : args[0] === 'rev-parse'
          ? ANCHOR
          : null,
    );
  }

  /**
   * The ORPHANED-anchor shape, the complement of `anchorIsValid`: the
   * anchor EXISTS and resolves to a commit, but every ancestry question
   * answers null (exit 1) — a rebased-away GitHub anchor, or an Aone head
   * orphaned by the AGit-Flow amend. One shape, so the tests that refuse
   * it on GitHub and the tests that scope it on Aone cannot drift apart.
   *
   * 日本語
   * 孤立（ORPHANED）アンカーの形。`anchorIsValid` の補集合:
   * アンカーは存在しコミットに解決されるが、祖先関係の問い合わせはすべて
   * null（終了コード 1）を返す — GitHub で rebase により消えたアンカーや、
   * Aone で AGit-Flow の amend により孤立した head がこれに当たる。形を 1
   * つにまとめることで、GitHub でこれを拒否するテストと Aone
   * でこれをスコープに使うテストが食い違わないようにしている。
   */
  function serveOrphanShape(): void {
    producerMocks.gitOpt.mockImplementation((...args: string[]) =>
      args[0] === 'cat-file' ? '' : args[0] === 'rev-parse' ? ANCHOR : null,
    );
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
  }

  it('pulls a still-clean importer of a changed file back into the scope', async () => {
    // The narrowing is sound in one direction only. `b.ts` has not changed
    // since the anchor, so the delta capture cannot show it and the narrowed
    // scope drops its section — but the round before cleared it against
    // `a.ts`'s OLD shape, and (b.ts@head × a.ts@head) is a pairing no round
    // has seen. Left out, that seam retires the moment the ledger certifies
    // this head as the next anchor.
    //
    // 日本語
    // 絞り込み（narrowing）が健全なのは一方向だけ。`b.ts`
    // はアンカー以降変わっていないので delta の取得には現れず、
    // 絞り込んだスコープでは b.ts のセクションが落ちる。しかし前回のラウンドは
    // `a.ts` の「古い」形に対して b.ts を問題なしとしただけで、(b.ts@head ×
    // a.ts@head) の組み合わせはどのラウンドも見ていない。これを除外したままにす
    // ると、台帳（ledger）がこの head を次のアンカーとして認定した瞬間に、
    // その継ぎ目（seam）は誰にも見られないまま退役してしまう。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.lstatSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return "import './a.js';\n";
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const report = await reportFor({ since: ANCHOR });

    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: true,
      diffBase: BASE,
      scope: {
        anchor: ANCHOR,
        deltaFiles: ['a.ts'],
        interaction: [{ path: 'b.ts', importsChanged: ['a.ts'] }],
        contextFileCount: 0,
      },
    });
    // …and the widened file is PUBLISHED, carrying its own full-range hunks:
    // the plan naming it is worth nothing if no chunk holds its diff.
    //
    // 日本語
    // …そして拡張されたファイルは、自身の全範囲ハンクを持ったまま「公開」
    // （ディスクの diff に書き出し）される。計画（plan）がファイル名を挙げても、
    // どのチャンクにもその差分が入っていなければ意味がない。
    expect(writtenDiff()).toContain('b/a.ts');
    expect(writtenDiff()).toContain('b/b.ts');
  });

  it('resolves the critical posture from the side file (#10104)', async () => {
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.lstatSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    const B_SOURCE =
      '//x\n//y\nconst pad = 1;\n' +
      "import { added } from './a.js';\nadded();\n";
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return B_SOURCE;
      if (String(path).endsWith('qwen-review-pr-42-prev-ledger.json')) {
        // The previous posted round: round 7, so this round is 8 — past
        // the auto floor's round schedule.
        //
        // 日本語
        // 前回投稿されたラウンドはラウンド 7 なので、今回はラウンド 8 —
        // 自動フロア（auto floor）のラウンドスケジュールを過ぎている。
        return JSON.stringify({
          round: 7,
          findings: [],
          posted: 1,
          floor: 'c',
        });
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const report = await reportFor({ since: ANCHOR });

    expect(report.incremental.posture).toBe('critical');
    expect(report.incremental.postureCause).toBe('round');
    // The widening is unchanged by the posture: the interaction file
    // re-enters with its full-range section, exactly as on any other
    // incremental round.
    //
    // 日本語
    // 拡張はポスチャ（posture）の影響を受けない: interaction
    // ファイルは他の増分ラウンドとまったく同じく全範囲のセクションで再び入って
    // くる。
    expect(report.incremental.scope.interaction).toEqual([
      { path: 'b.ts', importsChanged: ['a.ts'] },
    ]);
    expect(writtenDiff() ?? '').toContain('+y2');
    // The recorded round cap prices the territory tier the posture flips
    // to, not the small tier the narrowed sizes would read — while the
    // default wall stays the one those sizes earn: a posture is not a size.
    //
    // 日本語
    // 記録されるラウンド上限は、ポスチャが切り替えた先の territory
    // 階層の値で決まり、絞り込み後のサイズが示す小さい階層の値ではない。
    // 一方で既定の締め切り（wall）はそのサイズに応じたままである —
    // ポスチャはサイズではない。
    expect(report.budget.reverseAuditRounds).toBe(5);
    expect(report.deadlineSeconds).toBe(DEFAULT_DEADLINE_SECONDS.small);
    // …and the capture says so, naming both halves of the narrowed wave.
    // …そして取得結果もそれを明示し、絞り込まれたウェーブの両半分を名指しする。
    expect(
      producerMocks.writeStderrLine.mock.calls.some((c) =>
        String(c[0]).includes(
          'reverse-audit waves narrowed to the delta territories plus the non-delta territories the previous waves could not certify dry',
        ),
      ),
    ).toBe(true);
  });

  // The capture-time recovery of the operator's RECORDED floor (#10136
  // R1-5): the same record compose and submit read, bound to the same
  // identity axes. Each test plants the CLI's own args record beside a side
  // file that would otherwise resolve the posture.
  //
  // 日本語
  // オペレーターが「記録した」フロアを取得時に復元する処理（#10136 R1-5）:
  // compose と submit が読むのと同じ記録を、同じ識別軸（identity axes）
  // に結び付けて読む。各テストは、CLI 自身の args 記録を、
  // 本来ならポスチャを決めてしまうサイドファイルの隣に置く。
  function postureSideFile(path: unknown): string | null {
    if (String(path).endsWith('qwen-review-pr-42-prev-ledger.json')) {
      return JSON.stringify({
        round: 7,
        findings: [],
        posted: 1,
        floor: 'c',
      });
    }
    return null;
  }

  it('a recorded `--severity-floor suggestion` turns the posture off at capture (#10136)', async () => {
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.lstatSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    const B_SOURCE =
      '//x\n//y\nconst pad = 1;\n' +
      "import { added } from './a.js';\nadded();\n";
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return B_SOURCE;
      const side = postureSideFile(path);
      if (side !== null) return side;
      // The session's own record: this PR, posture explicitly off.
      // セッション自身の記録: この PR について、ポスチャを明示的にオフにしてい
      // る。
      if (String(path).endsWith('qwen-skill-args-review.txt')) {
        return '42 --severity-floor suggestion';
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const report = await reportFor({ since: ANCHOR });

    // The side file alone would resolve `round`; the record wins, and the
    // round keeps the full shape: no posture, and the interaction file
    // republished in full.
    //
    // 日本語
    // サイドファイルだけなら `round` に解決されるが、記録の方が優先され、
    // ラウンドは完全な形を保つ: ポスチャなし、interaction
    // ファイルは全体が再公開される。
    expect(report.incremental.posture).toBeUndefined();
    expect(report.incremental.postureCause).toBeUndefined();
    expect(report.incremental.scope.interaction).toEqual([
      { path: 'b.ts', importsChanged: ['a.ts'] },
    ]);
    expect(writtenDiff() ?? '').toContain('+y2');
  });

  it('a recorded `--severity-floor critical` engages the posture on an early anchored re-review (#10136)', async () => {
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.lstatSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) {
        return "import { added } from './a.js';\nadded();\n";
      }
      // Round 2 — years short of the schedule, no streak.
      // ラウンド 2 — スケジュールには程遠く、連続（streak）もない。
      if (String(path).endsWith('qwen-review-pr-42-prev-ledger.json')) {
        return JSON.stringify({ round: 1, findings: [], posted: 1 });
      }
      if (String(path).endsWith('qwen-skill-args-review.txt')) {
        return '42 --severity-floor critical';
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const report = await reportFor({ since: ANCHOR });

    expect(report.incremental.posture).toBe('critical');
    expect(report.incremental.postureCause).toBe('explicit');
    expect(report.budget.reverseAuditRounds).toBe(5);
  });

  it("binds a URL-shaped record's host to the remote under review, as submit does (#10136 R1-12)", async () => {
    // The record names a GHE host; no `--host` flag and no GH_HOST reach
    // this capture. `resolveGhHost` alone reads github.com and the record
    // would not bind — the operator's posture-off would be missed and the
    // narrowed shape spent against it. The remote under review carries the
    // host, and the chain reads it.
    //
    // 日本語
    // 記録は GHE ホストを指しているが、この取得には `--host` フラグも GH_HOST
    // も届かない。`resolveGhHost` だけでは github.com と読まれ記録が結び付かな
    // い — オペレーターのポスチャオフが見落とされ、それに反して絞り込み形が使
    // われてしまう。レビュー対象のリモートがホストを持っており、
    // 解決チェーンはそれを読む。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.git.mockImplementation((...args: string[]) =>
      args[0] === 'rev-parse'
        ? 'f00df00df00d'
        : args[0] === 'remote' && args[1] === 'get-url'
          ? 'git@ghe.example.com:acme/widgets.git\n'
          : '',
    );
    producerMocks.lstatSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) {
        return "import { added } from './a.js';\nadded();\n";
      }
      const side = postureSideFile(path);
      if (side !== null) return side;
      if (String(path).endsWith('qwen-skill-args-review.txt')) {
        return 'https://ghe.example.com/acme/widgets/pull/42 --severity-floor suggestion';
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    const savedHost = process.env['GH_HOST'];
    delete process.env['GH_HOST'];
    try {
      const report = await reportFor({ since: ANCHOR });
      expect(report.incremental.posture).toBeUndefined();
      expect(report.incremental.postureCause).toBeUndefined();
    } finally {
      if (savedHost !== undefined) process.env['GH_HOST'] = savedHost;
    }

    // The control: the same record with a remote on ANOTHER host does not
    // bind, and the side file resolves the posture — the axis is live.
    //
    // 日本語
    // 対照実験: 同じ記録でも、リモートが「別の」ホストなら結び付かず、
    // サイドファイルがポスチャを決める — この軸が実際に効いていることを示す。
    producerMocks.git.mockImplementation((...args: string[]) =>
      args[0] === 'rev-parse'
        ? 'f00df00df00d'
        : args[0] === 'remote' && args[1] === 'get-url'
          ? 'git@github.com:acme/widgets.git\n'
          : '',
    );
    delete process.env['GH_HOST'];
    try {
      const report = await reportFor({ since: ANCHOR });
      expect(report.incremental.posture).toBe('critical');
      expect(report.incremental.postureCause).toBe('round');
    } finally {
      if (savedHost !== undefined) process.env['GH_HOST'] = savedHost;
    }
  });

  it('a heavy interaction file keeps its invariant agents on a fix-audit round (#10136)', async () => {
    // The fix-audit roster is the territory fan-out yet keeps the
    // whole-file invariant agents, and heaviness is classified from the
    // published slice — so a still-clean file the widening pulls back in, heavy in
    // its own right, must republish whole and must still roster the three
    // agents that read it from the worktree. They are the only auditors of
    // hunks a backward base move smuggles into a full-range slice.
    //
    // 日本語
    // fix-audit のロスター（担当エージェント一覧）は territory
    // のファンアウトだが、ファイル全体を読む不変条件エージェントは残り、
    // 重さ（heaviness）は公開されたスライスから分類される。
    // したがって拡張で再び取り込まれた、それ自体が重いまだクリーンなファイルは、
    // 全体が再公開され、ワークツリーから読む 3 エージェントを引き続きロスターに
    // 含めなければならない。base が後ろに動いたことで全範囲スライスに紛れ込むハ
    // ンクを監査できるのは、彼らだけだからだ。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    const heavyBulk = Array.from({ length: 800 }, (_, i) => `+heavy ${i}`);
    const HEAVY_FULL = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,3 +1,4 @@',
      ' line',
      '+added',
      ' line2',
      ' line3',
      '',
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      // Hunk on the seam (the import + its one use)…
      // 継ぎ目上のハンク（import とその 1 回の使用）…
      '@@ -1,1 +1,2 @@',
      " import { added } from './a.js';",
      '+added();',
      // …and a heavy hunk far from it. Full-range changedLines = 801.
      // …そこから離れた重いハンク。全範囲の changedLines = 801。
      '@@ -100,2 +101,802 @@',
      ' ctx',
      ...heavyBulk,
      ' ctx2',
      '',
    ].join('\n');
    // fileLines 1102 — preLines = 1102 - 801 = 301 clears the heavy bar's
    // pre-image floor beside the 801 changed lines.
    //
    // 日本語
    // fileLines 1102 — preLines = 1102 - 801 = 301 なので、801
    // 変更行と並んで重い判定の変更前行数フロアを満たす。
    const B_SOURCE =
      "import { added } from './a.js';\nadded();\n" +
      Array.from({ length: 1100 }, (_, i) => `filler ${i}`).join('\n');
    servesBothRanges(HEAVY_FULL, DELTA_DIFF);
    // The plan report resolves post-image line counts via `git show
    // <sha>:<path>` — serve b.ts's content there too, or the plan sees a
    // zero-line file and classifies it non-heavy whatever the bound did.
    //
    // 日本語
    // plan レポートは変更後の行数を `git show <sha>:<path>` で解決する —
    // そこでも b.ts の内容を返さないと、plan は 0 行のファイルとみなし、
    // 境界がどうであれ非重量と分類してしまう。
    producerMocks.gitRaw.mockImplementation((...args: string[]) =>
      args[0] === 'show' && args[1] === 'f00df00df00d:b.ts'
        ? Buffer.from(B_SOURCE)
        : args.includes(`${ANCHOR}..f00df00df00d`)
          ? Buffer.from(DELTA_DIFF)
          : args.includes(`${BASE}..f00df00df00d`)
            ? Buffer.from(HEAVY_FULL)
            : Buffer.from(''),
    );
    producerMocks.lstatSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) {
        return B_SOURCE;
      }
      if (String(path).endsWith('qwen-review-pr-42-prev-ledger.json')) {
        return JSON.stringify({
          round: 7,
          findings: [],
          posted: 1,
          floor: 'c',
          mergeBaseSha: BASE,
        });
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const report = await reportFor({ since: ANCHOR });

    expect(report.incremental.posture).toBe('critical');
    expect(report.incremental.scope.interaction).toEqual([
      { path: 'b.ts', importsChanged: ['a.ts'] },
    ]);
    const diff = writtenDiff() ?? '';
    expect(diff).toContain('+added();');
    expect(diff).toContain('+heavy 0');
    expect(diff).toContain('+heavy 799');
    // The plan classifies it heavy from the published slice, and the roster
    // requires the whole-file invariant agents for it.
    //
    // 日本語
    // plan は公開スライスから b.ts を重いと分類し、ロスターはそれに対してファイ
    // ル全体を読む不変条件エージェントを要求する。
    const b = (report.files as Array<{ path: string; heavy: boolean }>).find(
      (f) => f.path === 'b.ts',
    );
    expect(b?.heavy).toBe(true);
    const agentKeys = requiredAgents(report).map((a) => a.key);
    expect(agentKeys).toContain('invariant-a--b.ts');
    expect(agentKeys).toContain('invariant-b--b.ts');
    expect(agentKeys).toContain('invariant-c--b.ts');
  });

  it('drops a widening candidate whose real path leaves the worktree', async () => {
    // Wiring, not the rule itself — `worktree-reader.test.ts` proves the rule
    // against a real filesystem, where the kernel does the resolving. What
    // this pins is that `fetch-pr` reaches the worktree THROUGH the contained
    // reader: `lstat` spares only the final component, so an intermediate
    // symlink the PR planted keeps the path lexically inside while its real
    // location is outside, and what the reader returns is content-derived and
    // lands in `scope.interaction` in the published report.
    //
    // 日本語
    // これは配線（wiring）の検証であってルールそのものではない —
    // `worktree-reader.test.ts` が、カーネルが実際にパス解決を行う実ファイルシ
    // ステム上でルールを証明している。ここで固定するのは、`fetch-pr`
    // が封じ込め（contained）リーダーを「経由して」ワークツリーに到達すること。
    // `lstat` は最後の構成要素しか見ないので、PR が仕込んだ中間のシンボリックリ
    // ンクがあると、パスは字句上は内側のまま実体は外側を指せる。
    // リーダーが返す内容はその内容から導かれ、公開レポートの
    // `scope.interaction` に入る。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.lstatSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    // `b.ts` is reached through a symlinked ancestor: lexically inside,
    // really outside.
    //
    // 日本語
    // `b.ts` はシンボリックリンクされた祖先ディレクトリ経由で到達される:
    // 字句上は内側、実体は外側。
    producerMocks.realpathSync.mockImplementation((path?: unknown) =>
      String(path).endsWith('b.ts') ? '/elsewhere/victim.ts' : String(path),
    );
    // The edge EXISTS in the content this serves — only containment stops it.
    // 提供する内容にはエッジ（依存関係）が「存在する」— それを止めるのは封じ込
    // めだけ。
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return "import './a.js';\n";
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const report = await reportFor({ since: ANCHOR });

    const scope = (report.incremental as { scope: Record<string, unknown> })
      .scope;
    expect(scope['interaction']).toEqual([]);
    expect(writtenDiff()).not.toContain('b/b.ts');
  });

  it('treats an irregular worktree file as unreadable, never reading it', async () => {
    // The widening's reader is handed paths the PR itself names, so a planted
    // symlink or fifo reaches it. Opening a fifo blocks the synchronous read
    // forever, and a device like /dev/zero grows the buffer until SIGKILL —
    // neither throws, so the catch that frees the worktree lease never runs
    // and every later review of the PR hangs identically. The reader lstats
    // first: anything not a regular file is unreadable, contributes no edge,
    // and the round keeps the unwidened floor.
    //
    // 日本語
    // 拡張処理のリーダーには PR 自身が名指ししたパスが渡されるので、
    // 仕込まれたシンボリックリンクや FIFO がそこに届く。FIFO
    // を開くと同期読み込みが永遠にブロックし、/dev/zero のようなデバイスは
    // SIGKILL までバッファを膨らませる — どちらも例外を投げないので、
    // ワークツリーのリース（lease）を解放する catch が走らず、その PR
    // の以降のレビューもすべて同じようにハングする。リーダーは先に lstat し、
    // 通常ファイル以外は読めないものとして扱い、エッジを生まず、
    // ラウンドは拡張なしのフロアを維持する。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.lstatSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return { isFile: () => false };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    // The edge b.ts -> a.ts EXISTS in the content this serves — a reader
    // that skipped the lstat gate would find it and publish the section.
    //
    // 日本語
    // 提供する内容にはエッジ b.ts -> a.ts が「存在する」— lstat
    // のゲートを飛ばすリーダーならそれを見つけてセクションを公開してしまう。
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (String(path).endsWith('b.ts')) return "import './a.js';\n";
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });

    const report = await reportFor({ since: ANCHOR });

    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: true,
      diffBase: BASE,
      scope: {
        anchor: ANCHOR,
        deltaFiles: ['a.ts'],
        interaction: [],
        contextFileCount: 1,
      },
    });
    expect(writtenDiff()).toContain('b/a.ts');
    expect(writtenDiff()).not.toContain('b/b.ts');
    // The gate refused b.ts BEFORE any read: no readFileSync call asked for
    // it. A gateless mutant reads the served edge and the two assertions
    // above flip.
    //
    // 日本語
    // ゲートは読み込みの「前に」b.ts を拒否した: readFileSync の呼び出しで
    // b.ts を求めたものはない。ゲートのないミュータントなら提供されたエッジを読
    // み、上の 2 つのアサーションが反転する。
    expect(
      producerMocks.readFileSync.mock.calls.some((c) =>
        String(c[0]).endsWith('b.ts'),
      ),
    ).toBe(false);
  });

  it('scopes the plan to a valid anchor and suppresses the full-range flags', async () => {
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    // Advertised stat large enough that an ungated collapse ratio WOULD fire
    // on the tiny delta: the flag's absence below is what kills the mutant
    // that keys the collapse ratio (or emptyDiff) on the PUBLISHED delta
    // instead of on fullText.
    //
    // 日本語
    // ゲートなしの折りたたみ（collapse）比率なら小さな delta
    // で発火してしまうほど大きな公表統計値（advertised stat）を返す:
    // 下でフラグが無いことを確認することで、折りたたみ比率（あるいは emptyDiff）
    // を fullText ではなく「公開された」delta から計算するミュータントを殺す。
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'main',
        baseRefOid: 'ba5e0f0ba5e0',
        additions: 400,
        deletions: 100,
        changedFiles: 9,
        isCrossRepository: false,
        body: '',
      }),
    );
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: true,
      scope: SCOPE_A,
      diffBase: BASE,
    });
    expect(report.diffPath).not.toBeNull();
    // The DISK payload, not just the report: a write unpaired from the text
    // the report describes hands every agent a diff whose chunks and
    // diffBase advertise something else — the same mismatch class as the
    // diffPath leak this PR shipped and fixed.
    //
    // 日本語
    // レポートだけでなく「ディスク上」のペイロードも確認する:
    // レポートが記述するテキストと対応しない書き込みは、チャンクや diffBase
    // が別のものを示す diff を全エージェントに渡すことになる — この PR
    // で一度出荷して修正した diffPath 漏れと同じ種類の不一致。
    expect(writtenDiff()).toBe(NARROWED);
    expect(report.diffPathAbsolute).toBe(resolve(report.diffPath as string));
    // …and the recorded identity is over that payload. `fullText` is in scope
    // at the same call site and is a `string` too: recorded over it, the
    // coverage reader reports drift on every incremental round of a plan
    // nothing touched.
    //
    // 日本語
    // …そして記録される識別値（ハッシュ）はそのペイロードに対するもの。
    // `fullText` も同じ呼び出し箇所でスコープ内にあり `string` 型でもある:
    // それに対して記録すると、カバレッジリーダーは何も変わっていない plan
    // の増分ラウンドごとにドリフトを報告してしまう。
    const narrowedSha = createHash('sha256')
      .update(NARROWED, 'utf8')
      .digest('hex');
    expect(
      (report.selection as { sourceArtifactSha256: string })
        .sourceArtifactSha256,
    ).toBe(narrowedSha);
    // …and the PLAN is the delta's, not the full range's: a re-plan over
    // fullText would pair a 200-line plan with an 8-line published diff.
    //
    // 日本語
    // …そして「plan」も全範囲ではなく delta のもの: fullText で再計画すると、
    // 200 行の plan と 8 行の公開 diff が組になってしまう。
    expect(report.diffLines).toBe(NARROWED.trimEnd().split('\n').length);
    const narrowedSrcDiffLines = buildDiffPlan(NARROWED).srcDiffLines;
    const fullSrcDiffLines = buildDiffPlan(FULL_DIFF).srcDiffLines;
    expect(fullSrcDiffLines).toBeGreaterThan(narrowedSrcDiffLines);
    expect(report.fullSrcDiffLines).toBe(fullSrcDiffLines);
    expect(report.emptyDiff).toBeUndefined();
    expect(report.collapsedFromUpstream).toBeUndefined();
    // The probe wiring, pinned by invocation shape: a transposed
    // --is-ancestor operand pair would refuse every valid anchor while every
    // content-agnostic mock stayed green (measured by the review's mutant).
    //
    // 日本語
    // プローブの配線を呼び出し形で固定する: --is-ancestor
    // のオペランドの順序が入れ替わると有効なアンカーをすべて拒否するが、
    // 内容を見ないモックはすべて緑のままになる（レビューのミュータントで実測済
    // み）。
    const gitOptCalls = producerMocks.gitOpt.mock.calls;
    // Bare sha, no `^{commit}` peel: with the peel real git answers an
    // unknown-but-well-formed sha with 128 rather than 1, which made the
    // definitive-absent branch unreachable.
    //
    // 日本語
    // `^{commit}` の剥がし（peel）なしの素の sha: peel 付きだと、実際の git
    // は未知だが形式上正しい sha に対して 1 ではなく 128 を返すため、
    // 「確定的に存在しない」分岐に到達できなくなっていた。
    expect(gitOptCalls).toContainEqual(['cat-file', '-e', ANCHOR]);
    expect(gitOptCalls).toContainEqual([
      'merge-base',
      '--is-ancestor',
      ANCHOR,
      'f00df00df00d',
    ]);
    expect(gitOptCalls).toContainEqual(['rev-parse', `${ANCHOR}^{commit}`]);
    // ...and the merge-base clamp: anchor at or after the base.
    // ...そしてマージベースのクランプ: アンカーはベースと同じかそれより後でなけ
    // ればならない。
    expect(gitOptCalls).toContainEqual([
      'merge-base',
      '--is-ancestor',
      BASE,
      ANCHOR,
    ]);
  });

  it('refuses an anchor another identity certified, before touching history', async () => {
    // "Clean up to this sha" is the recorded identity's verdict, and this
    // command validates an anchor against the HISTORY, never against who
    // certified it — so a cross-model anchor is ancestrally perfect and
    // still scopes the round past code it never reviewed.
    //
    // The gate lives here because every prompt-text version of it was wrong:
    // `{{model}}` interpolates the BARE `config.getModel()` while every
    // identity the CLI writes is provider-qualified, so two providers
    // exposing one model name passed each other's gate.
    //
    // 日本語
    // 「この sha までクリーン」は記録された識別（identity）の判定であり、
    // このコマンドはアンカーを「履歴」に対して検証するだけで、
    // 誰が認定したかは見ない — そのため別モデルのアンカーは祖先関係としては完
    // 全に正しく、それでもレビューしていないコードを越えてラウンドのスコープを
    // 決めてしまう。
    //
    // ゲートがここにあるのは、プロンプト文言で実装したどの版も誤っていたからだ:
    // `{{model}}` は素の `config.getModel()` を埋め込むが、CLI
    // が書く識別はすべてプロバイダー修飾付きなので、同じモデル名を公開する 2
    // つのプロバイダーが互いのゲートを通過できてしまっていた。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();

    // Same model NAME, different provider — the case the digest exists for.
    // モデル「名」は同じでプロバイダーが違う — ダイジェストが存在する理由とな
    // るケース。
    const other = await reportFor({
      since: ANCHOR,
      sinceModel: 'fixture-model@9f8e7d6c',
    });
    expect(other.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'cross-model-anchor',
    });
    // Refused before the history was consulted at all: no probe ran for it.
    // 履歴を一切参照する前に拒否された: このアンカーに対してプローブは走ってい
    // ない。
    expect(producerMocks.gitOpt.mock.calls).not.toContainEqual([
      'cat-file',
      '-e',
      ANCHOR,
    ]);
    // The round still reviews — the full range.
    // それでもラウンドはレビューを行う — 全範囲で。
    expect(other.diffPath).not.toBeNull();

    // An anchor nobody certified (a cache written before the field) is a
    // mismatch, not a pass.
    //
    // 日本語
    // 誰も認定していないアンカー（フィールド導入前に書かれたキャッシュ）
    // は不一致であって、合格ではない。
    expect(
      (await reportFor({ since: ANCHOR, sinceModel: undefined })).incremental,
    ).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'cross-model-anchor',
    });

    // …and the matching identity scopes, which is what makes the refusals
    // above about the gate rather than about the anchor.
    //
    // 日本語
    // …そして識別が一致すればスコープが効く。これにより、
    // 上の拒否がアンカーではなくゲートによるものだと示される。
    expect((await reportFor({ since: ANCHOR })).incremental).toEqual({
      since: ANCHOR,
      effective: true,
      scope: SCOPE_A,
      diffBase: BASE,
    });
  });

  it('takes the LAST value of a repeated --since, and expands an abbreviation', async () => {
    // Two findings in one round trip. yargs folds a repeated flag into an
    // array — the recovery flow produces one — and the array stringifies to
    // "shaA,shaB", which the hex gate refuses with zero git probes. And the
    // ruling must scope from what rev-parse RESOLVED, not from the string
    // that came in: the delta capture is keyed on the resolved sha, where
    // an abbreviation is ambiguous once the repo grows.
    //
    // 日本語
    // 1 往復で 2 つの検証を行う。yargs は繰り返されたフラグを配列にまとめ（リカ
    // バリーフローがそれを生む）、配列は "shaA,shaB" に文字列化されるので、16
    // 進ゲートが git プローブ 0 回で拒否する。また判定は、
    // 入ってきた文字列ではなく rev-parse が「解決した」値からスコープを決めなけ
    // ればならない: delta の取得は解決済み sha をキーにしており、
    // リポジトリが育つと短縮形は曖昧になるからだ。
    producerMocks.gitOpt.mockImplementation((...args: string[]) =>
      args[0] === 'cat-file' || args[0] === 'merge-base'
        ? ''
        : args[0] === 'rev-parse'
          ? ANCHOR // the full sha for the abbreviation （短縮形に対応する完全な sha）
          : null,
    );
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    const report = await reportFor({ since: ['0'.repeat(40), 'abc1234'] });
    expect(report.incremental).toEqual({
      since: 'abc1234',
      effective: true,
      scope: SCOPE_A,
      diffBase: BASE,
    });
    // The probes ran against the LAST value, not the first or the join.
    // プローブは最初の値や連結値ではなく「最後の」値に対して実行された。
    expect(producerMocks.gitOpt.mock.calls).toContainEqual([
      'cat-file',
      '-e',
      'abc1234',
    ]);
  });

  it('still flags an emptied PR on a delta round — the full range rules it', async () => {
    // The PR collapses between rounds (a revert, or the work landing in the
    // base another way): the full range is empty while `anchor..head` is
    // not. Both guards fire, and both matter — the delta's hunks are not in
    // the PR's diff (so the anchor is refused rather than scoped), and the
    // published full range is empty (so the skill stops and recommends
    // close-as-superseded instead of reviewing hunks GitHub's empty PR diff
    // does not contain, where one anchored comment 422s the whole review).
    //
    // 日本語
    // ラウンドの間に PR が折りたたまれた（revert、あるいは作業が別の経路でベー
    // スに取り込まれた）: 全範囲は空だが `anchor..head` は空でない。
    // 両方のガードが発火し、どちらも重要 — delta のハンクは PR の diff
    // に含まれない（だからアンカーはスコープに使われず拒否される）、
    // そして公開される全範囲は空（だからスキルは停止し、GitHub の空の PR diff
    // に存在しないハンクをレビューする代わりに superseded
    // としてのクローズを勧める。そうしたハンクに 1 つでもコメントを付けるとレビ
    // ュー全体が 422 になる）。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges('');
    const report = await reportFor({ since: ANCHOR });
    expect(report.emptyDiff).toBe(true);
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'nothing-to-narrow',
    });
    // A base resolved from a possibly stale local ref cannot rule it — the
    // same fail-closed conjunct the text path has always had.
    //
    // 日本語
    // 古いかもしれないローカル ref から解決したベースでは判定できない —
    // テキスト経路が以前から持っているのと同じフェイルクローズ（fail-closed）
    // の条件。
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: true,
    });
    expect((await reportFor({ since: ANCHOR })).emptyDiff).toBeUndefined();
  });

  it('publishes the full section when the delta carries hunks the PR diff does not contain', async () => {
    // An "undo per feedback" commit reverts some of the previous round's
    // lines back to base content: those lines are changed in `anchor..head`
    // and unchanged in `base..head`. Ancestry cannot see it — the anchor is
    // a perfectly good ancestor — and the revert hunk is corroborated by no
    // full hunk, so the join fails closed and publishes the section whole.
    // The scope is assembled from the PR's own diff either way, so a
    // comment anchored on any hunk of it is a comment on a line GitHub's
    // PR diff displays.
    //
    // 日本語
    // 「フィードバックに従い元に戻す」コミットは、前回ラウンドの行の一部をベー
    // スの内容に戻す: その行は `anchor..head` では変更ありで、`base..head`
    // では変更なしになる。祖先関係からは見えない（アンカーは正当な祖先）し、
    // revert のハンクを裏付ける全範囲ハンクも無いので、結合（join）
    // はフェイルクローズしてセクションを丸ごと公開する。いずれにしてもスコープ
    // は PR 自身の diff から組み立てられるので、その任意のハンクに付けたコメン
    // トは GitHub の PR diff に表示される行へのコメントになる。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    const REVERT_DELTA = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -400,1 +400,1 @@',
      '-experiment',
      '+original',
      '',
    ].join('\n');
    servesBothRanges(FULL_DIFF, REVERT_DELTA);
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: true,
      scope: SCOPE_A,
      diffBase: BASE,
    });
    // The round reviews the PR's own diff — and the FILE agents read must
    // be that diff, never the delta: a publish left at capture time would
    // hand them hunks GitHub's PR diff does not display.
    //
    // 日本語
    // ラウンドは PR 自身の diff をレビューする — そしてエージェントが読む「フ
    // ァイル」もその diff でなければならず、delta であってはならない:
    // 取得時点の公開物が残っていると、GitHub の PR diff に表示されないハンクを
    // 渡してしまう。
    expect(report.diffPath).not.toBeNull();
    expect(report.diffLines).toBeGreaterThan(0);
    expect(writtenDiff()).toBe(NARROWED);
    // `a.ts`'s section ENTIRE — the revert's own hunks are absent because the
    // PR's diff never displays them, which is exactly why they are not
    // reviewable. `b.ts`, untouched this round, is what the narrowing drops.
    //
    // 日本語
    // `a.ts` のセクションは「全体」— revert 自身のハンクは PR の diff
    // に一度も表示されないので存在せず、だからこそレビュー対象にならない。
    // 今回触られていない `b.ts` が、絞り込みで落とされるもの。
    expect(writtenDiff()).not.toContain('b.ts');
    // `read_file` rejects a relative path, so every agent dereferences this
    // one — a relative leak fails the whole fan-out.
    //
    // 日本語
    // `read_file` は相対パスを拒否するので、全エージェントはこの絶対パスを参照
    // する — 相対パスが漏れるとファンアウト全体が失敗する。
    expect(report.diffPathAbsolute).toBe(resolve(report.diffPath as string));
  });

  it('refuses to scope when the containment oracle was LOST, not absent', async () => {
    // A base WAS resolved and its capture threw (the 120s git timeout on the
    // large long-lived PR --since exists for). Publishing the delta here
    // would scope with the oracle never run — the fail-open shape the guard
    // exists to refuse. Distinct from the base-FREE shape, where there is no
    // PR diff to be contained in.
    //
    // 日本語
    // ベースは解決「できた」がその取得が例外を投げた（--since
    // が想定している大きく長寿命の PR での 120 秒の git タイムアウト）。ここで
    // delta を公開すると、オラクル（判定役）が一度も走らないままスコープが決ま
    // る — ガードが拒否するために存在するフェイルオープン（fail-open）の形。
    // PR diff がそもそも無いベース無しの形とは別物。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    producerMocks.gitRaw.mockImplementation((...args: string[]) => {
      if (args.includes(`${BASE}..f00df00df00d`)) throw new Error('timed out');
      return Buffer.from(DELTA_DIFF);
    });
    const report = await reportFor({ since: ANCHOR });
    // The reason names the CAUSE and keeps naming it: the capture threw.
    // Whether a plan exists is `diffPath`, reported separately — one field
    // meaning both is what used to rename this into the retryable class.
    //
    // 日本語
    // 理由は「原因」を名指しし、名指しし続ける: 取得が例外を投げた。plan
    // が存在するかどうかは別に報告される `diffPath` で表す — 1
    // つのフィールドで両方を意味させていたことが、これを再試行可能クラスに改名
    // してしまう原因だった。
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'capture-failed',
    });
    expect(report.diffPath).toBeNull();
    // What this pins beyond the reason: NOTHING was written. The only
    // wrongful write a fail-open producer can produce here is the delta it
    // did receive — a NARROWED cannot exist, because narrowing assembles
    // from the full capture, which threw.
    //
    // 日本語
    // 理由以外にここで固定するのは「何も書かれなかった」こと。
    // フェイルオープンなプロデューサーがここで誤って書けるのは受け取った delta
    // だけ — 絞り込みは全範囲の取得から組み立てるが、それが例外を投げたので
    // NARROWED は存在し得ない。
    expect(writtenDiff()).toBeNull();
    expect(
      producerMocks.writeStderrLine.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes('refused')),
    ).toContain('capture-failed');
  });

  it('narrows to nothing when the delta capture does not parse', async () => {
    // There is no oracle to be unavailable any more, so the old split between
    // "containment disproved" and "containment unruleable" is gone with it: a
    // delta the parser cannot read yields no ranges, nothing overlaps, and the
    // round keeps the full range under the one reason that names that.
    //
    // 日本語
    // もはや「使えなくなるオラクル」は無いので、「封じ込めが否定された」
    // と「封じ込めを判定できない」の古い区別もなくなった: パーサーが読めない
    // delta は範囲を生まず、何も重ならず、ラウンドはそれを示す 1
    // つの理由のもとで全範囲を維持する。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    // Not a diff at all — the state where the oracle genuinely cannot rule
    // (a capture that returned an error stream, say). Path shapes that used
    // to land here are handled by the shared parser now.
    //
    // 日本語
    // そもそも diff ではない — オラクルが本当に判定できない状態（例えばエラー
    // ストリームを返した取得）。以前ここに来ていたパス形状は、
    // 現在は共有パーサーで処理される。
    const UNPARSEABLE = 'fatal: bad revision\nnoise\n';
    servesBothRanges(FULL_DIFF, UNPARSEABLE);
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'nothing-to-narrow',
    });
    // …and the round still reviews the PR's own diff.
    // …そしてラウンドは引き続き PR 自身の diff をレビューする。
    expect(writtenDiff()).toBe(FULL_DIFF);
  });

  it('refuses the anchor end to end when the base fetch failed', async () => {
    // The handler wiring of `{sha, fetchFailed}`, which the unit-level
    // describe cannot pin: a call site passing `fetchFailed: false` (or
    // dropping the argument) silences the clamp with no red test.
    //
    // 日本語
    // ハンドラーが `{sha, fetchFailed}` をどう渡すかの配線。ユニットレベルの
    // describe ではこれを固定できない: 呼び出し側が `fetchFailed: false`
    // を渡す（あるいは引数を落とす）と、テストが赤にならないままクランプが無効
    // 化される。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: true,
    });
    servesBothRanges();
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'base-untrusted',
    });
    expect(report.diffPath).not.toBeNull();
  });

  it('splits a base-free round by WHY there is no base', async () => {
    // No base at all used to scope anyway, on the reasoning that the delta
    // range needs no base. The capture reasoning is right; the SCOPE
    // reasoning is not — with no PR diff there is nothing to narrow from.
    // But `mergeBaseSha === null` has two causes and only one is retryable,
    // which is the distinction SKILL.md's recovery paragraph already draws
    // and this pair holds the code to.
    //
    // The fetch FAILED: infrastructure, and the re-run re-runs the component
    // that failed, so the reason must be the retryable one.
    //
    // 日本語
    // 以前は、delta 範囲にはベースが不要という理屈で、ベースが全く無くてもスコ
    // ープを決めていた。取得についての理屈は正しいが、「スコープ」
    // についての理屈は誤り — PR diff が無ければ絞り込む元が無い。ただし
    // `mergeBaseSha === null` には 2 つの原因があり、再試行可能なのは片方だけ。
    // これは SKILL.md のリカバリー段落が既に区別しているもので、
    // このテストの組がコードにそれを守らせる。
    //
    // フェッチが「失敗した」: インフラの問題であり、再実行すれば失敗した部分が
    // 再実行されるので、理由は再試行可能なものでなければならない。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: null,
      baseFetchFailed: true,
    });
    servesBothRanges();
    const fetchFailed = await reportFor({ since: ANCHOR });
    expect(fetchFailed.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'capture-failed',
    });

    // The fetch SUCCEEDED and `git merge-base` found no common ancestor — an
    // unrelated-history PR. Nothing threw, and a re-run reproduces it exactly,
    // so the reason is the deterministic one and the recovery flow must not
    // spend a re-run on it.
    //
    // 日本語
    // フェッチは「成功」し、`git merge-base` が共通祖先を見つけなかった —
    // 履歴が無関係な PR。何も例外を投げておらず、再実行しても全く同じ結果になる
    // ので、理由は確定的（deterministic）なものであり、リカバリーフローは再実行
    // を費やしてはならない。
    vi.clearAllMocks();
    producerMocks.writeFileSync.mockImplementation(() => undefined);
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: null,
      baseFetchFailed: false,
    });
    servesBothRanges();
    const noAncestor = await reportFor({ since: ANCHOR });
    expect(noAncestor.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'nothing-to-narrow',
    });

    // Either way nothing is published, which is what a base-free round does
    // ANYWAY: with no merge base there is no full range either, and the
    // command already tells agents to fall back to running `git diff`
    // themselves. The reason is what differs, and it is what the recovery
    // flow acts on.
    //
    // 日本語
    // どちらの場合も何も公開されない。これはベース無しラウンドが「どのみち」
    // 行うこと: マージベースが無ければ全範囲も無く、コマンドは既にエージェント
    // に自分で `git diff` を実行するようフォールバックを指示している。
    // 違うのは理由であり、リカバリーフローが基準にするのはそれ。
    expect(fetchFailed.diffPath).toBeNull();
    expect(noAncestor.diffPath).toBeNull();
  });

  it('splits merge-base probe exits — only exit 1 is "no common ancestor"', async () => {
    // The probe folded every non-zero `git merge-base` exit onto the same
    // null, so the nothing-to-narrow arm stamped its deterministic reason
    // over exit-128 fatals and the 120s timeout kill. Only exit 1 is "no
    // common ancestor"; the rest are the surface, and they demote to the
    // retryable class instead.
    //
    // 日本語
    // 以前のプローブは `git merge-base` の 0 以外の終了をすべて同じ null
    // にまとめていたため、「絞り込む元が無い」分岐が終了コード 128
    // の致命エラーや 120 秒タイムアウトによる kill にまで確定的な理由を押してい
    // た。「共通祖先なし」は終了コード 1 だけで、それ以外は表層（surface）
    // の失敗なので、再試行可能クラスに降格させる。
    producerMocks.refExists.mockReturnValue(true);
    // Drive the seam the way the real resolveMergeBase does, so it is the
    // REAL probe's exit split — and its throw — that runs.
    //
    // 日本語
    // 本物の resolveMergeBase と同じやり方で継ぎ目を駆動し、「本物の」
    // プローブによる終了コードの振り分け（と例外送出）が実行されるようにする。
    producerMocks.resolveMergeBase.mockImplementation((...args: unknown[]) => {
      const probe = args[3] as {
        fetch: (remote: string, ref: string) => boolean;
        refExists: (ref: string) => boolean;
        mergeBase: (a: string, b: string) => string | null;
      };
      const baseFetchFailed = !probe.fetch('origin', 'main');
      const sha = probe.refExists('refs/remotes/origin/main')
        ? probe.mergeBase('refs/remotes/origin/main', 'refs/heads/feat/x')
        : null;
      return { sha, baseFetchFailed };
    });
    const drive = (mergeBase: {
      out: string | null;
      status: number | null;
    }) => {
      producerMocks.gitOpt.mockImplementation((...args: string[]) =>
        args[0] === 'fetch' ||
        args[0] === 'cat-file' ||
        args[0] === 'merge-base'
          ? ''
          : args[0] === 'rev-parse'
            ? ANCHOR
            : null,
      );
      producerMocks.gitExit.mockImplementation((...args: string[]) => {
        // Match the SUBCOMMAND, not argv[0]: the probe prefixes `-c`
        // config pins (`core.commitGraph=false`), so a predicate keyed on
        // the first argument silently stops matching when one is added —
        // and the mock then answers from the default mapping, which can
        // only produce exit 0 and exit 1, quietly turning a surface failure
        // into "no common ancestor".
        //
        // 日本語
        // argv[0] ではなく「サブコマンド」で照合する: プローブは `-c`
        // の設定固定（`core.commitGraph=false`）を前置するので、
        // 最初の引数で判定する述語は、そうした設定が追加された瞬間に黙って一致
        // しなくなる — するとモックは既定のマッピングで答え、それは終了コード
        // 0 と 1 しか返せないため、表層の失敗が静かに「共通祖先なし」
        // に化けてしまう。
        if (args.includes('merge-base') && !args.includes('--is-ancestor')) {
          return mergeBase;
        }
        const out = producerMocks.gitOpt(...args);
        return { out, status: out === null ? 1 : 0 };
      });
    };
    servesBothRanges();
    // Exit 128 (a fatal) and the timeout kill (a null status) are the
    // surface, not the history: the retryable reason, nothing published.
    //
    // 日本語
    // 終了コード 128（致命エラー）とタイムアウト kill（status が null）
    // は履歴ではなく表層の問題: 再試行可能な理由になり、何も公開されない。
    for (const mergeBase of [
      { out: null, status: 128 },
      { out: null, status: null },
    ]) {
      drive(mergeBase);
      const report = await reportFor({ since: ANCHOR });
      expect(report.incremental).toEqual({
        since: ANCHOR,
        effective: false,
        reason: 'capture-failed',
      });
      expect(report.diffPath).toBeNull();
      expect(report.mergeBaseSha).toBeNull();
      expect(report.baseFetchFailed).toBe(false);
    }
    // Exit 1 alone is the deterministic member: no throw, the deterministic
    // reason, and the probe answers null.
    //
    // 日本語
    // 確定的なのは終了コード 1 だけ: 例外なし、確定的な理由、プローブは null
    // を返す。
    drive({ out: null, status: 1 });
    expect((await reportFor({ since: ANCHOR })).incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'nothing-to-narrow',
    });
  });

  it('keeps upToDate through a partition failure — the stop flow needs no plan', async () => {
    // The `!upToDate` exemption in the partition catch: without it the
    // demote strips `upToDate` and the round stops being "no new changes"
    // for an anchor that is the head.
    //
    // 日本語
    // partition の catch にある `!upToDate` の除外条件: これが無いと降格処理が
    // `upToDate` を消し、アンカーが head そのものなのにラウンドが「新しい変更な
    // し」でなくなる。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    // Empty delta → upToDate; the full range is what gets partitioned.
    // delta が空 → upToDate。partition（分割）されるのは全範囲。
    servesBothRanges(FULL_DIFF, '');
    producerMocks.buildDiffPlan.mockImplementation((text: unknown) => {
      if (typeof text === 'string' && text.trim() !== '') {
        throw new Error('chunks do not tile the diff');
      }
      return producerMocks.actualBuildDiffPlan(text, 400);
    });
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: true,
      upToDate: true,
    });
    expect(report.diffPath).toBeNull();
    // The catch nulls BOTH halves — a stale absolute path beside a null
    // relative one hands a degraded-flow consumer a file the report says
    // does not exist.
    //
    // 日本語
    // catch は「両方」を null にする — 相対パスが null なのに古い絶対パスが残
    // っていると、縮退フローの利用者に、レポート上は存在しないはずのファイルを
    // 渡してしまう。
    expect(report.diffPathAbsolute).toBeNull();
  });

  it('rules upToDate from the anchor-at-head shape, not just the empty delta', async () => {
    // Every other upToDate case here reaches it through the empty-delta
    // arm; this is the shape an unchanged-head re-fetch takes, where
    // `resolved === fetchedSha` decides it before any capture runs.
    //
    // 日本語
    // ここにある他の upToDate ケースはすべて空 delta の分岐から到達する。
    // これは head が変わっていない再フェッチの形で、取得が走る前に `resolved
    // === fetchedSha` で判定される。
    producerMocks.gitOpt.mockImplementation((...args: string[]) =>
      args[0] === 'cat-file' || args[0] === 'merge-base'
        ? ''
        : args[0] === 'rev-parse'
          ? 'f00df00df00d' // the anchor IS the head （アンカーが head そのもの）
          : null,
    );
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    const report = await reportFor({ since: 'f00df00df00d' });
    expect(report.incremental).toEqual({
      since: 'f00df00df00d',
      effective: true,
      upToDate: true,
    });
    // The FULL range is what the round carries, for the flows that continue.
    // 続行するフローのために、ラウンドが運ぶのは「全範囲」。
    expect(writtenDiff()).toBe(FULL_DIFF);
    // …and NO delta capture ran. That is the property this shape exists to
    // pin, and the assertions above cannot see it: with the at-head arm
    // removed, the anchor resolves to `f00df00df00d`, the handler captures
    // `f00df00d..f00df00d`, the mock answers empty, and the empty-delta arm
    // sets the identical `upToDate` — both the report and the written diff
    // come out byte-identical. The redundant `git diff` is exactly what
    // deciding at-head BEFORE any capture exists to eliminate.
    //
    // 日本語
    // …そして delta の取得は「一度も」走っていない。これがこの形で固定したい性
    // 質で、上のアサーションでは見えない: head 判定の分岐を消すと、アンカーは
    // `f00df00df00d` に解決され、ハンドラーは `f00df00d..f00df00d` を取得し、
    // モックは空を返し、空 delta の分岐が同一の `upToDate` を設定する —
    // レポートも書かれる diff もバイト単位で同一になる。取得より「前」に head
    // 判定をする目的は、まさにこの冗長な `git diff` をなくすことにある。
    const ranges = producerMocks.gitRaw.mock.calls
      .flat()
      .filter((a: unknown) => typeof a === 'string' && a.includes('..'));
    expect(ranges).toEqual([`${BASE}..f00df00df00d`]);
  });

  it('reuses the full range when the anchor IS the merge base', async () => {
    // The dedupe shortcut: re-running the identical `git diff` would spend
    // the capture (and its timeout) twice on the same bytes.
    //
    // 日本語
    // 重複排除のショートカット: 同一の `git diff` を再実行すると、
    // 同じバイト列のために取得（とそのタイムアウト）を 2 回費やすことになる。
    producerMocks.gitOpt.mockImplementation((...args: string[]) =>
      args[0] === 'cat-file' || args[0] === 'merge-base'
        ? ''
        : args[0] === 'rev-parse'
          ? BASE // the anchor resolves to the merge base （アンカーがマージベースに解決される）
          : null,
    );
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    const report = await reportFor({ since: BASE });
    expect(report.incremental).toEqual({
      since: BASE,
      effective: true,
      scope: SCOPE_AB,
      diffBase: BASE,
    });
    // Exactly one capture: the delta arm read no second range.
    // 取得はちょうど 1 回: delta 分岐は 2 つ目の範囲を読まなかった。
    const ranges = producerMocks.gitRaw.mock.calls.filter((c) =>
      c.some((a: unknown) => String(a).includes('..f00df00df00d')),
    );
    expect(ranges).toHaveLength(1);
  });

  it('calls a probe ERROR infrastructure, not a verdict about the anchor', async () => {
    // gitOpt collapses every non-zero exit to null, so an error exit (128,
    // a timeout kill) used to read as a definitive "not an ancestor" — a
    // reason the recovery flow treats as deterministic, so the anchor was
    // never retried and the round paid a full review for a transient fault.
    //
    // 日本語
    // gitOpt は 0 以外の終了をすべて null にまとめるので、エラー終了（128、
    // タイムアウト kill）が以前は確定的な「祖先ではない」と読まれていた —
    // リカバリーフローはこれを確定的な理由として扱うため、
    // アンカーは再試行されず、一時的な障害のためにラウンドはフルレビューを払う
    // ことになっていた。
    producerMocks.gitOpt.mockImplementation(() => null);
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    // The fault must land on ANCESTRY: a blanket error makes `cat-file`
    // answer first, and 128 there is the object's absence (deterministic),
    // not the surface failing. This is the probe whose error classification
    // the comment above describes.
    //
    // 日本語
    // 障害は「祖先判定」に当てなければならない: 全体的なエラーにすると
    // `cat-file` が先に答え、そこでの 128 はオブジェクトの不在（確定的）
    // であって表層の失敗ではない。上のコメントが説明しているエラー分類を持つの
    // はこのプローブ。
    const mod = await import('./lib/git.js');
    const spy = vi
      .spyOn(mod, 'gitProbe')
      .mockImplementation((...args: string[]) =>
        args[0] === 'merge-base'
          ? { out: null, status: 128, refusal: null }
          : args[0] === 'rev-parse'
            ? { out: ANCHOR, status: 0, refusal: null }
            : { out: '', status: 0, refusal: null },
      );
    try {
      const report = await reportFor({ since: ANCHOR });
      expect(report.incremental).toEqual({
        since: ANCHOR,
        effective: false,
        reason: 'capture-failed',
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('splits each probe exit three ways — 0, deterministic, and the surface', async () => {
    // The shared shim answers `out === null ? 1 : 0`, so it can only ever
    // produce statuses 0 and 1: the `128` arms and the `status: null` arm
    // (a timeout kill) are unreachable from every non-spy fixture in this
    // file, and mutants collapsing them survived the whole suite. Each row
    // drives ONE probe to a status only real git produces.
    //
    // 日本語
    // 共有シムは `out === null ? 1 : 0` で答えるので、ステータス 0 と 1
    // しか生成できない: `128` の分岐や `status: null`（タイムアウト kill）
    // の分岐は、このファイルのスパイ以外のどのフィクスチャからも到達できず、
    // それらを潰すミュータントはスイート全体を生き延びた。各行は 1
    // つのプローブを、本物の git だけが返すステータスに駆動する。
    const cases: Array<{
      what: string;
      probe: string;
      answer: { out: string | null; status: number | null };
      reason: string;
    }> = [
      // "not a valid object name" — an over-long hex that names nothing, the
      // shape a SHA-256 marker sha has when read against SHA-1 history.
      // Deterministic absence, so it must never be retried.
      //
      // 日本語
      // "not a valid object name" — 何も指さない長すぎる 16 進数。SHA-256
      // のマーカー sha を SHA-1 の履歴に対して読んだときの形。
      // 確定的な不在なので、決して再試行してはならない。
      {
        what: 'cat-file 128 is the object absent',
        probe: 'cat-file',
        answer: { out: null, status: 128 },
        reason: 'unknown-commit',
      },
      // 128 from `rev-parse <sha>^{commit}` is "this is not a commit" — a
      // blob or tree sha in a cache or marker.
      //
      // 日本語
      // `rev-parse <sha>^{commit}` からの 128 は「これはコミットではない」—
      // キャッシュやマーカーにある blob や tree の sha。
      {
        what: 'rev-parse 128 is not-a-commit',
        probe: 'rev-parse',
        answer: { out: null, status: 128 },
        reason: 'unknown-commit',
      },
      // A kill leaves no exit code at all: `{status: null}`. That is the
      // surface failing, which IS retried — the opposite disposition to the
      // two rows above, from the same probe.
      //
      // 日本語
      // kill されると終了コードが全く残らない: `{status: null}`。
      // これは表層の失敗なので再試行「される」— 同じプローブで、上の 2
      // 行とは逆の扱い。
      {
        what: 'a signalled probe is the surface',
        probe: 'cat-file',
        answer: { out: null, status: null },
        reason: 'capture-failed',
      },
      // The same kill, on the other two probes. Each classifies status
      // independently, and the unit describe cannot reach them — it injects
      // already-interpreted answers, while the classification lives in
      // `runFetchPr`'s closures. Folding `null` into `resolveCommit`'s
      // not-a-commit arm reports a killed `rev-parse` as `unknown-commit`;
      // folding it into `isAncestor`'s NO reports a killed `merge-base` as
      // `not-an-ancestor`. Neither is retried, so a transient kill retires a
      // valid anchor for good.
      //
      // 日本語
      // 同じ kill を他の 2 つのプローブで。それぞれが独立にステータスを分類して
      // おり、ユニットの describe からは到達できない — そちらは解釈済みの答え
      // を注入するが、分類は `runFetchPr` のクロージャー内にあるからだ。`null`
      // を `resolveCommit` の「コミットでない」分岐にまとめると kill された
      // `rev-parse` が `unknown-commit` と報告され、`isAncestor` の NO
      // にまとめると kill された `merge-base` が `not-an-ancestor` と報告される。
      // どちらも再試行されないので、一時的な kill が有効なアンカーを永久に退役
      // させてしまう。
      {
        what: 'a signalled rev-parse is the surface',
        probe: 'rev-parse',
        answer: { out: null, status: null },
        reason: 'capture-failed',
      },
      {
        what: 'a signalled merge-base is the surface',
        probe: 'merge-base',
        answer: { out: null, status: null },
        reason: 'capture-failed',
      },
    ];

    const mod = await import('./lib/git.js');
    for (const { what, probe, answer, reason } of cases) {
      vi.clearAllMocks();
      anchorIsValid();
      producerMocks.resolveMergeBase.mockReturnValue({
        sha: BASE,
        baseFetchFailed: false,
      });
      servesBothRanges();
      const spy = vi
        .spyOn(mod, 'gitProbe')
        .mockImplementation((...args: string[]) =>
          args[0] === probe
            ? {
                ...(answer as { out: string | null; status: number }),
                refusal: null,
              }
            : args[0] === 'rev-parse'
              ? { out: ANCHOR, status: 0, refusal: null }
              : { out: '', status: 0, refusal: null },
        );
      try {
        const report = await reportFor({ since: ANCHOR });
        expect({ what, ...report.incremental }).toEqual({
          what,
          since: ANCHOR,
          effective: false,
          reason,
        });
      } finally {
        spy.mockRestore();
      }
    }
  });

  it("welds Agent 7's --base to the range the published scope came from", async () => {
    // The producer half of the producer→consumer seam, end to end: the REAL
    // report the handler writes carries `diffBase: BASE` on an effective
    // round, and the REAL brief builder welds `--base BASE`, never the
    // ANCHOR — welding the anchor would send the probe over a range carrying
    // hunks the PR's diff does not display (an undo round's reverted lines)
    // and report survivors no comment can anchor on. The consumer half —
    // reading `diffBase` at all, and the guards on it — is pinned where the
    // two sources are distinguishable: agent-prompt's suite hand-builds a
    // report whose `diffBase` differs from `mergeBaseSha` and fails a
    // consumer that stops reading it. This fixture cannot distinguish them,
    // because the producer writes the two equal by design.
    //
    // 日本語
    // プロデューサー→コンシューマーの継ぎ目のうちプロデューサー側を端から端ま
    // で検証する: ハンドラーが書く「本物の」レポートは有効なラウンドで
    // `diffBase: BASE` を持ち、「本物の」ブリーフビルダーは ANCHOR ではなく
    // `--base BASE` を埋め込む — アンカーを埋め込むと、PR の diff
    // に表示されないハンク（undo ラウンドで戻された行）を含む範囲をプローブが走
    // 査し、どのコメントもアンカーできない残存問題を報告してしまう。
    // コンシューマー側 — そもそも `diffBase` を読むことと、それに対するガード
    // — は、2 つの情報源が区別できる場所で固定されている: agent-prompt
    // のスイートは `diffBase` が `mergeBaseSha` と異なるレポートを手組みし、
    // 読まなくなったコンシューマーを失敗させる。このフィクスチャでは区別できな
    // い。プロデューサーは設計上この 2 つを等しく書くからだ。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: true,
      scope: SCOPE_A,
      diffBase: BASE,
    });
    // The REAL brief builder, over the REAL report the handler just wrote.
    // The probe block is gated on a PR number and a plan path — the shape
    // Agent 7 is actually launched with.
    //
    // 日本語
    // ハンドラーが書いたばかりの「本物の」レポートに対して、「本物の」
    // ブリーフビルダーを使う。プローブブロックは PR 番号と plan
    // パスがあるときだけ出る — Agent 7 が実際に起動されるときの形。
    const brief = buildRoleBrief(
      report as Parameters<typeof buildRoleBrief>[0],
      '7',
      { planPath: '/tmp/plan.json' },
    );
    expect(brief).toContain(`--base ${BASE}`);
    expect(brief).not.toContain(`--base ${ANCHOR}`);
  });

  it('reads collapsedFromUpstream off the FULL range on a delta round', async () => {
    // Both `--since` fixtures assert the flag is `undefined`, which pins only
    // that the flag is not computed from the DELTA — in both, the full range
    // would not fire either, so a mutant suppressing the flag outright on
    // delta rounds (`!scopedDelta && isCollapsedFromUpstream(...)`) survives.
    // Agent 0 then never gets the rebase-lag disclosure and narrates
    // already-landed work as this PR's current change.
    //
    // 日本語
    // --since の両方のフィクスチャはフラグが `undefined` であることを確認してい
    // るが、それはフラグが「delta から」計算されないことしか固定しない —
    // どちらでも全範囲でも発火しないので、delta ラウンドでフラグを完全に抑制す
    // るミュータント（`!scopedDelta && isCollapsedFromUpstream(...)`）
    // が生き残る。すると Agent 0 には rebase 遅れの開示が届かず、
    // 既に取り込まれた作業をこの PR の現在の変更として語ってしまう。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    // Advertised 900 against a full range of 4 changed lines: 4 × 4 ≤ 900,
    // and ≥ 200, so the full range HAS collapsed.
    //
    // 日本語
    // 公表値 900 に対し全範囲の変更行は 4: 4 × 4 ≤ 900、かつ 900 ≥ 200
    // なので、全範囲は折りたたまれて「いる」。
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'main',
        baseRefOid: 'ba5e0f0ba5e0',
        additions: 800,
        deletions: 100,
        changedFiles: 9,
        isCrossRepository: false,
        body: '',
      }),
    );
    const report = await reportFor({ since: ANCHOR });
    // Still delta-scoped…
    // 引き続き delta スコープ…
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: true,
      scope: SCOPE_A,
      diffBase: BASE,
    });
    expect(writtenDiff()).toBe(NARROWED);
    // …and the full-range fact is still reported.
    // …そして全範囲に関する事実も引き続き報告される。
    expect(report.collapsedFromUpstream).toBe(true);
  });

  it('ignores a value-less --since instead of blaming the anchor', async () => {
    // yargs parses a bare `--since` (and `--since ""`) to the empty string;
    // reporting `unknown-commit` would assert this history never held a sha
    // nobody supplied, and route recovery on that lie.
    //
    // 日本語
    // yargs は素の `--since`（および `--since ""`）を空文字列にパースする。
    // `unknown-commit` を報告すると、誰も渡していない sha
    // をこの履歴が持ったことがないと主張し、その誤りに基づいてリカバリーを振り
    // 分けることになる。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    const report = await reportFor({ since: '' });
    expect(report.incremental).toBeUndefined();
    expect(writtenDiff()).toBe(FULL_DIFF);
    expect(
      producerMocks.writeStderrLine.mock.calls
        .map((c) => String(c[0]))
        .some((l) => l.includes('Ignoring --since with no value')),
    ).toBe(true);
  });

  it('keeps upToDate when the containment oracle is LOST and the delta is empty', async () => {
    // Arm ORDER: the empty-delta upToDate arm must sit above the
    // oracle-lost arm. Swapped, the flagship shape — a large PR whose
    // full-range capture deterministically times out, with nothing landed
    // since the anchor — demotes to capture-failed, which SKILL retries,
    // re-running the same timeout every round.
    //
    // 日本語
    // 分岐の「順序」: 空 delta の upToDate 分岐は、オラクル喪失の分岐より上にな
    // ければならない。入れ替えると、代表的な形 — 全範囲の取得が確定的にタイム
    // アウトする大きな PR で、アンカー以降に何も入っていない — が
    // capture-failed に降格し、SKILL はそれを再試行するので、
    // 毎ラウンド同じタイムアウトを繰り返す。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    producerMocks.gitRaw.mockImplementation((...args: string[]) => {
      if (args.includes(`${BASE}..f00df00df00d`)) throw new Error('timed out');
      return Buffer.from('');
    });
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: true,
      upToDate: true,
    });
    expect(report.diffPath).toBeNull();
  });

  it("keeps a REFUSED anchor's reason when the full range then fails to tile", async () => {
    // The `effective` clause in the partition guard: without it a round
    // whose anchor was refused for a deterministic reason gets relabelled
    // `partition-failed`, which invites re-running a dead anchor.
    //
    // 日本語
    // partition ガードの `effective` 条件: これが無いと、確定的な理由でアンカー
    // が拒否されたラウンドが `partition-failed` に付け替えられ、
    // 死んだアンカーの再実行を招く。
    serveOrphanShape(); // not an ancestor （祖先ではない）
    producerMocks.buildDiffPlan.mockImplementation((text: unknown) => {
      if (typeof text === 'string' && text.trim() !== '') {
        throw new Error('chunks do not tile the diff');
      }
      return producerMocks.actualBuildDiffPlan(text, 400);
    });
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'not-an-ancestor',
    });
  });

  it('degrades when the diff FILE cannot be written, instead of dying', async () => {
    // A full or read-only tmp volume used to yield a diff-less report the
    // round continued from with disclosed partial coverage; letting the
    // write throw killed the command after the worktree existed and before
    // any report was written.
    //
    // 日本語
    // 満杯または読み取り専用の tmp ボリュームでは、以前は diff
    // なしのレポートを作り、部分的なカバレッジを開示してラウンドを続行していた。
    // 書き込みの例外をそのまま投げさせると、ワークツリーができた後、
    // レポートが書かれる前にコマンドが死んでしまった。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.writeFileSync.mockImplementation((path: unknown) => {
      if (String(path).endsWith('diff.txt')) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
      }
    });
    const report = await reportFor({ since: ANCHOR });
    // The report exists — that is the whole point — and discloses the gap.
    // レポートは存在する — それが要点 — そして欠落を開示する。
    expect(report.diffPath).toBeNull();
    expect(report.diffPathAbsolute).toBeNull();
    // …and `emptyDiff` still reads `fullText`, which was captured and is
    // NOT empty: a mutant computing it from the published round state sees
    // an empty published diff here and would recommend closing a live PR.
    //
    // 日本語
    // …そして `emptyDiff` は引き続き `fullText` を読む。これは取得済みで空では
    // 「ない」: 公開されたラウンド状態から計算するミュータントは、
    // ここで空の公開 diff を見て、生きている PR のクローズを勧めてしまう。
    expect(report.emptyDiff).toBeUndefined();
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'capture-failed',
    });
  });

  it('treats a value-less or negated --since as no anchor at all', async () => {
    // yargs turns `--no-since` into boolean `false` even for a string
    // option; reaching the hex test with it published `since: false` and
    // then crashed on `since.slice(…)` after the worktree existed.
    //
    // 日本語
    // yargs は string オプションでも `--no-since` を真偽値 `false` にする。
    // それが 16 進テストまで届くと `since: false` が公開され、
    // ワークツリー作成後に `since.slice(…)` でクラッシュしていた。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    for (const since of [false, 42, null]) {
      const report = await reportFor({ since });
      expect(report.incremental).toBeUndefined();
      expect(report.diffPath).not.toBeNull();
    }
  });

  it('calls a well-formed but unknown anchor unknown-commit, not transient', async () => {
    // Real git answers `cat-file -e <sha>` for an absent object with exit 1
    // (definitive). Peeling `^{commit}` made it 128, so every unknown
    // anchor was reported as a transient failure the recovery flow retries
    // forever — and `unknown-commit` became unreachable.
    //
    // 日本語
    // 本物の git は、存在しないオブジェクトに対する `cat-file -e <sha>`
    // に終了コード 1（確定的）で答える。`^{commit}` を付けると 128 になり、
    // 未知のアンカーがすべて一時的失敗として報告されてリカバリーフローが永遠に
    // 再試行し — `unknown-commit` に到達不能になっていた。
    producerMocks.gitOpt.mockImplementation(() => null); // exit 1 in the mock （モックでは終了コード 1）
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    const report = await reportFor({ since: '0'.repeat(40) });
    expect(report.incremental).toEqual({
      since: '0'.repeat(40),
      effective: false,
      reason: 'unknown-commit',
    });
  });

  it('refuses a rebased-away anchor end to end, on a full-range plan', async () => {
    // Every merge-base probe fails → not an ancestor.
    // すべての merge-base プローブが失敗 → 祖先ではない。
    serveOrphanShape();
    producerMocks.gitRaw.mockImplementation((...args: string[]) =>
      args.includes(`${BASE}..f00df00df00d`)
        ? Buffer.from(DELTA_DIFF)
        : Buffer.from(''),
    );
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'not-an-ancestor',
    });
    expect(report.diffPath).not.toBeNull();
    expect(report.diffLines).toBeGreaterThan(0);
  });

  it('refuses an anchor OLDER than the merge base — scoping wider than the PR is not incremental', async () => {
    // Reachable non-adversarially: PR commits landing in the base between
    // rounds move the merge base past the cached anchor; anchor..head would
    // then re-review base history, and a comment anchored there 422s the
    // whole Create Review call.
    //
    // 日本語
    // 悪意が無くても到達し得る: ラウンドの間に PR のコミットがベースに取り込ま
    // れると、マージベースはキャッシュされたアンカーを越えて進む。すると
    // anchor..head はベースの履歴を再レビューすることになり、
    // そこに付けたコメントは Create Review 呼び出し全体を 422 にする。
    producerMocks.gitOpt.mockImplementation(
      (...args: string[]) =>
        args[0] === 'cat-file'
          ? ''
          : args[0] === 'rev-parse'
            ? ANCHOR
            : args[0] === 'merge-base' && args[2] === ANCHOR
              ? '' // anchor IS behind the head… （アンカーは head より前にある…）
              : null, // …but the base is NOT behind the anchor （…しかしベースはアンカーより前にない）
    );
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    producerMocks.gitRaw.mockImplementation((...args: string[]) =>
      args.includes(`${BASE}..f00df00df00d`)
        ? Buffer.from(DELTA_DIFF)
        : Buffer.from(''),
    );
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'behind-merge-base',
    });
    expect(report.diffPath).not.toBeNull();
  });

  it('retries the FULL range when the delta will not tile, and demotes', async () => {
    // A delta the partitioner refuses must not end the round diff-less
    // while the PR's own range — already read — might tile fine: the delta
    // is the optimization, the full range is the review.
    //
    // 日本語
    // partitioner が拒否した delta のためにラウンドを diff
    // なしで終わらせてはならない。PR 自身の範囲（既に読み込み済み）
    // は問題なく分割できるかもしれないからだ: delta は最適化であり、
    // 全範囲こそがレビュー本体。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.buildDiffPlan.mockImplementation((text: unknown) => {
      if (text === NARROWED) throw new Error('chunks do not tile the diff');
      return producerMocks.actualBuildDiffPlan(text, 400);
    });
    const report = await reportFor({ since: ANCHOR });
    expect(report.diffPath).not.toBeNull();
    expect(report.diffLines).toBeGreaterThan(0);
    // The rescue republished the FULL range — the file agents read must be
    // the range the report now describes.
    //
    // 日本語
    // 救済処理は「全範囲」を再公開した — エージェントが読むファイルは、
    // レポートが今記述している範囲でなければならない。
    expect(writtenDiff()).toBe(FULL_DIFF);
    // …and so must the recorded identity. This is the one branch where the
    // diff text is reassigned AFTER a plan was already built, which is where
    // a digest of the wrong text hides: recorded over the delta, the
    // coverage reader would report drift on every rescued round.
    //
    // 日本語
    // …記録される識別値も同様。plan 構築「後に」diff テキストが再代入されるの
    // はこの分岐だけで、誤ったテキストのダイジェストが潜むのはまさにここ:
    // delta に対して記録すると、カバレッジリーダーは救済されたラウンドごとにド
    // リフトを報告してしまう。
    const sha = (text: string): string =>
      createHash('sha256').update(text, 'utf8').digest('hex');
    const selection = report.selection as { sourceArtifactSha256: string };
    expect(selection.sourceArtifactSha256).toBe(sha(FULL_DIFF));
    expect(selection.sourceArtifactSha256).not.toBe(sha(NARROWED));
    // The anchor cannot stay effective over a full-range plan — one round,
    // two scopes is what that would mean for Agent 7's welded --base — and
    // the reason names what actually happened, not a capture that worked.
    //
    // 日本語
    // 全範囲の plan のもとでアンカーを有効のままにはできない — 1 ラウンドに 2
    // つのスコープがあることになり、Agent 7 に埋め込む --base が矛盾する —
    // そして理由は、成功した取得ではなく実際に起きたことを名指しする。
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'partition-failed',
    });
  });

  it('calls a failed rescue WRITE a capture fault, not a tiling one', async () => {
    // The rescue tiled and only its write failed. `partition-failed` is
    // declared deterministic-for-the-same-sha and is never retried, so
    // labelling a transient tmp-volume fault that way loses the anchor's
    // scope permanently instead of retrying it. The ENOSPC fixture above
    // fails the FIRST write, which ends the round before a rescue exists, so
    // this branch was unreachable and an always-`partition-failed` mutant
    // left the suite green.
    //
    // 日本語
    // 救済は分割に成功し、書き込みだけが失敗した。`partition-failed` は「同じ
    // sha なら確定的」と宣言されていて再試行されないので、一時的な tmp
    // ボリューム障害をそう分類すると、再試行されずにアンカーのスコープが永久に
    // 失われる。上の ENOSPC フィクスチャは「最初の」書き込みを失敗させ、
    // 救済が存在する前にラウンドを終わらせるため、この分岐には到達できず、常に
    // `partition-failed` を返すミュータントでもスイートは緑のままだった。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.buildDiffPlan.mockImplementation((text: unknown) => {
      if (text === NARROWED) throw new Error('chunks do not tile the diff');
      return producerMocks.actualBuildDiffPlan(text, 400);
    });
    // Write 1 is the delta publish and succeeds; write 2 is the rescue.
    // 書き込み 1 回目は delta の公開で成功し、2 回目が救済。
    let diffWrites = 0;
    producerMocks.writeFileSync.mockImplementation((path: unknown) => {
      if (String(path).endsWith('diff.txt') && ++diffWrites === 2) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), {
          code: 'ENOSPC',
        });
      }
    });
    const report = await reportFor({ since: ANCHOR });
    expect(report.diffPath).toBeNull();
    expect(report.diffPathAbsolute).toBeNull();
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'capture-failed',
    });
    // Nothing was rescued, so nothing may announce a full review.
    // 何も救済されていないので、フルレビューを告知してはならない。
    const said = producerMocks.writeStderrLine.mock.calls.map((c) =>
      String(c[0]),
    );
    expect(said.some((l) => l.includes('Retried the partition'))).toBe(false);
    // The PLAN stayed empty. `plan = rescued` assigned before the write is
    // checked ships the full range's chunk ranges beside a null `diffPath` —
    // chunk agents handed ranges naming a file nobody wrote.
    //
    // 日本語
    // plan は空のまま。書き込みの成否を確認する前に `plan = rescued`
    // を代入すると、全範囲のチャンク範囲が null の `diffPath`
    // と並んで出荷される — 誰も書いていないファイルを指す範囲がチャンクエージ
    // ェントに渡される。
    expect(report.diffLines).toBe(0);
    // …and the narration names the write, not the partitioner. The delta plan
    // DID throw here, so a ternary reading `partitionFailed` alone announces
    // "could not be partitioned" for a round whose only fault was a transient
    // ENOSPC — contradicting the report's own retryable reason.
    //
    // 日本語
    // …そして告知は partitioner ではなく書き込みを名指しする。ここでは delta
    // の plan が実際に例外を投げているので、`partitionFailed`
    // だけを見る三項演算子は、唯一の障害が一時的な ENOSPC
    // だったラウンドに「分割できなかった」と告知してしまう —
    // レポート自身の再試行可能な理由と矛盾する。
    const line = said.find((l) => l.includes('Incremental anchor'));
    expect(line).toContain('no diff could be captured');
    expect(line).not.toContain('could not be partitioned');
  });

  it('refuses the anchor before the partitioner when NO base ever resolved', async () => {
    // The rescue reads `fullText`, which is null when the base branch was
    // deleted or renamed — the state the blessed "scopes a valid anchor when
    // NO base resolved" test establishes, here combined with a partitioner
    // that refuses. Without the null guard, `null.trim()` throws inside the
    // partition catch itself — outside the nested try — so `runFetchPr` dies
    // after the worktree exists and before any report is written, which is
    // precisely what that catch exists to prevent.
    //
    // 日本語
    // 救済は `fullText` を読むが、ベースブランチが削除・改名されていると null
    // になる — 祝福された「ベースが解決されなくても有効なアンカーはスコープを
    // 決める」テストが作る状態で、ここでは拒否する partitioner
    // と組み合わせている。null ガードが無いと `null.trim()` が partition の
    // catch の中（入れ子の try の外）で例外を投げ、ワークツリー作成後・レポート
    // 書き込み前に `runFetchPr` が死ぬ — まさにその catch が防ぐためにある事態。
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: null,
      baseFetchFailed: false,
    });
    servesBothRanges();
    producerMocks.buildDiffPlan.mockImplementation((text: unknown) => {
      if (typeof text === 'string' && text.trim() !== '') {
        throw new Error('chunks do not tile the diff');
      }
      return producerMocks.actualBuildDiffPlan(text, 400);
    });
    const report = await reportFor({ since: ANCHOR });
    expect(report.diffPath).toBeNull();
    // The base-free arm refuses BEFORE anything is partitioned, so the reason
    // names the earlier cause — and it is the deterministic one, because no
    // capture threw. That also makes the rescue's `fullText !== null` guard
    // unreachable from here: `scopedDelta` cannot be true without a base, so
    // it now implies a non-null `fullText`.
    //
    // 日本語
    // ベース無しの分岐は分割「前に」拒否するので、理由はより早い原因を名指しし
    // — 例外を投げた取得は無いので確定的な理由になる。これにより救済の
    // `fullText !== null` ガードはここからは到達不能になる: ベースが無ければ
    // `scopedDelta` は true になれないので、scopedDelta は fullText が非 null
    // であることを含意する。
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'nothing-to-narrow',
    });
  });

  it('names the partitioner, not the capture, when a REFUSED anchor ends planless', async () => {
    // The refusal reason and the planless cause are different facts. An
    // anchor refused on its own merits whose full range then fails to tile
    // keeps that reason — so a status line that infers the cause from the
    // reason announced "no diff could be captured" moments after the capture
    // succeeded and the partitioner warned, sending whoever diagnoses the
    // round at git and the network instead of at the partitioner.
    // `merge-base` answers null → exit 1 → the predicate's NO.
    //
    // 日本語
    // 拒否理由と plan が無い原因は別の事実。アンカーが自身の理由で拒否され、
    // その後全範囲の分割に失敗した場合も、その理由を保つ —
    // 理由から原因を推測するステータス行は、取得が成功して partitioner
    // が警告した直後に「diff を取得できなかった」と告知し、
    // ラウンドを診断する人を partitioner ではなく git やネットワークに向かわせ
    // ていた。
    //
    // `merge-base` が null を返す → 終了コード 1 → 述語は NO。
    serveOrphanShape();
    producerMocks.buildDiffPlan.mockImplementation((text: unknown) => {
      if (typeof text === 'string' && text.trim() !== '') {
        throw new Error('chunks do not tile the diff');
      }
      return producerMocks.actualBuildDiffPlan(text, 400);
    });
    const report = await reportFor({ since: ANCHOR });
    // The anchor keeps its own cause…
    // アンカーは自身の原因を保つ…
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'not-an-ancestor',
    });
    expect(report.diffPath).toBeNull();
    // …and the narration names what actually left the round planless.
    // …そして告知は、実際にラウンドを plan なしにしたものを名指しする。
    const line = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('Incremental anchor'));
    expect(line).toContain('could not be partitioned');
    expect(line).not.toContain('no diff could be captured');
  });

  it('ends planless only when BOTH ranges refuse to tile', async () => {
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    servesBothRanges();
    // A large advertised stat, so the collapse ratio WOULD fire if the
    // demoted state resurrected the full-range flags over the delta text —
    // without it this assertion cannot discriminate.
    //
    // 日本語
    // 大きな公表統計値: 降格状態が delta テキストに対して全範囲のフラグを復活さ
    // せたら折りたたみ比率が発火する — これが無いとこのアサーションは区別でき
    // ない。
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'main',
        baseRefOid: 'ba5e0f0ba5e0',
        additions: 400,
        deletions: 100,
        changedFiles: 9,
        isCrossRepository: false,
        body: '',
      }),
    );
    producerMocks.buildDiffPlan.mockImplementation((text: unknown) => {
      if (typeof text === 'string' && text.trim() !== '') {
        throw new Error('chunks do not tile the diff');
      }
      return producerMocks.actualBuildDiffPlan(text, 400);
    });
    const report = await reportFor({ since: ANCHOR });
    expect(report.diffPath).toBeNull();
    // Planless, but NOT `full-range-unavailable`: both ranges captured
    // fine, so the cause is the partitioner, and the same bytes re-fail it
    // identically — SKILL's same-sha retry must keep excluding this reason.
    // Planless-ness is on the report as `diffPath: null`, which is what the
    // degraded flow reads.
    //
    // 日本語
    // plan なしだが `full-range-unavailable` では「ない」:
    // 両範囲とも問題なく取得できたので原因は partitioner であり、
    // 同じバイト列なら同じく失敗する — SKILL の同一 sha 再試行はこの理由を除外
    // し続けなければならない。plan なしであることはレポート上 `diffPath: null`
    // として表れ、縮退フローはそれを読む。
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'partition-failed',
    });
    expect(report.diffPathAbsolute).toBeNull();
    expect(report.collapsedFromUpstream).toBeUndefined();
  });

  it('demotes to capture-failed when the delta capture throws', async () => {
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    producerMocks.gitRaw.mockImplementation((...args: string[]) => {
      if (args.includes(`${ANCHOR}..f00df00df00d`)) {
        throw new Error('git timed out');
      }
      return Buffer.from(DELTA_DIFF);
    });
    const report = await reportFor({ since: ANCHOR });
    // The full-range fallback DID produce a plan, so the reason stays the
    // one that names why the delta was abandoned.
    //
    // 日本語
    // 全範囲へのフォールバックは plan を生成「できた」ので、理由は delta
    // を諦めた理由を名指ししたままになる。
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'capture-failed',
    });
    expect(report.diffPath).not.toBeNull();
  });

  it('keeps the CAUSE as the reason on a planless round', async () => {
    // The delta throws and there is no merge base to fall back to, so the
    // round ends with no plan. The reason still names what happened; the
    // planless fact is `diffPath: null`, which is what the degraded flow
    // reads. Renaming causes into one planless label put deterministic
    // refusals into the class the skill retries.
    //
    // 日本語
    // delta が例外を投げ、フォールバック先のマージベースも無いので、ラウンドは
    // plan なしで終わる。理由は引き続き起きたことを名指しし、plan
    // なしという事実は `diffPath: null` で表す（縮退フローはそれを読む）。
    // 原因を 1 つの「plan なし」ラベルに改名していたことで、
    // 確定的な拒否がスキルの再試行対象クラスに入ってしまっていた。
    anchorIsValid();
    producerMocks.gitRaw.mockImplementation((...args: string[]) => {
      if (args.includes('diff')) throw new Error('git timed out');
      return Buffer.from('');
    });
    const report = await reportFor({ since: ANCHOR });
    expect(report.diffPath).toBeNull();
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'capture-failed',
    });
    const refusedLine = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('refused'));
    expect(refusedLine).toContain('capture-failed');
    expect(refusedLine).toContain('no diff could be captured');
  });

  it('upgrades an empty delta to upToDate and recaptures the FULL range', async () => {
    anchorIsValid();
    producerMocks.resolveMergeBase.mockReturnValue({
      sha: BASE,
      baseFetchFailed: false,
    });
    producerMocks.gitRaw.mockImplementation((...args: string[]) =>
      args.includes(`${BASE}..f00df00df00d`)
        ? Buffer.from(DELTA_DIFF)
        : Buffer.from(''),
    );
    const report = await reportFor({ since: ANCHOR });
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: true,
      upToDate: true,
    });
    // upToDate promises the FULL-range plan for the flows that continue.
    // upToDate は、続行するフローに「全範囲」の plan を約束する。
    expect(report.diffPath).not.toBeNull();
    expect(report.diffLines).toBeGreaterThan(0);
    expect(report.emptyDiff).toBeUndefined();
  });

  it('does not let an empty delta leak into emptyDiff when no full range exists', async () => {
    // The shipped Critical: the empty-delta capture set diffPath, the
    // merge-base fallback never ran (sha: null), and
    // isEmptyDiff({diffPath: non-null, baseFetchFailed: false, diffText: ''})
    // recommended a LIVE PR for closure. Publishing only at the accepting
    // site is what closes it.
    //
    // 日本語
    // 出荷されてしまった Critical: 空 delta の取得が diffPath を設定し、
    // マージベースへのフォールバックは走らず（sha: null）、
    // isEmptyDiff({diffPath: 非 null, baseFetchFailed: false, diffText: ''})
    // が「生きている」PR のクローズを勧めた。受け入れ箇所でだけ公開することで、
    // これを塞いでいる。
    anchorIsValid();
    producerMocks.gitRaw.mockImplementation(() => Buffer.from(''));
    const report = await reportFor({ since: ANCHOR });
    expect(report.emptyDiff).toBeUndefined();
    expect(report.diffPath).toBeNull();
    // Both halves null, or a consumer dereferences a path for a plan that
    // does not exist.
    //
    // 日本語
    // 両方とも null。さもないと存在しない plan のパスを利用者が参照してしまう。
    expect(report.diffPathAbsolute).toBeNull();
    // `upToDate` SURVIVES the missing full range: it is a fact about the
    // anchor, proven by the delta capture, and the flow it serves — "No new
    // changes since last review" → cleanup, stop — consumes no plan. The
    // continuing flows read `diffPath` like any other degraded round.
    //
    // 日本語
    // `upToDate` は全範囲が無くても「残る」: それはアンカーに関する事実で
    // delta の取得により証明されており、それが役立つフロー —
    // 「前回のレビュー以降新しい変更なし」→ 後片付けして停止 — は plan
    // を消費しない。続行するフローは他の縮退ラウンドと同様に `diffPath` を読む。
    expect(report.incremental).toEqual({
      since: ANCHOR,
      effective: true,
      upToDate: true,
    });
    const line = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.includes('Incremental:'));
    expect(line).toContain('up to date with the head');
  });

  it('stays silent on ENOENT (a genuine first attempt)', async () => {
    producerMocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    await reportFor({});
    const warnedAboutReport = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .some((l) => l.includes('previous fetch report'));
    expect(warnedAboutReport).toBe(false);
  });

  it('names a non-ENOENT read failure of the prior report', async () => {
    producerMocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    await reportFor({});
    const warned = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .some((l) => l.includes('could not read the previous fetch report'));
    expect(warned).toBe(true);
  });

  // 【補足】自動レビュー（QWEN_REVIEW_AUTOMATIC=true）時に、
  // ドキュメントのナビゲーション定義（`_meta.ts`）だけを変える PR
  // がどのレビュープロファイルで扱われるかを検証する describe。
  describe('automatic navigation profile', () => {
    const navDiff = [
      'diff --git a/docs/developers/_meta.ts b/docs/developers/_meta.ts',
      'index 1234567..2345678 100644',
      '--- a/docs/developers/_meta.ts',
      '+++ b/docs/developers/_meta.ts',
      '@@ -1 +1 @@',
      "-export default { examples: { title: 'Examples', display: 'hidden' } };",
      "+export default { examples: 'Examples' };",
      '',
    ].join('\n');

    beforeEach(() => {
      process.env['QWEN_REVIEW_AUTOMATIC'] = 'true';
      producerMocks.resolveMergeBase.mockReturnValue({
        sha: BASE,
        baseFetchFailed: false,
      });
      producerMocks.gitRaw.mockImplementation((...args: string[]) =>
        Buffer.from(
          args[0] === 'show'
            ? args[1].startsWith(`${BASE}:`)
              ? "export default { examples: { title: 'Examples', display: 'hidden' } };"
              : "export default { examples: 'Examples' };"
            : navDiff,
        ),
      );
    });

    it('classifies the full immutable base/head capture and skips prebuild', async () => {
      process.env[PREBUILD_ENV] = '1';
      const report = await reportFor({ effort: 'high' });
      expect(report.reviewProfile).toBe('docs-nav');
      expect(report.effort).toBe('high');
      expect(producerMocks.gitRaw).toHaveBeenCalledWith(
        'show',
        `${BASE}:docs/developers/_meta.ts`,
      );
      expect(producerMocks.gitRaw).toHaveBeenCalledWith(
        'show',
        'f00df00df00d:docs/developers/_meta.ts',
      );
      expect(producerMocks.prebuildWorktree).not.toHaveBeenCalled();
    });

    it.each([undefined, 'false'])(
      'keeps manual captures on the normal path (%s)',
      async (automatic) => {
        if (automatic === undefined)
          delete process.env['QWEN_REVIEW_AUTOMATIC'];
        else process.env['QWEN_REVIEW_AUTOMATIC'] = automatic;
        expect(await reportFor({})).not.toHaveProperty('reviewProfile');
      },
    );

    it('ignores the marker when its value came from a file', async () => {
      // The beforeEach above sets the variable directly; the read must
      // distinguish provenance — a value the environment loader sourced
      // from a FILE (a repository's `.env` / `.qwen/.env`) is not the
      // operator's, and the reviewed checkout must not choose its own
      // review depth.
      //
      // 日本語
      // 上の beforeEach は変数を直接設定する。読み取り側は出所を区別しなければ
      // ならない — 環境ローダーが「ファイル」（リポジトリの `.env` /
      // `.qwen/.env`）から読んだ値はオペレーターのものではなく、
      // レビュー対象のチェックアウトが自分のレビュー深度を選んではならない。
      const spy = vi
        .spyOn(environment, 'isFileSourcedEnvKey')
        .mockImplementation((key) => key === 'QWEN_REVIEW_AUTOMATIC');
      try {
        expect(await reportFor({})).not.toHaveProperty('reviewProfile');
      } finally {
        spy.mockRestore();
      }
    });

    it('does not classify a degraded base', async () => {
      producerMocks.resolveMergeBase.mockReturnValue({
        sha: BASE,
        baseFetchFailed: true,
      });
      expect(await reportFor({})).not.toHaveProperty('reviewProfile');
    });

    it('does not classify a requested resume', async () => {
      expect(await reportFor({ resume: true })).not.toHaveProperty(
        'reviewProfile',
      );
    });

    it('does not classify an effective incremental capture', async () => {
      anchorIsValid();
      const report = await reportFor({ since: ANCHOR });
      expect(report.incremental.effective).toBe(true);
      expect(report).not.toHaveProperty('reviewProfile');
    });
  });

  // 【補足】`--effort` オプションが PR 経路のレポートまで確実に引き渡される（
  // planEffortField 経由）ことを検証する describe。
  describe('effort threading', () => {
    // The PR path spreads `planEffortField(args.effort)` into the report exactly
    // as capture-local and plan-diff do, but a refactor of this result assembly
    // (dropping the import, or a later property shadowing `effort`) would silently
    // lose it — safe-expanding the roster to the full set even with `--effort
    // medium` while the sibling tests still pass. These trip that wire.
    //
    // 日本語
    // PR 経路は capture-local や plan-diff と全く同じく
    // `planEffortField(args.effort)` をレポートに展開するが、
    // この結果組み立てをリファクタリング（import の削除、後続プロパティによる
    // `effort` の上書きなど）すると黙って失われ — `--effort medium`
    // でもロスターが全セットに安全側拡張され、兄弟テストは通ったままになる。
    // これらのテストがその配線を検知する。
    function seedReport(effort: unknown): void {
      producerMocks.readFileSync.mockImplementation((path?: unknown) => {
        if (path === PARSE_ARGS_REPORT) {
          return JSON.stringify({ effort, effortSource: 'flag' });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
    }

    it('records an explicit --effort in the report', async () => {
      const report = await reportFor({ effort: 'medium' });
      expect(report.effort).toBe('medium');
    });

    it('recovers the effort parse-args resolved when --effort is not re-threaded', async () => {
      seedReport('medium');
      const report = await reportFor({});
      expect(report.effort).toBe('medium');
      // And the resolution is disclosed on stderr, not silent.
      // そして解決結果は黙っておらず、stderr に開示される。
      const traced = producerMocks.writeStderrLine.mock.calls
        .map((c) => String(c[0]))
        .some(
          (l) =>
            l.includes('effort: medium') && l.includes('parse-args report'),
        );
      expect(traced).toBe(true);
    });

    it('omits effort when neither flag nor report is present', async () => {
      const report = await reportFor({});
      expect(report.effort).toBeUndefined();
    });

    it('ignores a malformed effort in the report rather than trusting it', async () => {
      seedReport('turbo');
      const report = await reportFor({});
      expect(report.effort).toBeUndefined();
    });
  });

  // 【補足】Aone（AGit-Flow を使うコードレビュープラットフォーム）
  // での増分レビュー: amend で head が書き換わっても前回アンカーからの delta
  // をスコープできることを、本物のハンドラー経由で検証する describe。
  describe('the Aone incremental rule (AGit-Flow, D7, #9618)', () => {
    // An AGit-Flow update AMENDS the single CR commit in place: the new
    // head has the cached head's parent, never the cached head itself, so
    // the head test answers "no" for the cached anchor on EVERY update —
    // and the clamp too once the update also rebased onto newer master.
    // The Aone rule must not ask either — after the fetch both heads are
    // local, and `anchor..head` is the update's delta. Driven through the
    // real handler with the Aone reader: an explicit Aone `--host` selects
    // it, a mocked `a1` serves auth + MR view, and the git probes answer
    // the orphan shape (existence yes, ancestry exit 1).
    //
    // 日本語
    // AGit-Flow の更新は単一の CR コミットをその場で AMEND する: 新しい head
    // はキャッシュされた head の親を持ち、キャッシュされた head 自体は持たない。
    // そのため head 判定はキャッシュされたアンカーに対して「毎回の」
    // 更新で「いいえ」と答え、更新が新しい master への rebase
    // も伴えばクランプも同様。Aone のルールはどちらも問うてはならない —
    // フェッチ後は両方の head がローカルにあり、`anchor..head` が更新の delta
    // になる。Aone リーダーを使って本物のハンドラーで駆動する: 明示的な Aone
    // の `--host` がそれを選び、モック化した `a1` が認証と MR 表示を返し、git
    // プローブは孤立形（存在は yes、祖先判定は終了コード 1）で答える。

    function serveAone(): void {
      producerMocks.execFileSync.mockImplementation(
        (cmd: string, args: string[]) => {
          if (cmd !== 'a1') return '';
          if (args[0] === 'repo' && args[1] === 'mr' && args[2] === 'view') {
            return JSON.stringify({
              mergeRequest: {
                sourceBranch: 'f00df00df00d',
                targetBranch: 'main',
                detailUrl:
                  'https://code.alibaba-inc.com/acme/widgets/codereview/42',
                description: '',
              },
            });
          }
          return ''; // `auth whoami` （`auth whoami` への応答）
        },
      );
      serveOrphanShape();
    }

    it('scopes an amend-orphaned anchor instead of refusing it', async () => {
      serveAone();
      const report = await reportFor({
        since: ANCHOR,
        host: 'gitlab.alibaba-inc.com',
      });
      expect(report.incremental).toEqual({
        since: ANCHOR,
        effective: true,
        scope: SCOPE_A,
        diffBase: BASE,
      });
      expect(report.diffPath).not.toBeNull();
      // The published scope is the PR's own diff narrowed to the amend's
      // delta — the untouched file is dropped, exactly as the GitHub
      // incremental path narrows.
      //
      // 日本語
      // 公開スコープは、PR 自身の diff を amend の delta に絞り込んだもの —
      // 触られていないファイルは落とされる。GitHub の増分経路の絞り込みとまった
      // く同じ。
      expect(writtenDiff()).toBe(NARROWED);
      // ...and the diff came from the Aone ref namespace, not GitHub's.
      // ...そして diff は GitHub ではなく Aone の ref 名前空間から取得された。
      expect(producerMocks.git.mock.calls).toContainEqual([
        'fetch',
        'origin',
        'refs/merge-requests/42/head:qwen-review/pr-42',
      ]);
    });

    it('never asks an ancestry question on the Aone platform', async () => {
      serveAone();
      await reportFor({ since: ANCHOR, host: 'gitlab.alibaba-inc.com' });
      const ancestryCalls = producerMocks.gitOpt.mock.calls.filter(
        (args) => args[0] === 'merge-base' && args[1] === '--is-ancestor',
      );
      // Neither the head test nor the clamp — a mutant re-asking either
      // would refuse this anchor (every answer is "no") but could survive
      // an outcome-only assertion, so pin the silence itself.
      //
      // 日本語
      // head 判定もクランプも問わない — どちらかを再び問うミュータントはこのア
      // ンカーを拒否する（答えはすべて「いいえ」）が、結果だけのアサーションな
      // ら生き残り得るので、問い合わせが無いこと自体を固定する。
      expect(ancestryCalls).toEqual([]);
    });

    it('keeps the ancestry tests on GitHub — an orphaned anchor there is a force-push', async () => {
      // Same orphan shape, GitHub platform (no Aone host): the refusal
      // stands, because on a push-based platform an anchor the head does
      // not descend from is rewritten history, not an amend.
      //
      // 日本語
      // 同じ孤立形で GitHub プラットフォーム（Aone ホストなし）:
      // 拒否は維持される。push ベースのプラットフォームでは、head
      // が子孫でないアンカーは amend ではなく書き換えられた履歴だからだ。
      serveOrphanShape();
      const report = await reportFor({ since: ANCHOR });
      expect(report.incremental).toEqual({
        since: ANCHOR,
        effective: false,
        reason: 'not-an-ancestor',
      });
      // The full range is the fallback.
      // 全範囲がフォールバック先。
      expect(writtenDiff()).toBe(FULL_DIFF);
    });
  });
});

// 【補足】resolveIncrementalAnchor（./fetch-pr.ts）の純粋関数テスト。`--since`
// で渡されたアンカー sha を、プローブ（AnchorProbe: コミット存在・祖先判定など
// の git 問い合わせを抽象化したもの）を使って検証し、増分スコープを有効にするか、
// どの理由（reason）で拒否するかを決める。reason は SKILL
// のリカバリーフロー（再試行するか否か）を左右するため、判定順序と理由の正確さ
// を細かく固定している。
describe('resolveIncrementalAnchor', () => {
  const HEAD = 'f'.repeat(40);
  const ANCHOR = 'a'.repeat(40);
  /** A history that holds the anchor behind the head. （アンカーを head より前に保持する履歴。） */
  const probe = (over: Partial<AnchorProbe> = {}): AnchorProbe => ({
    commitExists: () => true,
    isAncestor: () => true,
    resolveCommit: (sha) => (sha === ANCHOR ? ANCHOR : sha),
    ...over,
  });

  it('scopes to a valid anchor behind the head', () => {
    const r = resolveIncrementalAnchor(ANCHOR, HEAD, probe());
    expect(r.incremental).toEqual({ since: ANCHOR, effective: true });
    expect(r.diffBase).toBe(ANCHOR);
  });

  it('reports up-to-date when the anchor IS the head, and keeps the full range', () => {
    // The flows that continue past an up-to-date anchor (a model change,
    // --comment) run a full review, so the diff must not be scoped to the
    // empty range.
    //
    // 日本語
    // 最新のアンカー以降も続行するフロー（モデル変更、--comment）
    // はフルレビューを行うので、diff を空の範囲にスコープしてはならない。
    const r = resolveIncrementalAnchor(HEAD, HEAD, probe());
    expect(r.incremental).toEqual({
      since: HEAD,
      effective: true,
      upToDate: true,
    });
    expect(r.diffBase).toBeNull();
  });

  it('refuses an anchor the history has never seen', () => {
    const r = resolveIncrementalAnchor(ANCHOR, HEAD, {
      ...probe(),
      commitExists: () => false,
    });
    expect(r.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'unknown-commit',
    });
    expect(r.diffBase).toBeNull();
  });

  it('refuses a rebased-away anchor — not an ancestor of the head', () => {
    const r = resolveIncrementalAnchor(ANCHOR, HEAD, {
      ...probe(),
      isAncestor: () => false,
    });
    expect(r.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'not-an-ancestor',
    });
    expect(r.diffBase).toBeNull();
  });

  it('expands an abbreviated anchor to the full sha it scopes from', () => {
    // The cache and the marker may both hold an abbreviation (git's
    // auto-abbreviation grows with the repo). `diffBase` is contracted as a
    // FULL sha — it is welded into Agent 7's `--base` — so the ruling scopes
    // from what rev-parse resolved, never from the string that came in.
    //
    // 日本語
    // キャッシュとマーカーはどちらも短縮形を持ち得る（git
    // の自動短縮はリポジトリの成長に応じて長くなる）。`diffBase` は「完全な」
    // sha であると契約されている — Agent 7 の `--base` に埋め込まれる — ので、
    // 判定は入ってきた文字列ではなく rev-parse が解決した値からスコープを決める。
    const r = resolveIncrementalAnchor(
      'abc1234',
      HEAD,
      probe({ resolveCommit: () => ANCHOR }),
    );
    expect(r.diffBase).toBe(ANCHOR);
    expect(r.incremental).toEqual({ since: 'abc1234', effective: true });
  });

  it('refuses an anchor when the merge base is too stale to clamp against', () => {
    // Ruling the clamp on a base resolved from a possibly stale local ref is
    // the one thing every sibling guard here refuses to do.
    //
    // 日本語
    // 古いかもしれないローカル ref から解決したベースでクランプを判定することは、
    // ここにある兄弟ガードがすべて拒否している唯一のこと。
    const r = resolveIncrementalAnchor(ANCHOR, HEAD, probe(), {
      sha: 'c'.repeat(40),
      fetchFailed: true,
    });
    expect(r.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'base-untrusted',
    });
    expect(r.diffBase).toBeNull();
  });

  it('rules upToDate even when the base fetch failed — the empty delta needs no base', () => {
    // Check ORDER is load-bearing: moving the fetchFailed refusal above the
    // head comparison turns "nothing new to review" into a refused anchor
    // and misdirects the SKILL's recovery, with no other test red.
    //
    // 日本語
    // チェックの「順序」が重要: fetchFailed による拒否を head
    // 比較より上に移すと、「レビューする新しいものなし」が拒否されたアンカーに
    // 変わり、SKILL のリカバリーを誤誘導するが、他のテストは赤にならない。
    const r = resolveIncrementalAnchor(HEAD, HEAD, probe(), {
      sha: 'c'.repeat(40),
      fetchFailed: true,
    });
    expect(r.incremental).toEqual({
      since: HEAD,
      effective: true,
      upToDate: true,
    });
    expect(r.diffBase).toBeNull();
  });

  it('scopes a valid anchor when the base fetch failed but resolved NO base', () => {
    // `base-untrusted` is about an untrustworthy clamp, not a missing one:
    // with no base there is nothing to clamp, and the delta range needs
    // none — a deleted or renamed base branch must not cost the scope.
    // Pinned on the CALL, not just the outcome: a constant-true isAncestor
    // makes a dropped `sha != null` guard invisible, so record what the
    // clamp asked and assert it never asked about a null base.
    //
    // 日本語
    // `base-untrusted` は信頼できないクランプについての理由であって、
    // クランプが無いことではない: ベースが無ければクランプする対象も無く、
    // delta 範囲にはベースは不要 — ベースブランチの削除・改名でスコープを失っ
    // てはならない。
    //
    // 結果だけでなく「呼び出し」で固定する: 常に true の isAncestor だと `sha
    // != null` ガードを落としても見えないので、クランプが何を問うたかを記録し、
    // null ベースについて一度も問わなかったことを確認する。
    const asked: Array<[string, string]> = [];
    const r = resolveIncrementalAnchor(
      ANCHOR,
      HEAD,
      probe({
        isAncestor: (a, b) => {
          asked.push([a, b]);
          return true;
        },
      }),
      { sha: null, fetchFailed: true },
    );
    expect(r.incremental).toEqual({ since: ANCHOR, effective: true });
    expect(r.diffBase).toBe(ANCHOR);
    // Only the head-ancestry question, never a clamp against `null`.
    // 問われるのは head への祖先関係だけで、`null` に対するクランプは決して問わ
    // ない。
    expect(asked).toEqual([[ANCHOR, HEAD]]);
  });

  it('rules base-untrusted BEFORE the clamp — an unverifiable base cannot be clamped against', () => {
    // Swapping the two checks leaves the suite green while the clamp rules
    // on a base the run has flagged unreliable, which is the state every
    // sibling guard declines to rule in.
    //
    // 日本語
    // 2 つのチェックを入れ替えても、実行が信頼できないとフラグを立てたベースで
    // クランプが判定する — 兄弟ガードがすべて判定を拒否する状態 —
    // のにスイートは緑のままになる。
    const r = resolveIncrementalAnchor(
      ANCHOR,
      HEAD,
      probe({ isAncestor: (a) => a !== 'c'.repeat(40) }),
      { sha: 'c'.repeat(40), fetchFailed: true },
    );
    expect(r.incremental.reason).toBe('base-untrusted');
  });

  it('compares the RESOLVED sha to the head, not the string it was given', () => {
    // An abbreviation of the head must rule upToDate: comparing the raw
    // input would scope an empty range instead of stopping the round.
    //
    // 日本語
    // head の短縮形は upToDate と判定されなければならない: 生の入力で比較すると、
    // ラウンドを止める代わりに空の範囲をスコープしてしまう。
    const r = resolveIncrementalAnchor(
      'f00df00',
      HEAD,
      probe({ resolveCommit: () => HEAD }),
    );
    expect(r.incremental).toEqual({
      since: 'f00df00',
      effective: true,
      upToDate: true,
    });
    expect(r.diffBase).toBeNull();
  });

  it('clamps an anchor older than the merge base — wider than the PR is not incremental', () => {
    const MERGE_BASE = 'c'.repeat(40);
    // The anchor is behind the head, but the merge base is NOT behind the
    // anchor: scoping anchor..head would include base history the PR's own
    // diff does not contain.
    //
    // 日本語
    // アンカーは head より前だが、マージベースはアンカーより前に「ない」:
    // anchor..head をスコープすると、PR 自身の diff に含まれないベースの履歴が
    // 入ってしまう。
    const base = { sha: MERGE_BASE, fetchFailed: false };
    const r = resolveIncrementalAnchor(
      ANCHOR,
      HEAD,
      probe({
        isAncestor: (a) => a !== MERGE_BASE,
      }),
      base,
    );
    expect(r.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'behind-merge-base',
    });
    expect(r.diffBase).toBeNull();
    // With the base behind the anchor the clamp passes and the scope stands.
    // ベースがアンカーより前ならクランプは通り、スコープは成立する。
    expect(resolveIncrementalAnchor(ANCHOR, HEAD, probe(), base).diffBase).toBe(
      ANCHOR,
    );
  });

  it('reports unknown-commit when BOTH probes fail — the shape real git produces', () => {
    // A sha this history never held fails `cat-file -e` AND
    // `merge-base --is-ancestor`; the canonical side-file case (a fresh
    // clone validating a marker sha posted elsewhere). The order decides
    // which reason the user is told, and "a rebase retired it" is the wrong
    // story for a commit that was never here.
    //
    // 日本語
    // この履歴が一度も持ったことのない sha は `cat-file -e` にも `merge-base
    // --is-ancestor` にも失敗する。典型例はサイドファイル（新しいクローンが別の
    // 場所で投稿されたマーカー sha を検証する場合）。順序がユーザーに伝える理由
    // を決め、「rebase で退役した」は一度もここに無かったコミットには誤った説明
    // になる。
    const r = resolveIncrementalAnchor(ANCHOR, HEAD, {
      commitExists: () => false,
      isAncestor: () => false,
      resolveCommit: () => null,
    });
    expect(r.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'unknown-commit',
    });
  });

  it('accepts a 64-character SHA-256 anchor', () => {
    // The allowlist's `{7,64}` ceiling is what admits a SHA-256 object id,
    // and this module reads one: its own comment names "a SHA-256 marker sha
    // read against SHA-1 history". Every other valid anchor here is 40 chars,
    // so a mutant tightening the bound to `{7,40}` refused a real anchor —
    // before any probe, as the never-retried `unknown-commit` — while the
    // whole suite stayed green.
    //
    // 日本語
    // 許可リストの `{7,64}` の上限が SHA-256 のオブジェクト ID を受け入れ、
    // このモジュールはそれを読む: 自身のコメントが「SHA-1 履歴に対して読んだ
    // SHA-256 マーカー sha」を挙げている。ここの他の有効なアンカーはすべて 40
    // 文字なので、上限を `{7,40}` に縮めるミュータントは本物のアンカーを —
    // プローブ前に、決して再試行されない `unknown-commit` として — 拒否し、
    // スイート全体は緑のままだった。
    const sha256 = 'a'.repeat(64);
    const r = resolveIncrementalAnchor(
      sha256,
      HEAD,
      probe({ resolveCommit: (sha) => sha }),
    );
    expect(r.incremental).toEqual({ since: sha256, effective: true });
    expect(r.diffBase).toBe(sha256);
  });

  it('accepts a valid UPPERCASE anchor, probing the lowercased value', () => {
    // The normalisation is exercised only on the refusal path today — every
    // bad-anchor input is invalid in either case, so none of them distinguishes
    // a mutant testing the CASED string against the lowercase-only `SHA_RE`.
    // That mutant refuses a valid in-history anchor as `unknown-commit`: the
    // deterministic reason, never retried, asserting the history never held a
    // sha it holds.
    //
    // 日本語
    // 正規化は現在、拒否経路でしか試されていない — 不正アンカーの入力はどちら
    // の大文字小文字でも不正なので、どれも、小文字専用の `SHA_RE`
    // に対して「大文字小文字そのままの」文字列を検査するミュータントを区別しな
    // い。そのミュータントは履歴内の有効なアンカーを `unknown-commit`
    // として拒否する: 確定的な理由で再試行されず、履歴が持っている sha
    // を持ったことがないと主張してしまう。
    const asked: string[] = [];
    const r = resolveIncrementalAnchor(ANCHOR.toUpperCase(), HEAD, {
      commitExists: (sha) => (asked.push(sha), true),
      isAncestor: () => true,
      resolveCommit: (sha) => (asked.push(sha), sha === ANCHOR ? ANCHOR : null),
    });
    expect(r.incremental).toEqual({ since: ANCHOR, effective: true });
    expect(r.diffBase).toBe(ANCHOR);
    // git resolves hex case-insensitively, but the value handed to it is the
    // normalised one, so the echoed `since` and the probed sha agree.
    //
    // 日本語
    // git は 16 進数を大文字小文字無視で解決するが、渡される値は正規化済みのも
    // のなので、エコーされる `since` とプローブされた sha が一致する。
    expect(asked).toEqual([ANCHOR, ANCHOR]);
  });

  it('never hands a flag-shaped or non-hex anchor to git', () => {
    // The anchor arrives from a cache file or a posted marker; the hex
    // allowlist runs BEFORE any probe so nothing flag-shaped reaches git.
    //
    // 日本語
    // アンカーはキャッシュファイルや投稿されたマーカーから来る。16
    // 進の許可リストはどのプローブよりも「前」に実行されるので、
    // フラグのような形のものは git に届かない。
    for (const bad of [
      '--upload-pack=/tmp/x',
      'HEAD',
      'refs/heads/main',
      '$(rm -rf /)',
      'abc123', // 6 chars — below the 7-char abbreviation floor （6 文字 — 7 文字の短縮形の下限未満）
      'f'.repeat(65), // 65 chars — one past the SHA-256 ceiling （65 文字 — SHA-256 の上限を 1 つ超える）
    ]) {
      let probed = false;
      const r = resolveIncrementalAnchor(bad, HEAD, {
        commitExists: () => ((probed = true), true),
        isAncestor: () => ((probed = true), true),
        resolveCommit: () => ((probed = true), HEAD),
      });
      expect(probed).toBe(false);
      expect(r.incremental).toEqual({
        // Echoed normalised: a recovery flow re-deriving the anchor from
        // the report must get the value the next round will judge.
        //
        // 日本語
        // 正規化してエコーする: レポートからアンカーを再導出するリカバリーフロ
        // ーは、次のラウンドが判定するのと同じ値を得なければならない。
        since: bad.toLowerCase(),
        effective: false,
        reason: 'unknown-commit',
      });
    }
  });

  it('settles commit-ness BEFORE asking about ancestry', () => {
    // Order is the whole finding. A blob or tree sha passes `cat-file -e`;
    // asking `merge-base --is-ancestor` about it exits 128, which this
    // module's probe turns into `GitUnavailable` → the retryable
    // `capture-failed` → SKILL re-running the same never-resolvable anchor
    // every round, forever. Resolving commit-ness first ends it at the
    // deterministic `unknown-commit`, which is never retried.
    //
    // The other `resolveCommit: () => null` cases pair with a constant-true
    // `isAncestor`, so a block-swap mutant is observationally identical
    // there — and it survived the entire review suite. This probe gives
    // ancestry an error channel and asserts it is never reached.
    //
    // 日本語
    // この検証の本質は順序。blob や tree の sha は `cat-file -e` を通過する。
    // それについて `merge-base --is-ancestor` を問うと 128 で終了し、
    // このモジュールのプローブはそれを `GitUnavailable` → 再試行可能な
    // `capture-failed` に変換する → SKILL が決して解決できない同じアンカーを毎
    // ラウンド永遠に再実行する。先にコミットかどうかを解決すれば、
    // 決して再試行されない確定的な `unknown-commit` で終わる。
    //
    // 他の `resolveCommit: () => null` のケースは常に true の `isAncestor`
    // と組になっているので、ブロックを入れ替えるミュータントはそこでは観測上区
    // 別できず、レビュースイート全体を生き延びた。このプローブは祖先判定にエラ
    // ーチャネルを与え、そこに決して到達しないことを確認する。
    let ancestryAsked = false;
    const r = resolveIncrementalAnchor(
      ANCHOR,
      HEAD,
      probe({
        resolveCommit: () => null,
        isAncestor: () => {
          ancestryAsked = true;
          throw new Error('ancestry asked about an unresolved anchor');
        },
      }),
    );
    expect(r.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'unknown-commit',
    });
    expect(ancestryAsked).toBe(false);
  });

  it('rules a rebased-away anchor even when the base fetch failed', () => {
    // Both refusals are live in one round: a force-push retires the cached
    // anchor while the base branch cannot be fetched (deleted or renamed).
    // Ancestry needs only the fetched PR history, so the deterministic answer
    // exists — and it must win, because `base-untrusted` is re-run with the
    // SAME sha, so ordering the base check first re-refuses a dead anchor
    // every round instead of ending it in round one.
    //
    // 日本語
    // 1 ラウンドで両方の拒否が成立する: force-push がキャッシュされたアンカーを
    // 退役させ、同時にベースブランチがフェッチできない（削除・改名）。
    // 祖先判定にはフェッチ済みの PR 履歴しか要らないので確定的な答えが存在し —
    // それが勝たなければならない。`base-untrusted` は「同じ」sha
    // で再実行されるので、ベースのチェックを先にすると、1
    // ラウンド目で終わらせる代わりに死んだアンカーを毎ラウンド再拒否することに
    // なる。
    const r = resolveIncrementalAnchor(
      ANCHOR,
      HEAD,
      probe({ isAncestor: () => false }),
      { sha: 'c'.repeat(40), fetchFailed: true },
    );
    expect(r.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'not-an-ancestor',
    });
  });

  it('treats an anchor rev-parse cannot name as unknown, not as a full-range effective', () => {
    // effective:true over a full-range diff would misstate the report's scope.
    // 全範囲の diff に対して effective:true だと、レポートのスコープを誤って伝
    // えてしまう。
    const r = resolveIncrementalAnchor(ANCHOR, HEAD, {
      ...probe(),
      resolveCommit: () => null,
    });
    // The whole decision, not just `effective`: the SKILL keys its recovery
    // bullets on `reason`, so a drifted reason hands the flow a wrong
    // diagnosis with no red test.
    //
    // 日本語
    // `effective` だけでなく判定全体を見る: SKILL はリカバリーの箇条を
    // `reason` で切り替えるので、理由がずれるとテストが赤にならないままフローに
    // 誤った診断が渡る。
    expect(r.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'unknown-commit',
    });
    expect(r.diffBase).toBeNull();
  });

  // ---- The AGit-Flow rule (design D7, #9618) ----------------------------
  // Under AGit-Flow an update AMENDS the single CR commit in place, so the
  // amended head has the cached head's parent, never the cached head itself
  // — the anchor-behind-head test refuses EVERY update's anchor (the clamp
  // fires only when the update also rebased). The Aone rule rules without
  // ancestry: after the fetch both heads are local, and their diff is the
  // update's delta.
  //
  // 日本語
  // ---- AGit-Flow ルール（設計 D7、#9618）----
  //
  // AGit-Flow では更新が単一の CR コミットをその場で AMEND するので、amend
  // 後の head はキャッシュされた head の親を持ち、キャッシュされた head
  // 自体は持たない — アンカーが head より前かのテストは「すべての」
  // 更新のアンカーを拒否する（クランプは更新が rebase も伴うときだけ発火）。
  // Aone ルールは祖先関係なしで判定する: フェッチ後は両 head がローカルにあり、
  // その diff が更新の delta になる。

  it('noAncestry scopes an orphaned anchor the ancestry test refuses', () => {
    // isAncestor answers "no" for everything — the exact amend shape. The
    // constant-false probe also kills the mutant that keeps asking: were
    // the test still consulted, its answer would refuse this anchor.
    //
    // 日本語
    // isAncestor はすべてに「いいえ」と答える — amend の形そのもの。常に
    // false のプローブは、問い続けるミュータントも殺す: テストがまだ参照されて
    // いれば、その答えがこのアンカーを拒否するからだ。
    const r = resolveIncrementalAnchor(
      ANCHOR,
      HEAD,
      probe({ isAncestor: () => false }),
      null,
      { noAncestry: true },
    );
    expect(r.incremental).toEqual({ since: ANCHOR, effective: true });
    expect(r.diffBase).toBe(ANCHOR);
  });

  it('noAncestry asks NEITHER ancestry question — not the head test, not the clamp', () => {
    // A constant-false isAncestor passes with a dropped guard on either
    // check, so pin the ruling to silence: the merge base is present and
    // "older" than nothing an amend can reach — the clamp's exact trigger
    // after a rebase onto newer master.
    //
    // 日本語
    // 常に false の isAncestor だと、どちらのチェックのガードを落としても通って
    // しまうので、判定が何も問わないことに固定する: マージベースは存在し、
    // amend が届く何物よりも「古い」 — rebase で新しい master
    // に乗った後のクランプの発火条件そのもの。
    const asked: Array<[string, string]> = [];
    const r = resolveIncrementalAnchor(
      ANCHOR,
      HEAD,
      probe({
        isAncestor: (a, b) => {
          asked.push([a, b]);
          return false;
        },
      }),
      { sha: 'c'.repeat(40), fetchFailed: false },
      { noAncestry: true },
    );
    expect(r.incremental).toEqual({ since: ANCHOR, effective: true });
    expect(r.diffBase).toBe(ANCHOR);
    expect(asked).toEqual([]);
  });

  it('noAncestry keeps the existence refusals — a fresh clone cannot diff the orphan', () => {
    // The ancestry skip is about LINEAGE, not presence: an anchor the
    // object store does not hold (the round-1 fetch happened elsewhere)
    // has no delta to capture, and says so with the deterministic reason.
    //
    // 日本語
    // 祖先判定のスキップは「系統」についてであって存在についてではない:
    // オブジェクトストアが持っていないアンカー（1 ラウンド目のフェッチが別の場
    // 所で行われた）には取得すべき delta が無く、確定的な理由でそう伝える。
    const absent = resolveIncrementalAnchor(
      ANCHOR,
      HEAD,
      probe({ commitExists: () => false, isAncestor: () => false }),
      null,
      { noAncestry: true },
    );
    expect(absent.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'unknown-commit',
    });
    expect(absent.diffBase).toBeNull();
    const unresolvable = resolveIncrementalAnchor(
      ANCHOR,
      HEAD,
      probe({ resolveCommit: () => null, isAncestor: () => false }),
      null,
      { noAncestry: true },
    );
    expect(unresolvable.incremental.reason).toBe('unknown-commit');
  });

  it('noAncestry rules upToDate when the anchor IS the head', () => {
    // A re-run with no amend in between: the identity comparison is not an
    // ancestry test, so it rules exactly as on GitHub.
    //
    // 日本語
    // 間に amend が無い再実行: 同一性の比較は祖先判定ではないので、GitHub
    // とまったく同じように判定する。
    const r = resolveIncrementalAnchor(HEAD, HEAD, probe(), null, {
      noAncestry: true,
    });
    expect(r.incremental).toEqual({
      since: HEAD,
      effective: true,
      upToDate: true,
    });
    expect(r.diffBase).toBeNull();
  });

  it('noAncestry still refuses a possibly-stale base — base-untrusted is not an ancestry test', () => {
    // The published scope is assembled from the base-derived full capture;
    // a base the run flagged possibly-stale is a capture no sibling guard
    // rules on, ancestry skip or not.
    //
    // 日本語
    // 公開スコープはベースから導いた全範囲の取得から組み立てられる。
    // 実行が古いかもしれないとフラグを立てたベースの取得では、
    // 祖先判定をスキップするかどうかに関わらず、どの兄弟ガードも判定しない。
    const r = resolveIncrementalAnchor(
      ANCHOR,
      HEAD,
      probe({ isAncestor: () => false }),
      { sha: 'c'.repeat(40), fetchFailed: true },
      { noAncestry: true },
    );
    expect(r.incremental).toEqual({
      since: ANCHOR,
      effective: false,
      reason: 'base-untrusted',
    });
    expect(r.diffBase).toBeNull();
  });
});

// 【補足】isEmptyDiff: 「PR の diff が空 → superseded としてクローズを推奨」
// の判定。インフラ障害や古いベースで誤って空になったケースを空と見なさないこと
// を検証する。
describe('isEmptyDiff', () => {
  // The SKILL acts on this by recommending the PR be closed as superseded, so
  // each guard is tested for the live PR it would otherwise close.
  //
  // 日本語
  // SKILL はこれに基づいて PR を superseded としてクローズするよう勧めるので、
  // 各ガードについて、それが無ければクローズされてしまう生きた PR でテストする。
  const base = {
    diffPath: '/tmp/d.patch',
    baseFetchFailed: false,
    diffText: '',
  };

  it('is true only when a SUCCESSFUL capture found nothing', () => {
    expect(isEmptyDiff(base)).toBe(true);
    expect(isEmptyDiff({ ...base, diffText: '   \n  ' })).toBe(true);
  });

  it('is false when the capture never succeeded', () => {
    // A capture that threw leaves diffText empty too. Reading that as "no
    // changes" closes a live PR on an infrastructure error.
    //
    // 日本語
    // 例外を投げた取得も diffText を空にする。それを「変更なし」と読むと、
    // インフラのエラーで生きた PR をクローズしてしまう。
    expect(isEmptyDiff({ ...base, diffPath: null })).toBe(false);
  });

  it('is false when the merge base came from a possibly stale local ref', () => {
    // A stale base that already contains the head commits diffs to empty —
    // same wrong recommendation, one cause further out.
    //
    // 日本語
    // head のコミットを既に含む古いベースとの diff も空になる —
    // 同じ誤った推奨が、原因が 1 段外側にあるだけ。
    expect(isEmptyDiff({ ...base, baseFetchFailed: true })).toBe(false);
  });

  it('is false whenever there is any diff at all', () => {
    expect(isEmptyDiff({ ...base, diffText: '+a\n' })).toBe(false);
  });
});

// 【補足】isCollapsedFromUpstream: GitHub が公表する追加/削除行数と、
// 再計算した diff の変更行数を比べ、PR の変更が上流（ベース）
// に取り込まれて「折りたたまれた」かを判定する。比率（×4）と下限（200 行）
// の境界を検証する。
describe('isCollapsedFromUpstream', () => {
  /** A diff with `n` changed lines. （変更行が `n` 行ある diff。） */
  const diff = (n: number) =>
    `diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n${'+x\n'.repeat(n)}`;

  it('fires when the recomputed diff is 4x smaller past the 200-line floor', () => {
    expect(
      isCollapsedFromUpstream({
        baseFetchFailed: false,
        diffText: diff(50),
        additions: 200,
        deletions: 0,
      }),
    ).toBe(true);
  });

  it('holds the 4x boundary exactly', () => {
    // 51 * 4 = 204 > 200: one line the other side of the ratio and the
    // signature is gone. Pinned so the comparison cannot drift to `<`.
    //
    // 日本語
    // 51 * 4 = 204 > 200: 比率の向こう側に 1 行出るとシグネチャは消える。
    // 比較が `<` にずれないよう固定する。
    expect(
      isCollapsedFromUpstream({
        baseFetchFailed: false,
        diffText: diff(51),
        additions: 200,
        deletions: 0,
      }),
    ).toBe(false);
  });

  it('holds the 200-line floor exactly', () => {
    // Below it one file IS the ratio, which is what the floor exists to keep
    // out — a rename-threshold disagreement, not an upstream collapse.
    //
    // 日本語
    // フロア未満では 1 ファイルが比率そのものになり、それはフロアが除外するため
    // にあるもの — rename 検出閾値の不一致であって、上流での折りたたみではない。
    expect(
      isCollapsedFromUpstream({
        baseFetchFailed: false,
        diffText: diff(40),
        additions: 199,
        deletions: 0,
      }),
    ).toBe(false);
    expect(
      isCollapsedFromUpstream({
        baseFetchFailed: false,
        diffText: diff(40),
        additions: 100,
        deletions: 100,
      }),
    ).toBe(true);
  });

  it('does not fire off a base the fetch could not confirm', () => {
    // The sibling guard, for the sibling reason. `isEmptyDiff` refuses to rule
    // on a possibly stale local base ref because such a base can already hold
    // the head commits; the PARTIAL form of that lands here, shrinking the
    // recomputed diff past the ratio. The flag then tells Agent 0 to read the
    // body as description-of-history when the body may be perfectly current
    // and the real cause is an infrastructure failure.
    //
    // 日本語
    // 兄弟ガードを、兄弟の理由で。`isEmptyDiff` は古いかもしれないローカルのベ
    // ース ref では判定を拒否する。そうしたベースは既に head
    // のコミットを含み得るからだ。その「部分的」な形がここに現れ、再計算した
    // diff を比率を超えて縮める。するとフラグは Agent 0 に、
    // 本文が完全に最新かもしれず本当の原因はインフラの失敗であるのに、
    // 本文を履歴の説明として読むよう伝えてしまう。
    const collapsing = { diffText: diff(50), additions: 200, deletions: 0 };
    expect(
      isCollapsedFromUpstream({ ...collapsing, baseFetchFailed: false }),
    ).toBe(true);
    expect(
      isCollapsedFromUpstream({ ...collapsing, baseFetchFailed: true }),
    ).toBe(false);
  });

  it('never fires on an empty diff — that is emptyDiff, a different claim', () => {
    expect(
      isCollapsedFromUpstream({
        baseFetchFailed: false,
        diffText: '',
        additions: 5000,
        deletions: 0,
      }),
    ).toBe(false);
  });
});

// 【補足】countDiffChangedLines: unified diff テキストから変更行（+/-）を数える。
// `---`/`+++` ヘッダーと本文行の区別を検証する。
describe('countDiffChangedLines', () => {
  it('counts +/- body lines and excludes file headers', () => {
    const d = [
      'diff --git a/x b/x',
      '--- a/x',
      '+++ b/x',
      '@@ -1,2 +1,2 @@',
      '-old',
      '+new',
      ' ctx',
    ].join('\n');
    expect(countDiffChangedLines(d)).toBe(2);
    expect(countDiffChangedLines('')).toBe(0);
  });

  it('counts body lines whose own content starts with -- or ++', () => {
    // A DELETED markdown rule / YAML marker / SQL comment arrives as `--- …`,
    // and an ADDED `++x` as `+++x`. A prefix-shape rule has to drop both, and
    // every dropped line pushes the ratio toward a false collapse disclosure
    // (the flag fires when the recomputed count comes in LOW).
    //
    // 日本語
    // 「削除された」markdown の区切り線 / YAML マーカー / SQL コメントは `---
    // …` として届き、「追加された」`++x` は `+++x` として届く。
    // 接頭辞の形で判定するルールでは両方を落としてしまい、
    // 落とした行ごとに比率が誤った折りたたみ開示の方へ押される（再計算した数が
    // 「少ない」ときにフラグが立つ）。
    const d = [
      'diff --git a/x.md b/x.md',
      '--- a/x.md',
      '+++ b/x.md',
      '@@ -1,4 +1,4 @@',
      '----',
      '--- a title underline',
      '+++ replacement',
      '++i;',
      ' ctx',
      '\\ No newline at end of file',
    ].join('\n');
    expect(countDiffChangedLines(d)).toBe(4);
  });

  it('does not count the file headers of a SECOND file in the diff', () => {
    // `diff --git` closes the previous hunk: without that, the next file's
    // `---`/`+++` headers would be read as body lines of the hunk above.
    //
    // 日本語
    // `diff --git` は直前のハンクを閉じる: そうしないと次のファイルの
    // `---`/`+++` ヘッダーが上のハンクの本文行として読まれてしまう。
    const d = [
      'diff --git a/a b/a',
      '--- a/a',
      '+++ b/a',
      '@@ -1 +1 @@',
      '-x',
      '+y',
      'diff --git a/b b/b',
      'index 111..222 100644',
      '--- a/b',
      '+++ b/b',
      '@@ -1 +1 @@',
      '-p',
      '+q',
    ].join('\n');
    expect(countDiffChangedLines(d)).toBe(4);
  });
});

// 【補足】computeDiffStats: diff テキストからファイル数・追加/削除行数などの統
// 計を計算する。バイナリファイル等の特殊ケースを検証する。
describe('computeDiffStats', () => {
  it('counts additions, deletions, and changed files off a unified diff', () => {
    const d = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,2 +1,3 @@',
      '-gone',
      '+added1',
      '+added2',
      ' ctx',
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      '@@ -1 +1 @@',
      '-p',
      '+q',
    ].join('\n');
    expect(computeDiffStats(d)).toEqual({
      additions: 3,
      deletions: 2,
      changedFiles: 2,
    });
  });

  it('returns zeros for an empty diff', () => {
    expect(computeDiffStats('')).toEqual({
      additions: 0,
      deletions: 0,
      changedFiles: 0,
    });
  });

  it('counts changedFiles on `diff --git`, not on `---`/`+++` header lines', () => {
    // A binary file contributes a `diff --git` but NO `---`/`+++` headers, so
    // #diff--git (3) differs from #--- (2) — a mutation that counted `---`
    // lines would report 2 and stay green without this fixture.
    //
    // 日本語
    // バイナリファイルは `diff --git` を持つが `---`/`+++` ヘッダーを「持たない」
    // ので、#diff--git (3) と #--- (2) が異なる — `---` 行を数える変異はこのフ
    // ィクスチャが無ければ 2 を報告しても緑のままになる。
    const d = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1 +1 @@',
      '-x',
      '+y',
      'diff --git a/img.png b/img.png',
      'Binary files a/img.png and b/img.png differ',
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      '@@ -1 +1 @@',
      '-p',
      '+q',
    ].join('\n');
    expect(computeDiffStats(d)).toEqual({
      additions: 2,
      deletions: 2,
      changedFiles: 3,
    });
  });
});

// 【補足】レポートに記録される diff の識別ハッシュ（diffSha256 など）が、
// ディスクに書かれたバイト列・デコード後テキストと正しく対応するかを検証する
// describe。resume 時の整合性チェックの前提になる。
describe('fetch-pr diff identity (diffSha256)', () => {
  const savedEnv: { sessionId?: string; promptId?: string } = {};

  beforeEach(() => {
    vi.clearAllMocks();
    // fetch-pr refuses to run without the lease identity (a lease-less run
    // builds the review state with no lock against concurrent sessions), so
    // the handler this suite drives starts registered, same shape as the
    // report-assembly suite.
    //
    // 日本語
    // fetch-pr はリースの識別子（lease identity）なしでは実行を拒否する（リース
    // 無しの実行は、並行セッションに対するロック無しでレビュー状態を構築してし
    // まう）ので、このスイートが駆動するハンドラーは登録済みの状態から始める。
    // レポート組み立てスイートと同じ形。
    savedEnv.sessionId = process.env['QWEN_CODE_SESSION_ID'];
    savedEnv.promptId = process.env['QWEN_CODE_PROMPT_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-self';
    process.env['QWEN_CODE_PROMPT_ID'] = 'prompt-now';
    producerMocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.git.mockImplementation((...args: string[]) =>
      args[0] === 'rev-parse' ? 'f00df00df00d' : '',
    );
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'main',
        baseRefOid: 'ba5e0f0ba5e0',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
      }),
    );
    // Self-containment: one test here matches a `resume` filter, and the
    // shared buildDiffPlan delegation is otherwise installed only by a
    // preceding describe's beforeEach — a filtered run of this suite alone
    // partitioned with an implementation-less mock and crashed the report.
    //
    // 日本語
    // 自己完結性: ここのテストの 1 つは `resume` フィルターに一致するが、
    // 共有の buildDiffPlan 委譲は本来、先行する describe の beforeEach
    // でしか設定されない — このスイートだけをフィルター実行すると実装なしのモ
    // ックで分割してしまい、レポートがクラッシュした。
    producerMocks.buildDiffPlan.mockImplementation((...a: unknown[]) =>
      producerMocks.actualBuildDiffPlan(...a),
    );
  });

  afterEach(() => {
    if (savedEnv.sessionId === undefined) {
      delete process.env['QWEN_CODE_SESSION_ID'];
    } else {
      process.env['QWEN_CODE_SESSION_ID'] = savedEnv.sessionId;
    }
    if (savedEnv.promptId === undefined) {
      delete process.env['QWEN_CODE_PROMPT_ID'];
    } else {
      process.env['QWEN_CODE_PROMPT_ID'] = savedEnv.promptId;
    }
  });

  async function reportFor() {
    const handler = fetchPrCommand.handler;
    if (!handler) throw new Error('fetch-pr handler missing');
    await handler({
      _: [],
      $0: 'qwen',
      pr_number: '42',
      owner_repo: 'acme/widgets',
      remote: 'origin',
      out: '/tmp/fetch-report.json',
      maxChunkLines: 400,
    } as unknown as Parameters<typeof handler>[0]);
    const call = producerMocks.writeFileSync.mock.calls.find(
      ([path]) => path === '/tmp/fetch-report.json',
    );
    if (!call) throw new Error('report was not written');
    return JSON.parse(String(call[1]));
  }

  it('hashes the captured diff bytes — the resume check compares against this', async () => {
    const diff = 'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n+x\n';
    const { resolveMergeBase } = await import('./lib/merge-base.js');
    const { gitRaw } = await import('./lib/git.js');
    vi.mocked(resolveMergeBase).mockReturnValue({
      sha: 'base123',
      baseFetchFailed: false,
    });
    vi.mocked(gitRaw).mockImplementation((...args: string[]) =>
      args.includes('diff') ? Buffer.from(diff) : Buffer.from(''),
    );

    const report = await reportFor();
    const { createHash } = await import('node:crypto');
    expect(report.diffSha256).toBe(
      createHash('sha256').update(Buffer.from(diff)).digest('hex'),
    );
  });

  it('records the selection identity over the text it planned from', async () => {
    // A different question from `diffSha256` above (see lib/selection.ts):
    // this one is re-checked by the coverage reader against the diff on disk,
    // so it must digest the decoded text the chunks were cut from.
    // Not ASCII: the reader decodes the file as utf8, and a writer that
    // decoded its bytes any other way would agree with it on an ASCII diff
    // and report drift on every real one.
    //
    // 日本語
    // 上の `diffSha256` とは別の問い（lib/selection.ts 参照）:
    // こちらはカバレッジリーダーがディスク上の diff に対して再確認するので、
    // チャンクが切り出されたデコード後のテキストをダイジェストしなければならな
    // い。
    //
    // ASCII ではない理由: リーダーはファイルを utf8 でデコードするので、
    // 別の方法でバイトをデコードするライターは ASCII の diff では一致しても、
    // 実際の diff ではすべてドリフトを報告してしまう。
    const diff =
      'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n+const s = "变更 é";\n';
    const { resolveMergeBase } = await import('./lib/merge-base.js');
    const { gitRaw } = await import('./lib/git.js');
    vi.mocked(resolveMergeBase).mockReturnValue({
      sha: 'base123',
      baseFetchFailed: false,
    });
    vi.mocked(gitRaw).mockImplementation((...args: string[]) =>
      args.includes('diff') ? Buffer.from(diff) : Buffer.from(''),
    );

    const report = await reportFor();
    const selection = report.selection as { sourceArtifactSha256: string };
    expect(selection.sourceArtifactSha256).toBe(
      createHash('sha256').update(diff, 'utf8').digest('hex'),
    );
  });

  it('hashes the BYTES, not a utf8 decode of them', async () => {
    // A pure-ASCII fixture cannot see the difference: digests of the Buffer
    // and of its utf8-decoded string coincide for every valid-UTF-8 diff and
    // diverge only on invalid bytes — which real diffs of binary-adjacent or
    // latin1 files do contain. A regression to string-hashing would make the
    // resume comparison refuse legitimate resumes on exactly those PRs.
    //
    // 日本語
    // 純 ASCII のフィクスチャでは違いが見えない: Buffer のダイジェストと utf8
    // デコード後の文字列のダイジェストは、有効な UTF-8 の diff ではすべて一致し、
    // 不正なバイトがあるときだけ異なる — バイナリ隣接ファイルや latin1
    // ファイルの実際の diff はそれを含む。文字列ハッシュに退行すると、
    // まさにそうした PR で正当な resume を比較が拒否してしまう。
    const bytes = Buffer.concat([
      Buffer.from('diff --git a/f b/f\n+'),
      Buffer.from([0xff, 0xfe, 0x80]),
      Buffer.from('\n'),
    ]);
    const { resolveMergeBase } = await import('./lib/merge-base.js');
    const { gitRaw } = await import('./lib/git.js');
    vi.mocked(resolveMergeBase).mockReturnValue({
      sha: 'base123',
      baseFetchFailed: false,
    });
    vi.mocked(gitRaw).mockImplementation((...args: string[]) =>
      args.includes('diff') ? (bytes as unknown as Buffer) : Buffer.from(''),
    );

    const report = await reportFor();
    const { createHash } = await import('node:crypto');
    expect(report.diffSha256).toBe(
      createHash('sha256').update(bytes).digest('hex'),
    );
    // The decode-then-hash digest differs; equality above rules it out.
    // デコードしてからハッシュしたダイジェストは異なる。上の等価性がそれを排除
    // する。
    expect(report.diffSha256).not.toBe(
      createHash('sha256').update(bytes.toString('utf8')).digest('hex'),
    );
  });

  it('is null when no diff was captured', async () => {
    const { resolveMergeBase } = await import('./lib/merge-base.js');
    vi.mocked(resolveMergeBase).mockReturnValue({
      sha: null,
      baseFetchFailed: false,
    });
    const report = await reportFor();
    expect(report.diffSha256).toBeNull();
  });
});

// 【補足】plan 書き込み後に run-session 台帳（lib/run-ledger.ts の
// appendRunSession）へセッションが記録されることと、その呼び出し順序を検証する
// describe。
describe('fetch-pr run-session ledger wiring', () => {
  const savedEnv: { sessionId?: string; promptId?: string } = {};

  beforeEach(async () => {
    vi.clearAllMocks();
    // fetch-pr refuses to run without the lease identity (a lease-less run
    // builds the review state with no lock against concurrent sessions), so
    // the handler this suite drives starts registered, same shape as the
    // report-assembly suite.
    //
    // 日本語
    // fetch-pr はリースの識別子なしでは実行を拒否する（リース無しの実行は並行セ
    // ッションに対するロック無しでレビュー状態を構築してしまう）ので、
    // このスイートが駆動するハンドラーは登録済みの状態から始める。
    // レポート組み立てスイートと同じ形。
    savedEnv.sessionId = process.env['QWEN_CODE_SESSION_ID'];
    savedEnv.promptId = process.env['QWEN_CODE_PROMPT_ID'];
    process.env['QWEN_CODE_SESSION_ID'] = 'session-self';
    process.env['QWEN_CODE_PROMPT_ID'] = 'prompt-now';
    // clearAllMocks resets call history, NOT implementations — re-assert the
    // ones the preceding diff-identity describe reprogrammed, so this
    // suite's "no diff captured" shape is an assertion rather than a
    // coincidence of whatever final state leaked in.
    //
    // 日本語
    // clearAllMocks は呼び出し履歴をリセットするが実装はリセット「しない」—
    // 先行する diff-identity の describe が書き換えた実装をここで設定し直し、
    // このスイートの「diff を取得しない」形が、漏れ込んだ最終状態の偶然ではなく
    // アサーションになるようにする。
    const { resolveMergeBase } = await import('./lib/merge-base.js');
    const { gitRaw } = await import('./lib/git.js');
    vi.mocked(resolveMergeBase).mockReturnValue({
      sha: null,
      baseFetchFailed: false,
    });
    vi.mocked(gitRaw).mockImplementation(() => Buffer.from(''));
    producerMocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.git.mockImplementation((...args: string[]) =>
      args[0] === 'rev-parse' ? 'f00df00df00d' : '',
    );
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'main',
        baseRefOid: 'ba5e0f0ba5e0',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
      }),
    );
  });

  afterEach(() => {
    if (savedEnv.sessionId === undefined) {
      delete process.env['QWEN_CODE_SESSION_ID'];
    } else {
      process.env['QWEN_CODE_SESSION_ID'] = savedEnv.sessionId;
    }
    if (savedEnv.promptId === undefined) {
      delete process.env['QWEN_CODE_PROMPT_ID'];
    } else {
      process.env['QWEN_CODE_PROMPT_ID'] = savedEnv.promptId;
    }
  });

  it('appends the session against the plan it just wrote, after the write', async () => {
    const handler = fetchPrCommand.handler;
    if (!handler) throw new Error('fetch-pr handler missing');
    await handler({
      _: [],
      $0: 'qwen',
      pr_number: '42',
      owner_repo: 'acme/widgets',
      remote: 'origin',
      out: '/tmp/fetch-report.json',
      maxChunkLines: 400,
    } as unknown as Parameters<typeof handler>[0]);

    const { appendRunSession } = await import('./lib/run-ledger.js');
    expect(vi.mocked(appendRunSession)).toHaveBeenCalledWith(
      '/tmp/fetch-report.json',
    );
    // After the plan write: the entry must sit inside the run-epoch fence the
    // readers apply, which is keyed on the plan's mtime.
    //
    // 日本語
    // plan 書き込みの後: エントリーはリーダーが適用する run-epoch の柵（fence）
    // の内側になければならず、その柵は plan の mtime をキーにしている。
    const appendOrder = vi.mocked(appendRunSession).mock.invocationCallOrder[0];
    const writeIndex = producerMocks.writeFileSync.mock.calls.findIndex(
      ([path]) => path === '/tmp/fetch-report.json',
    );
    // A findIndex miss returns -1, and `.at(-1)` would silently hand back an
    // unrelated call's order — the assertion below would still pass.
    //
    // 日本語
    // findIndex が見つからないと -1 を返し、`.at(-1)` は無関係な呼び出しの順序
    // を黙って返す — 下のアサーションはそれでも通ってしまう。
    expect(writeIndex).toBeGreaterThanOrEqual(0);
    const writeOrder =
      producerMocks.writeFileSync.mock.invocationCallOrder[writeIndex];
    expect(appendOrder).toBeGreaterThan(writeOrder);
  });
});

// The plan payload a genuine capture of the resume fixtures' diff records:
// the ruling re-plans the re-derived bytes under this invocation's context
// and compares the report field for field, so the fixture must carry what a
// real fetch-pr wrote — built through the same functions, with the line
// count the gitRaw mock answers every `git show` with (the diff's own five
// lines).
//
// 日本語
// resume フィクスチャの diff を本当に取得したときに記録される plan のペイロード:
// 判定はこの起動のコンテキストで再導出したバイト列を再計画し、
// レポートをフィールドごとに比較するので、フィクスチャは本物の fetch-pr
// が書いた内容を持たなければならない — 同じ関数で組み立て、行数は gitRaw
// モックがすべての `git show` に返す値（diff 自身の 5 行）とする。
function resumePlanFields(diffBytes: string): Record<string, unknown> {
  return buildPlanReport(
    buildDiffPlan(diffBytes, 400),
    () => 5,
    {
      operatorRoundCap: operatorReviewSettings().reverseAuditRounds,
      hasDeadline: hasReviewDeadline(process.env),
    },
    // The same bytes the plan was built from — the fixture stands in for what
    // a real `fetch-pr` wrote, and a real one records its own diff text here.
    //
    // 日本語
    // plan を構築したのと同じバイト列 — フィクスチャは本物の `fetch-pr`
    // が書いたものの代わりで、本物はここに自分の diff テキストを記録する。
    diffBytes,
  ) as unknown as Record<string, unknown>;
}

const RESUME_MODEL = 'resume-model@1a2b3c4d';

// 【補足】`--resume`（中断されたレビューの継続）の判定を検証する describe。
// 前回レポート・diff・ワークツリーの状態を、この実行が自分で導出した事実と照合
// し、改ざん・head の移動・ワークツリー消失・resume 上限（RESUME_MAX）
// などの場合に正しい理由で拒否／新規レビューへフォールスルーすることを確認する。
describe('fetch-pr --resume', () => {
  const OUT = '/tmp/fetch-report.json';
  const DIFF_BYTES = 'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n+x\n';

  function prevReport(over: Record<string, unknown> = {}): string {
    return JSON.stringify({
      prNumber: '42',
      ownerRepo: 'acme/widgets',
      host: null,
      fetchedSha: 'f00df00df00d',
      diffSha256: createHash('sha256')
        .update(Buffer.from(DIFF_BYTES))
        .digest('hex'),
      worktreePath: '.qwen/tmp/review-pr-42',
      diffPathAbsolute: resolve(tmpFile('pr-42', 'diff.txt')),
      mergeBaseSha: 'baseb45eb45e',
      baseRefName: 'main',
      baseRefOid: 'ba5e0f0ba5e0',
      headRefName: 'feat/x',
      baseFetchFailed: false,
      auditSince: '2026-08-12T00:00:00.000Z',
      fetchedAt: '2026-08-13T00:00:00.000Z',
      prDescriptionHasHan: false,
      isCrossRepository: false,
      diffStat: { files: 1, additions: 1, deletions: 0 },
      reviewModelId: RESUME_MODEL,
      ...resumePlanFields(DIFF_BYTES),
      ...over,
    });
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    // The path-switched fs: the previous report and the diff exist; every
    // other read (resume marker, session ledger) is ENOENT.
    //
    // 日本語
    // パスで切り替える fs: 前回のレポートと diff は存在し、
    // それ以外の読み込み（resume マーカー、セッション台帳）はすべて ENOENT。
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (path === OUT) return prevReport();
      if (String(path).endsWith('qwen-review-pr-42-diff.txt')) {
        return Buffer.from(DIFF_BYTES) as unknown as string;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.git.mockImplementation((...args: string[]) =>
      args[0] === 'rev-parse' ? 'f00df00df00d' : '',
    );
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'main',
        baseRefOid: 'ba5e0f0ba5e0',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
        headRefOidOnly: undefined,
      }),
    );
    const { gitOpt, gitRaw } = await import('./lib/git.js');
    // `status --porcelain` → clean; `ls-files -v` → ordinary tags; the
    // identity probes agree on ONE repository; rev-parse → the fetched SHA.
    //
    // 日本語
    // `status --porcelain` → クリーン、`ls-files -v` → 通常のタグ、
    // 識別プローブは「1 つの」リポジトリで一致、rev-parse → フェッチした SHA。
    vi.mocked(gitOpt).mockImplementation((...args: string[]) => {
      if (args.includes('--others')) return '';
      if (args.includes('ls-tree')) return '';
      if (args.includes('config')) return '';
      if (args.includes('merge-base')) return 'baseb45eb45e';
      if (args.includes('status')) return '';
      if (args.includes('ls-files')) return 'H f.txt';
      if (args.includes('--git-common-dir')) return '/repo/.git';
      if (args.includes('--git-dir')) {
        return '/repo/.git/worktrees/review-pr-42';
      }
      return 'f00df00df00d';
    });
    // The re-derivation terms: a resolvable merge-base and a `git diff`
    // whose bytes match the recorded capture.
    //
    // 日本語
    // 再導出の条件: 解決可能なマージベースと、記録された取得とバイトが一致する
    // `git diff`。
    const { resolveMergeBase } = await import('./lib/merge-base.js');
    vi.mocked(resolveMergeBase).mockImplementation(() => ({
      sha: 'baseb45eb45e',
      baseFetchFailed: false,
    }));
    vi.mocked(gitRaw).mockImplementation((...args: string[]) =>
      args.includes('ls-tree') || args.includes('cat-file')
        ? Buffer.from('')
        : Buffer.from(DIFF_BYTES),
    );
    // clearAllMocks resets call history but NOT implementations; re-assert
    // the ledger defaults so a mockReturnValue set by one test cannot leak
    // into the next — the same discipline the fs mock above follows.
    //
    // 日本語
    // clearAllMocks は呼び出し履歴をリセットするが実装はリセットしない。
    // 台帳の既定値を設定し直し、あるテストが設定した mockReturnValue
    // が次に漏れないようにする — 上の fs モックと同じ規律。
    const {
      priorSessionIds,
      readResumeMarker,
      ledgerResumeCount,
      sessionEntryCount,
    } = await import('./lib/run-ledger.js');
    vi.mocked(priorSessionIds).mockImplementation(() => []);
    vi.mocked(ledgerResumeCount).mockImplementation(() => 0);
    vi.mocked(sessionEntryCount).mockImplementation(() => 1);
    vi.mocked(readResumeMarker).mockImplementation(() => ({
      schemaVersion: 1,
      resumes: [],
      restarts: [],
    }));
    // Self-containment: a filtered run of ONLY this suite never executes the
    // preceding describes' beforeEach, which is the only place the shared
    // buildDiffPlan delegation is installed — clearAllMocks does not
    // reinstall it. A refused resume falls through to the fresh path and
    // partitions the diff, so the suite owns the implementation it consumes.
    //
    // 日本語
    // 自己完結性: このスイート「だけ」をフィルター実行すると、共有の
    // buildDiffPlan 委譲を設定する唯一の場所である先行 describe の beforeEach
    // が実行されない — clearAllMocks はそれを再設定しない。拒否された resume
    // は新規経路にフォールスルーして diff を分割するので、
    // スイートは自分が使う実装を自分で持つ。
    producerMocks.buildDiffPlan.mockImplementation((...a: unknown[]) =>
      producerMocks.actualBuildDiffPlan(...a),
    );
    // The cap's marker term excludes THIS session, so these tests need a
    // current session id for it to exclude. The lease gate (#9205) demands
    // BOTH ids before any step runs.
    //
    // 日本語
    // 上限のマーカー項は「この」セッションを除外するので、
    // これらのテストには除外対象となる現在のセッション ID が必要。
    // リースのゲート（#9205）は、どのステップを実行する前にも「両方」の ID
    // を要求する。
    vi.stubEnv('QWEN_CODE_SESSION_ID', 'S-test');
    vi.stubEnv('QWEN_CODE_PROMPT_ID', 'P-test');
    // The identity the interrupted attempt recorded (`prevReport`), running
    // again — the precondition every continuation below assumes.
    //
    // 日本語
    // 中断された試行が記録した識別（`prevReport`）で再度実行する —
    // 以下のすべての継続が前提とする条件。
    vi.stubEnv('QWEN_CODE_MODEL_IDENTITY', RESUME_MODEL);
  });

  async function run(extraArgs: Record<string, unknown> = {}) {
    const handler = fetchPrCommand.handler;
    if (!handler) throw new Error('fetch-pr handler missing');
    await handler({
      _: [],
      $0: 'qwen',
      pr_number: '42',
      owner_repo: 'acme/widgets',
      remote: 'origin',
      out: OUT,
      maxChunkLines: 400,
      resume: true,
      ...extraArgs,
    } as unknown as Parameters<typeof handler>[0]);
  }

  function reportWritten(): boolean {
    return producerMocks.writeFileSync.mock.calls.some(
      ([path]) => path === OUT,
    );
  }

  async function stdoutJsonLines(): Promise<Array<Record<string, unknown>>> {
    const { writeStdoutLine } = await import('../../utils/stdioHelpers.js');
    return vi
      .mocked(writeStdoutLine)
      .mock.calls.map((c) => String(c[0]))
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  it('resumes without touching the report when every probe matches', async () => {
    await run();
    expect(reportWritten()).toBe(false);
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([
      {
        resumed: true,
        resumeAttempt: 1,
        restartsSpent: 0,
        effort: 'high',
        out: OUT,
      },
    ]);
    const { recordResume, appendRunSession } = await import(
      './lib/run-ledger.js'
    );
    expect(vi.mocked(recordResume)).toHaveBeenCalledWith(OUT);
    expect(vi.mocked(appendRunSession)).toHaveBeenCalledWith(OUT);
    // The continuation returns before the resolution that records the
    // host-side merge base, and the lease acquisition has already dropped
    // it — so the anchor is put back from the lease's own prior, or every
    // `base-tree` ask of the resumed review refuses (R5-2).
    //
    // 日本語
    // 継続処理はホスト側のマージベースを記録する解決処理より前に return し、
    // リースの取得は既にそれを落としている — そのためアンカーはリース自身の以
    // 前の値から戻される。そうしないと再開したレビューの `base-tree`
    // 問い合わせがすべて拒否される（R5-2）。
    expect(vi.mocked(restoreReviewWorktreeLeaseMergeBase)).toHaveBeenCalledWith(
      process.cwd(),
      'pr-42',
      process.env['QWEN_CODE_SESSION_ID'],
    );
    expect(
      vi.mocked(recordReviewWorktreeLeaseMergeBase),
    ).not.toHaveBeenCalled();
  });

  it('a --resume is not refused by a --deadline this shell would refuse at capture — the flag is ignored on the resumed plan', async () => {
    const before = process.env[RESERVE_ENV];
    const beforeEpoch = process.env[DEADLINE_ENV];
    try {
      process.env[RESERVE_ENV] = '4800';
      delete process.env[DEADLINE_ENV];
      producerMocks.writeStderrLine.mockClear();
      await run({ deadline: '120' });
      expect(reportWritten()).toBe(false);
      expect(
        producerMocks.writeStderrLine.mock.calls
          .map((c) => String(c[0]))
          .join('\n'),
      ).toContain('--deadline is ignored on a resumed run');
      // The grammar and the default rule still rule on a resume — and the
      // message's figure is the default rule's, the only bar applied here.
      //
      // 日本語
      // resume でも文法と既定ルールは判定を行う — メッセージの数値は既定ルール
      // のもので、ここで適用される唯一の基準。
      await expect(run({ deadline: '90' })).rejects.toThrow(
        /under the default rule need more than 90 minutes \(a longer wall keeps a larger reserve\); the shortest wall that can hold one here is 91 minutes/,
      );
    } finally {
      if (before === undefined) delete process.env[RESERVE_ENV];
      else process.env[RESERVE_ENV] = before;
      if (beforeEpoch === undefined) delete process.env[DEADLINE_ENV];
      else process.env[DEADLINE_ENV] = beforeEpoch;
    }
  });

  it('a --resume that falls through to a fresh review meets the shell bar BEFORE the stale worktree is destroyed', async () => {
    // Head moved → fresh review → the flag WILL be recorded, so the bar the
    // resume check skipped is owed before cleanStale / fetch — a refusal
    // after them would leave a half-built worktree behind a crash.
    //
    // 日本語
    // head が動いた → 新規レビュー → フラグが記録「される」ので、resume
    // チェックが飛ばした基準は cleanStale / fetch より前に満たす必要がある —
    // それらの後で拒否すると、クラッシュの後に作りかけのワークツリーが残ってし
    // まう。
    producerMocks.gh.mockImplementation((...args: string[]) => {
      if (args.includes('headRefOid') && !args.includes('headRefName')) {
        return JSON.stringify({ headRefOid: 'aaaa1111bbbb' });
      }
      return JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'aaaa1111bbbb',
        baseRefName: 'main',
        baseRefOid: 'ba5e0f0ba5e0',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
      });
    });
    const before = process.env[RESERVE_ENV];
    const beforeEpoch = process.env[DEADLINE_ENV];
    try {
      process.env[RESERVE_ENV] = '4800';
      delete process.env[DEADLINE_ENV];
      await expect(run({ deadline: '120' })).rejects.toThrow(
        /Cannot resume PR #42 \(head-moved\); the fresh review it falls through to refuses --deadline: .*shortest wall that can hold one here is 141 minutes/,
      );
      expect(reportWritten()).toBe(false);
      // The destroyer itself: `cleanStale` frees the prior attempt's tree
      // through `releaseWorktree` — the one call this test's name is about.
      //
      // 日本語
      // 破壊者そのもの: `cleanStale` は前回の試行のツリーを `releaseWorktree`
      // で解放する — このテスト名が問題にしている唯一の呼び出し。
      expect(producerMocks.releaseWorktree).not.toHaveBeenCalled();
      const gitCalls = producerMocks.git.mock.calls.map((c) => String(c[0]));
      expect(gitCalls).not.toContain('fetch');
      expect(gitCalls).not.toContain('worktree');
      // Refused BEFORE the fallthrough is announced: the stdout line is a
      // machine contract ("the report at --out is new"), and no fresh
      // review happened.
      //
      // 日本語
      // フォールスルーが告知される「前に」拒否された: stdout
      // の行は機械向けの契約（「--out のレポートは新しい」）であり、
      // 新規レビューは行われていない。
      expect(await stdoutJsonLines()).toEqual([]);
    } finally {
      if (before === undefined) delete process.env[RESERVE_ENV];
      else process.env[RESERVE_ENV] = before;
      if (beforeEpoch === undefined) delete process.env[DEADLINE_ENV];
      else process.env[DEADLINE_ENV] = beforeEpoch;
    }
  });

  it('says so when a --deadline rides a resume — the plan is not rewritten, so the flag cannot land', async () => {
    // The inherited-wall notes are silent under a well-formed epoch, and
    // this repository's own review job exports one: isolate it (and the
    // reserve), or the case passes vacuously there and fails here.
    //
    // 日本語
    // 継承した締め切り（wall）の注記は正しい形式のエポックがあると出ない。
    // このリポジトリ自身のレビュージョブはそれをエクスポートするので、
    // それ（と予備時間）を隔離する — さもないとこのケースはそこでは空疎に通り、
    // ここでは失敗する。
    const ambientEpoch = process.env[DEADLINE_ENV];
    const ambientReserve = process.env[RESERVE_ENV];
    delete process.env[DEADLINE_ENV];
    delete process.env[RESERVE_ENV];
    try {
      await deadlineRidesAResume();
    } finally {
      if (ambientEpoch === undefined) delete process.env[DEADLINE_ENV];
      else process.env[DEADLINE_ENV] = ambientEpoch;
      if (ambientReserve === undefined) delete process.env[RESERVE_ENV];
      else process.env[RESERVE_ENV] = ambientReserve;
    }
  });

  async function deadlineRidesAResume(): Promise<void> {
    // The fixture plan records no wall (it predates the field, or was
    // captured with `--deadline none`): the note must say so, not assert a
    // wall the plan does not hold.
    //
    // 日本語
    // フィクスチャの plan は締め切りを記録していない（フィールド導入前、または
    // `--deadline none` で取得された）: 注記はそう述べなければならず、plan
    // が持たない締め切りを主張してはならない。
    producerMocks.writeStderrLine.mockClear();
    await run({ deadline: '120' });
    expect(reportWritten()).toBe(false);
    const err = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    expect(err).toContain('--deadline is ignored on a resumed run');
    expect(err).toContain('the plan recorded no wall');
    expect(err).not.toContain('keeps the');
    // The ledger is mocked away here, but with no wall to date there is
    // nothing for the ledger note to say — it would contradict the line
    // above.
    //
    // 日本語
    // ここでは台帳はモックで消されているが、日付を付ける締め切りが無ければ台帳
    // の注記に言うことは何も無い — 言えば上の行と矛盾する。
    expect(err).not.toContain('did not record this attempt');

    // A plan that DID record a wall names it, in minutes.
    // 締め切りを記録「した」plan は、それを分単位で名指しする。
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (path === OUT)
        return prevReport({
          deadlineSeconds: 28_800,
          deadlineSource: 'default',
        });
      if (String(path).endsWith('qwen-review-pr-42-diff.txt')) {
        return Buffer.from(DIFF_BYTES) as unknown as string;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.writeStderrLine.mockClear();
    await run({ deadline: '120' });
    expect(
      producerMocks.writeStderrLine.mock.calls
        .map((c) => String(c[0]))
        .join('\n'),
    ).toContain(
      'the plan keeps the 480-minute default wall it recorded at capture',
    );

    // A plan whose wall came from its own --deadline says so — the
    // distinction the huge tier's reduction turns on.
    //
    // 日本語
    // 自身の --deadline から締め切りが来た plan はそう述べる — huge
    // 階層の縮小が依存する区別。
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (path === OUT)
        return prevReport({ deadlineSeconds: 14_400, deadlineSource: 'flag' });
      if (String(path).endsWith('qwen-review-pr-42-diff.txt')) {
        return Buffer.from(DIFF_BYTES) as unknown as string;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.writeStderrLine.mockClear();
    await run({ deadline: '120' });
    const flagNote = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    expect(flagNote).toContain(
      'the plan keeps the 240-minute wall its own --deadline recorded at capture',
    );
    expect(flagNote).not.toContain('default wall');
    // The inherited-wall note rides the same resume: the fixture plan's
    // mtime is a month old (the statSync mock), so the wall has run out and
    // the note says so — and what to do — before any fan-out is spent.
    //
    // 日本語
    // 継承した締め切りの注記は同じ resume に乗る: フィクスチャ plan の mtime
    // は 1 か月前（statSync のモック）なので締め切りは過ぎており、
    // 注記はそう述べ — どうすべきかも述べる — ファンアウトを費やす前に。
    expect(flagNote).toContain(
      "the plan's 240-minute wall (its --deadline) ran out",
    );
    expect(flagNote).toContain(
      'the round builder will refuse every further reverse-audit round',
    );
    // Information, not an instruction: the orchestrator reads this line.
    // 指示ではなく情報: この行はオーケストレーターが読む。
    expect(flagNote).not.toMatch(/drop --resume|--deadline none/);
    // With a wall to date and the ledger mocked away, the resume says the
    // attempt was not recorded — the wall dates from the first attempt.
    //
    // 日本語
    // 日付を付ける締め切りがあり台帳がモックで消されているとき、resume
    // はこの試行が記録されなかったと述べる — 締め切りは最初の試行から数える。
    expect(flagNote).toContain('did not record this attempt');

    // "The environment's epoch takes precedence" only when the gates would
    // honour it: a finite, positive value — never a malformed one.
    //
    // 日本語
    // 「環境のエポックが優先される」のは、ゲートがそれを尊重する場合だけ:
    // 有限で正の値であり、形式不正な値では決してない。
    const beforeEpoch = process.env[DEADLINE_ENV];
    try {
      for (const bad of ['soon', '0', '-5', '  ']) {
        process.env[DEADLINE_ENV] = bad;
        producerMocks.writeStderrLine.mockClear();
        await run({ deadline: '120' });
        const malformed = producerMocks.writeStderrLine.mock.calls
          .map((c) => String(c[0]))
          .join('\n');
        expect(malformed).not.toContain('takes precedence');
        // A malformed epoch is no clock: the plan's wall is described, and
        // the ledger note rides with it exactly as under no epoch at all.
        //
        // 日本語
        // 形式不正なエポックは時計ではない: plan の締め切りが説明され、
        // 台帳の注記もエポックが無い場合とまったく同じく付く。
        expect(malformed).toContain('did not record this attempt');
        expect(malformed).toContain(
          "the plan's 240-minute wall (its --deadline) ran out",
        );
      }
      process.env[DEADLINE_ENV] = String(Math.floor(Date.now() / 1000) + 7200);
      producerMocks.writeStderrLine.mockClear();
      await run({ deadline: '120' });
      const wallUnderEpoch = producerMocks.writeStderrLine.mock.calls
        .map((c) => String(c[0]))
        .join('\n');
      expect(wallUnderEpoch).toContain('takes precedence while it stands');
      // A wall recorded but the epoch in force: the wall is not what
      // bounds this continuation, so the ledger note has nothing to date.
      //
      // 日本語
      // 締め切りは記録されているがエポックが有効: この継続を縛るのは締め切りで
      // はないので、台帳の注記には日付を付けるものが無い。
      expect(wallUnderEpoch).not.toContain('did not record this attempt');
      // No wall recorded, epoch in force: the epoch bounds the continuation.
      // 締め切りの記録なし、エポックが有効: エポックが継続を縛る。
      producerMocks.readFileSync.mockImplementation((path?: unknown) => {
        if (path === OUT) return prevReport();
        if (String(path).endsWith('qwen-review-pr-42-diff.txt')) {
          return Buffer.from(DIFF_BYTES) as unknown as string;
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      producerMocks.writeStderrLine.mockClear();
      await run({ deadline: '120' });
      const noWallEpoch = producerMocks.writeStderrLine.mock.calls
        .map((c) => String(c[0]))
        .join('\n');
      expect(noWallEpoch).toContain(
        "the plan recorded no wall; the environment's epoch bounds this continuation",
      );
      expect(noWallEpoch).not.toContain('round cap alone');
      expect(noWallEpoch).not.toContain('did not record this attempt');
    } finally {
      if (beforeEpoch === undefined) delete process.env[DEADLINE_ENV];
      else process.env[DEADLINE_ENV] = beforeEpoch;
    }

    // The default carries no such note: there is nothing being dropped.
    // 既定ではそのような注記は無い: 捨てられるものが何も無いから。
    producerMocks.writeStderrLine.mockClear();
    await run();
    expect(
      producerMocks.writeStderrLine.mock.calls
        .map((c) => String(c[0]))
        .join('\n'),
    ).not.toContain('--deadline is ignored');
  }

  it('falls through to a fresh fetch when the head moved, and says so', async () => {
    producerMocks.gh.mockImplementation((...args: string[]) => {
      if (args.includes('headRefOid') && !args.includes('headRefName')) {
        return JSON.stringify({ headRefOid: 'aaaa1111bbbb' });
      }
      return JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'aaaa1111bbbb',
        baseRefName: 'main',
        baseRefOid: 'ba5e0f0ba5e0',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
      });
    });
    await run();
    expect(reportWritten()).toBe(true);
    // A real recapture records its own merge base; nothing is restored.
    // 本当の再取得は自分のマージベースを記録する。何も復元されない。
    expect(
      vi.mocked(restoreReviewWorktreeLeaseMergeBase),
    ).not.toHaveBeenCalled();
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([{ resumed: false, resumeRefused: 'head-moved' }]);
    // The once-per-review restart bound becomes a fact on disk here.
    // レビューごとに 1 回という再起動の上限が、ここでディスク上の事実になる。
    const { recordRestart } = await import('./lib/run-ledger.js');
    expect(vi.mocked(recordRestart)).toHaveBeenCalledWith(
      OUT,
      expect.stringContaining('head-moved'),
    );
    // The refusal teaches the right invocation for next time: this fresh
    // run IS the re-review, and a plain run is the path that keeps the
    // restart bound unspent. The cause wording covers rewritten history
    // too (head-moved is a SHA inequality), and the delta promise is
    // conditional on the anchor surviving (review R1-3 on #15998).
    //
    // 日本語
    // 拒否は次回の正しい起動方法を教える: この新規実行「こそ」
    // が再レビューであり、素の実行が再起動の上限を使わずに済む経路。
    // 原因の文言は書き換えられた履歴もカバーし（head-moved は SHA の不一致）、
    // delta の約束はアンカーが生き残ることを条件とする（#15998 のレビュー R1-3）。
    const headMovedStderr = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    expect(headMovedStderr).toContain(
      'After future updates use a plain `/review <n>` without --resume',
    );
    expect(headMovedStderr).toContain('new or rewritten commits');
    expect(headMovedStderr).toContain('when the recorded anchor survives');
    // Review R1-3 on #15998: the cost is announced where recordRestart
    // actually runs (after the plan write), in the past tense — never
    // before the fact at the refusal.
    //
    // 日本語
    // #15998 のレビュー R1-3: コストは recordRestart が実際に走る場所（plan
    // 書き込みの後）で過去形で告知される — 拒否の時点で事前に告知することは決
    // してない。
    expect(headMovedStderr).toContain(
      "This refusal spent the run's one head-movement restart.",
    );
  });

  it('falls through when the diff bytes changed — the content key', async () => {
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (path === OUT) return prevReport();
      if (String(path).endsWith('qwen-review-pr-42-diff.txt')) {
        return Buffer.from('tampered') as unknown as string;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    await run();
    expect(reportWritten()).toBe(true);
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([
      { resumed: false, resumeRefused: 'diff-hash-mismatch' },
    ]);
    // Review R1-4 on #15998: an interruption-state refusal must NOT carry
    // the re-review guidance — dropping the reason gate would tell a user
    // with a tampered diff that the PR gained commits and a restart was
    // spent. Both sentences must stay absent.
    //
    // 日本語
    // #15998 のレビュー R1-4: 中断状態による拒否は再レビューの案内を含んでは「
    // ならない」— reason のゲートを外すと、diff が改ざんされたユーザーに PR
    // にコミットが追加され再起動が消費されたと伝えてしまう。
    // 両方の文が出てはならない。
    const stderr = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    expect(stderr).not.toContain('IS the re-review');
    expect(stderr).not.toContain('After future updates');
  });

  it('falls through when there is no previous report at all', async () => {
    producerMocks.readFileSync.mockImplementation(() => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    await run();
    expect(reportWritten()).toBe(true);
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([{ resumed: false, resumeRefused: 'no-report' }]);
    // Review R1-2/R1-3 on #15998: this is the refusal a re-review after a
    // COMPLETED round actually reaches (cleanup removed the report) — and
    // equally a first-ever --resume or an unreadable report, so the wording
    // asserts no cause. The guidance prints, with the anchor condition and
    // without the restart-cost sentence, which belongs to head-moved alone.
    //
    // 日本語
    // #15998 のレビュー R1-2/R1-3: これは「完了した」ラウンドの後の再レビューが
    // 実際に到達する拒否（後片付けでレポートが消えた）— 同様に初めての
    // --resume や読めないレポートでもあるので、文言は原因を主張しない。
    // 案内は表示され、アンカーの条件付きで、再起動コストの文（head-moved 専用）
    // は含まない。
    const stderr = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    expect(stderr).toContain('No resumable state was found');
    expect(stderr).toContain('IS the re-review');
    expect(stderr).toContain('when the recorded anchor survives');
    expect(stderr).toContain(
      'After future updates use a plain `/review <n>` without --resume',
    );
    expect(stderr).toContain('This refusal costs nothing');
    expect(stderr).not.toContain('completed round cleans up');
    expect(stderr).not.toContain('head-movement restart');
  });

  it('falls through when the report survived but the worktree is gone', async () => {
    // Review R1-3 on #15998: worktree-gone requires a SURVIVING report —
    // it is an interrupted attempt that lost its tree, not a completed
    // round's cleanup. The guidance must print its own cause-neutral
    // sentence, never the completed-round claim.
    //
    // 日本語
    // #15998 のレビュー R1-3: worktree-gone は「生き残った」
    // レポートを必要とする — 完了したラウンドの後片付けではなく、
    // ツリーを失った中断された試行。案内は原因中立な独自の文を表示し、
    // 完了ラウンドの主張は決して出さない。
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (path === OUT) return prevReport();
      if (String(path).endsWith('qwen-review-pr-42-diff.txt')) {
        return Buffer.from(DIFF_BYTES) as unknown as string;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    const { gitOpt } = await import('./lib/git.js');
    vi.mocked(gitOpt).mockImplementation((...args: string[]) => {
      if (args.includes('-C') && args.includes('rev-parse')) return null;
      if (args.includes('--others')) return '';
      if (args.includes('ls-tree')) return '';
      if (args.includes('config')) return '';
      if (args.includes('merge-base')) return 'baseb45eb45e';
      if (args.includes('status')) return '';
      if (args.includes('ls-files')) return 'H f.txt';
      if (args.includes('--git-common-dir')) return '/repo/.git';
      if (args.includes('--git-dir')) {
        return '/repo/.git/worktrees/review-pr-42';
      }
      return 'f00df00df00d';
    });
    await run();
    expect(reportWritten()).toBe(true);
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([{ resumed: false, resumeRefused: 'worktree-gone' }]);
    const stderr = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    expect(stderr).toContain('IS the re-review');
    expect(stderr).toContain(
      "The interrupted attempt's worktree is gone while its report survived",
    );
    expect(stderr).toContain('This refusal costs nothing');
    expect(stderr).not.toContain('completed round cleans up');
    expect(stderr).not.toContain('head-movement restart');
  });

  it('without --resume the flag path never runs', async () => {
    await run({ resume: false });
    expect(reportWritten()).toBe(true);
    expect(await stdoutJsonLines()).toEqual([]);
  });

  it('surfaces the recorded restart count to the resumed session', async () => {
    const { readResumeMarker } = await import('./lib/run-ledger.js');
    vi.mocked(readResumeMarker).mockReturnValue({
      schemaVersion: 1,
      resumes: [],
      restarts: [{ atMs: Date.now(), reason: 'head-moved aaa->bbb' }],
    });
    await run();
    const lines = await stdoutJsonLines();
    expect(lines[0]['restartsSpent']).toBe(1);
  });

  it('cross-caps the resume count on the session ledger — a deleted marker does not reset it', async () => {
    // Marker reads empty (deleted), but the ledger names three sessions:
    // the original plus two resumes — two entries past the original, so the
    // cap must read as spent.
    // Read UNGATED: the gated accessor cannot answer at ruling time, because
    // the record that satisfies its gate is written only after the ruling.
    //
    // 日本語
    // マーカーは空（削除された）だが台帳は 3 セッションを挙げる: 元の実行と 2
    // 回の resume — 元の実行を除いて 2 エントリーなので、
    // 上限は使い切ったと読まれなければならない。
    //
    // ゲートなしで読む: ゲート付きのアクセサーは判定時点では答えられない。
    // そのゲートを満たす記録は判定の後でしか書かれないからだ。
    const { ledgerResumeCount } = await import('./lib/run-ledger.js');
    // The ruling passes the CURRENT session for exclusion; a deleted-marker
    // attack arrives as a session the ledger does not name, so nothing is
    // excluded and the full count bites.
    //
    // 日本語
    // 判定は除外のために「現在の」セッションを渡す。マーカー削除による攻撃は台
    // 帳に無いセッションとして来るので何も除外されず、全カウントが効く。
    vi.mocked(ledgerResumeCount).mockImplementation(() => 2);
    await run();
    expect(reportWritten()).toBe(true);
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([{ resumed: false, resumeRefused: 'resume-cap' }]);
  });

  it('refuses the ORIGINAL session at the cap on the backstop path', async () => {
    // Ledger [S0 (original), S1, S2], marker deleted — the exact backstop
    // state the ledger term exists for — and S0 itself resumes again. The
    // exclusion already removed S0's entry, so the count answers 2; the old
    // unconditional minus one read 1 and admitted a third resume through
    // the cap's own backstop.
    //
    // 日本語
    // 台帳 [S0（元の実行）, S1, S2]、マーカー削除済み — 台帳の項が存在する理由
    // となるまさにその最後の砦の状態 — で S0 自身が再び resume する。除外で
    // S0 のエントリーは既に除かれているので数は 2。以前の無条件の「マイナス 1」
    // では 1 と読み、上限自身の最後の砦をすり抜けて 3 回目の resume
    // を許してしまっていた。
    const { ledgerResumeCount } = await import('./lib/run-ledger.js');
    vi.mocked(ledgerResumeCount).mockImplementation(() => 2);
    await run();
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([{ resumed: false, resumeRefused: 'resume-cap' }]);
  });

  it('spends the resume budget from the ledger, not one early', async () => {
    // The ledger's first entry is the original run's own session, not a
    // resume — so [original, resume1] is ONE resume spent, and RESUME_MAX = 2
    // still allows this one. Counting the first entry reads it as two and
    // refuses a legitimate continuation; the three-session case cannot see
    // the difference, because there both counts rule alike.
    //
    // 日本語
    // 台帳の最初のエントリーは元の実行自身のセッションであって resume ではない
    // — したがって [original, resume1] は resume を 1 回消費しただけで、
    // RESUME_MAX = 2 ならこの resume はまだ許される。最初のエントリーを数えると
    // 2 回と読み、正当な継続を拒否してしまう。3 セッションのケースではどちらの
    // 数え方でも同じ判定になるので、違いが見えない。
    const { ledgerResumeCount } = await import('./lib/run-ledger.js');
    vi.mocked(ledgerResumeCount).mockImplementation(() => 1);
    await run();
    const lines = await stdoutJsonLines();
    expect(lines[0]).toMatchObject({ resumed: true });
  });

  it('a same-session retry at the cap is the SAME resume in both terms', async () => {
    // Sessions S0/S1/S2 all inside the fence (a resume never rewrites the
    // plan), marker [S1, S2], current session S2 retrying: the ledger term
    // must exclude S2 too — counting it pushed the retry to the cap, and
    // the fresh fall-through force-removed the worktree being resumed.
    //
    // 日本語
    // セッション S0/S1/S2 はすべて柵の内側（resume は plan を書き換えない）、
    // マーカーは [S1, S2]、現在のセッション S2 が再試行: 台帳の項は S2
    // も除外しなければならない — 数えていたため再試行が上限に達し、
    // 新規へのフォールスルーが再開中のワークツリーを強制削除していた。
    const { readResumeMarker, ledgerResumeCount } = await import(
      './lib/run-ledger.js'
    );
    vi.mocked(ledgerResumeCount).mockImplementation((_p, opts) =>
      opts?.excludeSessionId?.toLowerCase() === 's-test' ? 1 : 2,
    );
    vi.mocked(readResumeMarker).mockReturnValue({
      schemaVersion: 1,
      resumes: [
        { sessionId: 'S-prev', atMs: Date.now() },
        { sessionId: 'S-test', atMs: Date.now() },
      ],
      restarts: [],
    });
    await run();
    const lines = await stdoutJsonLines();
    expect(lines[0]).toMatchObject({ resumed: true });
  });

  it('does not count the CURRENT session against its own resume cap', async () => {
    // A same-session retry of the last permitted resume is that same resume —
    // `recordResume` dedupes on exactly this. Counting the session's own
    // marker entry refused the retry as `resume-cap`, and the fall-through
    // then force-removed the worktree and rewrote the plan, fencing out every
    // attempt's evidence: a review restarted from zero by a retry.
    //
    // 日本語
    // 最後に許された resume を同じセッションで再試行するのは、同じ resume
    // そのもの — `recordResume` はまさにこれで重複排除する。
    // セッション自身のマーカーエントリーを数えると再試行を `resume-cap`
    // として拒否し、フォールスルーがワークツリーを強制削除して plan を書き換え、
    // すべての試行の証拠を柵の外に出していた: 再試行でレビューがゼロからやり直
    // しになる。
    const { readResumeMarker } = await import('./lib/run-ledger.js');
    vi.mocked(readResumeMarker).mockReturnValue({
      schemaVersion: 1,
      resumes: [
        { sessionId: 'S-prev', atMs: Date.now() },
        { sessionId: 'S-test', atMs: Date.now() },
      ],
      restarts: [],
    });
    await run();
    const lines = await stdoutJsonLines();
    expect(lines[0]).toMatchObject({ resumed: true });
  });

  it('asks git for untracked files EXPLICITLY, immune to user config', async () => {
    // `status.showUntrackedFiles=no` hides untracked residue from a bare
    // `--porcelain`, and untracked files are the one dirty state no other
    // probe can see.
    //
    // 日本語
    // `status.showUntrackedFiles=no` は素の `--porcelain`
    // から未追跡の残骸を隠すが、未追跡ファイルは他のどのプローブにも見えない唯
    // 一の汚れた状態。
    await run();
    const { gitOpt } = await import('./lib/git.js');
    const statusCall = vi
      .mocked(gitOpt)
      .mock.calls.find((c) => c.includes('status') && c.includes('-C'));
    expect(statusCall).toContain('--untracked-files=normal');
  });

  it('refuses on an explicit effort different from the recorded run', async () => {
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (path === OUT) return prevReport({ effort: 'medium' });
      if (String(path).endsWith('qwen-review-pr-42-diff.txt')) {
        return Buffer.from(DIFF_BYTES) as unknown as string;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    await run({ effort: 'high' });
    expect(reportWritten()).toBe(true);
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([
      { resumed: false, resumeRefused: 'effort-mismatch' },
    ]);
  });

  it('refuses a continuation under another identity, and the fresh report names the running one (R26-1)', async () => {
    // The continuation would republish the interrupted attempt's report and
    // cache candidate verbatim, both certifying RESUME_MODEL over a review
    // another model performed.
    //
    // 日本語
    // 継続処理は中断された試行のレポートとキャッシュ候補をそのまま再公開するこ
    // とになり、どちらも別のモデルが行ったレビューを RESUME_MODEL
    // が行ったと認定してしまう。
    vi.stubEnv('QWEN_CODE_MODEL_IDENTITY', 'other-model@9f8e7d6c');
    await run();
    const lines = await stdoutJsonLines();
    expect(lines[0]).toEqual({
      resumed: false,
      resumeRefused: 'model-mismatch',
    });
    const written = producerMocks.writeFileSync.mock.calls.find(
      ([path]) => path === OUT,
    );
    expect(written).toBeDefined();
    expect(
      (JSON.parse(String(written![1])) as Record<string, unknown>)[
        'reviewModelId'
      ],
    ).toBe('other-model@9f8e7d6c');
  });

  it('resumes at the recorded effort when none is passed, and says so', async () => {
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (path === OUT) return prevReport({ effort: 'medium' });
      if (String(path).endsWith('qwen-review-pr-42-diff.txt')) {
        return Buffer.from(DIFF_BYTES) as unknown as string;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    await run();
    const lines = await stdoutJsonLines();
    expect(lines[0]['resumed']).toBe(true);
    expect(lines[0]['effort']).toBe('medium');
  });

  it('falls through when the worktree holds uncommitted changes', async () => {
    // Right HEAD, right diff bytes, moved content: this pipeline's own probe
    // and build/test agents mutate worktrees, and a death between an apply
    // and its revert leaves exactly this.
    //
    // 日本語
    // HEAD は正しく、diff のバイト列も正しいが、内容が動いている:
    // このパイプライン自身のプローブや build/test エージェントはワークツリーを
    // 変更し、適用と取り消しの間に死ぬとまさにこの状態が残る。
    const { gitOpt } = await import('./lib/git.js');
    vi.mocked(gitOpt).mockImplementation((...args: string[]) => {
      if (args.includes('--others')) return '';
      if (args.includes('ls-tree')) return '';
      if (args.includes('config')) return '';
      if (args.includes('merge-base')) return 'baseb45eb45e';
      if (args.includes('status')) return ' M packages/cli/src/x.ts';
      if (args.includes('ls-files')) return 'H f.txt';
      if (args.includes('--git-common-dir')) return '/repo/.git';
      if (args.includes('--git-dir')) {
        return '/repo/.git/worktrees/review-pr-42';
      }
      return 'f00df00df00d';
    });
    await run();
    expect(reportWritten()).toBe(true);
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([
      { resumed: false, resumeRefused: 'worktree-dirty' },
    ]);
    // Review R1-4 on #15998: a dirty worktree is the user's own tree to
    // fix, not a re-review — the guidance (and its restart-cost claim)
    // must stay absent, or the user is sent to the PR instead of their
    // worktree and told a restart was spent when none was.
    //
    // 日本語
    // #15998 のレビュー R1-4: 汚れたワークツリーはユーザーが自分で直すものであ
    // って再レビューではない — 案内（とその再起動コストの主張）
    // は出てはならない。さもないとユーザーはワークツリーではなく PR
    // に向かわされ、再起動していないのに消費したと伝えられる。
    const stderr = producerMocks.writeStderrLine.mock.calls
      .map((c) => String(c[0]))
      .join('\n');
    expect(stderr).not.toContain('IS the re-review');
    expect(stderr).not.toContain('After future updates');
  });

  it('falls through when the captured diff is gone', async () => {
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (path === OUT) return prevReport();
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    await run();
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([
      { resumed: false, resumeRefused: 'diff-unreadable' },
    ]);
  });

  it('falls through when the worktree is not at the fetched SHA', async () => {
    const { gitOpt } = await import('./lib/git.js');
    vi.mocked(gitOpt).mockImplementation((...args: string[]) => {
      if (args.includes('--others')) return '';
      if (args.includes('ls-tree')) return '';
      if (args.includes('config')) return '';
      if (args.includes('merge-base')) return 'baseb45eb45e';
      if (args.includes('status')) return '';
      if (args.includes('ls-files')) return 'H f.txt';
      if (args.includes('--git-common-dir')) return '/repo/.git';
      if (args.includes('--git-dir')) {
        return '/repo/.git/worktrees/review-pr-42';
      }
      return 'someothersha';
    });
    await run();
    expect(reportWritten()).toBe(true);
    const lines = await stdoutJsonLines();
    expect(lines).toEqual([
      { resumed: false, resumeRefused: 'worktree-sha-mismatch' },
    ]);
  });

  // -- The report is attempt-1-writable: every field the resumed pipeline
  // -- consumes is compared against a fact this run derives itself. Each
  // -- test forges ONE field and expects the refusal that names it.
  //
  // 日本語
  // -- レポートは試行 1 が書けるものだ: 再開されたパイプラインが使うすべてのフ
  // ィールドは、この実行が自分で導出した事実と比較される。各テストは「1 つの」
  // フィールドを偽造し、それを名指しする拒否を期待する。

  it('does NOT refuse ordinary ignored build artifacts — node_modules is expected', async () => {
    // The residue probe respects `.gitignore` (`--exclude-standard`): a
    // resume after `npm install` left node_modules must not read as tamper.
    //
    // 日本語
    // 残骸プローブは `.gitignore` を尊重する（`--exclude-standard`）: `npm
    // install` が node_modules を残した後の resume を改ざんと読んではならない。
    const { gitOpt } = await import('./lib/git.js');
    vi.mocked(gitOpt).mockImplementation((...args: string[]) => {
      // The unexcluded pathspec listing (planted .gitignore probe) and the
      // exclude-standard residue listing both come back empty; node_modules
      // is ignored, so exclude-standard omits it.
      //
      // 日本語
      // 除外なしのパススペック一覧（仕込まれた .gitignore のプローブ）と
      // exclude-standard の残骸一覧はどちらも空で返る。node_modules
      // は無視対象なので exclude-standard はそれを省く。
      if (args.includes('--others')) return '';
      if (args.includes('ls-tree')) return '';
      if (args.includes('config')) return '';
      if (args.includes('merge-base')) return 'baseb45eb45e';
      if (args.includes('status')) return '';
      if (args.includes('ls-files')) return 'H f.txt';
      if (args.includes('--git-common-dir')) return '/repo/.git';
      if (args.includes('--git-dir')) {
        return '/repo/.git/worktrees/review-pr-42';
      }
      return 'f00df00df00d';
    });
    await run();
    expect(reportWritten()).toBe(false);
    expect(await stdoutJsonLines()).toEqual([
      {
        resumed: true,
        resumeAttempt: 1,
        restartsSpent: 0,
        effort: 'high',
        out: OUT,
      },
    ]);
  });

  it('keeps a round-cap stop and its stamps on a continuation', async () => {
    // A round-cap stop is the trusted CLI's own record that the audit reached
    // its round cap — not a stale time-budget stop — so the continuation
    // keeps it and the stamps that price its rounds rather than clearing them.
    //
    // 日本語
    // ラウンド上限による停止は、監査がラウンド上限に達したという信頼された CLI
    // 自身の記録 — 古い時間予算による停止ではない — なので、継続処理はそれと、
    // そのラウンドの数を決めるスタンプを消さずに保持する。
    const { readBudgetStop, clearBudgetStop, clearRoundStamps } = await import(
      './lib/deadline.js'
    );
    vi.mocked(readBudgetStop).mockReturnValue({
      cause: 'round-cap',
      cap: 5,
      entry: 'round cap',
      entryZh: '轮数上限',
      round: 5,
      remainingSeconds: 0,
      reserveSeconds: 0,
      atMs: Date.now(),
    });
    await run();
    expect(vi.mocked(clearBudgetStop)).not.toHaveBeenCalled();
    expect(vi.mocked(clearRoundStamps)).not.toHaveBeenCalled();
  });
});

// 【補足】resume の記録処理（recordResume、ラウンド上限の停止記録やスタンプ）
// が「呼ばれた」だけでなく、実際に正しく数えられ・保持されることを、本物の
// deadline ヘルパーとファイルを使って検証する describe。
describe('fetch-pr --resume bookkeeping is counted, not merely called', () => {
  // The deadline helpers derive the record dir through resolve(OUT), so OUT
  // must be a native absolute path: a POSIX literal gains a drive letter and
  // backslashes on Windows, the disk-routing mock below stops matching, and
  // /tmp also maps to an unwritable drive root there.
  //
  // 日本語
  // 締め切りヘルパーは記録ディレクトリを resolve(OUT) で導出するので、OUT
  // はネイティブの絶対パスでなければならない: POSIX のリテラルは Windows
  // ではドライブレターとバックスラッシュが付き、下のディスク振り分けモックが一
  // 致しなくなり、/tmp もそこでは書き込めないドライブのルートに対応してしまう。
  const OUT = join(tmpdir(), 'fetch-report.json');
  const DIFF_BYTES = 'diff --git a/f b/f\n--- a/f\n+++ b/f\n@@ -1 +1 @@\n+x\n';

  function prevReport(over: Record<string, unknown> = {}): string {
    return JSON.stringify({
      prNumber: '42',
      ownerRepo: 'acme/widgets',
      host: null,
      fetchedSha: 'f00df00df00d',
      diffSha256: createHash('sha256')
        .update(Buffer.from(DIFF_BYTES))
        .digest('hex'),
      worktreePath: '.qwen/tmp/review-pr-42',
      diffPathAbsolute: resolve(tmpFile('pr-42', 'diff.txt')),
      mergeBaseSha: 'baseb45eb45e',
      baseRefName: 'main',
      baseRefOid: 'ba5e0f0ba5e0',
      headRefName: 'feat/x',
      baseFetchFailed: false,
      auditSince: '2026-08-12T00:00:00.000Z',
      fetchedAt: '2026-08-13T00:00:00.000Z',
      prDescriptionHasHan: false,
      isCrossRepository: false,
      diffStat: { files: 1, additions: 1, deletions: 0 },
      reviewModelId: RESUME_MODEL,
      ...resumePlanFields(DIFF_BYTES),
      ...over,
    });
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    producerMocks.readFileSync.mockImplementation((path?: unknown) => {
      if (path === OUT) return prevReport();
      if (String(path).endsWith('qwen-review-pr-42-diff.txt')) {
        return Buffer.from(DIFF_BYTES) as unknown as string;
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    producerMocks.git.mockImplementation((...args: string[]) =>
      args[0] === 'rev-parse' ? 'f00df00df00d' : '',
    );
    producerMocks.gh.mockReturnValue(
      JSON.stringify({
        headRefName: 'feat/x',
        headRefOid: 'f00df00df00d',
        baseRefName: 'main',
        baseRefOid: 'ba5e0f0ba5e0',
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        isCrossRepository: false,
        body: '',
      }),
    );
    const { gitOpt } = await import('./lib/git.js');
    // `status --porcelain` → clean; `ls-files -v` → ordinary tags; the
    // identity probes agree on ONE repository; rev-parse → the fetched SHA.
    //
    // 日本語
    // `status --porcelain` → クリーン、`ls-files -v` → 通常のタグ、
    // 識別プローブは「1 つの」リポジトリで一致、rev-parse → フェッチした SHA。
    vi.mocked(gitOpt).mockImplementation((...args: string[]) => {
      if (args.includes('--others')) return '';
      if (args.includes('ls-tree')) return '';
      if (args.includes('config')) return '';
      if (args.includes('merge-base')) return 'baseb45eb45e';
      if (args.includes('status')) return '';
      if (args.includes('ls-files')) return 'H f.txt';
      if (args.includes('--git-common-dir')) return '/repo/.git';
      if (args.includes('--git-dir')) {
        return '/repo/.git/worktrees/review-pr-42';
      }
      return 'f00df00df00d';
    });
    const {
      priorSessionIds,
      readResumeMarker,
      ledgerResumeCount,
      sessionEntryCount,
    } = await import('./lib/run-ledger.js');
    vi.mocked(priorSessionIds).mockImplementation(() => []);
    vi.mocked(ledgerResumeCount).mockImplementation(() => 0);
    vi.mocked(sessionEntryCount).mockImplementation(() => 1);
    vi.mocked(readResumeMarker).mockImplementation(() => ({
      schemaVersion: 1,
      resumes: [],
      restarts: [],
    }));
    // Self-containment, the same reason as the first resume suite: these
    // re-derivation probes and the partitioner are installed only by
    // preceding describes' beforeEach in a full-file run; a filtered run of
    // this suite must install them itself.
    //
    // 日本語
    // 自己完結性。最初の resume スイートと同じ理由: これらの再導出プローブと
    // partitioner は、ファイル全体の実行では先行 describe の beforeEach
    // でしか設定されない。このスイートのフィルター実行では自分で設定しなければ
    // ならない。
    const { resolveMergeBase } = await import('./lib/merge-base.js');
    vi.mocked(resolveMergeBase).mockImplementation(() => ({
      sha: 'baseb45eb45e',
      baseFetchFailed: false,
    }));
    const { gitRaw } = await import('./lib/git.js');
    vi.mocked(gitRaw).mockImplementation((...args: string[]) =>
      args.includes('ls-tree') || args.includes('cat-file')
        ? Buffer.from('')
        : Buffer.from(DIFF_BYTES),
    );
    producerMocks.buildDiffPlan.mockImplementation((...a: unknown[]) =>
      producerMocks.actualBuildDiffPlan(...a),
    );
    // The cap's marker term excludes THIS session, so these tests need a
    // current session id for it to exclude. The lease gate (#9205) demands
    // BOTH ids before any step runs.
    //
    // 日本語
    // 上限のマーカー項は「この」セッションを除外するので、
    // これらのテストには除外対象となる現在のセッション ID が必要。
    // リースのゲート（#9205）は、どのステップを実行する前にも「両方」の ID
    // を要求する。
    vi.stubEnv('QWEN_CODE_SESSION_ID', 'S-test');
    vi.stubEnv('QWEN_CODE_PROMPT_ID', 'P-test');
    // The identity the interrupted attempt recorded (`prevReport`), running
    // again — the precondition every continuation below assumes.
    //
    // 日本語
    // 中断された試行が記録した識別（`prevReport`）で再度実行する —
    // 以下のすべての継続が前提とする条件。
    vi.stubEnv('QWEN_CODE_MODEL_IDENTITY', RESUME_MODEL);
  });

  async function run(extra: Record<string, unknown> = {}) {
    const handler = fetchPrCommand.handler;
    if (!handler) throw new Error('fetch-pr handler missing');
    await handler({
      _: [],
      $0: 'qwen',
      pr_number: '42',
      owner_repo: 'acme/widgets',
      remote: 'origin',
      out: OUT,
      maxChunkLines: 400,
      resume: true,
      ...extra,
    } as unknown as Parameters<typeof handler>[0]);
  }

  it('writes the resume bookkeeping exactly once, and only on a continuation', async () => {
    const { appendRunSession, recordResume, recordRestart } = await import(
      './lib/run-ledger.js'
    );
    await run();
    expect(vi.mocked(recordResume)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(appendRunSession)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordRestart)).not.toHaveBeenCalled();
  });

  it('records nothing when the resume is refused', async () => {
    // Hoisting the bookkeeping above the ruling shipped green before this.
    // 記録処理（bookkeeping）を判定より上に引き上げる変更は、
    // このテストができる前は緑のまま出荷されていた。
    const { recordResume } = await import('./lib/run-ledger.js');
    const { gitOpt } = await import('./lib/git.js');
    vi.mocked(gitOpt).mockImplementation((...args: string[]) =>
      args.includes('status') ? '' : 'someothersha',
    );
    await run();
    expect(vi.mocked(recordResume)).not.toHaveBeenCalled();
  });

  it('records a restart ONLY for head movement, not for any refusal', async () => {
    const { recordRestart } = await import('./lib/run-ledger.js');
    const { gitOpt } = await import('./lib/git.js');
    vi.mocked(gitOpt).mockImplementation((...args: string[]) =>
      args.includes('status') ? ' M src/x.ts' : 'f00df00df00d',
    );
    await run();
    expect(vi.mocked(recordRestart)).not.toHaveBeenCalled();
  });

  it('honours the marker term of the cap independently of the ledger', async () => {
    const { readResumeMarker } = await import('./lib/run-ledger.js');
    vi.mocked(readResumeMarker).mockReturnValue({
      schemaVersion: 1,
      resumes: [
        { sessionId: 'A', atMs: 1 },
        { sessionId: 'B', atMs: 2 },
      ],
      restarts: [],
    });
    await run();
    const { writeStdoutLine } = await import('../../utils/stdioHelpers.js');
    const lines = vi
      .mocked(writeStdoutLine)
      .mock.calls.map((c) => String(c[0]))
      .filter((l) => l.startsWith('{'))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toEqual([{ resumed: false, resumeRefused: 'resume-cap' }]);
  });

  it('numbers the attempt from the marker AFTER the write', async () => {
    // recordResume deduplicates by session, so a second --resume in the same
    // session is the same resume — not attempt 2.
    //
    // 日本語
    // recordResume はセッションで重複排除するので、同じセッションでの 2 回目の
    // --resume は同じ resume であって、試行 2 ではない。
    const { readResumeMarker } = await import('./lib/run-ledger.js');
    vi.mocked(readResumeMarker).mockReturnValue({
      schemaVersion: 1,
      resumes: [{ sessionId: 'S-current', atMs: 1 }],
      restarts: [],
    });
    await run();
    const { writeStdoutLine } = await import('../../utils/stdioHelpers.js');
    const line = JSON.parse(
      vi
        .mocked(writeStdoutLine)
        .mock.calls.map((c) => String(c[0]))
        .filter((l) => l.startsWith('{'))[0],
    ) as Record<string, unknown>;
    expect(line['resumeAttempt']).toBe(1);
  });

  it('runs the budget hygiene on a continuation, and only there', async () => {
    const { clearRoundStamps, clearBudgetStop, readBudgetStop } = await import(
      './lib/deadline.js'
    );
    vi.mocked(readBudgetStop).mockReturnValue({
      cause: 'time-budget',
      entry: 'stopped',
      entryZh: '停止',
      round: 3,
      remainingSeconds: 10,
      reserveSeconds: 4800,
      atMs: Date.now(),
    });
    await run();
    expect(vi.mocked(clearRoundStamps)).toHaveBeenCalledWith(OUT);
    expect(vi.mocked(clearBudgetStop)).toHaveBeenCalledWith(OUT);
  });

  it('keeps a round-cap stop across the resume', async () => {
    // A round-cap stop is about rounds, not time — it is the interrupted
    // attempt's genuine record that the audit reached its cap, so it survives
    // the continuation untouched.
    //
    // 日本語
    // ラウンド上限による停止は時間ではなくラウンドについてのもの —
    // 監査が上限に達したという中断試行の本物の記録なので、
    // 継続処理を経ても手付かずで残る。
    const { clearBudgetStop, readBudgetStop } = await import(
      './lib/deadline.js'
    );
    vi.mocked(readBudgetStop).mockReturnValue({
      cause: 'round-cap',
      cap: 5,
      entry: 'round cap',
      entryZh: '轮数上限',
      round: 5,
      remainingSeconds: 900,
      reserveSeconds: 1200,
      atMs: Date.now(),
    });
    await run();
    expect(vi.mocked(clearBudgetStop)).not.toHaveBeenCalled();
  });

  it('keeps a round-cap stop AND its stamps across TWO resumes', async () => {
    // Real stamp files: a round-cap stop and the stamps that price its rounds
    // must both survive every resume, or resume 2 reads an empty set and
    // silently reprices the exhausted cap — the exact population RESUME_MAX
    // exists for.
    //
    // 日本語
    // 本物のスタンプファイル: ラウンド上限の停止と、そのラウンド数を決めるスタ
    // ンプの両方がすべての resume を生き延びなければならない。さもないと
    // resume 2 は空集合を読み、使い切った上限を黙って計算し直してしまう —
    // RESUME_MAX が存在する理由となるまさにその状態。
    const actualDeadline =
      await vi.importActual<typeof import('./lib/deadline.js')>(
        './lib/deadline.js',
      );
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const recordDir = `${OUT.replace(/\.json$/, '')}-prompts`;
    const routeRecordDirToDisk = (): void => {
      producerMocks.readFileSync.mockImplementation((path?: unknown) => {
        if (String(path).startsWith(recordDir)) {
          return realFs.readFileSync(String(path), 'utf8');
        }
        if (path === OUT) return prevReport();
        if (String(path).endsWith('qwen-review-pr-42-diff.txt')) {
          return Buffer.from(DIFF_BYTES) as unknown as string;
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      });
      producerMocks.writeFileSync.mockImplementation(
        (path: unknown, data: unknown) => {
          if (String(path).startsWith(recordDir)) {
            realFs.writeFileSync(String(path), String(data));
          }
        },
      );
      producerMocks.mkdirSync.mockImplementation((dir: unknown) => {
        if (String(dir).startsWith(recordDir)) {
          realFs.mkdirSync(String(dir), { recursive: true });
        }
      });
    };
    const { readBudgetStop, clearBudgetStop, clearRoundStamps } = await import(
      './lib/deadline.js'
    );
    try {
      routeRecordDirToDisk();
      vi.mocked(readBudgetStop).mockImplementation(() =>
        actualDeadline.readBudgetStop(OUT),
      );
      vi.mocked(clearBudgetStop).mockImplementation(() =>
        actualDeadline.clearBudgetStop(OUT),
      );
      vi.mocked(clearRoundStamps).mockImplementation(() =>
        actualDeadline.clearRoundStamps(OUT),
      );
      // Attempt 1 exhausted the round cap: stamps 1..2 and the stop marker.
      // 試行 1 はラウンド上限を使い切った: スタンプ 1..2 と停止マーカー。
      const now = Date.now();
      actualDeadline.stampRound(OUT, 1, now);
      actualDeadline.stampRound(OUT, 2, now + 1000);
      actualDeadline.writeRoundCapStop(OUT, 2, 2, now + 2000);

      await run();
      const stampsFile = join(recordDir, 'budget-rounds.json');
      // Resume 1 kept the stop — and the stamps that price its rounds.
      // resume 1 は停止と、そのラウンド数を決めるスタンプを保持した。
      expect(actualDeadline.readBudgetStop(OUT)).not.toBeNull();
      expect(realFs.existsSync(stampsFile)).toBe(true);

      // The resumed run dies again — the exact population RESUME_MAX exists
      // for — and resume 2 re-reads the same state.
      //
      // 日本語
      // 再開した実行が再び死ぬ — RESUME_MAX が存在する理由となるまさにその状態
      // — そして resume 2 が同じ状態を読み直す。
      await run();
      expect(vi.mocked(clearBudgetStop)).not.toHaveBeenCalled();
      expect(actualDeadline.readBudgetStop(OUT)).not.toBeNull();

      const { writeStdoutLine } = await import('../../utils/stdioHelpers.js');
      const lines = vi
        .mocked(writeStdoutLine)
        .mock.calls.map((c) => String(c[0]))
        .filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines).toEqual([
        {
          resumed: true,
          resumeAttempt: 1,
          restartsSpent: 0,
          effort: 'high',
          out: OUT,
        },
        {
          resumed: true,
          resumeAttempt: 1,
          restartsSpent: 0,
          effort: 'high',
          out: OUT,
        },
      ]);
    } finally {
      realFs.rmSync(recordDir, { recursive: true, force: true });
    }
  });
});
