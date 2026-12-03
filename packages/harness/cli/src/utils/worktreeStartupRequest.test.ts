/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: worktreeStartupRequest.ts のユニットテスト。
// git worktree（同じリポジトリを別ディレクトリに追加チェックアウトしたもの）を起動時に使う要求の
//   - 解釈（resolveWorktreeStartupRequest: CLI 指定や親プロセスから継承した環境変数を読む）
//   - 適用（applyWorktreeStartupRequest: 実際に worktree を準備して作業ディレクトリを切り替える）
// を検証する。本体の主な呼び出し元は startup/startupWorkspace.ts と ui/hooks/useSessionResume.ts。
// 多くのテストは core の worktreeSessionService や Config のメソッドをスパイで差し替え、
// 「どの引数で呼ばれたか」を確認する。1 件だけ本物の git リポジトリを一時作成して結合的に確認する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  ENV_WORKTREE_HANDLED,
  ENV_WORKTREE_INFO,
  makeFakeConfig,
  worktreeSessionService,
  type Config,
} from '@qwen-code/core';
import {
  applyWorktreeStartupRequest,
  resolveWorktreeStartupRequest,
} from './worktreeStartupRequest.js';

describe('worktreeStartupRequest', () => {
  const configs: Config[] = [];

  // 【補足】テスト用 Config を作るヘルパー。targetDir を指定値（既定 '/'）に設定し、
  // セッション実行時バインディング（実行時コンテキスト更新・worktree 状態記録）をダミーで登録する。
  // 作成した Config は afterEach で dispose（後始末）するため配列に覚えておく。
  function createConfig(options: Parameters<typeof makeFakeConfig>[0] = {}) {
    const config = makeFakeConfig({ ...options, targetDir: process.cwd() });
    config.setTargetDir(options.targetDir ?? '/');
    config.registerSessionRuntimeBinding({
      refreshRuntimeContext: vi.fn(),
      recordWorktreeState: vi.fn(),
    });
    configs.push(config);
    return config;
  }

  afterEach(async () => {
    await Promise.all(configs.splice(0).map((config) => config.dispose()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // 【補足】resolve は「要求をデータとして返すだけ」で、process.chdir() のような副作用を起こさないこと。
  // 実際の移動は後段の apply で行う設計（起動処理の順序を制御しやすくするため）。
  it('keeps an explicit request as data without changing cwd', () => {
    const chdir = vi.spyOn(process, 'chdir');
    const request = resolveWorktreeStartupRequest({
      requestedName: 'feature',
      originalCwd: '/repo/apps/desktop',
    });

    expect(request).toEqual({
      kind: 'create',
      name: 'feature',
      originalCwd: '/repo/apps/desktop',
    });
    expect(chdir).not.toHaveBeenCalled();
    chdir.mockRestore();
  });

  // 【補足】worktree 指定も継承情報も無い通常起動では undefined（worktree を使わない）。
  it('returns no request for an ordinary startup', () => {
    expect(
      resolveWorktreeStartupRequest({
        requestedName: undefined,
        originalCwd: '/repo/apps/desktop',
      }),
    ).toBeUndefined();
  });

  // 【補足】worktree 名として PR/MR 参照（#42、GitHub の PR URL、GitLab の MR URL）を渡すと、
  // worktree 名は 'pr-42' に正規化され、PR 番号 42 が作成オプションに渡されること（レビュー用チェックアウト）。
  // 単なる '42' は PR 参照とはみなさず、名前 '42'・PR 番号なしになる。
  it.each([
    ['#42', 'pr-42', 42],
    ['https://github.com/team/repo/pull/42', 'pr-42', 42],
    ['https://gitlab.com/team/repo/-/merge_requests/42', 'pr-42', 42],
    ['42', '42', undefined],
  ])(
    'prepares CLI review reference %s with its review ref',
    async (name, slug, prNumber) => {
      const config = createConfig({ sessionId: 'review-session' });
      const enter = vi
        .spyOn(config, 'enterWorktree')
        .mockResolvedValue({} as Awaited<ReturnType<Config['enterWorktree']>>);
      await applyWorktreeStartupRequest(config, {
        kind: 'create',
        name,
        originalCwd: config.getProjectRoot(),
      });
      expect(enter).toHaveBeenCalledWith(
        expect.objectContaining({
          name: slug,
        }),
        undefined,
      );
      expect(
        enter.mock.calls[0]?.[0].kind === 'create' &&
          enter.mock.calls[0][0].options?.prNumber,
      ).toBe(prNumber);
    },
  );

  // 【補足】別の worktree 内（.qwen/worktrees/old/...）から再開した場合でも、新しい worktree の作成元は
  // 起動ディレクトリではなく、セッション本来のプロジェクトルート（getSessionArtifactProjectRoot）であること。
  // prepare（作成準備）→ enter（作業ディレクトリ切り替え、phase: 'runtime'）の順で正しい引数が渡るかを確認する。
  // また作成後は resolve に継承情報が残らない（次回起動で誤って復元しない）ことも確認している。
  it('creates from the stable session root after resuming from another checkout', async () => {
    const launchCwd = '/repo/.qwen/worktrees/old/apps/desktop';
    const settings = {
      name: 'feature',
      path: '/repo/.qwen/worktrees/feature',
      worktreeCwd: '/repo/.qwen/worktrees/feature/apps/desktop',
      baseSha: 'abc123',
      lifecycle: 'owner' as const,
      originalCwd: '/repo/apps/desktop',
      sessionId: 'session-1',
    };
    const prepared = {
      settings,
      created: true,
      preparedForSessionId: 'session-1',
    };
    const prepare = vi
      .spyOn(worktreeSessionService, 'prepare')
      .mockResolvedValue(prepared);
    const enter = vi
      .spyOn(worktreeSessionService, 'enter')
      .mockResolvedValue(settings);
    const config = createConfig({
      sessionId: 'session-1',
      targetDir: launchCwd,
      worktree: { baseRef: 'head' },
    });
    vi.spyOn(config, 'getSessionArtifactProjectRoot').mockReturnValue(
      '/repo/apps/desktop',
    );

    await expect(
      applyWorktreeStartupRequest(config, {
        kind: 'create',
        name: 'feature',
        originalCwd: launchCwd,
      }),
    ).resolves.toEqual({ ...settings, created: true });
    expect(
      resolveWorktreeStartupRequest({
        requestedName: undefined,
        originalCwd: settings.originalCwd,
      }),
    ).toBeUndefined();
    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1' }),
      {
        kind: 'create',
        name: 'feature',
        originalCwd: '/repo/apps/desktop',
        projectRoot: '/repo/apps/desktop',
        options: {
          baseRef: 'head',
          fromCwd: '/repo/apps/desktop',
        },
      },
    );
    expect(enter).toHaveBeenCalledWith(
      expect.objectContaining({
        config,
        sessionId: 'session-1',
        phase: 'runtime',
        recordWorktreeState: expect.any(Function),
      }),
      prepared,
    );
  });

  // 【補足】worktree 作成・cwd 変更のライフサイクルフック（ユーザー定義のフック処理）は
  // サービス側（worktreeSessionService）で発火済みなので、ここで二重に発火させないこと。
  it('does not replay lifecycle hooks after the service has entered a worktree', async () => {
    const settings = {
      name: 'feature',
      path: '/repo/.qwen/worktrees/feature',
      worktreeCwd: '/repo/.qwen/worktrees/feature/apps/desktop',
      baseSha: 'abc123',
      lifecycle: 'owner' as const,
      originalCwd: '/repo/apps/desktop',
      sessionId: 'session-1',
    };
    vi.spyOn(worktreeSessionService, 'prepare').mockResolvedValue({
      settings,
      created: true,
      preparedForSessionId: 'session-1',
    });
    vi.spyOn(worktreeSessionService, 'enter').mockResolvedValue(settings);
    const hookSystem = {
      getRegistry: () => ({ getHooksForEvent: () => [] }),
      fireWorktreeCreateEvent: vi.fn().mockResolvedValue(undefined),
      fireCwdChangedEvent: vi.fn().mockResolvedValue(undefined),
    };
    const config = createConfig({
      sessionId: 'session-1',
      targetDir: '/repo/apps/desktop',
    });
    vi.spyOn(config, 'getHookSystem').mockReturnValue(
      hookSystem as unknown as ReturnType<Config['getHookSystem']>,
    );

    await applyWorktreeStartupRequest(config, {
      kind: 'create',
      name: 'feature',
      originalCwd: '/repo/apps/desktop',
    });

    expect(hookSystem.fireWorktreeCreateEvent).not.toHaveBeenCalled();
    expect(hookSystem.fireCwdChangedEvent).not.toHaveBeenCalled();
  });

  // 【補足】準備に失敗したら握りつぶさず、呼び出し元へ例外を伝播すること（起動を中断させるため）。
  it('propagates a worktree preparation failure', async () => {
    vi.spyOn(worktreeSessionService, 'prepare').mockRejectedValue(
      new Error('prepare failed'),
    );
    const config = createConfig({
      sessionId: 'session-1',
      targetDir: '/repo/apps/desktop',
    });

    await expect(
      applyWorktreeStartupRequest(config, {
        kind: 'create',
        name: 'feature',
        originalCwd: '/repo/apps/desktop',
      }),
    ).rejects.toThrow('prepare failed');
  });

  // 【補足】親から「worktree 処理済み」（ENV_WORKTREE_HANDLED=1）と伝えられたのに、情報
  // （ENV_WORKTREE_INFO）が無い・JSON として壊れている・必須項目が無い場合は、明示的な worktree 指定を
  // 黙って無視するのではなく例外にすること（誤ったディレクトリで作業してしまう事故を防ぐ）。
  it.each([undefined, '{invalid', '{}'])(
    'rejects unusable inherited state instead of silently dropping an explicit worktree request: %s',
    (serialized) => {
      vi.stubEnv(ENV_WORKTREE_HANDLED, '1');
      vi.stubEnv(ENV_WORKTREE_INFO, serialized);
      expect(() =>
        resolveWorktreeStartupRequest({
          requestedName: 'feature',
          originalCwd: '/repo',
        }),
      ).toThrow(/inherited worktree/i);
    },
  );

  // 【補足】有効な継承情報があれば、子プロセス側の worktree 指定（'ignored-child-request'）より優先して
  // 'restore-inherited' 要求を返すこと。lifecycle: 'attached' は「自分が作った worktree ではなく、
  // 既存のものに参加しているだけ」（終了時に削除しない）ことを表す。
  it('treats inherited worktree environment as attached restore data', () => {
    vi.stubEnv(ENV_WORKTREE_HANDLED, '1');
    vi.stubEnv(
      ENV_WORKTREE_INFO,
      JSON.stringify({
        name: 'feature',
        path: '/repo/.qwen/worktrees/feature',
        worktreeCwd: '/repo/.qwen/worktrees/feature/apps/desktop',
        baseSha: 'abc123',
        originalCwd: '/repo/apps/desktop',
        worktreeBranch: 'worktree-feature',
      }),
    );

    expect(
      resolveWorktreeStartupRequest({
        requestedName: 'ignored-child-request',
        originalCwd: '/repo/.qwen/worktrees/feature/apps/desktop',
      }),
    ).toEqual({
      kind: 'restore-inherited',
      state: expect.objectContaining({
        originalCwd: '/repo/apps/desktop',
        worktreePath: '/repo/.qwen/worktrees/feature',
        worktreeCwd: '/repo/.qwen/worktrees/feature/apps/desktop',
        lifecycle: 'attached',
      }),
    });
  });

  // 【補足】旧形式の継承情報（worktreeCwd 項目なし）からでも、元の作業ディレクトリ（repo/apps/desktop）に
  // 対応する worktree 内のサブディレクトリ（checkout/apps/desktop）を復元できること。
  // 手順: 1) 一時ディレクトリに git init・空コミット・git worktree add で本物の worktree を作る
  //       2) 継承用の環境変数を設定して resolve → apply
  //       3) 作業ディレクトリ・セッションのプロジェクトルート・記録された状態を確認
  // finally で Config の破棄と一時ディレクトリ削除を必ず行う。
  it('restores the project subdirectory from inherited legacy state without worktreeCwd', async () => {
    const tempRoot = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'inherited-worktree-')),
    );
    const repoRoot = path.join(tempRoot, 'repo');
    const originalCwd = path.join(repoRoot, 'apps', 'desktop');
    const worktreePath = path.join(tempRoot, 'checkout');
    const expectedCwd = path.join(worktreePath, 'apps', 'desktop');
    let config: Config | undefined;
    try {
      await fs.mkdir(originalCwd, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], {
        cwd: repoRoot,
        stdio: 'ignore',
      });
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Test',
          '-c',
          'user.email=test@example.invalid',
          'commit',
          '--allow-empty',
          '-m',
          'initial',
        ],
        { cwd: repoRoot, stdio: 'ignore' },
      );
      execFileSync('git', ['worktree', 'add', '--detach', worktreePath], {
        cwd: repoRoot,
        stdio: 'ignore',
      });
      await fs.mkdir(expectedCwd, { recursive: true });
      vi.stubEnv(ENV_WORKTREE_HANDLED, '1');
      vi.stubEnv(
        ENV_WORKTREE_INFO,
        JSON.stringify({ name: 'feature', path: worktreePath, originalCwd }),
      );
      const request = resolveWorktreeStartupRequest({
        requestedName: undefined,
        originalCwd,
      });
      expect(request).toBeDefined();
      config = makeFakeConfig({
        sessionId: 'inherited-session',
        targetDir: originalCwd,
        cwd: originalCwd,
        acpMode: true,
      });
      const record = vi.fn();

      await applyWorktreeStartupRequest(config, request!, {
        record,
      });

      expect(config.getWorkingDir()).toBe(expectedCwd);
      expect(config.getSessionArtifactProjectRoot()).toBe(originalCwd);
      expect(record).toHaveBeenLastCalledWith(
        expect.objectContaining({
          worktreeCwd: expectedCwd,
          lifecycle: 'attached',
        }),
      );
    } finally {
      await config?.dispose();
      await fs.rm(tempRoot, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  // 【補足】継承情報は 1 回適用したら消費され（環境変数から取り除かれ）、その後の resolve
  // （このプロセスから起動される子セッション）には引き継がれないこと。
  // 引き継がれると、子が新しい worktree を作りたくても古い worktree に戻されてしまう。
  it('consumes inherited startup state without forwarding it to subsequent child sessions', async () => {
    vi.stubEnv(ENV_WORKTREE_HANDLED, '1');
    vi.stubEnv(
      ENV_WORKTREE_INFO,
      JSON.stringify({
        name: 'old',
        path: '/old-worktree',
        originalCwd: '/repo',
      }),
    );
    const request = resolveWorktreeStartupRequest({
      requestedName: undefined,
      originalCwd: '/old-worktree',
    })!;
    const config = createConfig({ sessionId: 'session-1' });
    vi.spyOn(config, 'restoreWorktree').mockResolvedValue({
      status: 'fallback',
    });
    await applyWorktreeStartupRequest(config, request);
    expect(
      resolveWorktreeStartupRequest({
        requestedName: 'new',
        originalCwd: '/repo',
      }),
    ).toEqual({
      kind: 'create',
      name: 'new',
      originalCwd: '/repo',
    });
    expect(
      resolveWorktreeStartupRequest({
        requestedName: undefined,
        originalCwd: '/repo',
      }),
    ).toBeUndefined();
  });

  // 【補足】セッション永続化が無効（sessionPersistence: false）だと worktree 状態を記録できないため、
  // worktree の作成などの副作用を起こす前にエラーにすること。
  it('refuses startup worktrees without persistence before invoking lifecycle side effects', async () => {
    const config = createConfig({
      sessionId: 'session-1',
      sessionPersistence: false,
    });
    const enter = vi.spyOn(config, 'enterWorktree');
    await expect(
      applyWorktreeStartupRequest(config, {
        kind: 'create',
        name: 'feature',
        originalCwd: '/repo',
      }),
    ).rejects.toThrow(/persistence/);
    expect(enter).not.toHaveBeenCalled();
  });

  // 【補足】再開済みのランタイムから適用する場合、options.record（呼び出し元が渡した即時書き込み関数）が
  // enter に渡す recordWorktreeState の中で使われること。recordWorktreeState(null) を呼ぶと record(null) が
  // 呼ばれることで、記録処理が差し替わっていることを確認している。
  it('uses immediate writer persistence when a resumed runtime applies the request', async () => {
    const settings = {
      name: 'new',
      path: '/repo/.qwen/worktrees/new',
      worktreeCwd: '/repo/.qwen/worktrees/new/apps/desktop',
      baseSha: 'abc123',
      lifecycle: 'owner' as const,
      originalCwd: '/repo/apps/desktop',
      sessionId: 'session-1',
    };
    vi.spyOn(worktreeSessionService, 'prepare').mockResolvedValue({
      settings,
      created: true,
      preparedForSessionId: 'session-1',
    });
    const enter = vi
      .spyOn(worktreeSessionService, 'enter')
      .mockResolvedValue(settings);
    const config = createConfig({
      sessionId: 'session-1',
      targetDir: '/repo/apps/desktop',
    });
    const record = vi.fn().mockResolvedValue(undefined);

    await applyWorktreeStartupRequest(
      config,
      {
        kind: 'create',
        name: 'new',
        originalCwd: '/repo/apps/desktop',
      },
      { record },
    );

    expect(enter).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: 'runtime',
        recordWorktreeState: expect.any(Function),
      }),
      expect.objectContaining({ settings }),
    );
    const context = enter.mock.calls[0]?.[0] as {
      recordWorktreeState: (state: null) => Promise<void>;
    };
    await context.recordWorktreeState(null);
    expect(record).toHaveBeenCalledWith(null);
  });
});
