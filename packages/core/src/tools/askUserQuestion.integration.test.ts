/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Scheduler-level integration test for `ask_user_question`.
 *
 * The unit test can only ask "does the predicate return false?". It cannot
 * show what that costs, because the cost is a turn that never ends: with the
 * predicate true, `evaluatePermissionFlow` rewrites the decision to `ask`, the
 * call parks in `awaiting_approval`, and in stream-json direct mode there is
 * no control system to answer it. This drives the real tool through a real
 * `CoreToolScheduler` and asserts the call never parks.
 *
 * 日本語
 * `ask_user_question` のスケジューラーレベルの結合テスト。
 *
 * ユニットテストで確かめられるのは「判定関数（predicate）が false を返すか」だけで、
 * それが誤ったときの代償までは示せない。代償とは「永遠に終わらないターン」である:
 * 判定関数が true だと `evaluatePermissionFlow` が判断を `ask` に書き換え、呼び出しは
 * `awaiting_approval`（承認待ち）で停車（park）するが、stream-json のダイレクトモードには
 * それに応答する制御システム（control system）が存在しない。そこでこのテストは本物のツールを
 * 本物の `CoreToolScheduler` に通し、呼び出しが一度も停車しないことを検証する。
 *
 * 【補足】ここで言う判定関数は askUserQuestion.ts の requiresUserInteraction()
 * （内部で canCollectAnswers() を使う）。CoreToolScheduler（packages/core/src/core/coreToolScheduler.ts）は
 * LLM が要求したツール呼び出しを「検証 → 権限判定 → 承認待ち → 実行 → 完了」の状態遷移で管理するクラス。
 * stream-json ダイレクトモードとは、SDK などが標準入力に JSON 行を流す非対話モードのうち、
 * 最初の行が普通のユーザーメッセージで `control_request: initialize` を送らないケース。
 */

// 【補足】このファイルの役割: askUserQuestion.ts（ask_user_question ツール）を本物の CoreToolScheduler に
// 通す結合テスト。質問に答える相手がいない実行形態で、ツール呼び出しが承認待ちのまま固まらないことを保証する。
// 詳しい背景は直前の JSDoc を参照。ユニットテストは askUserQuestion.test.ts。
import { describe, expect, it, vi } from 'vitest';
import type { AnyDeclarativeTool, Config, ToolRegistry } from '../index.js';
import { ApprovalMode } from '../index.js';
import type { ToolCall } from '../core/coreToolScheduler.js';
import { CoreToolScheduler } from '../core/coreToolScheduler.js';
import { AskUserQuestionTool } from './askUserQuestion.js';
import { ToolNames } from './tool-names.js';
import { InputFormat } from '../output/types.js';

// 【補足】LLM から届いた想定のツール呼び出しリクエスト（1 問・2 択の質問）。
// isClientInitiated: false は「モデルが要求した呼び出し」であることを表す。
const REQUEST = {
  callId: 'ask-user-question-call',
  name: ToolNames.ASK_USER_QUESTION,
  args: {
    questions: [
      {
        question: 'Which database should I use?',
        header: 'Database',
        multiSelect: false,
        options: [
          { label: 'postgres', description: 'relational' },
          { label: 'sqlite', description: 'embedded' },
        ],
      },
    ],
  },
  isClientInitiated: false,
  prompt_id: 'ask-user-question-prompt',
};

