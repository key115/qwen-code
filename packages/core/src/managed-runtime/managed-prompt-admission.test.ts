/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FileManagedActivationStore,
  type ManagedActivationDescriptor,
} from './managed-activation-store.js';
import {
  ManagedPromptAdmissionController,
  type ManagedActivationSubmitter,
} from './managed-prompt-admission.js';
import {
  FileManagedSessionInbox,
  managedSessionPayloadRef,
  type ManagedSessionUserMessageInput,
} from './managed-session-inbox.js';

// 【補足】このファイルの役割: managed-prompt-admission.ts の ManagedPromptAdmissionController の単体テスト。
// ユーザーメッセージ受付（admission）の流れは次の 3 段階:
//   1. 受信箱（FileManagedSessionInbox、JSONL ファイル）にメッセージを永続化して受理（admit）
//   2. 受信箱上で「アクティベーション準備完了」（activationReady）に印を付ける
//   3. アクティベーション（セッションを起こして処理させる要求）を submitter に投入する
// 途中でプロセスが落ちても reconcile() で未完了のメッセージを再準備・再投入でき、
// 同じメッセージ ID の再送は冪等（idempotent）に扱われることを、一時ディレクトリ上の実ファイルで検証する。

// 【補足】受信箱とアクティベーションキューの上限（全体 / テナント単位）。テストでは超えない値にしている。
const inboxLimits = { maxPending: 10, maxPendingPerTenant: 5 };
const activationLimits = { maxQueued: 10, maxQueuedPerTenant: 5 };

// 【補足】指定 ID のユーザーメッセージ入力（テナント・セッション固定）を作るヘルパー。
function userMessage(messageId: string): ManagedSessionUserMessageInput {
  return {
    tenantId: 'tenant-a',
    sessionId: 'session-a',
    messageId,
    payload: { prompt: [{ type: 'text', text: 'hello' }] },
  };
}

