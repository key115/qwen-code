/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// 【補足】このファイルの役割: jit-context.ts の discoverJitContext の単体テスト。
// JIT（Just-In-Time）コンテキストとは、エージェントがあるファイルを読んだ「その時点で」、
// そのサブディレクトリにあるコンテキストファイル（QWEN.md 等）や動的スキルを追加で読み込む仕組み。
// tools/read-file.ts などファイルを触るツールから呼ばれる。検証ポイント:
//   1. MemoryContextManager.discoverContext に正しい引数（パス、全ワークスペースルート）を渡す
//   2. 動的スキル探索に正しい入力を渡し、新しいスキルが見つかったら有効化→変更通知の順で行う
//   3. 信頼されていないワークスペースやプロジェクト由来が除外されている場合はスキル探索しない
//   4. どちらの処理が失敗しても例外を投げない（補助的な処理なのでツール本体を失敗させない）

// 【補足】動的スキル探索はファイルシステムを走査する重い処理なのでモックする。既定は「何も追加しなかった（false）」。
// vi.mock は巻き上げられるため、下の import より前に評価されモックが適用される。
vi.mock('../skills/dynamicSkillDiscovery.js', () => ({
  discoverAndRegisterDynamicSkills: vi.fn().mockResolvedValue(false),
}));

import { discoverJitContext } from './jit-context.js';
import { discoverAndRegisterDynamicSkills } from '../skills/dynamicSkillDiscovery.js';
import type { Config } from '../config/config.js';
import type { MemoryContextManager } from '../context/memoryContextManager.js';

