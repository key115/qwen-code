/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  MonitorWakeTransientReadError,
  settlePendingMonitorInputs,
} from './hosted-monitor-wake.js';
import { pendingSessionInputs } from './hosted-wake-intake.js';
import {
  enqueueHostedWakeContinuation,
  hostedWakeContinuationId,
  readHostedWakeContinuation,
} from './hosted-wake-continuation.js';

// 【補足】このファイルの役割: hosted-wake-continuation.ts（起床継続）のテスト。
// monitor の起床や子エージェントからの通知で始まった Turn が、ワーカーの再起動などで途中終了した場合、
// hosted-harness-session/wake-recovery.ts は「続きをやるための継続入力（continuation）」をセッションに
// 投入してから、元の Turn を settle（確定）させる。ここではその継続入力について次を検証する:
//   - 再起動をまたいでも二重投入されず（冪等）、元通知の本文を引き継いだプロンプトが読めること
//   - 継続の投入に失敗しても、元の入力は未処理のまま残ること（仕事が消えない）
//   - 継続が連鎖しても元通知を指し続け、本文が肥大化しないこと
//   - 継続の対象外の入力元（ユーザー入力など）では何もしないこと
//   - ストア読み出しの一時障害は再試行可能なエラーになること
//   - セッション終了時に、モデルを呼ばずに残りの継続を取り消せること
// 実際の ManagedSession を一時ディレクトリに作り、ジャーナル（イベント列）の状態を直接確認している。

