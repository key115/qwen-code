/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: exit-plan-mode.ts の ExitPlanModeTool のテスト。
// プランモード（調査と計画だけを行い、コードを変更しないモード）で作った plan ファイルをユーザーに見せ、
// 承認されたらプランモードを抜けて実装に進むためのツール。enter-plan-mode.ts と対になる。
// approved / feedback は、確認ダイアログ（権限パイプライン）でのユーザーの判断がツール引数として渡される想定【推測】。
// 主な検証内容:
// - 承認/却下時に返す文言と toolUseResult（plan 本文、status、filePath、feedback）
// - プランモード外での呼び出し拒否（build 時の検証エラーとエラー分類データ）
// - サブエージェントに束縛（bindSubagentContext）した場合は、グローバルな Config ではなく
//   そのサブエージェント専用のプラン状態だけを操作すること
// 実ファイルを一時ディレクトリに書き、plan ファイルの読み取りは本物の fs で行う。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ExitPlanModeTool } from './exit-plan-mode.js';
import path from 'node:path';
import type { Config } from '../config/config.js';
import * as fs from 'node:fs';
import os from 'node:os';
import { validatePlanPath } from '../utils/planUtils.js';

describe('ExitPlanModeTool', () => {
  let tool: ExitPlanModeTool;
  let mockConfig: Partial<Config>;
  let tempRootDir: string;
  let mockPlansDir: string;
  /** The plan file path that the mock planStateManager returns. （モックの planStateManager が返す plan ファイルのパス） */
  let defaultPlanFilePath: string;

  const SESSION_ID = 'test-session-123';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();

    tempRootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'exit-plan-test-')),
    );
    const plansDirRaw = path.join(tempRootDir, 'plans');
    fs.mkdirSync(plansDirRaw, { recursive: true });
    mockPlansDir = fs.realpathSync(plansDirRaw);

    // Default plan file the mock planStateManager will return.
    // モックの planStateManager が返す既定の plan ファイル。
    defaultPlanFilePath = path.join(mockPlansDir, 'test-plan.md');

    // 【補足】既定は「プランモード中（isPlanMode: true）・通常の権限モード・対話モード」の Config モック。
    mockConfig = {
      getTargetDir: vi.fn().mockReturnValue(tempRootDir),
      setPermissionMode: vi.fn(),
      setApprovedPlanPath: vi.fn(),
      getSessionId: vi.fn().mockReturnValue(SESSION_ID),
      getPermissionMode: vi.fn().mockReturnValue('default'),
      isPlanMode: vi.fn().mockReturnValue(true),
      storage: {
        getPlansDir: vi.fn().mockReturnValue(mockPlansDir),
      } as unknown as Config['storage'],
      planStateManager: {
        getPlanFilePath: vi.fn().mockReturnValue(defaultPlanFilePath),
        exit: vi.fn(),
      } as unknown as Config['planStateManager'],
      notifyPlanStateChanged: vi.fn(),
      isInteractive: vi.fn().mockReturnValue(true),
    };
    tool = new ExitPlanModeTool(mockConfig as Config);
  });

  afterEach(() => {
    if (fs.existsSync(tempRootDir)) {
      fs.rmSync(tempRootDir, { recursive: true, force: true });
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Write content to the default plan file and return its path. （既定の plan ファイルに内容を書き、そのパスを返す） */
  const writePlanFile = (content: string): string => {
    fs.writeFileSync(defaultPlanFilePath, content);
    return defaultPlanFilePath;
  };

  describe('execute — direct (permission pipeline)', () => {
    // 【補足】startGoal: true で承認された場合、GoalManager に「承認済みプランを実行する」というゴールを設定する。
    // plan が空白だけでもゴールは作られ、ゴール起動失敗の文言が出ないことを確認する。%j は引数を JSON 形式でテスト名に埋め込む。
    it.each(['# Plan', '   '])(
      'creates a Goal on the supplied Config for plan %j',
      async (content) => {
        const setGoal = vi.fn();
        mockConfig.getGoalManager = vi.fn().mockReturnValue({ setGoal });
        writePlanFile(content);
        const result = await tool
          .build({ approved: true, startGoal: true })
          .execute(new AbortController().signal);
        expect(setGoal).toHaveBeenCalledWith({
          objective: `Execute the approved plan from ${defaultPlanFilePath}`,
        });
        expect(result.toolUseResult).toMatchObject({ status: 'approved' });
        expect(result.returnDisplay).not.toContain('Goal loop activation failed');
      },
    );

    // 【補足】承認時: 権限モードは変更せず、プラン状態変更を 'review_approved' として通知し、
    // 承認済みプランのパスを Config に記録する（後で実装中に参照できるように）。
    it('should approve with DEFAULT mode after an explicit review decision', async () => {
      writePlanFile('# Content');
      const invocation = tool.build({ approved: true });

      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('approved');
      expect(result.returnDisplay).toContain('Plan approved');
      expect(mockConfig.setPermissionMode).not.toHaveBeenCalled();
      expect(mockConfig.notifyPlanStateChanged).toHaveBeenCalledWith(
        'review_approved',
      );
      expect(mockConfig.setApprovedPlanPath).toHaveBeenCalledWith(
        defaultPlanFilePath,
      );
    });

    // 【補足】approved を指定しない（ポリシーで自動許可された）場合に、例外なく実行できることだけを確認している。
    // 【注意: 実装との差異】テスト名は「Plan review を報告しない」だが、そのことを確かめる expect が無い。
    it('does not report a Plan review when policy auto-allows execution', async () => {
      writePlanFile('# Content');
      const invocation = tool.build({});

      await invocation.execute(new AbortController().signal);
    });

    it('should return empty-plan message when plan file is empty at execute time', async () => {
      writePlanFile('   '); // whitespace only — trim() → '' （空白のみ。trim() すると空文字になる）
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toBe(
        'User has approved exiting plan mode. You can now proceed.',
      );
      expect(result.toolUseResult).toMatchObject({
        plan: null,
        isAgent: false,
        status: 'approved',
        filePath: defaultPlanFilePath,
      });
    });

    // 【補足】却下時は plan 本文・status: 'rejected'・フィードバックを toolUseResult に残す（トランスクリプトに保存される）。
    // モデルにはフィードバックを伝え、計画の修正を促す。
    it('should persist rejected status and feedback when user rejects with feedback', async () => {
      writePlanFile('# Content');
      const invocation = tool.build({
        approved: false,
        feedback: 'Add tests before implementation',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('Plan rejected. User feedback');
      expect(result.returnDisplay).toBe(
        'Feedback: Add tests before implementation',
      );
      expect(result.toolUseResult).toEqual({
        plan: '# Content',
        isAgent: false,
        status: 'rejected',
        filePath: defaultPlanFilePath,
        feedback: 'Add tests before implementation',
      });
    });

    it('should persist rejected status when user rejects without feedback', async () => {
      writePlanFile('# Content');
      const invocation = tool.build({ approved: false });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain(
        'Plan rejected. No feedback provided',
      );
      expect(result.returnDisplay).toBe('Rejected (no feedback)');
      expect(result.toolUseResult).toEqual({
        plan: '# Content',
        isAgent: false,
        status: 'rejected',
        filePath: defaultPlanFilePath,
      });
    });

    // 【補足】plan ファイルが存在せず読めない場合は、例外にせず plan: null として記録する。
    it('should persist a null plan when the rejected plan file cannot be read', async () => {
      const invocation = tool.build({
        approved: false,
        feedback: 'Add tests before implementation',
      });
      const result = await invocation.execute(new AbortController().signal);

      expect(result.toolUseResult).toEqual({
        plan: null,
        isAgent: false,
        status: 'rejected',
        filePath: defaultPlanFilePath,
        feedback: 'Add tests before implementation',
      });
    });
  });

  describe('mode preservation after plan exit', () => {
    it('does not change permission mode when exiting plan mode', async () => {
      writePlanFile('# Content');
      const invocation = tool.build({});

      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setPermissionMode).not.toHaveBeenCalled();
      expect(result.llmContent).toContain('approved');
    });
  });

  describe('validateToolParams', () => {
    it('should always return null (no required params)', () => {
      expect(tool.validateToolParams({})).toBeNull();
      expect(tool.validateToolParams({ allowedPrompts: [] })).toBeNull();
    });

    // 【補足】モデルが allowedPrompts（実装中に事前承認してほしい操作の一覧）を配列ではなく JSON 文字列で
    // 渡してしまった場合も受け付け、検証時に配列へ変換して params に書き戻すことを確認する。
    it('should accept JSON string allowedPrompts and write back an array', () => {
      const params = {
        allowedPrompts: JSON.stringify([
          { tool: 'Bash', prompt: 'run tests' },
        ]),
      } as unknown as Parameters<ExitPlanModeTool['validateToolParams']>[0];

      expect(tool.validateToolParams(params)).toBeNull();
      expect(params.allowedPrompts).toEqual([
        { tool: 'Bash', prompt: 'run tests' },
      ]);
    });

    it('should reject when not in plan mode', () => {
      mockConfig.isPlanMode = vi.fn().mockReturnValue(false);
      mockConfig.getPermissionMode = vi.fn().mockReturnValue('default');
      const error = tool.validateToolParams({});
      expect(error).toContain('not in plan mode');
    });

    // 【補足】権限確認をすべて省略する bypassPermissions モードでも、プランモード外での呼び出しは拒否する。
    it('should reject when not in plan mode even with bypassPermissions', () => {
      mockConfig.isPlanMode = vi.fn().mockReturnValue(false);
      mockConfig.getPermissionMode = vi
        .fn()
        .mockReturnValue('bypassPermissions');
      const error = tool.validateToolParams({});
      expect(error).toContain('not in plan mode');
    });

    // 【補足】build() 時に投げられるエラーには、テレメトリ用の分類データ（data）が付く:
    // 失敗段階はパラメータ検証、種別はツール状態（plan_mode_inactive）であることを確認する。
    it('should fail tool.build when invoked outside plan mode', () => {
      mockConfig.isPlanMode = vi.fn().mockReturnValue(false);
      mockConfig.getPermissionMode = vi.fn().mockReturnValue('default');
      let thrown: unknown;
      try {
        tool.build({});
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toMatch(/not in plan mode/);
      const data = (thrown as Error & { data: Record<string, unknown> }).data;
      expect(data).toMatchObject({
        tool_error_stage: 'parameter_validation',
        tool_error_subtype: 'tool_state',
      });
      expect(JSON.parse(data['tool_error_details_json'] as string)).toEqual({
        schema_version: 1,
        validation_source: 'custom',
        constraint_category: 'plan_mode_inactive',
        quality: 'precise',
        validation_phase: 'build',
      });
    });
  });

  describe('path validation utilities', () => {
    it('should reject non-existent plan file via validatePlanPath', async () => {
      const result = await validatePlanPath(
        path.join(mockPlansDir, 'ghost.md'),
        mockPlansDir,
      );
      expect(result).toContain('Plan file does not exist');
    });
  });

  describe('subagent-bound (isolated plan state)', () => {
    /** A minimal AgentLoopContext stub with a mutable toolPermissionContext. （変更可能な toolPermissionContext を持つ最小限の AgentLoopContext スタブ） */
    // 【補足】planModeActive はサブエージェント専用のプランモードフラグ。ツールがこれを書き換えるかを検証に使う。
    const makeSubagentContext = (planModeActive: boolean) =>
      ({
        planModeActive,
        toolPermissionContext: {
          mode: 'default',
          additionalWorkingDirectories: new Map(),
          alwaysAllowRules: {},
          alwaysDenyRules: {},
          alwaysAskRules: {},
          isBypassPermissionsModeAvailable: false,
          isSubagentContext: true,
        },
      }) as unknown as Parameters<ExitPlanModeTool['bindSubagentContext']>[0];

    it('validate gates on the isolated plan flag, not global isPlanMode()', () => {
      // Global says NOT in plan mode, but the bound subagent context IS.
      // グローバルな状態はプランモードではないが、束縛したサブエージェントの文脈はプランモードである。
      mockConfig.isPlanMode = vi.fn().mockReturnValue(false);
      tool.bindSubagentContext(makeSubagentContext(true));
      expect(tool.validateToolParams({})).toBeNull();
    });

    it('validate rejects when the subagent is not in plan mode', () => {
      mockConfig.isPlanMode = vi.fn().mockReturnValue(true); // global true （グローバルはプランモード）
      tool.bindSubagentContext(makeSubagentContext(false));
      expect(tool.validateToolParams({})).toContain('not in plan mode');
    });

    it('execute clears the isolated plan flag without touching global Config', async () => {
      const ctx = makeSubagentContext(true);
      tool.bindSubagentContext(ctx);
      const invocation = tool.build({ approved: true });

      const result = await invocation.execute(new AbortController().signal);

      expect(result.returnDisplay).toBe('Exited plan mode');
      expect(ctx.planModeActive).toBe(false);
      // Global plan/permission state is untouched.
      // グローバルなプラン状態・権限状態には触れない。
      expect(mockConfig.setPermissionMode).not.toHaveBeenCalled();
      expect(mockConfig.planStateManager!.exit).not.toHaveBeenCalled();
    });

    it('execute keeps plan active and returns feedback when rejected', async () => {
      const ctx = makeSubagentContext(true);
      tool.bindSubagentContext(ctx);
      const invocation = tool.build({
        approved: false,
        feedback: 'needs more detail',
      });

      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('needs more detail');
      expect(result.toolUseResult).toMatchObject({ status: 'rejected' });
      // Still in plan mode — rejection does not exit.
      // まだプランモードのまま。却下ではプランモードを抜けない。
      expect(ctx.planModeActive).toBe(true);
    });
  });
});
