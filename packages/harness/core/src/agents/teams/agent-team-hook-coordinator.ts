/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チームメイト（チームに属するサブエージェント）用のフックコーディネーター。
// 既存のフックコーディネーター（SubagentHookCoordinator 等）を内側に包むデコレーター（Decorator パターン）で、
// 通常のフック処理に加えて次の 2 つを行う:
//   1. チームの受信箱（inbox）を定期ポーリングし、届いたメッセージを会話に注入する
//      （ターン終了時の fireAfter で継続プロンプトとして注入、または非同期コンテキストとして差し込む）。
//   2. ターンが終わり、注入すべきメッセージも無い（＝アイドルになる）ときに TeammateIdle フックを発火する。
//      フックが「止めるな / ブロック」と判断すれば、フィードバックを注入してエージェントを続行させる。
// 呼び出し元: agents/run-agent.ts（チームメイトとして実行する場合に createAgentTeamHookCoordinator() を使う）、
// agents/subagent-tool.ts（formatTeamMailboxMessages() で受信メッセージを整形）。

import {
  isSameBusiness,
  type BusinessInfo,
} from '../../qoder/business-info.js';
import type {
  HookAfterResult,
  HookBeforeResult,
  HookCoordinatorAdapter,
} from '../../core/hook-coordinator-types.js';
import type { HookAttachment } from '../../attachments/types.js';
import { NoopHookCoordinator } from '../../hooks/coordinators.js';
import type { HookSystem } from '../../hooks/hookSystem.js';
import { runLogger } from '../../utils/runLogger.js';
import { formatTeammateMessage } from './agent-team-peer-message.js';
import {
  markTeamMessageRead,
  readTeamInbox,
  type TeamMailboxMessage,
} from './agent-team-runtime.js';

// 【補足】オプションの意味:
//   - businessInfo: 業務単位の識別情報。これと異なる業務のメッセージは取り込まない
//   - teamName / memberName: 自分の受信箱を特定するキー
//   - hookSystem: TeammateIdle フックの発火に使う（Pick で必要なメソッドだけを要求）
//   - pollIntervalMs: 受信箱ポーリング間隔（既定 1000ms）
//   - injectAfterTurn: false ならターン終了時に受信メッセージを注入しない
//   - pollInbox: false なら受信箱を一切ポーリングしない
export interface AgentTeamHookCoordinatorOptions {
  businessInfo?: Readonly<BusinessInfo>;
  teamName: string;
  memberName: string;
  hookSystem?: Pick<HookSystem, 'fireTeammateIdleEvent'>;
  pollIntervalMs?: number;
  injectAfterTurn?: boolean;
  pollInbox?: boolean;
}

const TEAMMATE_IDLE_HOOK_FEEDBACK_PREFIX = 'TeammateIdle hook feedback:\n';

// 【補足】フック結果の添付（pendingAttachments）2 つを連結する。どちらも空なら undefined を返し、
// 結果オブジェクトに空配列のフィールドが紛れ込まないようにする。
function mergePendingAttachments(
  current: HookAttachment[] | undefined,
  incoming: HookAttachment[] | undefined,
): HookAttachment[] | undefined {
  const merged = [...(current ?? []), ...(incoming ?? [])];
  return merged.length > 0 ? merged : undefined;
}

// 【補足】HookCoordinatorAdapter（core/hook-coordinator-types.ts）を実装し、inner に処理を委譲しつつ
// 受信箱連携を追加する。状態:
//   - pendingMessages: ポーリングで見つけ、まだ会話に注入していないメッセージ
//   - seenMessageIds: 一度取り込んだメッセージ ID（重複取り込み防止）
//   - polling: 多重ポーリング防止フラグ / disposed: 破棄済みフラグ
export class AgentTeamHookCoordinator implements HookCoordinatorAdapter {
  private pendingMessages: TeamMailboxMessage[] = [];
  private readonly seenMessageIds = new Set<string>();
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private polling = false;
  private disposed = false;

  // 【補足】コンストラクタ引数に `private readonly` を付けると、同名のフィールド宣言と代入を
  // 自動で行う TypeScript の省略記法（parameter properties）。Java ではフィールド宣言＋代入を手書きする部分。
  constructor(
    private readonly inner: HookCoordinatorAdapter,
    private readonly options: AgentTeamHookCoordinatorOptions,
  ) {}

