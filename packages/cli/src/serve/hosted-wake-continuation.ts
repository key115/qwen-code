/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: バックグラウンド通知（monitor の起床や子エージェントからの通知）で
// 始まった Turn がハーネスの中断（クラッシュ・再起動など）で途切れたとき、その続きを行う
// 「継続（continuation）入力」をセッションに投入・読み出しする。
// - enqueueHostedWakeContinuation: hosted-harness-session/wake-recovery.ts が中断 Turn の回復時に呼ぶ。
// - readHostedWakeContinuation / isHostedWakeContinuationId:
//   hosted-harness-session/wake-scheduler.ts が継続入力を Turn として実行する際に使う。
// 継続入力の turnId は中断 Turn の ID から決定的に導出されるため、何度回復しても二重投入されない。
import { createHash } from 'node:crypto';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  assertManagedSessionDurableRef,
  isChildNotificationSource,
  ManagedSessionRecordError,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { MonitorWakeTransientReadError } from './hosted-monitor-wake.js';

// 【補足】中断された Turn ID の SHA-256 から継続用 Turn ID を作る（決定的・冪等）。
export function hostedWakeContinuationId(interruptedTurnId: string): string {
  return `wake-recovery:${createHash('sha256').update(interruptedTurnId).digest('hex')}`;
}

// 【補足】Turn ID が継続用の形式（wake-recovery: + 64 桁 16 進）かを判定する。
export function isHostedWakeContinuationId(turnId: string): boolean {
  return /^wake-recovery:[0-9a-f]{64}$/.test(turnId);
}

// 【補足】ジャーナルから指定 turnId の input.accepted イベントを探す（無ければ undefined）。
function acceptedInput(session: ManagedSession, turnId: string) {
  return session.authority
    .eventsInSequenceRange(1, session.authority.committedSequence)
    .find(
      (event) =>
        event.kind === 'input.accepted' && event.payload['turnId'] === turnId,
    );
}

// 【補足】継続の対象になる入力元か。monitor 起床と子エージェント通知だけが対象で、
// ユーザー入力などは回復で自動継続しない。
function canContinue(source: unknown): boolean {
  return source === 'monitor' || isChildNotificationSource(source);
}

// 【補足】受理済み入力の本文（managed-input リソースの JSON）を読み、text を持つオブジェクトか検証する。
// ストア読み出しの失敗は一時的エラー（MonitorWakeTransientReadError）に包み、呼び出し側が再試行できるようにする。
// 本文の形式不正は恒久的なレコードエラー（ManagedSessionRecordError）とする。
async function inputBody(session: ManagedSession, turnId: string) {
  const input = acceptedInput(session, turnId);
  const ref = assertManagedSessionDurableRef(
    input?.payload['contentRef'],
    'wake continuation input',
  );
  if (ref.kind !== 'managed-input')
    throw new ManagedSessionRecordError('Wake continuation has no input.');
  let bytes: Buffer;
  try {
    bytes = await session.resources.read(ref);
  } catch (cause) {
    throw new MonitorWakeTransientReadError(String(cause), { cause });
  }
  const body: unknown = JSON.parse(bytes.toString('utf8'));
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new ManagedSessionRecordError('Invalid wake continuation input.');
  const fields = body as Record<string, unknown>;
  if (typeof fields['text'] !== 'string')
    throw new ManagedSessionRecordError('Wake continuation has no text.');
  return fields;
}

// 【補足】継続入力の本文を読み、その同一性（identity）を検証する。
// - interruptedTurnId から導出した ID が自分の turnId と一致すること
// - notificationTurnId（元の通知 Turn）が継続 ID ではないこと（継続の連鎖でも常に元通知を指す）
// - 入力元が継続対象であり、元通知と同じ入力元であること
// いずれかが崩れていれば改ざん・不整合とみなしてエラーにする。
async function continuationBody(session: ManagedSession, turnId: string) {
  const body = await inputBody(session, turnId);
  const interrupted = body['interruptedTurnId'];
  const notification = body['notificationTurnId'];
  const source = acceptedInput(session, turnId)?.payload['source'];
  if (
    typeof interrupted !== 'string' ||
    hostedWakeContinuationId(interrupted) !== turnId ||
    typeof notification !== 'string' ||
    isHostedWakeContinuationId(notification) ||
    !canContinue(source) ||
    acceptedInput(session, notification)?.payload['source'] !== source
  )
    throw new ManagedSessionRecordError('Invalid wake continuation identity.');
  return { text: body['text'] as string, notificationTurnId: notification };
}

/** Admit before the old settle: a crash between them must leave work owed. （古い Turn を確定させる前に受理すること: 両者の間でクラッシュしても、未処理の仕事が残るようにするため。） */
// 【補足】中断された Turn の継続入力をセッションに投入し、その turnId を返す（対象外なら undefined）。
// 手順:
//   1. 中断 Turn の入力元が継続対象か確認する。
//   2. 継続 ID を導出し、既に受理済みならその ID を返す（冪等）。
//   3. 中断 Turn 自体が継続だった場合は、その本文から元の通知 Turn ID を引き継ぐ。
//   4. 「履歴と回復済みツール結果を確認してから再開せよ、完了済み操作は繰り返すな」という
//      指示文を managed-input として公開（publish）し、submitInput でジャーナルに受理させる。
// 呼び出し元 wake-recovery.ts は、この後で中断 Turn を settle する（順序が重要）。
export async function enqueueHostedWakeContinuation(
  session: ManagedSession,
  interruptedTurnId: string,
): Promise<string | undefined> {
  const input = acceptedInput(session, interruptedTurnId);
  if (!canContinue(input?.payload['source'])) return undefined;
  const turnId = hostedWakeContinuationId(interruptedTurnId);
  if (acceptedInput(session, turnId)) return turnId;
  const notificationTurnId = isHostedWakeContinuationId(interruptedTurnId)
    ? (await continuationBody(session, interruptedTurnId)).notificationTurnId
    : interruptedTurnId;
  const body = Buffer.from(
    JSON.stringify({
      text:
        `Continue the interrupted background notification ${notificationTurnId}. ` +
        'Its previous attempt has been settled. Read the committed history and recovered tool results before choosing the next action. ' +
        'Do not repeat completed operations. An unknown outcome is not proof that an operation did not happen; inspect durable state before retrying.',
      interruptedTurnId,
      notificationTurnId,
    }),
  );
  const contentRef = await session.resources.publish('managed-input', body);
  const admissionRef = await session.resources.publish(
    'managed-admission',
    Buffer.from('{}'),
  );
  await session.authority.submitInput(
    {
      operation: 'submitInput',
      commandId: turnId,
      sessionKey: session.authority.sessionHeader.sessionKey,
      contentDigest: contentRef.digest,
    },
    {
      inputId: turnId,
      turnId,
      source: input!.payload['source'] as string,
      contentRef,
      admissionRef,
      deadline: null,
      wakeReason: 'input',
    },
  );
  return turnId;
}

// 【補足】継続 Turn を実行するときのプロンプト文を組み立てる。継続の指示文の後ろに、
// 元の通知本文を「Original notification:」として連結する。
// 呼び出し元: hosted-harness-session/wake-scheduler.ts。
export async function readHostedWakeContinuation(
  session: ManagedSession,
  turnId: string,
): Promise<{ text: string; notificationTurnId: string }> {
  const continuation = await continuationBody(session, turnId);
  const notification = await inputBody(
    session,
    continuation.notificationTurnId,
  );
  return {
    text: `${continuation.text}\n\nOriginal notification:\n${notification['text']}`,
    notificationTurnId: continuation.notificationTurnId,
  };
}
