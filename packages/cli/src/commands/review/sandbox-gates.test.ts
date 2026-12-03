/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateOperatorReviewSettings } from './lib/test-utils.js';
import { runDrive } from './drive.js';
import { runAbDrive } from './ab-drive.js';
import { runCaptureTui } from './capture-tui.js';
import { runBuildTest } from './build-test.js';
import { runTestDelta } from './test-delta.js';

// 【補足】このファイルの役割: `/review` の各コマンドがレビュー対象コードを「ホスト上で直接」実行する
// 経路（tmux を使う drive / ab-drive / capture-tui、ビルド・テストを走らせる build-test / test-delta）に
// 対し、サンドボックス方針（環境変数 QWEN_REVIEW_SANDBOX、QWEN_REVIEW_FORCE_HARDWARE）が
// 「隔離必須」を要求するときに、実行前にきちんと拒否（fail-closed）することを検証する。
// - required / tiered / FORCE_HARDWARE=1 のときは、tmux や子プロセス（exec）に一切触れずに拒否する。
// - 拒否したことはレポートの executionBoundary（policy / prTrust / executionClass / backend）に残す。
// 方針判定の実装は lib/sandbox-trust.ts と lib/sandboxed-exec.ts（refuseHostExecutionPhase 等）。
// このガードがないと、悪意あるフォーク PR のスクリプトが運用者のマシン上で直接実行されうる。