  // 【補足】一定間隔のポーリングを開始する。二重開始・破棄後の開始は無視する。
  // unref?.() でタイマーがプロセス終了を妨げないようにしている。
  start(): void {
    if (this.options.pollInbox === false) return;
    if (this.pollTimer || this.disposed) return;
    this.pollTimer = setInterval(() => {
      void this.pollNow();
    }, this.options.pollIntervalMs ?? 1000);
    this.pollTimer.unref?.();
  }

  // 【補足】受信箱の未読メッセージを読み、未取り込みかつ同じ業務（または業務情報なし）のものを
  // pendingMessages に追加する。ここでは既読にはしない（会話に注入した時点で既読化する）。
  // 読み込み失敗は警告ログだけ出して握りつぶし、エージェントの実行は止めない。
  async pollNow(): Promise<void> {
    if (this.options.pollInbox === false) return;
    if (this.polling || this.disposed) return;
    this.polling = true;
    try {
      const messages = await readTeamInbox({
        teamName: this.options.teamName,
        memberName: this.options.memberName,
        unreadOnly: true,
      });
      const unseen = messages.filter(
        (message) =>
          !this.seenMessageIds.has(message.id) &&
          (!message.businessInfo ||
            isSameBusiness(message.businessInfo, this.options.businessInfo)),
      );
      if (unseen.length > 0) {
        for (const message of unseen) {
          this.seenMessageIds.add(message.id);
        }
        this.pendingMessages.push(...unseen);
      }
    } catch (error) {
      runLogger.warn(
        `[AgentTeamHookCoordinator] Failed to read inbox for team "${this.options.teamName}" member "${this.options.memberName}":`,
        error,
      );
    } finally {
      this.polling = false;
    }
  }

  // 【補足】ターン開始前フック。inner の処理後に受信箱を確認しておき、
  // 届いていたメッセージは後で drainPendingAsyncContext() 経由で会話に差し込まれる。
  async fireBefore(
    promptId: string,
    prompt: string,
    imageUrls?: readonly string[],
    requestSetId?: string,
  ): Promise<HookBeforeResult | null> {
    const result = await this.inner.fireBefore(
      promptId,
      prompt,
      imageUrls,
      requestSetId,
    );
    await this.pollNow();
    return result;
  }

  // 【補足】ターン終了（エージェントループ完了）時のフック。判定順:
  //   1. inner（通常の SubagentStop フック等）が停止・ブロック・注入を返したら、それを優先してそのまま返す。
  //   2. injectAfterTurn が有効なら受信箱を確認し、未注入メッセージがあれば inject として返す
  //      → エージェントはメッセージを継続プロンプトとして受け取り、アイドルにならず処理を続ける。
  //   3. どちらも無ければアイドル状態になるので TeammateIdle フックを発火する。
  async fireAfter(
    promptId: string,
    prompt: string,
    response: string,
    options?: Parameters<HookCoordinatorAdapter['fireAfter']>[3],
  ): Promise<HookAfterResult | null> {
    const result = await this.inner.fireAfter(
      promptId,
      prompt,
      response,
      options,
    );
    if (result?.stopped || result?.blocked || result?.inject) {
      return result;
    }

    if (this.options.injectAfterTurn !== false) {
      await this.pollNow();
      const mailboxContext = await this.drainMailboxContext();
      if (mailboxContext) {
        return {
          ...(result ?? {}),
          inject: mailboxContext,
        };
      }
    }

    return this.fireTeammateIdleHook(result);
  }

  // 【補足】TeammateIdle フックを発火し、結果を HookAfterResult に変換する。
  // フックが停止要求またはブロック判定を返した場合、そのフィードバックを注入して
  // blocked: true / retryAsStopHook: true とし、Stop フックのブロック時と同じ経路でエージェントを続行させる。
  // （例: 「テストがまだ失敗しているのでアイドルになるな」とフックが判断したら作業を続けさせる）
  private async fireTeammateIdleHook(
    result: HookAfterResult | null,
  ): Promise<HookAfterResult | null> {
    const hookSystem = this.options.hookSystem;
    if (!hookSystem) return result;

    const aggregated = await hookSystem.fireTeammateIdleEvent(
      this.options.memberName,
      this.options.teamName,
    );
    const hookOutput = aggregated.finalOutput;
    const pendingAttachments = mergePendingAttachments(
      result?.pendingAttachments,
      aggregated.pendingAttachments,
    );

    if (hookOutput?.shouldStopExecution() || hookOutput?.isBlockingDecision()) {
      const feedback =
        hookOutput.modelInjection || hookOutput.getEffectiveReason();
      return {
        ...(result ?? {}),
        blocked: true,
        inject: `${TEAMMATE_IDLE_HOOK_FEEDBACK_PREFIX}${feedback}`,
        retryAsStopHook: true,
        systemMessage: hookOutput.systemMessage ?? result?.systemMessage,
        additionalContext:
          hookOutput.getAdditionalContext() ?? result?.additionalContext,
        suppressOutput:
          hookOutput.suppressOutput || result?.suppressOutput || undefined,
        pendingAttachments,
      };
    }

    if (pendingAttachments) {
      return {
        ...(result ?? {}),
        pendingAttachments,
      };
    }
    return result;
  }

