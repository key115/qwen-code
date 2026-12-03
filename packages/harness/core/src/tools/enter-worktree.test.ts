/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: enter-worktree.ts の EnterWorktreeTool のテスト。
// このツールはモデルが git worktree（同じリポジトリの別ブランチを別ディレクトリに展開したもの）を作成、
// または既存の worktree に入り、以降のセッションの作業ディレクトリをそこへ切り替えるためのもの。
// 実処理は services/worktreeSessionService.ts の 2 段階:
//   1. prepare(): worktree の作成（kind: 'create'）または既存への接続（kind: 'attach'）の準備
//   2. enter(): セッションの cwd 切り替えと状態の記録（recordWorktreeState でトランスクリプトに保存）
// テストでは prepare / enter を vi.spyOn でモックし、ツールが正しい引数で呼び、結果を正しい文言で返すかを確認する。
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import type { Config } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import type {
  PreparedWorktree,
  WorktreeSettings,
} from '../services/worktree/contracts.js';
import type { WorktreeSessionContext } from '../services/worktreeSessionService.js';
import { worktreeSessionService } from '../services/worktreeSessionService.js';
import { EnterWorktreeTool } from './enter-worktree.js';

describe('EnterWorktreeTool', () => {
  let config: Config;
  let prepare: MockInstance<typeof worktreeSessionService.prepare>;
  let enter: MockInstance<typeof worktreeSessionService.enter>;
  let recordWorktreeState: ReturnType<typeof vi.fn>;

  // 【補足】worktree の設定のテスト用データ。元の cwd が /repo/apps/desktop（リポジトリのサブディレクトリ）なので、
  // worktree 内でも同じ相対位置（.../feature/apps/desktop）を worktreeCwd にする。
  // lifecycle: 'owner' はこのセッションが作成した（＝終了時に削除してよい）worktree であることを表す。
  const settings: WorktreeSettings = {
    name: 'feature',
    path: '/repo/.qwen/worktrees/feature',
    worktreeCwd: '/repo/.qwen/worktrees/feature/apps/desktop',
    baseSha: 'abc123',
    lifecycle: 'owner',
    originalCwd: '/repo/apps/desktop',
    worktreeBranch: 'worktree-feature',
    originalBranch: 'main',
    originalHeadCommit: 'abc123',
    sessionId: 'session-1',
  };

  const prepared: PreparedWorktree = {
    settings,
    created: true,
    preparedForSessionId: 'session-1',
  };

  // 【補足】既定では「worktree に入っていない（getWorktreeSettings が undefined）」状態にする。
  // registerSessionRuntimeBinding で、ランタイム側（実行中のセッション）が提供するコールバックを差し込んでいる。
  beforeEach(() => {
    prepare = vi
      .spyOn(worktreeSessionService, 'prepare')
      .mockResolvedValue(prepared);
    enter = vi
      .spyOn(worktreeSessionService, 'enter')
      .mockResolvedValue(settings);
    recordWorktreeState = vi.fn().mockResolvedValue(undefined);
    config = makeFakeConfig({
      sessionId: 'session-1',
      targetDir: process.cwd(),
      cwd: '/repo/apps/desktop',
    });
    config.setTargetDir('/repo/apps/desktop');
    vi.spyOn(config, 'getWorktreeSettings').mockReturnValue(undefined);
    config.registerSessionRuntimeBinding({
      refreshRuntimeContext: vi.fn(),
      recordWorktreeState,
    });
  });

  afterEach(async () => {
    await config.dispose();
    vi.restoreAllMocks();
  });

  function buildTool(): EnterWorktreeTool {
    return new EnterWorktreeTool(config);
  }

  // 【補足】既に worktree に入っている状態で name 指定の新規作成をしようとすると拒否し、prepare も呼ばない。
  it('refuses a second named worktree while one is active', async () => {
    vi.mocked(config.getWorktreeSettings).mockReturnValue(settings);

    const result = await buildTool()
      .build({ name: 'other' })
      .execute(new AbortController().signal);

    expect(result.llmContent).toContain('Already in a worktree session');
    expect(prepare).not.toHaveBeenCalled();
  });

  // 【補足】name（新規作成）と path（既存 worktree に入る）は排他。両方指定は build() 時の検証エラーになる。
  it('rejects name and path together', () => {
    expect(() =>
      buildTool().build({ name: 'feature', path: '/repo/existing' }),
    ).toThrow(/at most one of name or path/i);
  });

  it('rejects an empty existing-worktree path', () => {
    expect(() => buildTool().build({ path: '   ' })).toThrow(
      /worktree path must not be empty/i,
    );
  });

  // 【補足】name 指定時の正常系。prepare に kind: 'create' と元の cwd を渡し、続けて enter を phase: 'runtime' で呼ぶ。
  // enter に渡したコンテキストの recordWorktreeState を呼ぶと、ランタイム側のコールバックに委譲されることも確認する。
  // 結果には worktree のパスとブランチが toolUseResult として含まれる。
  it('routes a named worktree through prepare and immediate enter', async () => {
    const result = await buildTool()
      .build({ name: 'feature' })
      .execute(new AbortController().signal);

    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'session-1' }),
      {
        kind: 'create',
        name: 'feature',
        originalCwd: '/repo/apps/desktop',
        projectRoot: '/repo/apps/desktop',
        options: expect.objectContaining({ fromCwd: '/repo/apps/desktop' }),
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
    const context = enter.mock.calls[0][0] as WorktreeSessionContext;
    await expect(context.recordWorktreeState?.(null)).resolves.toBeUndefined();
    expect(recordWorktreeState).toHaveBeenCalledWith(null);
    expect(result.llmContent).toContain('Created worktree');
    expect(result.toolUseResult).toMatchObject({
      worktreePath: settings.path,
      worktreeBranch: settings.worktreeBranch,
    });
  });

  // 【補足】既に別の worktree（old）に入った状態から、path 指定で既存の worktree に切り替える場合:
  // - prepare には現在の worktree の cwd ではなく、元のプロジェクトディレクトリ（originalCwd）を渡す
  //   （worktree の中から更に相対位置を計算すると二重にずれるため）
  // - 既存 worktree への接続（lifecycle: 'attached'）は自分が作ったものではないので「削除しない」と伝える
  it('uses the original project directory when switching from an active worktree', async () => {
    const active = {
      ...settings,
      name: 'old',
      path: '/repo/.qwen/worktrees/old',
      worktreeCwd: '/repo/.qwen/worktrees/old/apps/desktop',
    };
    vi.mocked(config.getWorktreeSettings).mockReturnValue(active);
    const attached = {
      ...settings,
      lifecycle: 'attached' as const,
      sessionId: undefined,
      enteredExisting: true,
    };
    prepare.mockResolvedValue({
      ...prepared,
      settings: attached,
      created: false,
    });
    enter.mockResolvedValue(attached);

    const result = await buildTool()
      .build({ path: '/repo/.qwen/worktrees/feature' })
      .execute(new AbortController().signal);

    expect(prepare).toHaveBeenCalledWith(
      expect.objectContaining({ activeWorktreeSettings: active }),
      {
        kind: 'attach',
        path: '/repo/.qwen/worktrees/feature',
        originalCwd: '/repo/apps/desktop',
        launchRoot: '/repo/apps/desktop',
      },
    );
    expect(result.llmContent).toContain('Entered worktree');
    expect(result.llmContent).toContain('will never remove it');
    expect(result.llmContent).toContain(active.path);
  });

  // 【補足】同名 worktree が既に存在して再利用した場合（created: false）は「resumed existing worktree」と伝える。
  it('keeps the existing resumed-worktree wording', async () => {
    prepare.mockResolvedValue({ ...prepared, created: false });

    const result = await buildTool()
      .build({ name: 'feature' })
      .execute(new AbortController().signal);

    expect(result.llmContent).toContain('resumed existing worktree');
  });

  // 【補足】フック（ユーザー定義スクリプト）で worktree を作る方式の場合は、その旨（hook-based）を伝える。
  it('keeps the hook-based wording', async () => {
    const hookSettings = { ...settings, hookBased: true };
    prepare.mockResolvedValue({ ...prepared, settings: hookSettings });
    enter.mockResolvedValue(hookSettings);

    const result = await buildTool()
      .build({ name: 'feature' })
      .execute(new AbortController().signal);

    expect(result.llmContent).toContain('hook-based');
  });

  // 【補足】enter 自体は完了したが警告（entryWarning）がある場合、失敗扱いにはせず警告文だけを添える。
  // 失敗として返すと、実際には切り替わっているのにモデルが再試行してしまうため。
  it('reports a committed entry warning without returning a false failure', async () => {
    enter.mockResolvedValue({
      ...settings,
      entryWarning: 'Ownership recovery is still pending.',
    });

    const result = await buildTool()
      .build({ name: 'feature' })
      .execute(new AbortController().signal);

    expect(result.error).toBeUndefined();
    expect(result.llmContent).toContain(
      'Warning: Ownership recovery is still pending.',
    );
  });

  // 【補足】name 省略時は「単語-単語-英数字4桁」形式のランダムな名前を生成して新規作成する。
  it('generates a random slug when no name is provided', async () => {
    const result = await buildTool()
      .build({})
      .execute(new AbortController().signal);

    expect(prepare).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        kind: 'create',
        name: expect.stringMatching(/^[a-z]+-[a-z]+-[a-z0-9]{4}$/),
      }),
    );
    expect(result.error).toBeUndefined();
  });

  // 【補足】prepare が例外を投げた場合、エラー内容をモデル向けテキストに含め、error.type を 'execution_failed' にする。
  it('returns the existing error shape when prepare fails', async () => {
    prepare.mockRejectedValue(new Error('disk full'));

    const result = await buildTool()
      .build({ name: 'feature' })
      .execute(new AbortController().signal);

    expect(result.llmContent).toContain('Error creating or entering worktree');
    expect(result.llmContent).toContain('disk full');
    expect(result.error).toMatchObject({ type: 'execution_failed' });
  });

  // 【補足】prepare は成功しても enter が失敗したら、成功メッセージ（Created worktree at）を返してはいけない。
  it('does not return success when enter fails', async () => {
    enter.mockRejectedValue(new Error('transcript write failed'));

    const result = await buildTool()
      .build({ name: 'feature' })
      .execute(new AbortController().signal);

    expect(result.llmContent).toContain('transcript write failed');
    expect(result.llmContent).not.toContain('Created worktree at');
    expect(result.error).toMatchObject({ type: 'execution_failed' });
  });
});