describe('ManagedPromptAdmissionController', () => {
  let root: string;
  let inboxPath: string;
  let activationPath: string;

  // 【補足】テストごとに OS の一時ディレクトリ配下に専用ディレクトリを作り、終了後に削除する。
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'managed-admission-'));
    inboxPath = path.join(root, 'messages.jsonl');
    activationPath = path.join(root, 'activations.jsonl');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】アクティベーション投入時点で、受信箱からメッセージ本文が完全に読めること（state='admitted' かつ
  // activationReady=true）を submit のモック内で確認する。順序が逆だと、起こされたセッションが
  // まだ存在しないメッセージを読もうとして失敗する。投入内容（activationId=messageId、reason、
  // recovery='replay_safe'）も検証する。
  it('makes the complete message readable before activation submission', async () => {
    const inbox = await FileManagedSessionInbox.open(inboxPath);
    const input = userMessage('m1');
    const submit = vi.fn(async (activation: ManagedActivationDescriptor) => {
      expect(inbox.getByPayloadRef(input, activation.payloadRef)).toMatchObject(
        {
          state: 'admitted',
          activationReady: true,
          message: { payload: input.payload },
        },
      );
      return {
        created: true,
        activation: {
          descriptor: activation,
          queuedAt: 1,
          queueSequence: 1,
          status: 'queued' as const,
        },
      };
    });
    const controller = new ManagedPromptAdmissionController(
      inbox,
      { submit },
      inboxLimits,
    );

    await expect(controller.admit(input)).resolves.toMatchObject({
      created: true,
      message: { activationReady: true },
      activation: { created: true },
    });
    expect(submit).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      sessionId: 'session-a',
      activationId: 'm1',
      payloadRef: managedSessionPayloadRef(input),
      reason: 'user_message',
      recovery: 'replay_safe',
    });
  });

  // 【補足】呼び出し元が submit 中に入力オブジェクト（sessionId）を書き換えても、受理時に取り込んだ
  // 識別子のまま処理されること（入力オブジェクトへの参照を保持せず、受理時点の値を使う）を検証する。
  it('readies the captured identity when the caller mutates its object during submission', async () => {
    const inbox = await FileManagedSessionInbox.open(inboxPath);
    const input = {
      tenantId: 'tenant-a',
      sessionId: 'session-a',
      messageId: 'm1',
      payload: { prompt: [{ type: 'text', text: 'hello' }] },
    };
    const controller = new ManagedPromptAdmissionController(
      inbox,
      {
        submit: async (activation) => {
          input.sessionId = 'mutated-session';
          return {
            created: true,
            activation: {
              descriptor: activation,
              queuedAt: 1,
              queueSequence: 1,
              status: 'queued',
            },
          };
        },
      },
      inboxLimits,
    );

    await expect(controller.admit(input)).resolves.toMatchObject({
      message: {
        activationReady: true,
        message: { sessionId: 'session-a' },
      },
    });
    expect(inbox.get(userMessage('m1'))).toMatchObject({
      activationReady: true,
    });
  });

  // 【補足】アクティベーション投入が失敗しても、メッセージは受信箱に activationReady=true で残り、
  // 受信箱を開き直した（= プロセス再起動を模した）別コントローラーの reconcile() で再投入できること。
  // 既に準備済みなので readied は 0、アクティベーションストアには 1 件積まれる。
  it('recovers a ready durable message after activation submission failed', async () => {
    const inbox = await FileManagedSessionInbox.open(inboxPath);
    const failing: ManagedActivationSubmitter = {
      submit: async () => {
        throw new Error('activation store unavailable');
      },
    };
    const first = new ManagedPromptAdmissionController(
      inbox,
      failing,
      inboxLimits,
    );
    await expect(first.admit(userMessage('m1'))).rejects.toThrow(
      'activation store unavailable',
    );
    expect(inbox.listPending()).toMatchObject([
      { activationReady: true, message: { messageId: 'm1' } },
    ]);

    const reopenedInbox = await FileManagedSessionInbox.open(inboxPath);
    const activationStore =
      await FileManagedActivationStore.open(activationPath);
    const recovered = new ManagedPromptAdmissionController(
      reopenedInbox,
      {
        submit: (activation) =>
          activationStore.enqueue(activation, activationLimits),
      },
      inboxLimits,
    );

    await expect(recovered.reconcile()).resolves.toEqual({
      inspected: 1,
      readied: 0,
    });
    expect(reopenedInbox.get(userMessage('m1'))).toMatchObject({
      activationReady: true,
      message: { payload: userMessage('m1').payload },
    });
    expect(activationStore.listPending()).toMatchObject([
      {
        descriptor: {
          activationId: 'm1',
          payloadRef: managedSessionPayloadRef(userMessage('m1')),
        },
      },
    ]);
  });

  // 【補足】受理直後（準備完了の印を付ける前）に中断されたメッセージを reconcile() が準備完了にして投入すること。
  // 2 回目の reconcile() では readied=0 となり、アクティベーションも重複しない（enqueue は冪等）。
  it('readies and submits a message interrupted immediately after admission', async () => {
    const inbox = await FileManagedSessionInbox.open(inboxPath);
    const activationStore =
      await FileManagedActivationStore.open(activationPath);
    const input = userMessage('m1');
    await inbox.admit(input, inboxLimits);
    const controller = new ManagedPromptAdmissionController(
      inbox,
      {
        submit: (activation) =>
          activationStore.enqueue(activation, activationLimits),
      },
      inboxLimits,
    );

    await expect(controller.reconcile()).resolves.toEqual({
      inspected: 1,
      readied: 1,
    });
    expect(activationStore.listPending()).toHaveLength(1);
    await expect(controller.reconcile()).resolves.toEqual({
      inspected: 1,
      readied: 0,
    });
    expect(activationStore.listPending()).toHaveLength(1);
  });

  // 【補足】クライアントが同じメッセージ ID で再送しても、受信箱・アクティベーションとも新規作成されず
  // （created=false）、それぞれ 1 件のままであること（ネットワーク再試行で二重実行しないため）。
  it('keeps client retries idempotent after the ready admission', async () => {
    const inbox = await FileManagedSessionInbox.open(inboxPath);
    const activationStore =
      await FileManagedActivationStore.open(activationPath);
    const controller = new ManagedPromptAdmissionController(
      inbox,
      {
        submit: (activation) =>
          activationStore.enqueue(activation, activationLimits),
      },
      inboxLimits,
    );

    await expect(controller.admit(userMessage('m1'))).resolves.toMatchObject({
      created: true,
      activation: { created: true },
    });
    await expect(controller.admit(userMessage('m1'))).resolves.toMatchObject({
      created: false,
      activation: { created: false },
      message: { activationReady: true },
    });
    expect(inbox.listPending()).toHaveLength(1);
    expect(activationStore.listPending()).toHaveLength(1);
  });
});
