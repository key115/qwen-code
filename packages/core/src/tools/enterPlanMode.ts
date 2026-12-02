/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: enter_plan_mode ツール（計画モードへの切り替え）の定義。
// 計画モード（ApprovalMode.PLAN）は読み取り専用で計画を練るモードで、ファイル書き込み等が制限される。
// モデルがこのツールを呼ぶと承認モードを PLAN に切り替え、計画モード用のシステムリマインダーを結果として返す。
// 計画の終了（承認依頼）は対になる packages/core/src/tools/exitPlanMode.ts の exit_plan_mode ツールで行う。
// 登録元: packages/core/src/config/config.ts のツールレジストリ登録処理。
// 権限を「下げる」操作なので確認プロンプトは不要（getDefaultPermission が常に 'allow'）。

import type { ToolResult } from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { FunctionDeclaration } from '@google/genai';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import { InputFormat } from '../output/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  buildSubagentPlanToolBlockedResult,
  isPlanLifecycleToolUnavailableInSubagent,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import { getPlanModeSystemReminder } from '../core/prompts.js';

const debugLogger = createDebugLogger('ENTER_PLAN_MODE');

// 【補足】モデルがツール呼び出し時に渡す引数の型。
export interface EnterPlanModeParams {
  /**
   * Set to `true` only when the user explicitly asked for plan mode in this
   * turn (or explicitly confirmed they want it). Distinguishes a genuine
   * user-requested entry from the model deciding to plan on its own, which
   * matters when the session is in YOLO mode — see the guard in `execute()`.
   *
   * 日本語
   * ユーザーがこのターンで明示的に計画モードを求めた（または明示的に希望を確認した）場合にのみ `true` にする。
   * ユーザーが求めた本当の切り替えと、モデルが自発的に計画しようとした場合とを区別する。
   * この区別はセッションが YOLO モードのときに重要になる（`execute()` 内のガードを参照）。
   */
  userRequested?: boolean;
}

// 【補足】LLM に提示するツール説明文（プロンプトの一部）。いつ使うべきか/使うべきでないかを指示している。
// 文字列リテラルなので変更しないこと。
const enterPlanModeToolDescription = `Use this tool only after the user explicitly asks to switch into plan mode or confirms they want plan mode. Entering plan mode is a privilege reduction, so it does not require user confirmation at execution time.

## When to Use This Tool
Use this tool when the user has opted into plan mode for a task that should be read-only while the plan is formed, such as multi-file changes, design choices, or ambiguous requirements.

## When NOT to Use This Tool
Do not use this tool just because a task involves planning, is complex, or requires investigation. In the current mode, you can still think, inspect files, ask clarifying questions, and present a plan without switching modes.

## Important
If plan mode seems helpful but the user has not asked for it, ask first. Do NOT use this tool if the user has explicitly asked you not to use plan mode.`;

// 【補足】Gemini API 互換の FunctionDeclaration 形式のツール定義。ここでは parametersJsonSchema
// （引数の JSON Schema）だけが EnterPlanModeTool のコンストラクタで使われる。
const enterPlanModeToolSchemaData: FunctionDeclaration = {
  name: 'enter_plan_mode',
  description: enterPlanModeToolDescription,
  parametersJsonSchema: {
    type: 'object',
    properties: {
      userRequested: {
        type: 'boolean',
        description:
          'Set to true ONLY when the user explicitly asked for plan mode in this turn, or explicitly confirmed they want it. Leave unset (or false) when you are deciding to plan on your own without the user asking. In YOLO mode, an explicit user request will not take effect unless this is true.',
      },
    },
    additionalProperties: false,
    $schema: 'http://json-schema.org/draft-07/schema#',
  },
};