describe('host-execution bypass gates (drive, ab-drive, capture-tui)', () => {
  let settingsGuard: { dispose: () => void };
  let dir: string;

  // 【補足】isolateOperatorReviewSettings() は QWEN_HOME を一時ディレクトリに差し替え、運用者の
  // 実環境の設定ファイル（サンドボックス方針などを含む）がテスト結果に影響しないようにする。
  beforeEach(() => {
    settingsGuard = isolateOperatorReviewSettings();
    dir = mkdtempSync(join(tmpdir(), 'review-sandbox-gates-'));
  });

  // 【補足】vi.stubEnv で差し替えた環境変数を戻し、capture-tui が設定する process.exitCode も
  // リセットする（残っていると vitest プロセス自体の終了コードが失敗扱いになる）。
  afterEach(() => {
    vi.unstubAllEnvs();
    settingsGuard.dispose();
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest 相当）。`%j` は
  // 引数を JSON としてテスト名に埋め込む。exec をモック（vi.fn()）で注入し、それが一度も呼ばれない
  // ＝ tmux を起動する前に拒否したことを確認する。
  it.each([
    { QWEN_REVIEW_SANDBOX: 'required' },
    { QWEN_REVIEW_SANDBOX: 'tiered' },
    { QWEN_REVIEW_FORCE_HARDWARE: '1' },
  ])('refuses runDrive before touching tmux under %j', (envVars) => {
    for (const [k, v] of Object.entries(envVars)) vi.stubEnv(k, v);
    const exec = vi.fn();
    const report = runDrive({
      script: 'echo hi',
      cwd: dir,
      readyTimeout: 5,
      timeout: 5,
      server: 'gate-test-drive',
      exec,
    });
    expect(exec).not.toHaveBeenCalled();
    expect(report.outcome).toBe('unavailable');
    expect(report.observed).toBe(false);
    expect(report.executionBoundary?.backend).toBe('refused');
    expect(report.note).toContain('refusing');
  });

  // 【補足】A/B 2 つの作業ツリー（arm）で同じスクリプトを比較実行する ab-drive も、tmux に触れる前に
  // 拒否され、executionBoundary.backend が 'refused' になること。
  it.each([
    { QWEN_REVIEW_SANDBOX: 'required' },
    { QWEN_REVIEW_SANDBOX: 'tiered' },
    { QWEN_REVIEW_FORCE_HARDWARE: '1' },
  ])('refuses runAbDrive before touching tmux under %j', (envVars) => {
    for (const [k, v] of Object.entries(envVars)) vi.stubEnv(k, v);
    const armA = mkdtempSync(join(dir, 'arm-a-'));
    const armB = mkdtempSync(join(dir, 'arm-b-'));
    const exec = vi.fn();
    const report = runAbDrive({
      script: 'echo hi',
      armA,
      armB,
      readyTimeout: 5,
      timeout: 5,
      sharedReadyTimeout: 5,
      sharedOnce: false,
      server: 'gate-test-ab',
      exec,
    });
    expect(exec).not.toHaveBeenCalled();
    expect(report.observed).toBe(false);
    expect(report.executionBoundary?.backend).toBe('refused');
    expect(report.note).toContain('refusing');
  });

  // 【補足】capture-tui は TUI 画面をキャプチャするコマンド。レポートを返さない代わりに
  // process.exitCode = 3 で拒否を伝えるので、その終了コードを確認する。
  it.each([
    { QWEN_REVIEW_SANDBOX: 'required' },
    { QWEN_REVIEW_SANDBOX: 'tiered' },
    { QWEN_REVIEW_FORCE_HARDWARE: '1' },
  ])(
    'refuses runCaptureTui with exitCode 3 before starting tmux under %j',
    async (envVars) => {
      for (const [k, v] of Object.entries(envVars)) vi.stubEnv(k, v);
      const out = join(dir, 'cap');
      await runCaptureTui({
        command: 'echo hi',
        out,
        cols: 80,
        rows: 24,
        settleMs: 100,
        until: undefined,
        ready: undefined,
        keys: undefined,
        timeoutMs: 1000,
        cwd: dir,
      });
      expect(process.exitCode).toBe(3);
    },
  );

  // 【補足】tiered（段階的）モードでは PR の信頼度で判定する。plan.json の isCrossRepository=true
  // （フォークからの PR）かつ authorAssociation=NONE（リポジトリと無関係な作者）→ prTrust='external'
  // → hardware-isolated 必須と分類され、ハードウェア隔離が使えないこの環境では拒否される。
  // escalationReasons に昇格理由 'cross-repository-pr' が記録されることも確認する。
  it('refuses runBuildTest fail-closed under tiered mode for external fork PRs and emits executionBoundary', () => {
    vi.stubEnv('QWEN_REVIEW_SANDBOX', 'tiered');
    const planPath = join(dir, 'plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        prNumber: '42',
        isCrossRepository: true,
        authorAssociation: 'NONE',
        files: [{ path: 'packages/cli/src/foo.ts' }],
      }),
    );
    const report = runBuildTest({
      plan: planPath,
      worktree: dir,
      out: join(dir, 'build-test.json'),
      timeout: 30,
      install: false,
      buildOnly: false,
    });
    expect(report.toolchain).toBe('refused');
    expect(report.ok).toBe(false);
    expect(report.executionBoundary).toMatchObject({
      policy: 'tiered',
      prTrust: 'external',
      executionClass: 'hardware-isolated',
      backend: 'refused',
    });
    expect(report.executionBoundary?.escalationReasons).toContain(
      'cross-repository-pr',
    );
  });

  // 【補足】auto モードでは拒否はせず、コンテナにマウントできない作業ツリーなら直接実行（direct）に
  // フォールバックする。そのとき executionBoundary に正直に 'direct' と記録されること（'container' と
  // 偽らないこと）を確認する。PR 情報のない plan はローカル差分なので prTrust は 'local-owner'。
  it('reports direct (not container) in executionBoundary under auto when the tree is not mountable', () => {
    vi.stubEnv('QWEN_REVIEW_SANDBOX', 'auto');
    const planPath = join(dir, 'local-plan.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        files: [{ path: 'src/a.java' }],
      }),
    );
    const report = runBuildTest({
      plan: planPath,
      worktree: dir,
      timeout: 30,
      install: false,
      buildOnly: false,
    });
    expect(report.executionBoundary?.backend).toBe('direct');
    expect(report.executionBoundary?.prTrust).toBe('local-owner');
  });

  // 【補足】test-delta は build-test の失敗テストをベースライン（変更前）でも再実行し、PR 起因の失敗か
  // どうかを判定する。ここでも外部フォーク PR の plan を渡せば、exec を呼ぶ前に拒否されること。
  // buildReportPath には build-test の出力（失敗テスト 1 件）を模した JSON を書いておく。
  it('refuses runTestDelta fail-closed under tiered mode when plan indicates an external fork PR', () => {
    vi.stubEnv('QWEN_REVIEW_SANDBOX', 'tiered');
    const planPath = join(dir, 'fork-plan.json');
    const buildReportPath = join(dir, 'build-test.json');
    writeFileSync(
      planPath,
      JSON.stringify({
        prNumber: '99',
        isCrossRepository: true,
        authorAssociation: 'NONE',
        files: [{ path: 'packages/cli/src/foo.ts' }],
      }),
    );
    writeFileSync(
      buildReportPath,
      JSON.stringify({
        toolchain: 'npm',
        affected: ['packages/cli'],
        buildSet: ['packages/cli'],
        widenedWith: [],
        install: null,
        build: [],
        test: [
          {
            command: 'npm test --workspace="packages/cli"',
            exitCode: 1,
            seconds: 1,
            timedOut: false,
            output: 'FAIL src/a.test.ts',
            failingFiles: ['src/a.test.ts'],
          },
        ],
        timedOut: [],
        ok: false,
        note: 'failed',
      }),
    );
    const exec = vi.fn();
    const delta = runTestDelta({
      report: buildReportPath,
      baseline: dir,
      plan: planPath,
      timeout: 30,
      exec,
    });
    expect(exec).not.toHaveBeenCalled();
    expect(delta.executionBoundary).toMatchObject({
      policy: 'tiered',
      prTrust: 'external',
      executionClass: 'hardware-isolated',
      backend: 'refused',
    });
    expect(delta.note).toContain('cross-repository-pr');
  });

  // 【補足】tiered モードで --plan が渡されないと PR の信頼度を判定できない。その場合は推測で
  // 実行せず拒否し（executionClass='unclassified'）、運用者向けに「--plan を渡せ」と案内すること。
  it('tells the operator to pass --plan when tiered test-delta has no plan, and refuses without one', () => {
    vi.stubEnv('QWEN_REVIEW_SANDBOX', 'tiered');
    const buildReportPath = join(dir, 'build-test.json');
    writeFileSync(
      buildReportPath,
      JSON.stringify({
        toolchain: 'npm',
        affected: ['packages/cli'],
        buildSet: ['packages/cli'],
        widenedWith: [],
        install: null,
        build: [],
        test: [
          {
            command: 'npm test',
            exitCode: 1,
            seconds: 1,
            timedOut: false,
            output: 'FAIL src/a.test.ts',
            failingFiles: ['src/a.test.ts'],
          },
        ],
        timedOut: [],
        ok: false,
        note: 'failed',
      }),
    );
    const exec = vi.fn();
    const delta = runTestDelta({
      report: buildReportPath,
      baseline: dir,
      timeout: 30,
      exec,
    });
    expect(exec).not.toHaveBeenCalled();
    expect(delta.entries).toEqual([]);
    expect(delta.executionBoundary?.backend).toBe('refused');
    expect(delta.executionBoundary?.executionClass).toBe('unclassified');
    expect(delta.note).toContain('pass --plan <the Step 1 fetch plan>');
  });
});
