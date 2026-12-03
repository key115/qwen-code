/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MODEL_ONLY_HINTS } from '../codemode/types.js';
import fs from 'node:fs';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  type PayloadResult,
  type ToolResult,
  Kind,
} from './tools.js';
import type { Config } from '../config/config.js';
import {
  ENTER_PLAN_MODE_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
} from './tool-names.js';
import { CORE_TOOL_SET } from './definitions/coreTools.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割:
// EnterPlanMode ツールの実装。LLM がこのツールを呼ぶと、セッションが「プランモード」
// （コードを変更せず調査と実装計画だけを行い、最後に ExitPlanMode でユーザー承認を得るモード）に入る。
// - config/config.ts で registry.registerTool(new EnterPlanModeTool(this)) として登録される。
// - 説明文・スキーマは definitions/model-family-sets/core-tool-set.ts の CORE_TOOL_SET.EnterPlanMode
//   （本文は definitions/tool-prompts/enter-plan-mode.ts）。
// - プランの状態管理は Config.planStateManager（権限モードとは独立した状態）が担う。
// - 実行結果として、LLM に「プランファイルのパス」と、プランモード中にすべきことの手順を返す。

// 【補足】ツール引数。reason は任意で、プランモードに入る理由（UI 表示と LLM への返答に使われる）。

export interface EnterPlanModeParams {
  reason?: string;
}

export class EnterPlanModeTool extends BaseDeclarativeTool<
  EnterPlanModeParams,
  ToolResult
> {
  // 【補足】MODEL_ONLY_HINTS: このツールはモデル（LLM）にだけ公開し、CodeMode のスクリプトからは呼ばせない。
  // プランモードへの移行はユーザーとの対話を伴うワークフロー操作のため。
  override get exposureHints() {
    return MODEL_ONLY_HINTS;
  }
  static readonly Name = ENTER_PLAN_MODE_TOOL_NAME;

  constructor(private config: Config) {
    super(
      EnterPlanModeTool.Name,
      'Enter Plan Mode',
      CORE_TOOL_SET.EnterPlanMode.description!,
      // 【補足】`!` は非 null アサーション。CORE_TOOL_SET.EnterPlanMode.description は必ず定義済みと分かっているので、
      // 型上の `string | undefined` を `string` として扱わせる。
      Kind.Plan,
      CORE_TOOL_SET.EnterPlanMode.parametersJsonSchema,
    );
  }

  protected createInvocation(
    params: EnterPlanModeParams,
    toolName: string,
    toolDisplayName: string,
  ): EnterPlanModeInvocation {
    return new EnterPlanModeInvocation(
      params,
      toolName,
      toolDisplayName,
      this.config,
    );
  }

  // === Permission Pipeline methods ===
  // === 権限パイプライン関連のメソッド ===

  /**
   * Entering plan mode is a workflow decision about how the session proceeds,
   * not an action whose risk a mode can weigh, so the dialog must survive
   * bypassPermissions and auto. An explicit allow rule still opts out, because
   * a matched rule resolves to allow before the mode layer sees an ask.
   *
   * 日本語
   * プランモードに入るかどうかは「セッションをどう進めるか」というワークフロー上の判断であり、
   * 権限モードがリスクを評価できる種類の操作ではない。そのため確認ダイアログは bypassPermissions や
   * auto モードでも省略されてはならない。ただし明示的な許可（allow）ルールを設定していれば省略できる。
   * ルールに一致した時点で allow に決まり、モード層が「ask（確認）」を見る前に判定が終わるため。
   * 【補足】true を返すと tools.ts の requiresUserInteraction() の既定（false）を上書きし、
   * 「ユーザー操作が必須のツール」として扱われる。
   */
  override requiresUserInteraction(): boolean {
    return true;
  }
}

// 【補足】1 回の EnterPlanMode 呼び出しを実行するクラス。execute() でプラン状態への移行と
// プランファイルの準備を行い、LLM への指示文を返す。
export class EnterPlanModeInvocation extends BaseToolInvocation<
  EnterPlanModeParams,
  ToolResult