// 【補足】テスト用の実行環境（harness）を組み立てる関数。偽の PermissionManager・Config・
// ToolRegistry を用意し、本物の AskUserQuestionTool と CoreToolScheduler をつなぐ。
// 戻り値:
//   - scheduler: schedule() でツール呼び出しを流し込む
//   - onAllToolCallsComplete: 全呼び出し完了時に呼ばれるモックコールバック
//   - seenStatuses(): 途中で通知された状態（'validating', 'awaiting_approval' など）の一覧
//   - modelVisible(): 最終的にモデルへ返される文字列（error か output）
function makeHarness(opts: {
  /** What the PermissionManager resolves the call to (L4). （PermissionManager がこの呼び出しをどう判定するか（L4 層）） */
  pmDecision: 'allow' | 'ask';
  approvalMode?: ApprovalMode;
  interactive: boolean;
  /** ACP modality under test: `undefined` = plain text stdin. （テスト対象の入力形式。`undefined` は素のテキスト標準入力） */
  inputFormat?: InputFormat;
  /**
   * Whether the SDK control system was initialized. Only true after a
   * `control_request: initialize`, i.e. never in stream-json direct mode --
   * which is exactly the session with no responder for a confirmation round.
   *
   * 日本語
   * SDK の制御システムが初期化済みかどうか。`control_request: initialize` を受け取った後でのみ true になる。
   * つまり stream-json ダイレクトモードでは決して true にならず、それこそが
   * 確認のやり取りに応答する相手がいないセッションである。
   */
  sdkMode?: boolean;
}) {
  // 【補足】偽の PermissionManager。ルール評価結果を opts.pmDecision で固定する。
  // 'allow' は「権限ルールで許可済み」の状況で、ツール側がそれでも 'ask' に戻すかどうかが論点になる。
  const permissionManager = {
    isToolEnabled: () => true,
    findMatchingDenyRule: () => undefined,
    hasRelevantRules: () => true,
    evaluate: async () => opts.pmDecision,
    hasMatchingAskRule: () => opts.pmDecision === 'ask',
  };

  // 【補足】CoreToolScheduler が実行中に参照する Config メソッドを網羅した偽オブジェクト。
  // 出力の切り詰め閾値は無限大、フックは無効にして、テスト対象（権限と対話可否の判定）以外の影響を除いている。
  // 末尾の isInteractive / getInputFormat / getSdkMode が、ツールの canCollectAnswers() 判定に使われる。
  const config = {
    getSessionId: () => 'ask-user-question-session',
    getUsageStatisticsEnabled: () => true,
    getDebugMode: () => false,
    getApprovalMode: () => opts.approvalMode ?? ApprovalMode.DEFAULT,
    setApprovalMode: vi.fn(),
    getPermissionsAllow: () => [],
    getPermissionsDeny: () => undefined,
    getPermissionManager: () => permissionManager,
    getTargetDir: () => '/repo',
    getContentGeneratorConfig: () => ({
      model: 'test-model',
      authType: 'gemini',
    }),
    getEffectiveInputModalities: () => ({ image: true }),
    getDefaultVisionBridgeModel: () => undefined,
    getModel: () => 'test-model',
    getShellExecutionConfig: () => ({ terminalWidth: 90, terminalHeight: 30 }),
    storage: {
      getProjectTempDir: () => '/tmp',
      getToolResultsDir: () => '/tmp/tool-results',
    },
    getToolResultBytesWritten: () => 0,
    trackToolResultBytes: vi.fn(),
    getTruncateToolOutputThreshold: () => Number.POSITIVE_INFINITY,
    getTruncateToolOutputLines: () => Number.POSITIVE_INFINITY,
    getToolOutputBatchBudget: () => Number.POSITIVE_INFINITY,
    getCwd: () => '/repo',
    getUseModelRouter: () => false,
    getGeminiClient: () => null,
    getPlanFilePath: () => '/tmp/plans/ask-user-question.md',
    getChatRecordingService: () => undefined,
    getMemoryPressureMonitor: () => undefined,
    getMessageBus: vi.fn().mockReturnValue(undefined),
    hasHooksForEvent: vi.fn(() => false),
    getHookSystem: vi.fn().mockReturnValue(undefined),
    getDisableAllHooks: vi.fn(() => true),
    getAutoModeDenialState: () => ({
      consecutiveBlock: 0,
      consecutiveUnavailable: 0,
      totalBlock: 0,
      totalUnavailable: 0,
    }),
    setAutoModeDenialState: vi.fn(),
    getAutoModeSettings: () => ({}),
    getWorkspaceContext: () => ({ isPathWithinWorkspace: () => false }),
    isInteractive: () => opts.interactive,
    getInputFormat: () => opts.inputFormat,
    getExperimentalZedIntegration: () => false,
    getSdkMode: () => opts.sdkMode ?? false,
  } as unknown as Config;

  // 【補足】本物のツールを登録した最小限の ToolRegistry を、後から config に生やす。
  // ツールの生成に config が必要で、registry にはツールが必要という循環があるため、この順序にしている。
  const tool = new AskUserQuestionTool(config);
  const toolsByName = new Map<string, AnyDeclarativeTool>([
    [ToolNames.ASK_USER_QUESTION, tool],
  ]);
  (
    config as unknown as { getToolRegistry: () => ToolRegistry }
  ).getToolRegistry = () =>
    ({
      getTool: (n: string) => toolsByName.get(n),
      ensureTool: vi.fn(async (n: string) => toolsByName.get(n)),
      getFunctionDeclarations: () => [],
      tools: toolsByName,
      registerTool: () => {},
      getToolByName: (n: string) => toolsByName.get(n),
      getToolByDisplayName: () => undefined,
      getTools: () => [...toolsByName.values()],
      discoverTools: async () => {},
      getAllTools: () => [...toolsByName.values()],
      getToolsByServer: () => [],
      getAllToolNames: () => [...toolsByName.keys()],
    }) as unknown as ToolRegistry;

  // 【補足】スケジューラーのコールバックをモックにして、状態遷移と最終結果を記録する。
  const onAllToolCallsComplete = vi.fn();
  const onToolCallsUpdate = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    onAllToolCallsComplete,
    onToolCallsUpdate,
    getPreferredEditor: () => 'vscode',
    onEditorClose: vi.fn(),
  });

  // 【補足】seenStatuses は onToolCallsUpdate の全呼び出しの引数（ToolCall 配列）を平坦化して status を集める。
  // modelVisible は完了コールバックの第 1 引数から functionResponse.response を取り出す。
  return {
    scheduler,
    onAllToolCallsComplete,
    seenStatuses: () =>
      onToolCallsUpdate.mock.calls
        .flatMap((c) => c[0] as ToolCall[])
        .map((c) => c.status),
    modelVisible: () => {
      const completed = onAllToolCallsComplete.mock.calls[0]?.[0]?.[0] as {
        response: {
          responseParts: Array<{
            functionResponse?: { response?: Record<string, unknown> };
          }>;
        };
      };
      const response =
        completed.response.responseParts[0]?.functionResponse?.response;
      return String(response?.['error'] ?? response?.['output'] ?? '');
    },
  };
}