  // 【補足】ターンの合間にエージェントループから呼ばれ、非同期に溜まったコンテキストを取り出す。
  // inner（非同期フックの結果）と受信箱メッセージの両方があれば空行で連結して返す。
  // 同期メソッドなので既読化は待たずに投げっぱなし（takeMailboxContext 内の `void`）。
  drainPendingAsyncContext(): string | undefined {
    const innerContext = this.inner.drainPendingAsyncContext();
    const mailboxContext = this.takeMailboxContext();
    if (innerContext && mailboxContext) {
      return `${innerContext}\n\n${mailboxContext}`;
    }
    return innerContext ?? mailboxContext;
  }

  // 【補足】takeMailboxContext（同期・既読化を待たない）と drainMailboxContext（非同期・既読化を待つ）は
  // 処理内容は同じで、呼び出し元が同期か非同期かで使い分けている。
  private takeMailboxContext(): string | undefined {
    if (this.pendingMessages.length === 0) return undefined;
    const messages = this.pendingMessages;
    this.pendingMessages = [];
    void this.markMessagesRead(messages);
    return formatTeamMailboxMessages(messages);
  }

  private async drainMailboxContext(): Promise<string | undefined> {
    if (this.pendingMessages.length === 0) return undefined;
    const messages = this.pendingMessages;
    this.pendingMessages = [];
    await this.markMessagesRead(messages);
    return formatTeamMailboxMessages(messages);
  }

  // 【補足】メッセージを並列（Promise.all）で既読化する。失敗したメッセージは seenMessageIds から外し、
  // 次回ポーリングで再び取り込まれるようにする（未読のまま残るため）。
  private async markMessagesRead(
    messages: TeamMailboxMessage[],
  ): Promise<void> {
    await Promise.all(
      messages.map(async (message) => {
        try {
          await markTeamMessageRead({
            teamName: this.options.teamName,
            memberName: this.options.memberName,
            messageId: message.id,
          });
        } catch (error) {
          this.seenMessageIds.delete(message.id);
          runLogger.warn(
            `[AgentTeamHookCoordinator] Failed to mark mailbox message "${message.id}" as read:`,
            error,
          );
        }
      }),
    );
  }

  async fireStopFailure(
    errorType: Parameters<HookCoordinatorAdapter['fireStopFailure']>[0],
    options?: Parameters<HookCoordinatorAdapter['fireStopFailure']>[1],
  ): Promise<void> {
    await this.inner.fireStopFailure(errorType, options);
  }

  // 【補足】破棄: ポーリングタイマーを止め、inner も破棄する。エージェント実行終了時に呼ばれる。
  dispose(): void {
    this.disposed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    this.inner.dispose();
  }
}

// 【補足】ファクトリ関数。inner が無い（フックシステム未設定）場合は何もしない NoopHookCoordinator を包み、
// 作成と同時にポーリングを開始する。
export function createAgentTeamHookCoordinator(
  inner: HookCoordinatorAdapter | undefined,
  options: AgentTeamHookCoordinatorOptions,
): AgentTeamHookCoordinator {
  const coordinator = new AgentTeamHookCoordinator(
    inner ?? new NoopHookCoordinator(),
    options,
  );
  coordinator.start();
  return coordinator;
}

// 【補足】受信箱メッセージを、モデルに見せるテキスト（送り手ごとのタグ付き）に整形し空行で連結する。
// 個々の整形は agent-team-peer-message.ts の formatTeammateMessage() が担う。
export function formatTeamMailboxMessages(
  messages: TeamMailboxMessage[],
): string {
  return messages
    .map((message) =>
      formatTeammateMessage({
        from: message.from,
        text: message.text,
        summary: message.summary,
        color: message.color,
      }),
    )
    .join('\n\n');
}
