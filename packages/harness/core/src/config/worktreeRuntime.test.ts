/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, ConfigParameters } from './config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { worktreeSessionService } from '../services/worktreeSessionService.js';
import type { WorktreeSettings } from '../services/worktree/contracts.js';
import type { TranscriptWorktreeSession } from '../protocol/transcript/entry.js';

// 【補足】このファイルの役割: Config.enterWorktree() / Config.restoreWorktree()（config/config.ts →
// config/worktreeRuntime.ts の enterConfigWorktree()/restoreConfigWorktree()）のテスト。
// git worktree（同じリポジトリの別作業ディレクトリ）にセッションを移す/再開時に戻す処理の入口を検証する。
// 実際の git 操作を担う worktreeSessionService（services/worktreeSessionService.ts）は vi.spyOn で差し替え、
// Config が「正しいセッション・正しい引数」でサービスを呼ぶかだけを確認する。
// 「Writer」とはトランスクリプト（会話ログ）に worktree の状態を記録する関数（recordWorktreeState）のこと。
// describe 名（中国語）の訳: 「Config の Worktree 実行の入口」。
describe('Config Worktree 运行入口', () => {
  const configs: Config[] = [];
  const settings: WorktreeSettings = {
    name: 'feature',
    path: '/repo/.qwen/worktrees/feature',
    worktreeCwd: '/repo/.qwen/worktrees/feature/apps/desktop',
    baseSha: 'abc123',
    originalCwd: '/repo/apps/desktop',
    sessionId: 'session-1',
    lifecycle: 'owner',
  };
  const state: TranscriptWorktreeSession = {
    worktreeName: settings.name,
    worktreePath: settings.path,
    worktreeCwd: settings.worktreeCwd,
    originalCwd: settings.originalCwd!,
    sessionId: 'session-1',
    lifecycle: 'owner',
  };

  // 【補足】テスト用 Config を作るヘルパー。作った Config は configs に溜めておき、afterEach で dispose() する。
  // Partial<T> は T の全プロパティを省略可能にした型（必要な項目だけ上書きできる）。
  function createConfig(params: Partial<ConfigParameters> = {}) {
    const config = makeFakeConfig({
      sessionId: 'session-1',
      cwd: '/repo/apps/desktop',
      ...params,
      targetDir: process.cwd(),
    });
    config.setTargetDir(params.targetDir ?? '/repo/apps/desktop');
    configs.push(config);
    return config;
  }

  afterEach(async () => {
    await Promise.all(configs.splice(0).map((config) => config.dispose()));
    vi.restoreAllMocks();
  });

  // 【補足】テスト名の訳: 「Writer の前提条件と永続化の要件は、作成の副作用より前に検査される（永続化=%s）」。
  //   - セッション永続化が無効 → 'session persistence' を要求するエラー（Writer を渡しても同じ）
  //   - 永続化は有効だが Writer（記録関数）が未登録 → 'active transcript writer' を要求するエラー
  // どちらの場合も worktree を作る前（prepare/restore 呼び出し前）に失敗し、作業ディレクトリも変わらないこと。
  // 状態を記録できないのに worktree だけ作ると、再開時に元へ戻れない孤立した worktree が残るため。
  it.each([true, false])(
    'Writer 前置与持久化要求在创建副作用之前检查（持久化=%s）',
    async (sessionPersistence) => {
      const prepare = vi.spyOn(worktreeSessionService, 'prepare');
      const restore = vi.spyOn(worktreeSessionService, 'restore');
      const config = createConfig({
        sessionPersistence,
        worktree: { baseRef: 'head' },
      });
      const error = sessionPersistence
        ? /active transcript writer/
        : /session persistence/;

      await expect(
        config.enterWorktree({ kind: 'create', name: 'feature' }),
      ).rejects.toThrow(error);
      await expect(config.restoreWorktree(state)).rejects.toThrow(error);
      expect(config.getWorkingDir()).toBe('/repo/apps/desktop');
      expect(prepare).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
      if (!sessionPersistence) {
        await expect(
          config.enterWorktree({ kind: 'create', name: 'feature' }, vi.fn()),
        ).rejects.toThrow(error);
      }
    },
  );

  // 【補足】テスト名の訳: 「2 つのセッションが、それぞれ自分のプロジェクト・作成設定・Writer を使う」。
  // 同一プロセス内に複数セッション（Config）があっても、prepare に渡る sessionId・projectRoot・
  // 作成オプション（baseRef / sparsePaths / prNumber）や、記録先の Writer が混ざらないことを確認する。
  // enter.mock.calls から各 Config に対応する呼び出しの context を取り出し、その recordWorktreeState が
  // 自分のセッションの Writer に委譲されることも検証している。
  it('两个会话分别使用自己的项目、创建设置与 Writer', async () => {
    const prepare = vi
      .spyOn(worktreeSessionService, 'prepare')
      .mockResolvedValue({
        settings,
        created: false,
        preparedForSessionId: 'session-1',
      });
    const enter = vi
      .spyOn(worktreeSessionService, 'enter')
      .mockResolvedValue(settings);
    const first = createConfig({
      worktreeSettings: { ...settings, name: 'old' },
      worktree: { baseRef: 'head' },
    });
    first.setTargetDir('/repo/.qwen/worktrees/old/apps/desktop');
    const second = createConfig({
      sessionId: 'session-2',
      targetDir: '/other/apps',
      worktree: { sparsePaths: ['apps'] },
    });
    const firstRecord = vi.fn().mockResolvedValue(undefined);
    const secondRecord = vi.fn().mockResolvedValue(undefined);
    first.registerSessionRuntimeBinding({
      refreshRuntimeContext: vi.fn(),
      recordWorktreeState: firstRecord,
    });
    second.registerSessionRuntimeBinding({
      refreshRuntimeContext: vi.fn(),
      recordWorktreeState: secondRecord,
    });

    const result = await first.enterWorktree({
      kind: 'create',
      name: 'feature',
      options: { prNumber: 42 },
    });
    await second.enterWorktree({ kind: 'create', name: 'feature' });
    expect(result).toEqual({ ...settings, created: false });
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1' }),
      {
        kind: 'create',
        name: 'feature',
        originalCwd: '/repo/apps/desktop',
        projectRoot: '/repo/apps/desktop',
        options: {
          baseRef: 'head',
          prNumber: 42,
          fromCwd: '/repo/apps/desktop',
        },
      },
    );
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-2' }),
      {
        kind: 'create',
        name: 'feature',
        originalCwd: '/other/apps',
        projectRoot: '/other/apps',
        options: { sparsePaths: ['apps'], fromCwd: '/other/apps' },
      },
    );
    const firstContext = enter.mock.calls.find(
      ([context]) => context.config === first,
    )![0];
    const secondContext = enter.mock.calls.find(
      ([context]) => context.config === second,
    )![0];
    await firstContext.recordWorktreeState(state, true);
    await secondContext.recordWorktreeState(null);
    expect(firstRecord).toHaveBeenCalledWith(state, true);
    expect(secondRecord).toHaveBeenCalledWith(null);
    expect(second.getWorktreeSettings()).toBeUndefined();
  });

  // 【補足】テスト名の訳: 「attach は現在の実行ディレクトリを基準にパスを解決するが、プロジェクトの帰属は originalCwd のまま」。
  // すでに worktree 内にいる状態で既存 worktree へ attach する場合、相対パス '../other' は worktree 内の
  // 作業ディレクトリ（launchRoot）基準で解決し、元のプロジェクト（originalCwd）の情報は引き継ぐ。
  it('attach 使用当前运行目录解析路径，项目归属仍为 originalCwd', async () => {
    const prepare = vi
      .spyOn(worktreeSessionService, 'prepare')
      .mockResolvedValue({
        settings,
        created: false,
        preparedForSessionId: 'session-1',
      });
    vi.spyOn(worktreeSessionService, 'enter').mockResolvedValue(settings);
    const config = createConfig({ worktreeSettings: settings });
    config.setTargetDir(settings.worktreeCwd);

    await config.enterWorktree({ kind: 'attach', path: '../other' }, vi.fn());
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ activeWorktreeSettings: settings }),
      {
        kind: 'attach',
        path: '../other',
        originalCwd: settings.originalCwd,
        launchRoot: settings.worktreeCwd,
      },
    );
  });

  // 【補足】テスト名の訳: 「復元は現在のセッションと明示的に渡された Writer を使い、Service の復元結果をそのまま返す」。
  // セッション再開時（restoreWorktree）、再開後のセッション ID と引数で渡した record 関数がサービスに渡り、
  // サービスの結果（例: status 'fallback'＝worktree に戻れず元ディレクトリで継続）が加工されずに返ることを確認する。
  it('恢复使用当前会话和显式 Writer，原样保留 Service 的恢复结果', async () => {
    const restore = vi
      .spyOn(worktreeSessionService, 'restore')
      .mockResolvedValue({
        status: 'fallback',
        pendingCleanup: 'cleanup pending',
      });
    const config = createConfig({ sessionId: 'resumed-session' });
    const record = vi.fn();

    await expect(config.restoreWorktree(state, record)).resolves.toEqual({
      status: 'fallback',
      pendingCleanup: 'cleanup pending',
    });
    expect(restore).toHaveBeenCalledWith(
      {
        config,
        sessionId: 'resumed-session',
        phase: 'restore',
        recordWorktreeState: record,
      },
      state,
    );
  });
});
