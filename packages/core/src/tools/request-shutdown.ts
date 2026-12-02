/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * request_shutdown tool - ask a teammate to wind down.
 *
 * Leader-only **by registration**: `createToolRegistry` skips this tool when
 * building a subagent-context registry (`forSubAgent`), so a teammate's tool
 * list does not contain it and a teammate cannot emit a call for it at all.
 *
 * This used to be a `type: 'shutdown_request'` discriminator on `send_message`.
 * That shape was withdrawn because it made an illegal state *representable*:
 * the field was visible to every caller, its description ("structured message
 * type for control flow") reads as something a teammate writing a structured
 * report should set, and a teammate that set it had its report rejected and
 * discarded rather than delivered. Separating the tools makes the leader-only
 * property structural instead of a runtime error — see #9276.
 *
 * The delivered mailbox entry is unchanged: `sendStructuredMessage` still
 * writes `type: 'shutdown_request'` with `from: LEADER_NAME`. Only the tool
 * surface moved; the wire format did not.
 *
 * 日本語
 * request_shutdown ツール — チームメイト（teammate）に作業の終了（wind down）を依頼する。
 *
 * **登録の仕組みによって**リーダー専用になっている: `createToolRegistry` はサブエージェント
 * コンテキスト用のレジストリ（`forSubAgent`）を構築するときにこのツールを登録しないため、
 * チームメイトのツール一覧には存在せず、チームメイトはこのツールの呼び出しを生成することすらできない。
 *
 * 以前は `send_message` の `type: 'shutdown_request'` という判別子（discriminator）で表現していた。
 * その形は「不正な状態を*表現可能*にしてしまう」ため廃止された。そのフィールドは全呼び出し元から
 * 見えており、説明文（「制御フロー用の構造化メッセージ種別」）は、構造化レポートを書くチームメイトが
 * 設定すべきものに読めてしまう。しかも設定したチームメイトのレポートは配送されずに拒否・破棄されていた。
 * ツールを分離したことで、リーダー専用という性質が実行時エラーではなく構造的な保証になった（#9276 参照）。
 *
 * 配送されるメールボックス（mailbox）のエントリは変わっていない: `sendStructuredMessage` は今も
 * `from: LEADER_NAME` 付きで `type: 'shutdown_request'` を書き込む。移動したのはツールの入口だけで、
 * やり取りされるデータ形式（wire format）は変わっていない。
 *
 * 【補足】このファイルの役割: エージェントチーム機能（packages/core/src/agents/team/）で、リーダーが
 * チームメイトに停止を依頼するためのツール。実処理は TeamManager.requestShutdown()
 * （packages/core/src/agents/team/TeamManager.ts）が行う。packages/core/src/config/config.ts の
 * createToolRegistry() 内で動的 import され、サブエージェント用レジストリでは登録されない。
 * 通常のテキストメッセージ送信は send-message.ts（send_message ツール）が担当する。
 */

import type { Config } from '../config/config.js';
import type { PermissionDecision } from '../permissions/types.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import {
  getPlanRequiredTeammatePreApprovalMessage,
  isPlanRequiredTeammateAwaitingApproval,
  isSubagentLikeExecutionContext,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';

export interface RequestShutdownParams {
  /** Teammate name to wind down. Bare name, no `@`. （停止を依頼するチームメイト名。`@` を付けない素の名前） */
  to: string;
}

class RequestShutdownInvocation extends BaseToolInvocation<
  RequestShutdownParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: RequestShutdownParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return `Request shutdown for "${this.params.to}"`;
  }

  /**
   * Shutdown is cooperative — the teammate may reply `shutdown_rejected` — but
   * it still ends another agent's participation and releases its task
   * ownership. Keep the L4 default at 'ask' so AUTO routes through the
   * classifier rather than short-circuiting, matching `send_message`.
   *
   * 日本語
   * シャットダウンは協調的（cooperative）で、チームメイトは `shutdown_rejected` と返して断ることもできる。
   * それでも他エージェントの参加を終わらせ、そのタスク所有権を解放する操作である。そのため L4 の
   * 既定値は 'ask' のままにし、AUTO モードでも即許可せず分類器（classifier）を経由させる
   * （`send_message` と同じ扱い）。
   * 【補足】'ask' はユーザー確認（または AUTO モードでは自動分類器の判定）が必要という意味の権限判定。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  // 【補足】実行時のガードを順に適用し、すべて通過したら TeamManager.requestShutdown() を呼ぶ:
  // 1. プラン承認待ちのチームメイトなら拒否（承認前は副作用のあるツールを使わせない方針）
  // 2. サブエージェント相当のコンテキストなら拒否（リーダーなりすまし防止）
  // 3. アクティブなチームが無ければ拒否
  // 4. 宛先 to が空なら拒否
  // 失敗はすべて error 付き ToolResult で返し、例外は投げない。_signal（AbortSignal）は未使用。
  async execute(_signal: AbortSignal): Promise<ToolResult> {
    if (isPlanRequiredTeammateAwaitingApproval(this.config)) {
      const msg = getPlanRequiredTeammatePreApprovalMessage(
        ToolNames.REQUEST_SHUTDOWN,
      );
      return { llmContent: msg, returnDisplay: msg, error: { message: msg } };
    }

    // Absence from a subagent registry is the primary guarantee, but it only
    // covers registries that were *built* with `forSubAgent`. Some dispatch
    // paths reuse the parent's registry untouched — `runSingleDispatch`'s
    // workflow fast path hands the leader's own registry to a subagent — and
    // that registry does contain this tool. So the runtime check has to cover
    // every subagent-like context, not just a teammate identity.
    //
    // Fail closed rather than impersonate the leader: `requestShutdown` writes
    // the mailbox entry as `from: LEADER_NAME` and arms shutdown_approved
    // tracking for the target.
    //
    // 日本語
    // サブエージェントのレジストリに含まれないことが第一の保証だが、それは `forSubAgent` で*構築された*
    // レジストリにしか効かない。親のレジストリをそのまま再利用するディスパッチ経路もある
    // （`runSingleDispatch` のワークフロー高速経路はリーダー自身のレジストリをサブエージェントに渡す）ため、
    // そのレジストリにはこのツールが含まれる。したがって実行時チェックは、チームメイトという身元だけでなく
    // サブエージェント相当のあらゆるコンテキストを対象にしなければならない。
    //
    // リーダーになりすますよりは安全側に倒して失敗させる（fail closed）: `requestShutdown` は
    // メールボックスのエントリを `from: LEADER_NAME` として書き込み、対象の shutdown_approved
    // 追跡を開始してしまうからである。
    if (isSubagentLikeExecutionContext()) {
      const msg = 'Only the team leader can request shutdowns.';
      return { llmContent: msg, returnDisplay: msg, error: { message: msg } };
    }

    const teamManager = this.config.getTeamManager();
    if (!teamManager) {
      const msg = 'No active team. Create a team before requesting a shutdown.';
      return { llmContent: msg, returnDisplay: msg, error: { message: msg } };
    }

    const to = this.params.to?.trim();
    if (!to) {
      const msg = 'Recipient "to" is required.';
      return { llmContent: msg, returnDisplay: msg, error: { message: msg } };
    }

    try {
      await teamManager.requestShutdown(to);
      const msg = `Shutdown requested for "${to}".`;
      return { llmContent: msg, returnDisplay: msg };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { llmContent: msg, returnDisplay: msg, error: { message: msg } };
    }
  }
}

export class RequestShutdownTool extends BaseDeclarativeTool<
  RequestShutdownParams,
  ToolResult
> {
  constructor(private readonly config: Config) {
    super(
      ToolNames.REQUEST_SHUTDOWN,
      ToolDisplayNames.REQUEST_SHUTDOWN,
      'Ask a teammate to finish its current work and wind down. ' +
        'The teammate replies "shutdown_approved" or "shutdown_rejected: <reason>". ' +
        'Once a shutdown is pending the teammate is excluded from automatic task assignment. ' +
        'Leader-only. To send a teammate ordinary text, use send_message instead.',
      Kind.Other,
      {
        type: 'object',
        properties: {
          to: {
            type: 'string',
            description: 'Teammate name to wind down (bare name, no @).',
          },
        },
        required: ['to'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown （出力を Markdown として表示する）
      false, // canUpdateOutput （実行中の出力更新はしない）
      true, // shouldDefer — shutting a teammate down is infrequent （遅延ロード — チームメイトの停止は頻度が低いため、初期ツール一覧から外して tool_search 経由で発見させる）
      false, // alwaysLoad （常時ロードしない）
      'shutdown teammate team stop wind down finish',
    );
  }

  protected createInvocation(
    params: RequestShutdownParams,
  ): ToolInvocation<RequestShutdownParams, ToolResult> {
    return new RequestShutdownInvocation(this.config, params);
  }

  /**
   * The recipient is the whole action — forward it so the classifier can see
   * which teammate is being wound down.
   *
   * 日本語
   * 宛先こそがこの操作のすべてなので、分類器がどのチームメイトを停止させようとしているか
   * 判断できるよう、宛先を渡す。
   * 【補足】AUTO 権限モードの自動分類器に渡す入力を、判断に必要な項目だけに絞るためのフック。
   */
  override toAutoClassifierInput(
    params: RequestShutdownParams,
  ): Record<string, unknown> {
    return { to: params.to };
  }
}
