/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: enter-plan-mode.ts の EnterPlanModeTool（モデルが自らプランモードに入るツール）のテスト。
// プランモードは「コードを変更せず、調査と計画（plan ファイル作成）だけを行う」モードで、
// 終了は exit-plan-mode.ts の ExitPlanModeTool（ユーザー承認付き）で行う。
// このツールは planStateManager.enter() で状態を切り替え、plan 保存用ディレクトリを作成し、
// notifyPlanStateChanged('model_tool') で UI 等に「モデルのツール呼び出しで切り替わった」ことを通知する。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EnterPlanModeTool } from './enter-plan-mode.js';
import type { Config } from '../config/config.js';
import fs from 'node:fs';

// 【補足】node:fs をモックし、existsSync / mkdirSync だけを vi.fn() に差し替える（他は本物を使う）。
// 実際のディスクにディレクトリを作らずに「mkdirSync が呼ばれたか」を検証するため。
// `import fs from 'node:fs'`（default import）と名前付き import の両方に効くよう、default 側も差し替えている。
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    default: {
      // @ts-expect-error - Property 'default' does not exist on type 'typeof import("node:fs")'
      ...actual.default,
      existsSync: vi.fn(),
      mkdirSync: vi.fn(),
    },
    existsSync: vi.fn(),
    mkdirSync: vi.fn(),
  };
});

describe('EnterPlanModeTool', () => {
  let tool: EnterPlanModeTool;
  let mockConfig: Partial<Config>;

  // 【補足】Config は必要なメソッドだけを持つモック（Partial<Config>）で作る。
  // 既定は「通常モード（default）で、まだプランモードではない」状態。
  beforeEach(() => {
    mockConfig = {
      getPermissionMode: vi.fn().mockReturnValue('default'),
      isPlanMode: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('test-session'),
      storage: {
        getPlansDir: vi.fn().mockReturnValue('/mock/plans/dir'),
      } as unknown as Config['storage'],
      planStateManager: {
        enter: vi.fn(),
        getPlanFilePath: vi
          .fn()
          .mockReturnValue('/mock/plans/dir/test-slug.md'),
      } as unknown as Config['planStateManager'],
      notifyPlanStateChanged: vi.fn(),
      resetPreApprovedPrompts: vi.fn(),
    };
    tool = new EnterPlanModeTool(mockConfig as Config);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('execute', () => {
    it('should enter Plan state and report the model tool trigger', async () => {
      const invocation = tool.build({});

      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.planStateManager?.enter).toHaveBeenCalledOnce();
      expect(mockConfig.notifyPlanStateChanged).toHaveBeenCalledWith(
        'model_tool',
      );
      expect(result.llmContent).toContain('Entered plan mode');
      expect(result.returnDisplay).toBe('Switching to Plan mode');
    });

    it('should create plans directory', async () => {
      const invocation = tool.build({});

      await invocation.execute(new AbortController().signal);

      expect(fs.mkdirSync).toHaveBeenCalledWith('/mock/plans/dir', {
        recursive: true,
      });
    });

    it('should include optional reason in output display', async () => {
      const reason = 'Design new database schema';
      const invocation = tool.build({ reason });

      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.planStateManager?.enter).toHaveBeenCalledOnce();
      expect(result.llmContent).toContain('Entered plan mode');
      expect(result.llmContent).toContain(reason);
      expect(result.returnDisplay).toContain(reason);
    });

    // 【補足】既にプランモードなら状態遷移も通知もせず「Already in plan mode」を返す（冪等: 何度呼んでも結果が同じ）。
    // 二重に enter() すると状態管理や UI 通知が重複してしまうため。
    it('should return idempotent message when already in plan mode', async () => {
      mockConfig.isPlanMode = vi.fn().mockReturnValue(true);
      const invocation = tool.build({});

      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.planStateManager?.enter).not.toHaveBeenCalled();
      expect(mockConfig.notifyPlanStateChanged).not.toHaveBeenCalled();
      expect(result.llmContent).toContain('Already in plan mode');
      expect(result.returnDisplay).toBe('Already in plan mode.');
    });
  });

  describe('validateToolParams', () => {
    it('should allow empty params', () => {
      const result = tool.validateToolParams({});
      expect(result).toBeNull();
    });

    it('should allow reason param', () => {
      const result = tool.validateToolParams({ reason: 'test' });
      expect(result).toBeNull();
    });
  });
});
