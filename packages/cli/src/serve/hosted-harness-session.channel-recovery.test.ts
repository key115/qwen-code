/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness セッションで、チャネル（メール等の外部メッセージ）や
// PR 監視（pr_event）といった「ウェイクポンプ所有」の入力のターンが、ツール実行途中で中断（パーク）した後の
// 回復動作を検証する結合テスト。
// ウェイクポンプ（HostedMonitorWakeScheduler, hosted-monitor-wake.ts）は、ユーザー以外の契機の入力を
// ターンとして順番に実行する仕組みで、ターン実行は createMonitorWakeRunTurn（hosted-monitor-wake-turn.ts）、
// クラッシュ後の回復は hosted-harness-session/wake-recovery.ts が担う。
// 主な観点:
//   1. パークしたチャネルターンを、Broker（外部ワークスペース）で実行停止を確認したうえで cancelled に決着させること
//   2. 一時障害では「ブロック状態に固定（latch）」せず再試行すること、検証できないものを決着済みと偽らないこと
//   3. Runtime の後片付け義務（cleanup debt）を、元の所有者への解放が成功するまで保持すること
//   4. チャネル操作ルート（/channels/operations）のエラー分類（503 と 400 の区別）
import {
  BOOT_ID,
  SESSION_ID,
  app,
  headers,
  hookPin,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import {
  capturedWakeSession,
  mockBrokerBroker,
} from './hosted-harness-session-wake.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import * as hostedHistory from './hosted-file-history.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { ManagedSessionStoreTransportError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { channelInputId } from '@qwen-code/qwen-code-core/managed-runtime/managed-channel-operations.js';
import { HostedChannelSession } from './hosted-channel-session.js';
import { submitPrEventInput } from './hosted-pr-watch-session.js';
import { PR_EVENT_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-pr-watch-operations.js';
import { commitHostedFileHistory } from './hosted-file-history.js';
import { oweHostedTurnCleanup } from './hosted-turn-cleanup.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import { HOSTED_TOOL_APPROVAL_POLICY } from './hosted-tool-approval.js';
import * as stdio from '../utils/stdioHelpers.js';
import { HostedMonitorWakeScheduler } from './hosted-monitor-wake.js';
import { createMonitorWakeRunTurn } from './hosted-monitor-wake-turn.js';

// 【補足】describe 名は他の分割テストファイルと共通。useHostedTextSession() が共通の前後処理を登録する。
describe('Hosted Harness no-tool session', () => {
  useHostedTextSession();

  /**
   * A pump-owned turn died inside write_file, leaving an await_runtime
   * checkpoint and file_history.pendingTurn. Shared by the attachment
   * and the transient-retry witnesses. `inputSource` selects which wake
   * source owns the parked turn — channel by default, pr_event for the
   * PR-watch load-gate witness.
   *
   * 日本語
   * ポンプ所有のターンが write_file の途中で死に、await_runtime チェックポイントと
   * file_history.pendingTurn が残った状態を事前に書き込む。アタッチ時の回復と、一時障害時の再試行の
   * 両方の検証（witness）で共有する。`inputSource` はパークしたターンを所有するウェイクソースを選ぶ —
   * 既定はチャネル、PR 監視のロードゲート検証では pr_event。
   *
   * 【補足】その他の引数:
   *   - cleanupDebt: Runtime の後片付け義務（hosted.cleanup）も記録しておく
   *   - previousPromptId: 先行する完了済みユーザーターンを 1 つ書いておく（別の後片付け所有者を作るため）
   *   - interruption: 'runtime' = ツール実行中に中断 / 'queued' = 入力を投入しただけで未実行 /
   *     'approval' = ツール承認待ち（permission）で停止
   * 戻り値はパークしたターンの ID。サーバー起動前に Session Store（ローカル JSONL）へ直接書き込む。
   */
  async function prewriteChannelWriteInterruption(
    cleanupDebt = false,
    previousPromptId?: string,
    interruption: 'runtime' | 'queued' | 'approval' = 'runtime',
    inputSource: 'channel' | 'pr_event' = 'channel',
  ): Promise<string> {
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const journalStore = new LocalJsonlManagedSessionJournalStore({
      runtimeBaseDir: state.root,
      sessionId: SESSION_ID,
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
    });
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: key,
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore,
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              sessionId: SESSION_ID,
              toolProfile: 'hosted-workspace-files/1',
              ...(cleanupDebt || previousPromptId
                ? {}
                : { hookCatalog: hookPin }),
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    // 【補足】チャネル入力を一意に識別する情報。channelInputId() がこれから決定的な入力 ID を作る。
    const channelIdentity = {
      tenantId: 'tenant',
      channelInstanceId: 'mail-1',
      accountGeneration: 1,
      platformEventId: '1700:99',
      semanticRevision: 1,
    };
    const channelTurn =
      inputSource === 'pr_event'
        ? `prw-${'c'.repeat(64)}:input`
        : channelInputId(channelIdentity);
    try {
      const channels = new HostedChannelSession(
        {
          authority: managed.authority,
          resources: managed.resources,
          sink: managed.sink,
        },
        key,
      );

      // 【補足】previousPromptId 指定時: 完了済みのユーザーターン（入力受理 + completed の turn_result 記録）を先に書く。
      if (previousPromptId) {
        const content = Buffer.from(
          JSON.stringify([{ type: 'text', text: 'prior completed turn' }]),
        );
        await managed.authority.submitInput(
          {
            operation: 'submitInput',
            commandId: previousPromptId,
            sessionKey: key,
            contentDigest: createHash('sha256').update(content).digest('hex'),
          },
          {
            inputId: previousPromptId,
            turnId: previousPromptId,
            source: 'hosted-harness',
            contentRef: await resources.publish('managed-input', content),
            admissionRef: await resources.publish(
              'managed-admission',
              Buffer.from('{}'),
            ),
            deadline: null,
            wakeReason: 'input',
          },
        );
        await createManagedHarnessHandle(managed).ensureRunnable();
        await managed.sink.write({
          uuid: `${previousPromptId}:terminal`,
          parentUuid: null,
          sessionId: SESSION_ID,
          timestamp: new Date().toISOString(),
          type: 'system',
          subtype: 'turn_result',
          cwd: state.root,
          version: 'hosted-harness/1',
          daemonPromptId: previousPromptId,
          systemPayload: {
            promptId: previousPromptId,
            state: 'completed',
            stopReason: 'end_turn',
            endedAt: Date.now(),
          },
        } as ChatRecord);
      }
      // 【補足】入力ソースに応じて、PR 監視イベント（CI 失敗）か、メールチャネルの受信メッセージを投入する。
      if (inputSource === 'pr_event') {
        await submitPrEventInput(managed, key, {
          inputId: channelTurn,
          owner: 'Owner',
          repo: 'Repo',
          prNumber: 7,
          transition: 'ci_failure',
          headSha: 'a'.repeat(40),
          evidence: 'Failed checks: build.',
          text: 'write deploy.txt',
          episode: 1,
        });
      } else {
        await channels.submitInput({
          inputId: channelTurn,
          channelInstanceId: channelIdentity.channelInstanceId,
          accountId: 'agent@example.com',
          accountGeneration: channelIdentity.accountGeneration,
          platformEventId: channelIdentity.platformEventId,
          semanticRevision: 1,
          scope: {
            kind: 'chat_thread',
            senderId: null,
            chatId: 'alice@example.com',
            threadId: 'thread-1',
          },
          policy: {
            adapter: 'email',
            senderPolicy: 'allowlist',
            allowedSenders: ['alice@example.com'],
            dispatchMode: 'followup',
          },
          senderId: 'alice@example.com',
          chatId: 'alice@example.com',
          threadId: 'thread-1',
          subject: 'Deploy',
          text: 'write deploy.txt',
          attachments: [],
          replyContext: { parent: '<a@example.com>', references: [] },
        });
      }
      // 【補足】'queued' は入力をキューに積んだだけで終了（ターンは開始していない）。
      if (interruption === 'queued') return channelTurn;
      // The wake turn began — its user record is minted — and died inside
      // write_file before the tool result arrived.
      // ウェイクターンは始まり（user 記録が作られ）、ツール結果が届く前に write_file の中で死んだ。
      await managed.sink.write({
        uuid: `${channelTurn}:user`,
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: state.root,
        version: 'hosted-harness/1',
        daemonPromptId: channelTurn,
        message: { role: 'user', parts: [{ text: 'write deploy.txt' }] },
      } as ChatRecord);
      // 【補足】ハーネスの実行権（activation）を確保し、以降のハーネス記録を書けるようにする。
      const harness = createManagedHarnessHandle(managed);
      await harness.ensureRunnable();
      // 【補足】'approval': write_file のツール承認要求（allow / deny の選択肢）を永続待機として記録して終了する。
      if (interruption === 'approval') {
        const requestId = 'channel-recovery-approval';
        const invocationRef = await resources.publish(
          'managed-tool-input',
          Buffer.from('{}'),
        );
        const now = Date.now();
        const optionsRef = await resources.publish(
          'managed-action-options',
          Buffer.from(
            JSON.stringify({
              v: 3,
              requestId,
              turnId: channelTurn,
              functionCallId: 'approval-call',
              toolName: 'write_file',
              policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
              inputRevision: 1,
              createdAt: now,
              expiresAt: now + 600_000,
              options: [
                { id: 'allow', label: 'Allow' },
                { id: 'deny', label: 'Deny' },
              ],
            }),
          ),
        );
        await harness.commitDurableWait(
          {
            requestId,
            kind: 'permission',
            source: 'tool_call',
            optionsRef,
            inputRevision: '1',
            invocationRef,
            attemptId: 'approval-attempt',
            routeRef: invocationRef,
          },
          { turnId: channelTurn, promptId: channelTurn },
        );
        return channelTurn;
      }
      // 【補足】cleanupDebt: このターンの Runtime を後で解放する義務をジャーナルに記録する。
      if (cleanupDebt) {
        const broker = new HostedWorkspaceBroker(
          { baseUrl: 'http://127.0.0.1:1', token: 'test' },
          key,
          channelTurn,
        );
        broker.runtime = {
          bindingId: 'binding',
          generation: '1',
          workspaceGeneration: '1',
        };
        await oweHostedTurnCleanup(managed, channelTurn, broker);
      }
      // 【補足】'runtime': write_file の tool.intent（実行意図）と await_runtime チェックポイント（Runtime の結果待ち）を記録する。
      // これがハーネスのクラッシュ時点で永続化されて残るものと同じ状態になる。
      const activation = managed.activation;
      const executionId = 'exec-channel-write';
      const toolDefinitionRef = await resources.publish(
        'managed-tool-definition',
        Buffer.from(JSON.stringify({ name: 'write_file' })),
      );
      const toolInput = await resources.publish(
        'managed-tool-input',
        Buffer.from(
          JSON.stringify({
            harnessSessionId: SESSION_ID,
            runtimeSessionId: channelTurn,
            payloadJson: JSON.stringify({
              toolName: 'write_file',
              input: { file_path: 'deploy.txt', content: 'x' },
            }),
          }),
        ),
      );
      await managed.authority.appendExecutionEvent(
        {
          operation: 'toolIntent',
          commandId: `tool-intent:${executionId}`,
          sessionKey: key,
          contentDigest: toolInput.digest,
        },
        (sequence) => ({
          v: 1,
          sequence,
          eventId: `tool-intent:${executionId}`,
          sessionKey: key,
          kind: 'tool.intent',
          occurredAt: Date.now(),
          subject: {
            type: 'activation',
            scopeId: activation.activationId,
            ...activation,
          },
          payload: {
            executionCallId: executionId,
            batchId: 'batch-1',
            ordinal: 0,
            toolDefinitionRef,
            argsRef: toolInput,
            outcomeSource: 'runtime',
          },
        }),
        { class: 'harness', activation },
      );
      await harness.commitAwaitRuntimeBatch(
        [
          {
            functionCallId: 'call-1',
            toolName: 'write_file',
            executionCallId: executionId,
            invocationBindingId: executionId,
            capabilityVersion: 'workspace-capability/1',
            policyVersion: 'preapproved-workspace-tools/1',
            mediaVersion: null,
            modelMessageId: 'message-1',
            partIndex: 0,
            ordinal: 0,
            inputDigest: 'a'.repeat(64),
            progressCursor: null,
            attemptId: 'attempt-1',
            routeRef: toolInput,
          },
        ],
        { turnId: channelTurn, promptId: channelTurn },
      );
      // 【補足】ファイル履歴に pendingTurn（変更途中のターン）を記録する。回復後はこれが null に戻るべき。
      await commitHostedFileHistory(managed, {
        schemaVersion: 1,
        state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
        pendingTurn: channelTurn,
        pendingUndo: null,
      });
    } finally {
      await managed.close();
    }
    return channelTurn;
  }

  // 【補足】事前書き込みしたセッションを load し、テストが内部状態を直接操作できるように返すヘルパー。
  // Broker の status は「実行は settled」と答え、ポンプの kick は無効化する（自動で回復を走らせず、
  // テスト側から scheduler.deps.failed / recoverBlocked を呼んで手順を制御するため）。
  async function loadChannelWakePark(
    interruption: 'runtime' | 'queued' | 'approval' = 'runtime',
  ) {
    const turnId = await prewriteChannelWriteInterruption(
      false,
      undefined,
      interruption,
    );
    mockBrokerBroker();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    vi.spyOn(HostedMonitorWakeScheduler.prototype, 'kick').mockImplementation(
      () => {},
    );
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
      })
      .expect(200);
    return {
      turnId,
      server,
      clientId: loaded.body.clientId,
      resident: capturedWakeSession(),
    };
  }

  // 【補足】ウェイクポンプが失敗してブロックした後、recoverBlocked（中断ファネル: interruption funnel）で
  // パークしたチャネルターンが harness_interruption として cancelled に決着し、ファイル履歴・返信計画が片付き、
  // その後のユーザープロンプトの履歴には元のメッセージが残っていることを検証する。
  it('recovers a blocked channel wake through its interruption funnel', async () => {
    const { turnId, server, clientId, resident } = await loadChannelWakePark();
    // 【補足】private な deps をテストから呼ぶため、unknown 経由で必要な形の型にキャストしている。
    const scheduler = resident.monitorWake as unknown as {
      deps: { failed(cause: unknown): void; recoverBlocked(): Promise<void> };
    };
    // 【補足】ポンプ失敗を通知 → ブロック状態から回復を実行。
    scheduler.deps.failed(new Error('wake pump failure'));
    await scheduler.deps.recoverBlocked();
    expect(resident.blocked).toBe(false);
    const settlements = resident.managed.authority
      .eventsInSequenceRange(1, resident.managed.authority.committedSequence)
      .filter(
        (event) =>
          event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
      );
    expect(settlements).toHaveLength(1);
    expect(settlements[0]!.payload).toMatchObject({
      outcome: 'cancelled',
      stopReason: 'harness_interruption',
    });
    expect(
      (await hostedHistory.readHostedFileHistory(resident.managed))
        ?.pendingTurn ?? null,
    ).toBeNull();
    // 【補足】中断されたチャネルターンには返信（reply）を計画しない。
    const channels = (resident as unknown as { channels: HostedChannelSession })
      .channels;
    expect(await channels.planReply(turnId)).toBeUndefined();
    // 【補足】回復を再実行しても何も起きない（冪等）。モデルはまだ一度も呼ばれていない。
    await scheduler.deps.recoverBlocked();
    expect(state.model).not.toHaveBeenCalled();
    // 【補足】新しいユーザープロンプトを送り、モデルに渡る履歴に中断ターンの user 記録が含まれることを確認する。
    const prompt = [{ type: 'text', text: 'what happened to the deployment?' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId: randomUUID(),
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(() => expect(state.model).toHaveBeenCalledOnce(), {
      timeout: settleTimeoutMs(),
    });
    const input = state.model.mock.calls[0]![0] as unknown as {
      history: ChatRecord[];
    };
    expect(
      input.history.find(
        (entry) => entry.daemonPromptId === turnId && entry.type === 'user',
      )?.message?.parts,
    ).toEqual([{ text: 'write deploy.txt' }]);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );
  });

  // 【補足】キュー中（未実行）のチャネル入力しか無いときにポンプ回復を行っても、その入力を取り消さないこと。
  // まだ何も実行していない入力は、後でポンプが普通に配送すべきだから。ブロックは維持される。
  it('never cancels a queued channel input while repairing a blocked wake pump', async () => {
    const { turnId, server, clientId, resident } =
      await loadChannelWakePark('queued');
    const scheduler = resident.monitorWake as unknown as {
      deps: { failed(cause: unknown): void; recoverBlocked(): Promise<void> };
    };
    scheduler.deps.failed(new Error('wake input read failure'));
    await scheduler.deps.recoverBlocked();
    expect(resident.blocked).toBe(true);
    expect(
      resident.managed.authority
        .eventsInSequenceRange(1, resident.managed.authority.committedSequence)
        .filter(
          (event) =>
            event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
        ),
    ).toHaveLength(0);
    expect(state.model).not.toHaveBeenCalled();
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );
  });

  // 【補足】ツール承認待ちで止まったチャネルターンは、ポンプ失敗後の回復でも決着させず、
  // 承認要求（requested）を残して後から解決（resolve → decided）できること。
  it('keeps channel approval resolvable after a wake pump failure', async () => {
    const { turnId, server, clientId, resident } =
      await loadChannelWakePark('approval');
    const scheduler = resident.monitorWake as unknown as {
      deps: { failed(cause: unknown): void; recoverBlocked(): Promise<void> };
    };
    scheduler.deps.failed(
      new Error('wake pump failed with an approval pending'),
    );
    await scheduler.deps.recoverBlocked();
    expect(resident.blocked).toBe(false);
    expect(
      resident.managed.authority.action('channel-recovery-approval')?.state,
    ).toBe('requested');
    expect(
      resident.managed.authority
        .eventsInSequenceRange(1, resident.managed.authority.committedSequence)
        .some(
          (event) =>
            event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
        ),
    ).toBe(false);
    expect(state.model).not.toHaveBeenCalled();
    await headers(
      supertest(server).post(
        `/session/${SESSION_ID}/actions/channel-recovery-approval/resolve`,
      ),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        optionId: 'allow',
        inputRevision: 1,
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      })
      .expect(200);
    expect(
      resident.managed.authority.action('channel-recovery-approval')?.state,
    ).toBe('decided');
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );
  });

  // 【補足】回復中に Broker 状態取得の失敗（broker）や、チェックポイント認可の拒否（checkpoint）が起きたら
  // ブロックを維持し、障害が解消した後の再実行で正しく決着することを検証する。
  it.each(['broker', 'checkpoint'] as const)(
    'retries blocked channel recovery after a %s refusal',
    async (fault) => {
      const { turnId, server, clientId, resident } =
        await loadChannelWakePark();
      const checkpoint =
        fault === 'checkpoint'
          ? vi
              .spyOn(resident.managed.authority, 'harnessRunAuthorization')
              .mockResolvedValue({ status: 'blocked', reason: 'invalid_state' })
          : undefined;
      if (fault === 'broker')
        vi.mocked(HostedWorkspaceBroker.prototype.status).mockRejectedValueOnce(
          new Error('broker unavailable'),
        );
      const scheduler = resident.monitorWake as unknown as {
        deps: { failed(cause: unknown): void; recoverBlocked(): Promise<void> };
      };
      scheduler.deps.failed(new Error('wake pump failure'));
      await scheduler.deps.recoverBlocked();
      expect(resident.blocked).toBe(true);
      expect(
        (await hostedHistory.readHostedFileHistory(resident.managed))
          ?.pendingTurn,
      ).toBe(turnId);
      checkpoint?.mockRestore();
      await scheduler.deps.recoverBlocked();
      expect(resident.blocked).toBe(false);
      const settlements = resident.managed.authority
        .eventsInSequenceRange(1, resident.managed.authority.committedSequence)
        .filter(
          (event) =>
            event.kind === 'turn.settled' && event.payload['turnId'] === turnId,
        );
      expect(settlements).toHaveLength(1);
      expect(settlements[0]!.payload).toMatchObject({
        outcome: 'cancelled',
        stopReason: 'harness_interruption',
      });
      expect(
        (await hostedHistory.readHostedFileHistory(resident.managed))
          ?.pendingTurn ?? null,
      ).toBeNull();
      expect(state.model).not.toHaveBeenCalled();
      await headers(supertest(server).delete(`/session/${SESSION_ID}`))
        .set('X-Qwen-Client-Id', clientId)
        .expect(204);
    },
  );

  // 【補足】チャネルのウェイクターンが Runtime をパークして保持している間は、新しいユーザープロンプトを
  // 409 hosted_turn_recovery_in_progress で拒否し、入力として受理（input.accepted）しないこと。
  it('refuses a fresh prompt while a channel wake holds a Runtime park', async () => {
    const { server, clientId, resident } = await loadChannelWakePark();
    const promptId = randomUUID();
    const prompt = [{ type: 'text', text: 'Wait for channel recovery' }];
    const response = await headers(
      supertest(server).post(`/session/${SESSION_ID}/prompt`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt,
        promptId,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(409);
    expect(response.body.code).toBe('hosted_turn_recovery_in_progress');
    expect(
      resident.managed.authority
        .eventsInSequenceRange(1, resident.managed.authority.committedSequence)
        .some(
          (event) =>
            event.kind === 'input.accepted' &&
            event.payload['turnId'] === promptId,
        ),
    ).toBe(false);
    expect(state.model).not.toHaveBeenCalled();
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );
  });

  it('recovers a channel turn interrupted inside a Write at attachment instead of refusing the load', async () => {
    // The R4 P1 witness: the load gate refused every attachment shape (the
    // input is pump-owned, so no takeover can match the marker) and the
    // pump that would settle the turn never started. The gate now lets the
    // pump's own recovery load.
    // R4 P1 の検証（レビュー第 4 ラウンドの指摘）: ロードゲートがあらゆるアタッチ形態を拒否しており（入力はポンプ所有なので、
    // どの引き継ぎもマーカーと一致し得ない）、ターンを決着させるはずのポンプが起動しなかった。
    // 現在のゲートは、ポンプ自身の回復のための load を通す。
    const channelTurn = await prewriteChannelWriteInterruption();
    mockBrokerBroker();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const server = await app(true);
    // Refused 409 hosted_turn_recovery_required before the gate exception.
    // ゲートの例外が入る前は 409 hosted_turn_recovery_required で拒否されていた。
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    // …and the pump settles right after attachment, with the stop proven
    // through the Broker rather than assumed.
    // …そしてアタッチ直後にポンプが決着させる。停止は推測ではなく Broker を通して証明される。
    await vi.waitFor(
      async () => {
        const journal = await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            sessionId: SESSION_ID,
          },
        });
        const settled = journal.events.filter(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === channelTurn,
        );
        expect(settled).toHaveLength(1);
        expect(settled[0]!.payload).toMatchObject({
          outcome: 'cancelled',
          stopReason: 'harness_interruption',
        });
      },
      { timeout: settleTimeoutMs() },
    );
    await vi.waitFor(
      async () => {
        const history = await headers(
          supertest(server).get(`/session/${SESSION_ID}/files/history`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .expect(200);
        expect(history.body.history?.pendingTurn ?? null).toBeNull();
      },
      { timeout: settleTimeoutMs() },
    );
    expect(
      vi.mocked(HostedWorkspaceBroker.prototype.status),
    ).toHaveBeenCalled();
    // The handback lands after the durable markers the waitFor blocks on
    // above; asserting it synchronously races them (round 6's flaky probe).
    // Runtime の返却（handback）は、上の waitFor が待っている永続マーカーより後に届く。
    // 同期的にアサートするとそれらと競合する（第 6 ラウンドで不安定だった検査）。
    await vi.waitFor(
      async () => {
        expect(
          vi.mocked(HostedWorkspaceBroker.prototype.release),
        ).toHaveBeenCalled();
      },
      { timeout: settleTimeoutMs() },
    );
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          clientId,
        )
      ).status,
    ).toBe(204);
  });

  it('cold-loads a pr_event turn parked inside a Workspace write instead of refusing the load', async () => {
    // R2-1: the load gate's pump-owned exemption must cover pr_event too.
    // The input is pump-owned, so no takeover can match its pendingTurn;
    // narrowing isPumpOwnedToolTurn back to channel-only refuses this load
    // 409 hosted_turn_recovery_required and kills the pump that would
    // settle the turn.
    // R2-1: ロードゲートのポンプ所有の例外は pr_event もカバーしなければならない。
    // 入力はポンプ所有なので、どの引き継ぎもその pendingTurn と一致しない。isPumpOwnedToolTurn を
    // チャネル専用に戻すと、この load は 409 hosted_turn_recovery_required で拒否され、ターンを決着させる
    // はずのポンプが止まってしまう。
    const prEventTurn = await prewriteChannelWriteInterruption(
      false,
      undefined,
      'runtime',
      'pr_event',
    );
    mockBrokerBroker();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    const readJournal = () =>
      LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
    // The park really is a pr_event turn's, not a channel one.
    // このパークは本当に pr_event ターンのものであり、チャネルのものではない。
    const accepted = (await readJournal()).events.filter(
      (event) =>
        event.kind === 'input.accepted' &&
        event.payload['turnId'] === prEventTurn,
    );
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.payload['source']).toBe(PR_EVENT_INPUT_SOURCE);
    // …and the pump recovers the parked attempt right after attachment
    // rather than delivering the input as a fresh turn: no model call, and
    // the turn settles. That is what proves the load let through a turn
    // genuinely owing a file-history recovery. pr_event rides the generic
    // wake-crash aftermath, whose terminal label differs from the
    // channel-specific one, so the label itself is not pinned here.
    // …そしてポンプはアタッチ直後にパークされた試行を回復する（入力を新規ターンとして配送するのではない）:
    // モデル呼び出しは無く、ターンは決着する。これが「load が本当にファイル履歴の回復を必要とするターンを
    // 通した」ことの証明になる。pr_event は汎用のウェイククラッシュ後処理に乗るので、その終端ラベルは
    // チャネル専用のものと異なる。そのためここではラベル自体は固定しない。
    await vi.waitFor(
      async () => {
        const settled = (await readJournal()).events.filter(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === prEventTurn,
        );
        expect(settled).toHaveLength(1);
      },
      { timeout: settleTimeoutMs() },
    );
    expect(state.model).not.toHaveBeenCalled();
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          clientId,
        )
      ).status,
    ).toBe(204);
  });

  it('retries an interrupted channel Write recovery after a transient fault instead of latching blocked', async () => {
    // The R6 P1 witness: one Broker-status fault, healthy afterwards. The
    // pump must not latch session.blocked on the first attempt — it
    // retries and the settlement still lands.
    // R6 P1 の検証: Broker の status が 1 回だけ失敗し、その後は正常。ポンプは最初の試行で
    // session.blocked を固定してはならない — 再試行し、決着は最終的に記録される。
    const channelTurn = await prewriteChannelWriteInterruption();
    mockBrokerBroker();
    const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
    status.mockRejectedValueOnce(new Error('broker hiccup'));
    status.mockResolvedValue({ state: 'settled' });
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    await vi.waitFor(
      async () => {
        const journal = await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            sessionId: SESSION_ID,
          },
        });
        const settled = journal.events.filter(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === channelTurn,
        );
        expect(settled).toHaveLength(1);
        expect(settled[0]!.payload).toMatchObject({ outcome: 'cancelled' });
      },
      { timeout: settleTimeoutMs() },
    );
    // The first attempt died at the fault; the busy retry proved the stop
    // on the second pass — never a terminal block.
    // 最初の試行は障害で死に、ビジー時の再試行が 2 回目で停止を証明した — 終端ブロックにはならない。
    expect(status.mock.calls.length).toBeGreaterThanOrEqual(2);
    await vi.waitFor(
      async () => {
        const history = await headers(
          supertest(server).get(`/session/${SESSION_ID}/files/history`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .expect(200);
        expect(history.body.history?.pendingTurn ?? null).toBeNull();
      },
      { timeout: settleTimeoutMs() },
    );
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          clientId,
        )
      ).status,
    ).toBe(204);
  });

  it('keeps an interrupted channel Write honest when the stop throws post-cancel and the retry reclaims the record', async () => {
    // R8-1 through the wake funnel: attempt 1 cancels the parked execution
    // and its post-cancel poll reads a still-reconcilable unknown — a throw
    // exit of the stop loop. The busy-cadence retry then reads the
    // reclaimed record as a definitive not-found, so only the unobserved id
    // carried across the attempts keeps the settle from journaling a
    // cancellation nobody witnessed.
    // R8-1 をウェイクファネル経由で: 試行 1 はパークされた実行を取り消し、取り消し後のポーリングで
    // 「まだ調停可能な unknown」を読む — これは停止ループの例外による脱出。ビジー周期の再試行では、
    // 回収済みのレコードを確定的な not-found として読む。したがって、試行をまたいで引き継がれた
    // 「未観測の ID」だけが、誰も目撃していない取り消しを決着としてジャーナルに書くことを防いでいる。
    // 【補足】status の応答: 1 回目 executing → 2 回目 unknown → 以降 undefined（Broker がレコードを回収済み）。
    const channelTurn = await prewriteChannelWriteInterruption();
    mockBrokerBroker();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValueOnce({ state: 'unknown' })
      // The retry: the Broker reclaimed the record.
      // 再試行: Broker はレコードを回収済み。
      .mockResolvedValue(undefined);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    await vi.waitFor(
      async () => {
        const journal = await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            sessionId: SESSION_ID,
          },
        });
        expect(
          journal.events.filter(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === channelTurn,
          ),
        ).toHaveLength(1);
      },
      { timeout: settleTimeoutMs() },
    );
    // The parked execution's journaled outcome is the honest unobservable
    // one — never the cancelled a witnessed stop would have earned.
    // パークされた実行のジャーナル上の結果は、正直な「観測不能（unknown）」— 停止を目撃した場合に
    // 得られる cancelled では決してない。
    // 【補足】トランスクリプトの tool_result 記録の executionStatus を見て確認する。
    const transcript = await headers(
      supertest(server).get(`/session/${SESSION_ID}/transcript`),
    ).set('X-Qwen-Client-Id', clientId);
    const outcomes = (
      transcript.body.events as Array<{ data?: { record?: ChatRecord } }>
    )
      .filter(
        (event) =>
          event.data?.record?.type === 'tool_result' &&
          event.data.record.daemonPromptId === channelTurn,
      )
      .map(
        (event) =>
          (
            event.data?.record?.message?.parts?.[0]?.functionResponse
              ?.response as Record<string, unknown> | undefined
          )?.['executionStatus'],
      );
    expect(outcomes).toEqual(['unknown']);
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          clientId,
        )
      ).status,
    ).toBe(204);
  });

  it('keeps an interrupted channel Write unsettled while its settle cannot verify the park', async () => {
    // R9-2 through the wake funnel: the stop proves cleanly, but the
    // settle's own authorization re-read faults transiently — a
    // retry-inviting refusal the funnel must answer busy with, never a
    // terminal record over a turn whose parked executions the settle
    // could not see.
    // R9-2 をウェイクファネル経由で: 停止はきれいに証明されるが、決着処理自身の認可の再読み込みが
    // 一時的に失敗する — これは再試行を促す拒否であり、ファネルは busy で応じなければならない。
    // 決着処理がパーク中の実行を確認できなかったターンの上に、終端レコードを書いてはならない。
    const channelTurn = await prewriteChannelWriteInterruption();
    mockBrokerBroker();
    // Hold the stop's first Broker read until the load answered, so the
    // settle block arms deterministically behind it; the block then
    // catches the settle's own re-read and the funnel's retryable check.
    // load が応答するまで停止処理の最初の Broker 読み取りを保留し、決着のブロックがその後ろで
    // 確実に有効になるようにする。そのブロックが、決着自身の再読み込みとファネルの再試行判定を捕まえる。
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockImplementation(async () => {
        await statusGate;
        return { state: 'settled' };
      });
    // 【補足】blockSettleReads が true の間だけ harnessRunAuthorization を「blocked / missing_state（ストア 503）」にする。
    let blockSettleReads = false;
    const original =
      LocalManagedSessionAuthority.prototype.harnessRunAuthorization;
    vi.spyOn(
      LocalManagedSessionAuthority.prototype,
      'harnessRunAuthorization',
    ).mockImplementation(async function (this: LocalManagedSessionAuthority) {
      if (blockSettleReads)
        return {
          status: 'blocked',
          reason: 'missing_state',
          message: 'Session Store answered 503',
        } as never;
      return original.call(this);
    });
    // 【補足】stderr へのログ出力を捕捉し、「次のウェイク試行へ回復を延期する」旨のログを検出する。
    const stderr = vi
      .spyOn(stdio, 'writeStderrLineSafe')
      .mockImplementation(() => undefined);
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(loaded.status).toBe(200);
    const clientId = loaded.body.clientId as string;
    // The pump is parked in the stop's gated Broker read now; arm the
    // settle block behind it and let the stop through.
    // ポンプは今、停止処理のゲート付き Broker 読み取りで止まっている。その後ろで決着のブロックを有効にし、停止を通す。
    await vi.waitFor(
      () => {
        expect(status.mock.calls.length).toBeGreaterThan(0);
      },
      { timeout: settleTimeoutMs() },
    );
    blockSettleReads = true;
    releaseStatus();
    // The settle's refusal surfaces as the retry-inviting busy answer.
    // 決着処理の拒否は、再試行を促す busy の応答として表に出る。
    await vi.waitFor(
      () => {
        expect(
          stderr.mock.calls.some(([line]) =>
            String(line).includes(
              'defers its recovery to the next wake attempt',
            ),
          ),
        ).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    const readSettled = async () =>
      (
        await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            sessionId: SESSION_ID,
          },
        })
      ).events.filter(
        (event) =>
          event.kind === 'turn.settled' &&
          event.payload['turnId'] === channelTurn,
      );
    // While the block holds, no terminal record lands over the park the
    // settle could not verify.
    // ブロックが続く間は、決着処理が確認できなかったパークの上に終端レコードは書かれない。
    expect(await readSettled()).toHaveLength(0);
    // The block lifts; the busy-cadence retry settles the turn for real.
    // ブロックが解除される。ビジー周期の再試行が本当にターンを決着させる。
    blockSettleReads = false;
    await vi.waitFor(
      async () => {
        expect(await readSettled()).toHaveLength(1);
      },
      { timeout: settleTimeoutMs() },
    );
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          clientId,
        )
      ).status,
    ).toBe(204);
  });

  // 【補足】中断されたチャネルターンを決着させた後も、Runtime の後片付け義務（cleanup debt）は
  // 元の所有者（同じ bindingId / generation）への release が成功するまで保持し、その間は回復ブロックで
  // 新しいプロンプトを拒否すること。retryRefused=true では自動再試行の release も失敗し、
  // その後の load 側の再試行で解消する。
  it.each([false, true])(
    'retains cleanup debt after interrupted channel settlement until original-owner release succeeds (retry refused: %s)',
    async (retryRefused) => {
      const channelTurn = await prewriteChannelWriteInterruption(true);
      mockBrokerBroker();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
        state: 'settled',
      });
      // 【補足】release: 1 回目は失敗、2 回目（自動再試行）は automaticRetry が解決されるまで保留。
      const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
      let finishAutomaticRetry!: () => void;
      const automaticRetry = new Promise<void>((resolve) => {
        finishAutomaticRetry = resolve;
      });
      release.mockRejectedValueOnce(new Error('release unavailable'));
      release.mockImplementationOnce(async () => {
        await automaticRetry;
        if (retryRefused) throw new Error('retry unavailable');
      });
      const kick = HostedMonitorWakeScheduler.prototype.kick;
      // Drive the retry at a barrier so the load overlaps it without racing
      // the scheduler's clock.
      // 再試行をバリア（明示的な合図）で駆動し、load がスケジューラの時計と競合せずにそれと重なるようにする。
      // 【補足】kick は最初の 1 回だけ本物を呼び、以降は無効化する（2 回目以降はテストから明示的に呼ぶ）。
      const kicks = vi
        .spyOn(HostedMonitorWakeScheduler.prototype, 'kick')
        .mockImplementation(() => undefined)
        .mockImplementationOnce(function (this: HostedMonitorWakeScheduler) {
          kick.call(this);
        });
      const server = await app(true);
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
      });
      expect(loaded.status).toBe(200);
      const authorize = (request: supertest.Test) =>
        headers(request).set(
          'X-Qwen-Client-Id',
          loaded.body.clientId as string,
        );
      const readJournal = () =>
        LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            sessionId: SESSION_ID,
          },
        });
      await vi.waitFor(
        async () => {
          expect(release).toHaveBeenCalledTimes(1);
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).expect(200);
          expect(status.body.recoveryBlocked).toBe(true);
        },
        // #14101: the debt settle crosses fsync-backed journal commits; the
        // default 1s waitFor window flaked on a loaded ubuntu-latest runner.
        // #14101: 後片付け義務の決着は fsync 付きのジャーナルコミットをまたぐ。既定の 1 秒の waitFor では、
        // 負荷の高い ubuntu-latest ランナーで不安定だった。
        { timeout: settleTimeoutMs() },
      );
      // 【補足】この時点: ターン決着は 1 件、hosted.cleanup（義務の記録）も 1 件、release は元の所有者宛て。
      const parked = await readJournal();
      const terminals = parked.events.filter(
        (event) => event.kind === 'turn.settled',
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]!.payload['turnId']).toBe(channelTurn);
      expect(
        parked.events.filter((event) => event.kind === 'hosted.cleanup'),
      ).toHaveLength(1);
      expect(release).toHaveBeenLastCalledWith({
        bindingId: 'binding',
        generation: '1',
      });
      expect(state.model).not.toHaveBeenCalled();
      // 【補足】後片付け義務が残っている間、新しいプロンプトは 409 で拒否され、ジャーナルは増えない。
      const nextPrompt = [{ type: 'text', text: 'must remain blocked' }];
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({
          prompt: nextPrompt,
          promptId: randomUUID(),
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(nextPrompt)).digest('hex')}`,
        })
        .expect(409);
      expect((await readJournal()).events).toHaveLength(parked.events.length);
      expect(state.model).not.toHaveBeenCalled();
      // 【補足】再駆動の手順:
      //   1. 最初のポンプ処理が終わるのを exclusive で待つ
      //   2. kick を本物で呼んで自動再試行（release 2 回目）を開始させる
      //   3. その保留中に passiveManagedRuntimeRecovery 付き load を送り、load が後片付け義務を確認（hasHostedCleanupDebt）するまで待つ
      //   4. 自動再試行を完了させ、load の応答を得る
      const redriven = await (async () => {
        const wake = kicks.mock.contexts[0] as HostedMonitorWakeScheduler;
        let initialPassFinished = false;
        await wake.exclusive(async () => {
          initialPassFinished = true;
        }, settleTimeoutMs());
        expect(initialPassFinished).toBe(true);
        kick.call(wake);
        const cleanup = await import('./hosted-turn-cleanup.js');
        const debt = vi.spyOn(cleanup, 'hasHostedCleanupDebt');
        try {
          await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2), {
            timeout: settleTimeoutMs(),
          });
          debt.mockClear();
          const managed = capturedWakeSession().managed;
          const loading = headers(
            supertest(server).post(`/session/${SESSION_ID}/load`),
          )
            .send({
              managedSessionStore: store(),
              passiveManagedRuntimeRecovery: true,
            })
            .then((response) => response);
          await vi.waitFor(
            () =>
              expect(
                debt.mock.calls.some(([session]) => session === managed),
              ).toBe(true),
            { timeout: settleTimeoutMs() },
          );
          finishAutomaticRetry();
          return await loading;
        } finally {
          finishAutomaticRetry();
          debt.mockRestore();
        }
      })();
      // 【補足】load は同じクライアントで成功。release は全て元の所有者・元の Runtime セッション ID 宛てで、
      // 最終的に hosted.cleanup が confirmed（ターン決着より後）になり、回復ブロックが解ける。
      expect(redriven.status).toBe(200);
      expect(redriven.body.clientId).toBe(loaded.body.clientId);
      expect(release).toHaveBeenCalledTimes(retryRefused ? 3 : 2);
      expect(release).toHaveBeenLastCalledWith({
        bindingId: 'binding',
        generation: '1',
      });
      for (const [owner] of release.mock.calls) {
        expect(owner).toEqual({ bindingId: 'binding', generation: '1' });
      }
      for (const broker of release.mock.contexts) {
        expect((broker as HostedWorkspaceBroker).runtimeSessionId).toBe(
          hostedRuntimeSessionId(channelTurn),
        );
      }
      const status = await authorize(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).expect(200);
      expect(status.body.recoveryBlocked).toBe(false);
      const journal = await readJournal();
      const confirmed = journal.events.filter(
        (event) =>
          event.kind === 'hosted.cleanup' &&
          event.payload['state'] === 'confirmed',
      );
      expect(confirmed).toHaveLength(1);
      expect(confirmed[0]!.sequence).toBeGreaterThan(terminals[0]!.sequence);
      expect(
        journal.events.filter((event) => event.kind === 'turn.settled'),
      ).toHaveLength(1);
      await authorize(
        supertest(server).delete(`/session/${SESSION_ID}`),
      ).expect(204);
    },
  );

  // 【補足】チャネル操作ルートで、Session Store の一時的な通信障害は 503（再試行可能）、
  // レコード検証での拒否は 400（確定的）と区別して返すこと（F10 の指摘）。
  it('crosses a durable store fault to 503 instead of mislabelling it as 400 (F10)', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    // 【補足】submit_input 操作の本文を作るヘルパー（メールで受信したメッセージを模した入力）。
    const body = (operationId: string, id: string, text: string) => ({
      operationId,
      kind: 'submit_input',
      inputId: id,
      channelInstanceId: 'mail-1',
      accountId: 'agent@example.com',
      accountGeneration: 1,
      platformEventId: `1700:${id === 'chin-f10a' ? 88 : 89}`,
      semanticRevision: 1,
      senderId: 'alice@example.com',
      chatId: 'alice@example.com',
      threadId: 'thread-1',
      subject: 'Bug',
      text,
      attachments: [
        {
          fileName: 'a.txt',
          mimeType: 'text/plain',
          bytesBase64: Buffer.from('note').toString('base64'),
        },
      ],
      replyContext: { parent: '<a@example.com>', references: [] },
      scope: {
        kind: 'chat_thread',
        senderId: null,
        chatId: 'alice@example.com',
        threadId: 'thread-1',
      },
      policy: {
        adapter: 'email',
        senderPolicy: 'allowlist',
        allowedSenders: ['alice@example.com'],
        dispatchMode: 'followup',
      },
    });
    // The store's own transient fault must never answer as a deterministic
    // verdict: its message class falls to the retryable envelope.
    // ストア自身の一時障害は、決して確定的な判定として答えてはならない: そのエラーの種類は再試行可能な応答形式に落とす。
    const failed = vi
      .spyOn(LocalManagedSessionResourceStore.prototype, 'publish')
      .mockImplementationOnce(async () => {
        throw new ManagedSessionStoreTransportError('Session Store flap');
      });
    const first = await headers(
      supertest(server).post(`/session/${SESSION_ID}/channels/operations`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send(body('aaaaaaaa-0000-4000-8000-000000000001', 'chin-f10a', 'reply'));
    expect(first.status).toBe(503);
    expect(first.body).toMatchObject({ code: 'channel_operation_failed' });
    failed.mockRestore();
    // A record-validation refusal stays the deterministic 400.
    // レコード検証による拒否は、確定的な 400 のまま。
    // 【補足】'€' は UTF-8 で 3 バイト。30,000 文字（約 90KB）で本文がレコードの上限を超える。
    const second = await headers(
      supertest(server).post(`/session/${SESSION_ID}/channels/operations`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send(
        body(
          'aaaaaaaa-0000-4000-8000-000000000002',
          'chin-f10b',
          '€'.repeat(30_000),
        ),
      );
    expect(second.status).toBe(400);
    expect(second.body).toMatchObject({
      code: 'invalid_channel_operation',
    });
    // And the healthy path admits the same work afterwards.
    // そして正常な経路では、その後に同じ仕事が受理される。
    const third = await headers(
      supertest(server).post(`/session/${SESSION_ID}/channels/operations`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send(body('aaaaaaaa-0000-4000-8000-000000000003', 'chin-f10a', 'reply'));
    expect(third.status).toBe(202);
    // The admitted turn must reach its terminal record before the close —
    // a delete that lands mid-turn answers 409 (hosted_session_busy).
    // 受理されたターンは close の前に終端レコードに到達しなければならない —
    // ターンの途中で届いた delete は 409（hosted_session_busy）を返す。
    await vi.waitFor(
      async () => {
        const journal = await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: {
            tenantId: 'tenant',
            workspaceId: 'workspace',
            sessionId: SESSION_ID,
          },
        });
        expect(
          journal.events.some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === 'chin-f10a',
          ),
        ).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    // The terminal record lands while the pump's own busy epoch is still
    // closing out, so the close can answer 409 for one more tick — a
    // refused close is a no-op, and the retry converges (F10's gate).
    // 終端レコードは、ポンプ自身のビジー期間がまだ閉じ終わっていないうちに書かれるので、close はもう 1 tick
    // 409 を返すことがある — 拒否された close は何もしない（no-op）ので、再試行すれば収束する（F10 のゲート）。
    await vi.waitFor(
      async () => {
        expect(
          (
            await headers(
              supertest(server).delete(`/session/${SESSION_ID}`),
            ).set('X-Qwen-Client-Id', clientId)
          ).status,
        ).toBe(204);
      },
      { timeout: settleTimeoutMs() },
    );
  });

  // 【補足】claim で保護された（operationId が 'channel-reconcile:' + 64 桁）チャネル調停は、
  // settle_delivery かつ outcome: 'unknown' のときだけ受け付けること。形式違いは 400 で settle を呼ばない。
  // 正しい形式では settle に operationId が渡され、通常の UUID の operationId では undefined が渡される
  // （配送 ID 'missing' は存在しないので、どちらも 409 になる）。
  it('accepts claim-fenced channel reconciliation only for an unknown settlement', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .expect(200);
    const request = (body: Record<string, unknown>) =>
      headers(
        supertest(server).post(`/session/${SESSION_ID}/channels/operations`),
      )
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .send(body);
    const operationId = `channel-reconcile:${'a'.repeat(64)}`;
    const body = {
      operationId,
      kind: 'settle_delivery',
      deliveryId: 'missing',
      outcome: 'unknown',
    };
    const settle = vi.spyOn(HostedChannelSession.prototype, 'settle');
    await request({ ...body, operationId: `${operationId}x` }).expect(400);
    await request({ ...body, outcome: 'rejected' }).expect(400);
    await request({ ...body, kind: 'cancel_delivery' }).expect(400);
    expect(settle).not.toHaveBeenCalled();
    await request(body).expect(409);
    expect(settle).toHaveBeenLastCalledWith('missing', 'unknown', operationId);
    await request({ ...body, operationId: randomUUID() }).expect(409);
    expect(settle).toHaveBeenLastCalledWith('missing', 'unknown', undefined);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .expect(204);
  });

  // 【補足】チャネルターンの後片付けを消化する際、別の（先行ターンの）後片付け義務の release が一時失敗しても
  // 再試行で解消し、それまでは新しいターンをブロックし続けること。
  it('retries consumed channel cleanup while keeping new turns blocked', async () => {
    const previous = 'previous-prompt';
    const channelTurn = await prewriteChannelWriteInterruption(false, previous);
    mockBrokerBroker();
    vi.spyOn(HostedMonitorWakeScheduler.prototype, 'kick').mockImplementation(
      () => {},
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    // 【補足】release のモック: チャネルターンの Runtime は既に無い（404）、先行ターンの Runtime は faults 回だけ 503 で失敗する。
    const owners: string[] = [];
    let faults = 0;
    vi.mocked(HostedWorkspaceBroker.prototype.release).mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        owners.push(this.runtimeSessionId);
        if (this.runtimeSessionId === channelTurn)
          throw new HostedWorkspaceBrokerRejection(
            404,
            'runtime_session_not_found',
          );
        if (this.runtimeSessionId === previous && faults-- > 0)
          throw new HostedWorkspaceBrokerRejection(503, 'runtime_unavailable');
      },
    );
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
      })
      .expect(200);
    // 【補足】先行ターン（previous）の Runtime について後片付け義務を記録する。
    const resident = capturedWakeSession();
    const broker = new HostedWorkspaceBroker(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      resident.managed.authority.sessionHeader.sessionKey,
      previous,
    );
    broker.runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
    await oweHostedTurnCleanup(resident.managed, previous, broker);
    // 【補足】ここから先行ターンの release を 2 回失敗させる。
    faults = 2;
    // 【補足】テスト用依存注入で捕捉したウェイクターン実行のパラメータから、ターン実行関数を直接作って呼ぶ。
    // 後片付けが失敗したので結果は 'busy'（後で再試行）。
    const params = wakeDeps.last as Parameters<
      typeof createMonitorWakeRunTurn
    >[0];
    expect(
      await createMonitorWakeRunTurn(params)({
        turnId: channelTurn,
        text: 'write deploy.txt',
        source: 'channel',
      }),
    ).toBe('busy');
    const scheduler = (
      resident as unknown as {
        monitorWake: {
          deps: {
            next: () => Promise<unknown>;
            recoverBlocked: () => Promise<void>;
          };
        };
      }
    ).monitorWake;
    // 【補足】次の入力は無く、セッションはブロック（cleanupBlocked も）。recoverBlocked を 2 回目に呼んだときに
    // release が成功してブロックが解ける。
    expect(await scheduler.deps.next()).toBeUndefined();
    expect(resident.blocked).toBe(true);
    expect(resident.cleanupBlocked).toBe(true);
    await scheduler.deps.recoverBlocked();
    expect(owners.filter((id) => id === previous)).toHaveLength(2);
    expect(resident.blocked).toBe(true);
    await scheduler.deps.recoverBlocked();
    expect(owners.filter((id) => id === previous)).toHaveLength(3);
    expect(resident.blocked).toBe(false);
    expect(resident.cleanupBlocked).toBe(false);
    expect(state.model).not.toHaveBeenCalled();
    const events = resident.managed.authority.eventsInSequenceRange(
      1,
      resident.managed.authority.committedSequence,
    );
    expect(
      events.filter(
        (event) =>
          event.kind === 'turn.settled' &&
          event.payload['turnId'] === channelTurn,
      ),
    ).toHaveLength(1);
    expect(
      events.filter((event) => event.kind === 'hosted.cleanup').at(-1)!.payload[
        'state'
      ],
    ).toBe('confirmed');
    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', loaded.body.clientId)
      .expect(204);
  });

  // 【補足】チャネルウェイクの Runtime が既に消えており（404）、別のプロンプト（previous）が後片付けの
  // 所有者になっている場合でも、ターンは settled で決着し、後片付けは confirmed になること（R2-63 の指摘）。
  it('settles a channel wake whose missing Runtime has another prompt cleanup owner (R2-63)', async () => {
    const previous = 'previous-prompt';
    const channelTurn = await prewriteChannelWriteInterruption(false, previous);
    mockBrokerBroker();
    vi.spyOn(HostedMonitorWakeScheduler.prototype, 'kick').mockImplementation(
      () => {},
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
    release.mockImplementation(async function (this: HostedWorkspaceBroker) {
      if (this.runtimeSessionId === channelTurn)
        throw new HostedWorkspaceBrokerRejection(
          404,
          'runtime_session_not_found',
        );
    });
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
      })
      .expect(200);
    const resident = capturedWakeSession();
    const broker = new HostedWorkspaceBroker(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      resident.managed.authority.sessionHeader.sessionKey,
      previous,
    );
    broker.runtime = {
      bindingId: 'binding',
      generation: '1',
      workspaceGeneration: '1',
    };
    await oweHostedTurnCleanup(resident.managed, previous, broker);
    const params = wakeDeps.last as Parameters<
      typeof createMonitorWakeRunTurn
    >[0];
    const runTurn = createMonitorWakeRunTurn(params);
    await expect(
      runTurn({
        turnId: channelTurn,
        text: 'write deploy.txt',
        source: 'channel',
      }),
    ).resolves.toBe('settled');
    expect(resident.blocked).toBe(false);
    expect(state.model).not.toHaveBeenCalled();
    const events = resident.managed.authority.eventsInSequenceRange(
      1,
      resident.managed.authority.committedSequence,
    );
    expect(
      events.filter(
        (event) =>
          event.kind === 'turn.settled' &&
          event.payload['turnId'] === channelTurn,
      ),
    ).toHaveLength(1);
    expect(
      events.filter((event) => event.kind === 'hosted.cleanup').at(-1)!.payload[
        'state'
      ],
    ).toBe('confirmed');
    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', loaded.body.clientId)
      .expect(204);
  });
});