describe('jit-context', () => {
  describe('discoverJitContext', () => {
    let mockConfig: Config;
    let mockMemoryContextManager: MemoryContextManager;

    // 【補足】Config の必要なメソッドだけを vi.fn() で用意する。既定は「信頼済みフォルダ・
    // プロジェクト由来のスキル許可・ワークスペースは /app のみ・worktree 設定なし」。
    beforeEach(() => {
      vi.clearAllMocks();
      mockMemoryContextManager = {
        discoverContext: vi.fn().mockResolvedValue(''),
      } as unknown as MemoryContextManager;

      mockConfig = {
        getMemoryContextManager: vi
          .fn()
          .mockReturnValue(mockMemoryContextManager),
        getWorkspaceContext: vi.fn().mockReturnValue({
          getDirectories: vi.fn().mockReturnValue(['/app']),
        }),
        getTargetDir: vi.fn().mockReturnValue('/app'),
        getWorktreeSettings: vi.fn().mockReturnValue(undefined),
        getSkillManager: vi.fn().mockReturnValue({
          hasDynamicSkillDir: vi.fn().mockReturnValue(false),
          addDynamicSkills: vi.fn(),
          activateConditionalSkillsForPaths: vi.fn().mockReturnValue([]),
        }),
        isTrustedFolder: vi.fn().mockReturnValue(true),
        isAgentSourceAllowed: vi.fn().mockReturnValue(true),
        shouldLoadSkillsFromAgentsDirectory: vi.fn().mockReturnValue(true),
        notifySkillsChanged: vi.fn(),
      } as unknown as Config;
    });

    it('should return early when memoryContextManager is undefined', async () => {
      vi.mocked(mockConfig.getMemoryContextManager).mockReturnValue(undefined);

      await discoverJitContext(mockConfig, '/app/src/file.ts');

      expect(mockMemoryContextManager.discoverContext).not.toHaveBeenCalled();
    });

    it('should call memoryContextManager.discoverContext with correct args', async () => {
      await discoverJitContext(mockConfig, '/app/src/file.ts');

      expect(mockMemoryContextManager.discoverContext).toHaveBeenCalledWith(
        '/app/src/file.ts',
        ['/app'],
        undefined,
      );
    });

    // 【補足】コンテキストファイルを探してよい範囲（信頼されたルート）として、ワークスペースの全ディレクトリを渡す。
    // これが無いと、ワークスペース外の QWEN.md まで読み込んでしまう恐れがある。
    it('should pass all workspace directories as trusted roots', async () => {
      vi.mocked(mockConfig.getWorkspaceContext).mockReturnValue({
        getDirectories: vi.fn().mockReturnValue(['/app', '/lib']),
      } as unknown as ReturnType<Config['getWorkspaceContext']>);

      await discoverJitContext(mockConfig, '/app/src/file.ts');

      expect(mockMemoryContextManager.discoverContext).toHaveBeenCalledWith(
        '/app/src/file.ts',
        ['/app', '/lib'],
        undefined,
      );
    });

    it('passes runtime inputs to dynamic skill discovery', async () => {
      await discoverJitContext(mockConfig, '/app/src/file.ts');

      const skillManager = mockConfig.getSkillManager();
      expect(discoverAndRegisterDynamicSkills).toHaveBeenCalledWith({
        accessedPaths: ['/app/src/file.ts'],
        cwd: '/app',
        loadFromAgentsDirectory: true,
        skillManager,
      });
    });

    // 【補足】新しいスキルが見つかった場合、(1) アクセスしたパス（cwd 相対の src/file.ts）に応じて
    // 条件付きスキルを有効化し、(2) その後で notifySkillsChanged により利用側へ変更を通知する。
    // invocationCallOrder（全モック共通の呼び出し通し番号）を比べて、この順序を検証している。
    // 順序が逆だと、通知を受けた側が有効化前の古いスキル一覧を見てしまう。
    it('activates and publishes newly discovered skills to runtime consumers', async () => {
      vi.mocked(discoverAndRegisterDynamicSkills).mockResolvedValueOnce(true);

      await discoverJitContext(mockConfig, '/app/src/file.ts');

      const skillManager = mockConfig.getSkillManager();
      expect(
        skillManager.activateConditionalSkillsForPaths,
      ).toHaveBeenCalledWith(['src/file.ts']);
      expect(mockConfig.notifySkillsChanged).toHaveBeenCalledOnce();
      expect(
        vi.mocked(skillManager.activateConditionalSkillsForPaths).mock
          .invocationCallOrder[0],
      ).toBeLessThan(
        vi.mocked(mockConfig.notifySkillsChanged).mock.invocationCallOrder[0],
      );
    });

    it('does not publish a skill change when JIT discovery adds nothing', async () => {
      await discoverJitContext(mockConfig, '/app/src/file.ts');

      expect(mockConfig.notifySkillsChanged).not.toHaveBeenCalled();
    });

    // 【補足】セキュリティ上の確認。信頼されていないフォルダのスキルを読むと、悪意ある
    // リポジトリのスキル定義がエージェントの挙動を操作できてしまうため探索しない。
    it('does not discover project skills in an untrusted workspace', async () => {
      vi.mocked(mockConfig.isTrustedFolder).mockReturnValue(false);

      await discoverJitContext(mockConfig, '/app/src/file.ts');

      expect(discoverAndRegisterDynamicSkills).not.toHaveBeenCalled();
    });

    it('does not discover project skills when the project source is excluded', async () => {
      vi.mocked(mockConfig.isAgentSourceAllowed).mockReturnValue(false);

      await discoverJitContext(mockConfig, '/app/src/file.ts');

      expect(discoverAndRegisterDynamicSkills).not.toHaveBeenCalled();
      expect(mockConfig.isAgentSourceAllowed).toHaveBeenCalledWith('project');
    });

    // 【補足】実装は Promise.allSettled で 2 つの処理を並行実行し、失敗を握りつぶす。
    // `resolves.toBeUndefined()` は「Promise が reject されずに undefined で解決する」ことの検証。
    it('should not throw when discoverContext throws', async () => {
      vi.mocked(mockMemoryContextManager.discoverContext).mockRejectedValue(
        new Error('Permission denied'),
      );

      await expect(
        discoverJitContext(mockConfig, '/app/src/file.ts'),
      ).resolves.toBeUndefined();
    });

    it('should not throw when dynamic skill discovery throws', async () => {
      vi.mocked(discoverAndRegisterDynamicSkills).mockRejectedValueOnce(
        new Error('Permission denied'),
      );

      await expect(
        discoverJitContext(mockConfig, '/app/src/file.ts'),
      ).resolves.toBeUndefined();
    });
  });
});
