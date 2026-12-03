/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EnterPlanModeTool } from './enterPlanMode.js';
import { ApprovalMode, type Config } from '../config/config.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import { getPlanModeSystemReminder } from '../core/prompts.js';

// 【補足】このファイルの役割: enter_plan_mode ツール（enterPlanMode.ts）の単体テスト。
// プランモード（PLAN）は、モデルがファイル変更などを行わず計画だけを立てる読み取り専用の承認モード。
// このツールは承認モードを PLAN に切り替え、元のモード（prePlanMode）を保存して、
// 後で exit_plan_mode（exitPlanMode.ts）が復元できるようにする。検証する観点:
//  - ツールのメタデータ（名前・説明文・スキーマ・出力切り詰めの免除）
//  - 各承認モード（DEFAULT / AUTO_EDIT / AUTO / YOLO）からの切り替えと prePlanMode の保存
//  - YOLO からはユーザーが明示的に要求した（userRequested: true）場合だけ切り替える
//  - SDK モードの案内文、既に PLAN の場合の冪等性、サブエージェント/チームメイト内での拒否

describe('EnterPlanModeTool', () => {
  let tool: EnterPlanModeTool;
  let mockConfig: Config;
  let approvalMode: ApprovalMode;
  let savedPrePlanMode: ApprovalMode | undefined;

  // 【補足】Config のモック。承認モードはテスト内の変数 approvalMode に保持し、
  // setApprovalMode で PLAN に入るとき、本物の Config と同様に直前のモードを savedPrePlanMode に退避する。
  beforeEach(() => {
    approvalMode = ApprovalMode.DEFAULT;
    savedPrePlanMode = undefined;
    mockConfig = {
      getApprovalMode: vi.fn(() => approvalMode),
      getPrePlanMode: vi.fn(() => savedPrePlanMode ?? ApprovalMode.DEFAULT),
      setApprovalMode: vi.fn((mode: ApprovalMode) => {
        if (mode === ApprovalMode.PLAN && approvalMode !== ApprovalMode.PLAN) {
          savedPrePlanMode = approvalMode;
        }
        approvalMode = mode;
      }),
      isInteractive: vi.fn(() => true),
      getExperimentalZedIntegration: vi.fn(() => false),
      getInputFormat: vi.fn(() => undefined),
      getSdkMode: vi.fn(() => false),
    } as unknown as Config;

    tool = new EnterPlanModeTool(mockConfig);
  });

  describe('constructor and metadata', () => {
    it('should have correct tool name', () => {
      expect(tool.name).toBe('enter_plan_mode');
      expect(EnterPlanModeTool.Name).toBe('enter_plan_mode');
    });

    it('should have correct display name', () => {
      expect(tool.displayName).toBe('EnterPlanMode');
    });

    it('should have correct kind', () => {
      expect(tool.kind).toBe('think');
    });

    // 【補足】ツール説明文（モデルが読む）が「ユーザーが明示的に頼んだときだけ使え」と指示していること、
    // 逆に「複雑な作業の前に自分から使え」といった自発的利用を促す文言が無いことを確認する。
    it('should require user opt-in in the tool description', () => {
      expect(tool.description).toContain(
        'only after the user explicitly asks to switch into plan mode',
      );
      expect(tool.description).toContain(
        'If plan mode seems helpful but the user has not asked for it, ask first',
      );
      expect(tool.description).not.toContain(
        'before doing uncertain or complex work',
      );
      expect(tool.description).not.toContain('if complexity rises');
    });

    // 【補足】shouldDefer=false: ツール一覧の遅延読み込み対象にせず、常にモデルに見せる。
    it('should not defer (always visible)', () => {
      expect(tool.shouldDefer).toBe(false);
    });

    // 【補足】プランモードの指示文（リマインダー）は途中で切れると意味を失うので、出力上限を無限大にしている。
    it('should exempt the complete reminder from output truncation', () => {
      expect(tool.maxOutputChars).toBe(Number.POSITIVE_INFINITY);
    });

    it('should expose only the userRequested flag in its schema', () => {
      expect(tool.schema.parametersJsonSchema).toEqual({
        type: 'object',
        properties: {
          userRequested: {
            type: 'boolean',
            description: expect.stringContaining('ONLY when the user'),
          },
        },
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      });
    });
  });

  describe('getDefaultPermission', () => {
    it('should always return allow', async () => {
      const invocation = tool.build({});
      const permission = await invocation.getDefaultPermission();
      expect(permission).toBe('allow');
    });
  });

  describe('execute', () => {
    // 【補足】通常モードから PLAN へ切り替え、元のモードを保存し、プランモード用のシステムリマインダーを返す。
    it('should switch from DEFAULT to PLAN and save prePlanMode', async () => {
      approvalMode = ApprovalMode.DEFAULT;
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(savedPrePlanMode).toBe(ApprovalMode.DEFAULT);
      expect(result.llmContent).toBe(getPlanModeSystemReminder(false));
    });

    it('should switch from AUTO_EDIT to PLAN', async () => {
      approvalMode = ApprovalMode.AUTO_EDIT;
      const invocation = tool.build({});
      await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(savedPrePlanMode).toBe(ApprovalMode.AUTO_EDIT);
    });

    it('should switch from AUTO to PLAN', async () => {
      approvalMode = ApprovalMode.AUTO;
      const invocation = tool.build({});
      await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(savedPrePlanMode).toBe(ApprovalMode.AUTO);
    });

    it('should not switch from YOLO to PLAN when the entry is unsolicited', async () => {
      // Regression: #5970. A YOLO user opted into low-friction execution;
      // silently switching to read-only Plan mode surprised them and then
      // blocked reads/writes they expected to proceed. A model-initiated
      // enter_plan_mode from YOLO must keep the current mode instead.
      //
      // 日本語
      // 回帰防止（#5970）: YOLO のユーザーは「確認なしでどんどん実行する」ことを選んでいる。
      // 黙って読み取り専用のプランモードに切り替えると、ユーザーは驚き、期待していた読み書きが止められてしまった。
      // YOLO 中にモデルが自発的に enter_plan_mode を呼んだ場合は、現在のモードを維持しなければならない。
      approvalMode = ApprovalMode.YOLO;
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(approvalMode).toBe(ApprovalMode.YOLO);
      expect(savedPrePlanMode).toBeUndefined();
      expect(result.llmContent).toContain('YOLO');
      expect(result.llmContent).not.toContain('Plan mode is now active');
      // The model must be told how to honour an explicit user request.
      // ユーザーが本当に頼んだ場合の正しい呼び方（userRequested: true）をモデルに伝える必要がある。
      expect(result.llmContent).toContain('userRequested: true');
    });

    it('should not switch from YOLO to PLAN when userRequested is explicitly false', async () => {
      approvalMode = ApprovalMode.YOLO;
      const invocation = tool.build({ userRequested: false });
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(approvalMode).toBe(ApprovalMode.YOLO);
      expect(result.llmContent).toContain('YOLO');
      expect(result.llmContent).not.toContain('Plan mode is now active');
      expect(result.returnDisplay).toContain('Stayed in YOLO');
    });

    it('should treat userRequested as inert outside YOLO (DEFAULT enters PLAN normally)', async () => {
      // Defensive: the flag only gates the YOLO no-op. If it ever gained
      // significance in other modes, this pins the expected behavior.
      //
      // 日本語
      // 防御的なテスト: このフラグが効くのは YOLO で何もしない判定だけ。将来ほかのモードで
      // 意味を持つように変わってしまった場合に気付けるよう、期待動作を固定しておく。
      approvalMode = ApprovalMode.DEFAULT;
      const invocation = tool.build({ userRequested: true });
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(savedPrePlanMode).toBe(ApprovalMode.DEFAULT);
      expect(result.llmContent).toBe(getPlanModeSystemReminder(false));
    });

    it('should switch from YOLO to PLAN when the user explicitly requested it', async () => {
      // The tool description instructs the model to call this only after the
      // user asks, and `/plan` is interactive-only — so this tool is the only
      // door into plan mode for headless/ACP sessions. A blanket YOLO guard
      // would make an explicit user request unreachable there.
      //
      // 日本語
      // ツール説明文はユーザーが頼んだときだけ呼ぶよう指示しており、`/plan` コマンドは対話モード専用。
      // そのため headless（非対話）や ACP（エディタ連携プロトコル）セッションでは、このツールが
      // プランモードに入る唯一の入口になる。YOLO を一律で拒否すると、そこでは明示的な要求が実現できなくなる。
      approvalMode = ApprovalMode.YOLO;
      const invocation = tool.build({ userRequested: true });
      const result = await invocation.execute(new AbortController().signal);

      // Preserve the YOLO mode so an approved plan exit can restore it.
      // 計画が承認されてプランモードを抜けるときに戻せるよう、YOLO を prePlanMode として保存する。
      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(savedPrePlanMode).toBe(ApprovalMode.YOLO);
      expect(result.llmContent).toBe(getPlanModeSystemReminder(false));
    });

    it('should honour a user-requested YOLO entry in an ACP session', async () => {
      // Headless + ACP: no `/plan`, no Shift+Tab. This tool is the only path.
      // headless かつ ACP（Zed 連携）では `/plan` も Shift+Tab（モード切替キー）も使えない。このツールが唯一の経路。
      // 【補足】`as ReturnType<typeof vi.fn>` は、Config 型として宣言したモックをモック関数型にキャストして
      // mockReturnValue を呼べるようにするための型変換。
      approvalMode = ApprovalMode.YOLO;
      (mockConfig.isInteractive as ReturnType<typeof vi.fn>).mockReturnValue(
        false,
      );
      (
        mockConfig.getExperimentalZedIntegration as ReturnType<typeof vi.fn>
      ).mockReturnValue(true);

      const invocation = tool.build({ userRequested: true });
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).toHaveBeenCalledWith(
        ApprovalMode.PLAN,
      );
      expect(approvalMode).toBe(ApprovalMode.PLAN);
      expect(result.llmContent).toBe(getPlanModeSystemReminder(false));
    });

    // 【補足】SDK モード（プログラムから埋め込み利用）では exit_plan_mode による承認 UI が無いため、
    // 「計画を直接提示せよ」という案内（getPlanModeSystemReminder(true)）を返す。
    it('should return plan-only guidance in SDK mode', async () => {
      (mockConfig.getSdkMode as ReturnType<typeof vi.fn>).mockReturnValue(true);
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toBe(getPlanModeSystemReminder(true));
      expect(result.llmContent).toContain('Present your plan directly');
      expect(result.llmContent).not.toContain(
        'by calling the exit_plan_mode tool',
      );
    });

    // 【補足】既に PLAN なら setApprovalMode を呼ばない。呼ぶと保存済みの prePlanMode が PLAN 前のモード以外で
    // 上書きされる恐れがあるため（ここでは AUTO が保持されることを確認）。
    it('should be idempotent: already in PLAN does not call setApprovalMode', async () => {
      approvalMode = ApprovalMode.PLAN;
      savedPrePlanMode = ApprovalMode.AUTO;
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(savedPrePlanMode).toBe(ApprovalMode.AUTO);
      expect(result.llmContent).toBe(getPlanModeSystemReminder(false));
    });

    // 【補足】モード切替が例外を投げた場合（例: フォルダが信頼されていない trust gate）でも、
    // ツールはクラッシュせずエラー内容をモデルに返す。
    it('should return error when setApprovalMode throws', async () => {
      (
        mockConfig.setApprovalMode as ReturnType<typeof vi.fn>
      ).mockImplementation(() => {
        throw new Error('trust gate');
      });
      const invocation = tool.build({});
      const result = await invocation.execute(new AbortController().signal);

      expect(result.llmContent).toContain('Failed to enter plan mode');
      expect(result.llmContent).toContain('trust gate');
    });

    // 【補足】サブエージェント内（runWithAgentContext で AsyncLocalStorage にエージェント文脈を設定）から
    // 呼ばれた場合は拒否する。承認モードはセッション全体の状態なので、子エージェントが変えると親に波及するため。
    // 代わりに「計画を親に返せ」と案内する。
    it('rejects inside subagent context without changing approval mode', async () => {
      approvalMode = ApprovalMode.DEFAULT;
      const invocation = tool.build({});

      const result = await runWithAgentContext('agent-1', () =>
        invocation.execute(new AbortController().signal),
      );

      expect(result.llmContent).toContain('not available inside subagents');
      expect(result.llmContent).toContain('return your plan');
      expect(result.error?.message).toBe(result.llmContent);
      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(approvalMode).toBe(ApprovalMode.DEFAULT);
    });

    // 【補足】エージェントチームのメンバー（チームリーダーでないチームメイト）内でも同様に拒否する。
    it('rejects inside teammate context without changing approval mode', async () => {
      approvalMode = ApprovalMode.AUTO_EDIT;
      const invocation = tool.build({});

      const result = await runWithTeammateIdentity(
        {
          agentId: 'agent@test',
          agentName: 'agent',
          teamName: 'test',
          isTeamLead: false,
        },
        () => invocation.execute(new AbortController().signal),
      );

      expect(result.llmContent).toContain('not available inside subagents');
      expect(result.llmContent).toContain('return your plan');
      expect(result.error?.message).toBe(result.llmContent);
      expect(mockConfig.setApprovalMode).not.toHaveBeenCalled();
      expect(approvalMode).toBe(ApprovalMode.AUTO_EDIT);
    });
  });
});
