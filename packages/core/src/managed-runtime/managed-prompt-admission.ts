/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーメッセージ（プロンプト）をセッションの受信箱（inbox）に受け入れ、
// それを処理するアクティベーション（セッション実行の起動要求）を投入するコントローラー。
// 受け入れ → 「起動準備完了」印付け → アクティベーション投入、の順で行い、途中で落ちても reconcile() で
// 未投入分を再投入できる（アクティベーション ID = メッセージ ID なので再投入は冪等）。
// 本番コードからの直接の呼び出し元は見当たらず、テスト（managed-prompt-admission.test.ts、
// managed-terminal-identity-store.test.ts）から使われている【推測: 組み込み用の部品】。
import type {
  ManagedActivationDescriptor,
  ManagedActivationEnqueueResult,
} from './managed-activation-store.js';
import {
  managedSessionPayloadRef,
  type FileManagedSessionInbox,
  type ManagedSessionInboxAdmissionResult,
  type ManagedSessionInboxLimits,
  type ManagedSessionMessageSnapshot,
  type ManagedSessionUserMessageInput,
} from './managed-session-inbox.js';

// 【補足】アクティベーション投入先の抽象（実体は managed-activation-store.ts のストアなど）。
export interface ManagedActivationSubmitter {
  submit(
    activation: ManagedActivationDescriptor,
  ): Promise<ManagedActivationEnqueueResult>;
}

export interface ManagedPromptAdmissionResult
  extends ManagedSessionInboxAdmissionResult {
  readonly activation: ManagedActivationEnqueueResult;
}

// 【補足】reconcile の結果: 調べた保留メッセージ数と、新たに準備完了にした数。
export interface ManagedPromptReconciliationResult {
  readonly inspected: number;
  readonly readied: number;
}

export class ManagedPromptAdmissionController {
  private readonly limits: ManagedSessionInboxLimits;

  constructor(
    private readonly inbox: FileManagedSessionInbox,
    private readonly submitter: ManagedActivationSubmitter,
    limits: ManagedSessionInboxLimits,
  ) {
    this.limits = Object.freeze({ ...limits });
  }

  // 【補足】1. inbox に受け入れ（上限チェック・重複検出）→ 2. 準備完了の印 → 3. アクティベーション投入。
  // created は新規受け入れか（同じメッセージの再送なら false）を示す。
  async admit(
    input: ManagedSessionUserMessageInput,
  ): Promise<ManagedPromptAdmissionResult> {
    const admitted = await this.inbox.admit(input, this.limits);
    const message = await this.inbox.markActivationReady(
      admitted.message.message,
    );
    const activation = await this.submit(admitted.message);
    return { created: admitted.created, message, activation };
  }

  // 【補足】起動時などに呼び、保留中メッセージすべてについて準備完了の印と投入をやり直す（クラッシュ回復）。
  async reconcile(): Promise<ManagedPromptReconciliationResult> {
    const pending = this.inbox.listPending();
    let readied = 0;
    for (const message of pending) {
      if (!message.activationReady) {
        await this.inbox.markActivationReady(message.message);
        readied += 1;
      }
      await this.submit(message);
    }
    return { inspected: pending.length, readied };
  }

  // 【補足】メッセージからアクティベーション記述子を作る。recovery: 'replay_safe' は再実行しても安全なことを示す。
  private submit(
    snapshot: ManagedSessionMessageSnapshot,
  ): Promise<ManagedActivationEnqueueResult> {
    const { tenantId, sessionId, messageId } = snapshot.message;
    return this.submitter.submit({
      tenantId,
      sessionId,
      activationId: messageId,
      payloadRef: managedSessionPayloadRef(snapshot.message),
      reason: 'user_message',
      recovery: 'replay_safe',
    });
  }
}