describe('durable wake continuation', () => {
  let root: string;
  let managed: Awaited<ReturnType<typeof openManagedSession>>;
  const sessionId = randomUUID();
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId,
  };
  // 【補足】テストで使う「元の通知 Turn」の ID（チームメンバーからの通知を想定した文字列）。
  const notification = 'member-1:accept:notify';

  // 【補足】セッションを開く（create=true なら新規作成）。毎回新しい workerId を使うので、
  // close → open は「別ワーカーがセッションを引き継いだ」状態（再起動）を再現する。
  async function open(create = false) {
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    return openManagedSession({
      runtimeBaseDir: root,
      transcriptPath: path.join(root, `${sessionId}.jsonl`),
      sessionId,
      sessionKey,
      cwd: root,
      version: 'test',
      workerId: randomUUID(),
      activationLeaseDurationMs: 60_000,
      resourceStore: resources,
      ...(create
        ? {
            create: {
              definitionRef: await resources.publish(
                'managed-definition',
                Buffer.from('{}'),
              ),
              rootSnapshotRef: await resources.publish(
                'managed-root',
                Buffer.from('{}'),
              ),
              createdBy: 'test',
            },
          }
        : {}),
    });
  }

  // 【補足】元の通知を、指定した入力元（source）からの入力としてジャーナルに受理させる。
  async function admit(source = 'child_agent') {
    await managed.authority.submitInput(
      {
        operation: 'submitInput',
        commandId: notification,
        sessionKey,
        contentDigest: 'a'.repeat(64),
      },
      {
        inputId: notification,
        turnId: notification,
        source,
        contentRef: await managed.resources.publish(
          'managed-input',
          Buffer.from(JSON.stringify({ text: 'alice finished the review' })),
        ),
        admissionRef: await managed.resources.publish(
          'managed-admission',
          Buffer.from('{}'),
        ),
        deadline: null,
        wakeReason: 'input',
      },
    );
  }

  // 【補足】受理済みでまだ settle されていない入力の turnId 一覧（未処理の仕事）を返す。
  function pending() {
    return pendingSessionInputs(
      managed.authority.eventsInSequenceRange(
        1,
        managed.authority.committedSequence,
      ),
    ).map((input) => input.turnId);
  }

  // 【補足】turn_result システム記録を書いて Turn を確定させる（既定は error = 中断扱い）。
  // 実際のハーネスが Turn 終了時に書く記録を模している。
  async function settle(
    turnId: string,
    state: 'error' | 'completed' = 'error',
  ) {
    await managed.sink.write({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      cwd: root,
      version: 'test',
      subtype: 'turn_result',
      systemPayload: {
        promptId: turnId,
        state,
        stopReason: state,
        endedAt: Date.now(),
      },
    });
  }

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'qwen-wake-continuation-'));
    managed = await open(true);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await managed.close();
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】継続対象の入力元（monitor / child_agent / workflow）ごとに、次の流れを検証する:
  //   1. 元通知を受理し、継続を投入 → 未処理は [元通知, 継続] の 2 件。
  //   2. 受理と settle の間でワーカーが再起動（close → open）。
  //   3. 再度 enqueue しても同じ ID が返り、ジャーナルに何も追記されない（committedSequence 不変）。
  //   4. 元通知を settle → 未処理は継続だけ。継続のプロンプトに元通知本文と
  //      「完了済み操作を繰り返すな」の指示が入っている。
  //   5. 継続も完了させて再オープンすると未処理は 0、チャット記録の投影（project）も空。
  it.each(['monitor', 'child_agent', 'workflow'])(
    'survives a restart between admission and settlement (%s)',
    async (source) => {
      await admit(source);
      const continuation = hostedWakeContinuationId(notification);
      await enqueueHostedWakeContinuation(managed, notification);
      expect(pending()).toEqual([notification, continuation]);
      await managed.close();
      managed = await open();
      const before = managed.authority.committedSequence;
      expect(await enqueueHostedWakeContinuation(managed, notification)).toBe(
        continuation,
      );
      expect(managed.authority.committedSequence).toBe(before);
      await settle(notification);
      expect(pending()).toEqual([continuation]);
      const turn = await readHostedWakeContinuation(managed, continuation);
      expect(turn.notificationTurnId).toBe(notification);
      expect(turn.text).toContain('alice finished the review');
      expect(turn.text).toContain('Do not repeat completed operations');
      await settle(continuation, 'completed');
      await managed.close();
      managed = await open();
      expect(pending()).toEqual([]);
      expect(await managed.sink.project()).toEqual([]);
    },
  );

  // 【補足】継続の受理（submitInput）が 1 回だけ失敗するようにモックする。失敗時は例外が伝わり、
  // 元通知は未処理のまま残ること、再試行すれば継続が投入されることを確認する。
  // 「継続を受理してから元を settle する」順序のおかげで、仕事が失われないことの検証。
  it('keeps the original input owed when follow-up admission fails', async () => {
    await admit();
    vi.spyOn(managed.authority, 'submitInput').mockRejectedValueOnce(
      new Error('store unavailable'),
    );
    await expect(
      enqueueHostedWakeContinuation(managed, notification),
    ).rejects.toThrow('store unavailable');
    expect(pending()).toEqual([notification]);
    await enqueueHostedWakeContinuation(managed, notification);
    expect(pending()).toEqual([
      notification,
      hostedWakeContinuationId(notification),
    ]);
  });

  // 【補足】継続自体がさらに中断された場合（継続の継続）を検証する。2 段目の継続は新しい ID だが
  // 長さは同じ（ハッシュ由来）で、読み出したプロンプトは 1 段目と同一 = 常に元通知を指し、
  // 指示文が中断のたびに積み重なって肥大化しない。
  it('keeps the root notification and bounded text across repeated interruptions', async () => {
    await admit();
    const first = (await enqueueHostedWakeContinuation(managed, notification))!;
    await settle(notification);
    const second = (await enqueueHostedWakeContinuation(managed, first))!;
    await settle(first);
    expect(second).not.toBe(first);
    expect(second.length).toBe(first.length);
    expect(await readHostedWakeContinuation(managed, second)).toEqual(
      await readHostedWakeContinuation(managed, first),
    );
    expect(pending()).toEqual([second]);
  });

  // 【補足】継続の対象外の入力元（チャネル、オートメーション、セッション間メッセージ、ユーザー入力）では
  // enqueue が undefined を返し、何も投入しないことを確認する。これらは入力元ごとの既存の回復方針に任せる。
  it.each(['channel', 'automation', 'session_message', 'hosted-harness'])(
    'preserves the source recovery policy (%s)',
    async (source) => {
      await admit(source);
      expect(
        await enqueueHostedWakeContinuation(managed, notification),
      ).toBeUndefined();
      expect(pending()).toEqual([notification]);
    },
  );

  // 【補足】resources.read の 2 回目（元通知本文の読み出し）だけ失敗させる。1 回目は継続本文の読み出し。
  // 結果は再試行可能な MonitorWakeTransientReadError になり、未処理の入力は消えずに残ることを確認する。
  // bind() は元のメソッドを this 付きで退避するため（モック内から本物を呼ぶ）。
  it('uses the wake read retry for unavailable original context', async () => {
    await admit();
    const turnId = (await enqueueHostedWakeContinuation(
      managed,
      notification,
    ))!;
    const read = managed.resources.read.bind(managed.resources);
    let reads = 0;
    vi.spyOn(managed.resources, 'read').mockImplementation(async (ref) => {
      if (++reads === 2) throw new Error('temporary context read failure');
      return read(ref);
    });
    await expect(
      readHostedWakeContinuation(managed, turnId),
    ).rejects.toBeInstanceOf(MonitorWakeTransientReadError);
    expect(pending()).toEqual([notification, turnId]);
  });

  // 【補足】セッション終了時に settlePendingMonitorInputs が、キューに残った継続をモデルを呼ばずに
  // 確定（取り消し）させることを確認する。戻り値は確定させた件数（1 件）。
  it('cancels queued continuations model-free on close', async () => {
    await admit();
    await enqueueHostedWakeContinuation(managed, notification);
    await settle(notification);
    expect(
      await settlePendingMonitorInputs({
        authority: managed.authority,
        sink: managed.sink,
        sessionId,
        cwd: root,
      }),
    ).toBe(1);
    expect(pending()).toEqual([]);
  });
});
