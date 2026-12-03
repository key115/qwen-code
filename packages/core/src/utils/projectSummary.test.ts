/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  clearWelcomeBackState,
  getProjectSummaryInfo,
  getWelcomeBackState,
  saveWelcomeBackRestartChoice,
} from './projectSummary.js';

// 【補足】このファイルの役割: projectSummary.ts の単体テスト。前回のセッションで保存された
// プロジェクト要約（<cwd>/.qwen/PROJECT_SUMMARY.md）を読み、起動時の「おかえりなさい（Welcome Back）」
// ダイアログに出す情報（残タスク数など）を作る処理と、ユーザーの選択の保存を検証する。
// 本番では packages/cli/src/ui/hooks/useWelcomeBack.ts から呼ばれる。
// process.chdir() で一時ディレクトリに移動し、実ファイルを読み書きして確かめる。

describe('projectSummary', () => {
  let testDir: string;
  let originalCwd: string;

  beforeEach(async () => {
    originalCwd = process.cwd();
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'project-summary-'));
    process.chdir(testDir);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it('returns hasHistory false when the project summary file is missing', async () => {
    await expect(getProjectSummaryInfo()).resolves.toEqual({
      hasHistory: false,
    });
  });

  // 【補足】要約の Markdown から「## Current Plan」のタスク行（[TODO] / [IN PROGRESS] / [DONE]）を数え、
  // 未完了のものを pendingTasks として返す。summaryFingerprint（ファイルの更新時刻:サイズ 形式）は、
  // 要約が更新されたかを判定し、同じ要約に対してダイアログを繰り返し出さないために使う。
  it('includes a summary fingerprint when a project summary exists', async () => {
    await fs.mkdir(path.join(testDir, '.qwen'), { recursive: true });
    await fs.writeFile(
      path.join(testDir, '.qwen', 'PROJECT_SUMMARY.md'),
      [
        '## Overall Goal',
        'Ship the fix.',
        '',
        '## Current Plan',
        '1. [TODO] Reproduce the issue',
        '2. [IN PROGRESS] Implement the fix',
        '3. [DONE] Add tests',
        '',
        '---',
        '',
        '## Summary Metadata',
        '**Update time**: 2026-04-16T12:00:00.000Z',
      ].join('\n'),
      'utf-8',
    );

    const info = await getProjectSummaryInfo();

    expect(info.hasHistory).toBe(true);
    expect(info.summaryFingerprint).toMatch(/^\d+(\.\d+)?:\d+$/);
    expect(info.totalTasks).toBe(3);
    expect(info.inProgressCount).toBe(1);
    expect(info.pendingTasks).toEqual([
      '[TODO] Reproduce the issue',
      '[IN PROGRESS] Implement the fix',
    ]);
  });

  // 【補足】ダイアログでユーザーが「やり直す（restart）」を選んだことを、要約の fingerprint と一緒に
  // プロジェクト単位で保存・読み出し・削除できること。
  it('persists and clears the project-scoped welcome back restart choice', async () => {
    await saveWelcomeBackRestartChoice('summary-fingerprint');

    await expect(getWelcomeBackState()).resolves.toEqual({
      lastChoice: 'restart',
      summaryFingerprint: 'summary-fingerprint',
    });

    await clearWelcomeBackState();

    await expect(getWelcomeBackState()).resolves.toBeNull();
  });
});