> {
  constructor(
    params: EnterPlanModeParams,
    toolName: string,
    toolDisplayName: string,
    private config: Config,
  ) {
    super(params, toolName, toolDisplayName);
  }

  getDescription(): string {
    return this.params.reason || 'Initiating Plan Mode';
  }

  async execute(_signal: AbortSignal): Promise<ToolResult> {
    // 【補足】すでにプランモードなら何もせず、その旨だけを返す（二重に状態をリセットしないため）。
    if (this.config.isPlanMode()) {
      return {
        llmContent: 'Already in plan mode.',
        returnDisplay: 'Already in plan mode.',
        toolUseResult: {
          summary: 'Already in plan mode.',
          payload: '',
        } satisfies PayloadResult,
      };
    }

    // Enter plan state via PlanStateManager (orthogonal to permission mode).
    // PlanStateManager を通じてプラン状態に入る（権限モードとは独立した状態）。
    this.config.planStateManager.enter();
    // Reset pre-approved prompts — they were authorized for the previous plan session only.
    // 事前承認済みのプロンプトをリセットする。それらは前回のプランセッションに対してだけ許可されたものだから。
    // 【補足】`?.()` はオプショナル呼び出し。resetPreApprovedPrompts が未定義（undefined）なら呼ばずに済ませる。
    this.config.resetPreApprovedPrompts?.();
    // 【補足】UI など、プラン状態の変化を監視しているリスナーに通知する。
    this.config.notifyPlanStateChanged();

    // Ensure plans directory exists so that the agent can write the plan file.
    // エージェントがプランファイルを書き込めるよう、プラン用ディレクトリを確実に作っておく。
    const plansDir = this.config.storage.getPlansDir();
    try {
      fs.mkdirSync(plansDir, { recursive: true });
    } catch (e) {
      // Log error but don't fail; Write will try again later
      // エラーはログに残すが失敗にはしない。後で Write ツールがもう一度ディレクトリ作成を試みるため。
      runLogger.error(`Failed to create plans directory: ${plansDir}`, e);
    }

    // Derive the slug-based plan file path so the model has a concrete target.
    // モデルが具体的な書き込み先を持てるよう、スラッグ（slug: URL などに使える短い識別名）ベースのプランファイルパスを決める。
    // 【補足】このパスは ExitPlanMode がプラン本文を読み出す場所でもある。
    const planFilePath = this.config.planStateManager.getPlanFilePath(
      plansDir,
      this.config.getSessionId(),
    );

    const reasonSuffix = this.params.reason
      ? `\n\nReason: ${this.params.reason}`
      : '';
    const displayText = this.params.reason
      ? `Switching to Plan mode: ${this.params.reason}`
      : 'Switching to Plan mode';
    const toolUseResult: PayloadResult = {
      summary: displayText,
      payload: planFilePath,
    };

    // 【補足】llmContent は LLM に返す本文で、プランモード中の行動手順（調査 → 方針比較 → 必要なら質問 →
    // 計画立案 → ExitPlanMode で承認依頼）と「まだファイルを書き換えないこと」を指示する。
    // returnDisplay は UI に表示する短い文、toolUseResult はプランファイルパスを持つ構造化結果。
    return {
      llmContent:
        `Entered plan mode.${reasonSuffix}\n\n` +
        `You should now focus on exploring the codebase and designing an implementation approach.\n\n` +
        `In plan mode, you should:\n` +
        `1. Thoroughly explore the codebase to understand existing patterns\n` +
        `2. Identify similar features and architectural approaches\n` +
        `3. Consider multiple approaches and their trade-offs\n` +
        `4. Use ${ASK_USER_TOOL_NAME} if you need to clarify the approach\n` +
        `5. Design a concrete implementation strategy\n` +
        `6. When ready, use ${EXIT_PLAN_MODE_TOOL_NAME} to present your plan for approval\n\n` +
        `**Plan file**: Write your plan to ${planFilePath}\n\n` +
        `Remember: DO NOT write or edit any files yet. This is a read-only exploration and planning phase.`,
      returnDisplay: displayText,
      toolUseResult,
    };
  }
}