class EnterPlanModeToolInvocation extends BaseToolInvocation<
  EnterPlanModeParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: EnterPlanModeParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return 'Enter plan mode';
  }

  /**
   * Entering plan mode lowers privileges, so it is always allowed without a
   * confirmation prompt.
   *
   * 日本語
   * 計画モードへの切り替えは権限を下げる操作なので、確認プロンプトなしで常に許可する。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'allow';
  }

  // 【補足】実行の流れ:
  //  1. サブエージェント内では計画モードのツールを使えないのでブロック結果を返す
  //  2. YOLO モードでユーザーの明示要求が無ければ何もしない（no-op）
  //  3. 非対話かつ ACP 非対応なら計画モードに入れない（終了時の承認ができないため）
  //  4. 承認モードを PLAN に切り替える（既に PLAN なら何もしない）
  //  5. 遅延ロード（deferred）の exit_plan_mode ツールをモデルに見せる
  //  6. 計画モード用のシステムリマインダーを結果として返す
  // 引数名の先頭 `_` は「未使用」の慣習（noUnusedParameters 対策）。
  async execute(_signal: AbortSignal): Promise<ToolResult> {
    if (isPlanLifecycleToolUnavailableInSubagent(ToolNames.ENTER_PLAN_MODE)) {
      return buildSubagentPlanToolBlockedResult(
        ToolNames.ENTER_PLAN_MODE,
        'EnterPlanModeTool',
        debugLogger,
      );
    }

    // A model-initiated entry from YOLO (not requested by the user this
    // turn) is a no-op. The user explicitly chose YOLO for low-friction
    // execution; silently switching to the read-only Plan mode surprises
    // them and then blocks the reads/writes they expected to proceed
    // (#5970). This tool is ALSO the only door into plan mode in
    // headless/ACP sessions — `/plan` is `interactive`-only and there is no
    // Shift+Tab there — so a blanket YOLO guard would make a genuine,
    // explicit user request unreachable in those sessions. `userRequested`
    // lets the model tell the two apart: only gate the no-op when the
    // entry is NOT user-requested. Keep the current mode and tell the
    // model to continue planning without switching, or to retry with
    // `userRequested: true` if the user did explicitly ask.
    //
    // 日本語
    // YOLO モードでの、モデル主導の（このターンでユーザーが求めていない）切り替えは何もしない（no-op）。
    // ユーザーは摩擦の少ない実行のために明示的に YOLO を選んでいる。黙って読み取り専用の計画モードに
    // 切り替えると驚かせてしまい、さらに期待していた読み書きをブロックしてしまう（#5970）。
    // 一方でこのツールは、headless/ACP セッションで計画モードに入る唯一の入口でもある
    // （`/plan` は対話モード専用で、そこには Shift+Tab もない）。そのため YOLO を一律にガードすると、
    // ユーザーによる本当の明示的な要求がそれらのセッションで実現不能になる。`userRequested` によって
    // モデルが両者を区別できる: ユーザー要求でない切り替えのときだけ no-op にする。現在のモードは維持し、
    // 切り替えずに計画を続けるか、ユーザーが明示的に求めていたなら `userRequested: true` で再試行するよう伝える。
    if (
      this.config.getApprovalMode() === ApprovalMode.YOLO &&
      !this.params.userRequested
    ) {
      debugLogger.info(
        'Blocked model-initiated plan entry from YOLO (userRequested=%s)',
        this.params.userRequested,
      );
      return {
        llmContent:
          'Plan mode was not entered: the session is in YOLO mode, which the user explicitly chose for low-friction execution. Continue investigating and presenting your plan in the current mode without switching. If the user explicitly asked for plan mode in this turn, retry this tool call with userRequested: true.',
        returnDisplay: 'Stayed in YOLO mode (plan mode not entered).',
      };
    }

    // In headless (non-interactive) mode without ACP support, the gate
    // exit paths require user interaction that cannot be fulfilled.
    // headless（非対話）モードで ACP 非対応の場合、計画モードから抜ける経路（ゲート）が
    // ユーザー操作を必要とするため、それを満たせない。
    // 【補足】ACP モード＝Zed 連携（実験的機能）または入力形式が stream-json の場合。IDE 等のクライアントが承認 UI を提供できる。
    const isAcpMode =
      this.config.getExperimentalZedIntegration?.() ||
      this.config.getInputFormat?.() === InputFormat.STREAM_JSON;

    if (!this.config.isInteractive() && !isAcpMode) {
      return {
        llmContent:
          'Cannot enter plan mode in non-interactive mode without ACP support. The gate exit paths require user interaction.',
        returnDisplay: 'Plan mode unavailable in non-interactive mode.',
      };
    }

    try {
      // Idempotent: only switch when not already in plan mode so we never
      // overwrite the saved prePlanMode.
      // 冪等（idempotent）: 既に計画モードでないときだけ切り替える。保存済みの prePlanMode
      // （計画モードに入る前の承認モード。終了時にここへ戻す）を上書きしないため。
      if (this.config.getApprovalMode() !== ApprovalMode.PLAN) {
        this.config.setApprovalMode(ApprovalMode.PLAN);
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      debugLogger.error(
        `[EnterPlanModeTool] Failed to set approval mode to plan: ${errorMessage}`,
      );
      return {
        llmContent: `Failed to enter plan mode: ${errorMessage}`,
        returnDisplay: `Error entering plan mode: ${errorMessage}`,
      };
    }

    // Reveal the exit_plan_mode deferred tool so the model can call it
    // directly without needing to search for it first. This mirrors the
    // session-setup reveal pattern (reveal + setTools sync).
    // 遅延ロード（deferred）ツールである exit_plan_mode をモデルに見せ、先に検索しなくても
    // 直接呼べるようにする。これはセッション初期化時の reveal パターン（reveal + setTools による同期）と同じ。
    // 【補足】setTools() は LLM クライアントに渡すツール宣言リストを更新する。
    try {
      const registry = this.config.getToolRegistry();
      const exitPlanModeName = ToolNames.EXIT_PLAN_MODE;
      const revealedBefore = registry.isDeferredToolRevealed(exitPlanModeName);
      if (!revealedBefore) {
        registry.revealDeferredTool(exitPlanModeName);
        const llmClient = this.config.getLlmClient();
        if (llmClient) {
          try {
            await llmClient.setTools();
          } catch (setErr) {
            // Rollback the reveal on setTools failure so the registry
            // stays consistent with the chat's declaration list.
            // setTools が失敗したら reveal を取り消し、レジストリとチャットの宣言リストの整合を保つ。
            registry.unrevealDeferredTool(exitPlanModeName);
            debugLogger.error(
              `[EnterPlanModeTool] Failed to sync exit_plan_mode tool declaration: ${setErr instanceof Error ? setErr.message : String(setErr)}`,
            );
          }
        }
      }
    } catch (error) {
      // Non-fatal: log the failure but still return success for entering
      // plan mode. exit_plan_mode is constructed alwaysLoad=true, so its
      // schema stays declared and the model can call it directly even if the
      // reveal failed (it is never deferred-and-hidden, so the ToolSearch +
      // ToolCall bridge cannot serve it).
      //
      // 日本語
      // 致命的ではない: 失敗はログに残すが、計画モードへの切り替え自体は成功として返す。
      // exit_plan_mode は alwaysLoad=true で生成されるため、reveal に失敗してもスキーマは宣言されたままで、
      // モデルは直接呼び出せる（遅延かつ非表示になることはないので、ToolSearch + ToolCall の
      // 中継経路では提供されない）。
      debugLogger.warn(
        `[EnterPlanModeTool] Failed to reveal exit_plan_mode: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // 【補足】結果本文として計画モードの説明（できること/できないこと）を返し、モデルの振る舞いを切り替えさせる。
    return {
      llmContent: getPlanModeSystemReminder(this.config.getSdkMode()),
      returnDisplay: 'Entered plan mode.',
    };
  }
}

// 【補足】enter_plan_mode ツールの宣言クラス。Kind.Think は「思考・状態切り替え系」の分類。
export class EnterPlanModeTool extends BaseDeclarativeTool<
  EnterPlanModeParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.ENTER_PLAN_MODE;

  // 【補足】出力文字数の上限を無制限にする（システムリマインダーが切り詰められないようにするため）。
  override get maxOutputChars(): number {
    return Number.POSITIVE_INFINITY;
  }

  constructor(private readonly config: Config) {
    super(
      EnterPlanModeTool.Name,
      ToolDisplayNames.ENTER_PLAN_MODE,
      enterPlanModeToolDescription,
      Kind.Think,
      enterPlanModeToolSchemaData.parametersJsonSchema as Record<
        string,
        unknown
      >,
      true, // isOutputMarkdown （出力を Markdown として表示する）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      false, // shouldDefer — always visible so explicit plan-mode requests work （遅延ロードしない — 明示的な計画モード要求が機能するよう常に表示）
      false, // alwaysLoad （常時ロード指定なし）
      // 【補足】最後の引数は searchHint（ToolSearch でツールを探すときの検索ヒント語）。
      'plan mode enter start',
    );
  }

  protected createInvocation(params: EnterPlanModeParams) {
    return new EnterPlanModeToolInvocation(this.config, params);
  }
}