describe('ask_user_question through CoreToolScheduler', () => {
  it.each([ApprovalMode.DEFAULT, ApprovalMode.AUTO])(
    'does not park a stream-json direct-mode turn that has no responder in %s mode',
    async (approvalMode) => {
      // Direct mode (first stdin frame is a plain user message): the control
      // system is never built, so nothing would ever answer `awaiting_approval`
      // and the process could not exit. The scheduler's non-interactive
      // auto-deny does not cover it either -- `isNonInteractiveDeny` carries
      // `getInputFormat() !== STREAM_JSON` as a required conjunct.
      //
      // 日本語
      // ダイレクトモード（標準入力の最初のフレームが普通のユーザーメッセージ）では制御システムが
      // 一切構築されないので、`awaiting_approval` に応答するものは何もなく、プロセスは終了できなくなる。
      // スケジューラーの「非対話時の自動拒否」もこれをカバーしない。`isNonInteractiveDeny` は
      // `getInputFormat() !== STREAM_JSON` を必須の AND 条件として持っているからである。
      // 【補足】そのため、ツール自身が「回答を集められない」と判断して承認待ちに入らず、
      // execute() で「非対話モードでは質問できない」旨をモデルへ返す必要がある。
      // DEFAULT と AUTO の両承認モードで、承認待ち状態が一度も現れないこと・その文言が返ることを確認する。
      // vi.waitFor は条件が満たされるまで繰り返し待つ（非同期に完了するスケジューラーを待つため）。
      const h = makeHarness({
        pmDecision: 'allow',
        approvalMode,
        interactive: false,
        inputFormat: InputFormat.STREAM_JSON,
        sdkMode: false,
      });

      await h.scheduler.schedule([REQUEST], new AbortController().signal);
      await vi.waitFor(() =>
        expect(h.onAllToolCallsComplete).toHaveBeenCalled(),
      );

      expect(h.seenStatuses()).not.toContain('awaiting_approval');
      expect(h.modelVisible()).toBe(
        'Cannot ask user questions in non-interactive mode without ACP support. ' +
          'Please run in interactive mode or enable ACP mode to use this tool.',
      );
    },
  );
});
