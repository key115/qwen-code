/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Content } from '@google/genai';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/utils/api-history-metadata.js';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { CompressionStatus } from '@qwen-code/qwen-code-core/core/turn.js';
import {
  ChatCompressionService,
  type ChatCompressionCandidate,
} from '@qwen-code/qwen-code-core/services/chatCompressionService.js';
import { loadCliConfig } from '../config/config.js';
import { HostedContextCompression } from './hosted-context-compression.js';
import { readManagedMessageBody } from '@qwen-code/qwen-code-core/managed-runtime/managed-message-chunks.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { enableManagedSessionDiagnostics } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-diagnostics.js';
import { startModelInvocationObservation } from '@qwen-code/qwen-code-core/telemetry/model-observation.js';

// 【補足】このファイルの役割: hosted-context-compression.ts の HostedContextCompression を検証する。
// HostedContextCompression は HTTP ルート（hosted-harness-session/lifecycle-routes.ts）からの要求で
// Managed Session の会話履歴を要約・圧縮（/compress 相当）するオーケストレーター。
// 圧縮は history_maintenance レコードとして永続化され、プロセス再起動後も resume() で再開できる。
// ここでは実物の Managed Session（一時ディレクトリ上）を使い、LLM 呼び出し部分
// （ChatCompressionService.prototype.compress）と CLI 設定の読み込みだけをモックして、
// 冪等性・排他・障害時の復旧・履歴の切り出し方を確認する。

// 【補足】vi.mock はモジュール全体を差し替える（ファイル読み込み時に巻き上げられて先に実行される）。
// - settings.js: 設定ファイルを読まず空の設定を返す（テストがローカル環境に依存しないように）
// - config.js: loadCliConfig をモック関数にし、beforeEach で下の偽 config を返させる
vi.mock('../config/settings.js', () => ({
  loadSettings: () => ({
    merged: {},
    getSystemHooks: () => undefined,
    getUserHooks: () => undefined,
    getProjectHooks: () => undefined,
  }),
}));
vi.mock('../config/config.js', () => ({ loadCliConfig: vi.fn() }));

// 【補足】偽のチャット。setHistory の呼び出し引数から「圧縮の入力として渡された履歴」を検証する。
const chat = {
  setHistory:
    vi.fn<(history: Content[], completed?: readonly string[]) => void>(),
  getLastPromptTokenCount: () => 0,
};
// 【補足】loadCliConfig が返す偽の CLI Config。圧縮処理が参照するメソッドだけを最小限に用意する。
const config = {
  initialize: vi.fn(),
  shutdown: vi.fn(),
  setUserMemory: vi.fn(),
  getAllConfiguredModels: () => [],
  getContentGeneratorConfig: () => ({ model: 'model' }),
  getChatCompression: () => undefined,
  getCompactionModel: () => undefined,
  getFastModel: () => undefined,
  getModelsConfig: () => ({ getCurrentAuthType: () => 'openai' }),
  refreshAuth: vi.fn(),
  switchModel: vi.fn(),
  getLlmClient: () => ({ getChat: () => chat }),
  getHookSystem: () => undefined,
};
// 【補足】テストごとに作り直す状態。busy / pendingHooks は HostedContextCompression に渡す
// コールバックが読む値で、テストから「Session が実行中」「未完了のフックがある」状態を切り替える。
let root: string;
let session: ManagedSession;
let compression: HostedContextCompression;
let busy = false;
let pendingHooks = false;
let onCompactionCommitted: ReturnType<typeof vi.fn>;

// 【補足】要約エンジンが返す圧縮候補。1000 トークンの履歴を、要約（user）と応答（model）の
// 2 メッセージ・20 トークンに圧縮した結果を表す。
const candidate: ChatCompressionCandidate = {
  newHistory: [
    { role: 'user', parts: [{ text: 'remember: blue' }] },
    { role: 'model', parts: [{ text: 'Understood.' }] },
  ],
  summary: 'remember: blue',
  info: {
    compressionStatus: CompressionStatus.COMPRESSED,
    originalTokenCount: 1000,
    newTokenCount: 20,
    newTokenCountIsEstimated: true,
  },
};

// 【補足】各テストの前準備:
// 1. 一時ディレクトリに実物の Managed Session を作成
// 2. 完了済みターン 1 つ分（user / assistant メッセージと turn_result システムレコード）を書き込む
//    ＝ 圧縮対象となる「元の履歴（original blue history）」
// 3. その Session に対する HostedContextCompression を生成
beforeEach(async () => {
  vi.clearAllMocks();
  busy = false;
  pendingHooks = false;
  onCompactionCommitted = vi.fn();
  vi.mocked(loadCliConfig).mockResolvedValue(config as never);
  root = await mkdtemp(path.join(os.tmpdir(), 'qwen-hosted-compression-'));
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: randomUUID(),
  };
  const resources = LocalManagedSessionResourceStore.create({
    runtimeBaseDir: root,
    sessionKey,
  });
  const ref = await resources.publish('definition', Buffer.from('{}'));
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'worker',
    activationLeaseDurationMs: 60_000,
    create: { definitionRef: ref, rootSnapshotRef: ref, createdBy: 'test' },
  });
  const promptId = randomUUID();
  for (const type of ['user', 'assistant'] as const)
    await session.sink.write({
      uuid: randomUUID(),
      parentUuid: null,
      sessionId: sessionKey.sessionId,
      timestamp: new Date().toISOString(),
      cwd: root,
      version: 'test',
      type,
      daemonPromptId: promptId,
      message: {
        role: type === 'user' ? 'user' : 'model',
        parts: [{ text: 'original blue history' }],
      },
    });
  await session.sink.write({
    uuid: randomUUID(),
    parentUuid: null,
    sessionId: sessionKey.sessionId,
    timestamp: new Date().toISOString(),
    cwd: root,
    version: 'test',
    type: 'system',
    subtype: 'turn_result',
    systemPayload: {
      promptId,
      state: 'completed',
      stopReason: 'end_turn',
      endedAt: Date.now(),
    },
  });
  compression = new HostedContextCompression({
    session,
    cwd: root,
    instructions: async () => 'instructions',
    busy: () => busy,
    hasPendingHooks: () => pendingHooks,
    onCompactionCommitted,
  });
});

// 【補足】バックグラウンドで動く圧縮処理（wait() で完了待ち）を待ってから Session を閉じ、一時ディレクトリを削除する。
afterEach(async () => {
  vi.restoreAllMocks();
  await compression?.wait();
  await session?.close();
  await rm(root, { recursive: true, force: true });
});

// 【補足】要約エンジン（ChatCompressionService.compress）を差し替えるヘルパー。
// ホスト環境では最近のファイルの復元（restoreRecentFiles）を行わないこと、元のトークン数が
// 渡されていることを検証しつつ、onPreparedCompaction（候補が用意できた時点のコールバック）で
// 候補を渡し、圧縮成功の結果を返す。戻り値の spy で呼び出し回数を検証できる。
function engine(prepared = candidate) {
  return vi
    .spyOn(ChatCompressionService.prototype, 'compress')
    .mockImplementation(async (_chat, options) => {
      expect(options.restoreRecentFiles).toBe(false);
      expect(options.originalTokenCount).toBeGreaterThan(0);
      await options.onPreparedCompaction?.(structuredClone(prepared));
      return { newHistory: prepared.newHistory, info: prepared.info };
    });
}

// 【補足】圧縮要求を作るヘルパー。operationId は冪等キー、expectedCompactionRevision は
// 楽観的排他のための「現在の圧縮リビジョン」（未圧縮なら 0）。
const intent = () => ({
  operationId: randomUUID(),
  expectedCompactionRevision: 0,
});

// 【補足】Session を閉じて別のワーカー（'replacement'）として開き直すヘルパー。
// プロセスのクラッシュや別ワーカーへの引き継ぎ（writer takeover）を模擬する。
async function reopen() {
  const sessionKey = session.authority.sessionHeader.sessionKey;
  await session.close();
  session = await openManagedSession({
    runtimeBaseDir: root,
    cwd: root,
    transcriptPath: path.join(root, 'transcript.jsonl'),
    sessionId: sessionKey.sessionId,
    sessionKey,
    version: 'test',
    workerId: 'replacement',
    activationLeaseDurationMs: 60_000,
  });
  compression = new HostedContextCompression({
    session,
    cwd: root,
    instructions: async () => 'instructions',
    busy: () => busy,
    hasPendingHooks: () => pendingHooks,
    onCompactionCommitted,
  });
}

describe('Hosted context compression', () => {
  // 【補足】圧縮の結果ごと（何もしない noop / 圧縮成功 / 要約が不正で失敗）に、
  // 要約用モデル呼び出しの統計（トークン数・リクエスト数）が history_maintenance レコードの
  // modelStatsRef に保存されることを確認する。統計は compression ソースとして集計され、
  // main（通常の会話）には計上されない。また手動圧縮はユーザーのターンではないので、
  // model.attempt / turn.settled イベントを発生させないことも確認する。
  it.each(['noop', 'compressed', 'business-failed'] as const)(
    'commits bounded model statistics for manual %s without a user turn',
    async (mode) => {
      await enableManagedSessionDiagnostics(session);
      vi.spyOn(ChatCompressionService.prototype, 'compress').mockImplementation(
        async (_chat, options) => {
          if (mode === 'noop')
            return {
              newHistory: null,
              info: {
                originalTokenCount: 0,
                newTokenCount: 0,
                compressionStatus: CompressionStatus.NOOP,
              },
            };
          const observation = startModelInvocationObservation({
            sessionId: session.authority.sessionHeader.sessionKey.sessionId,
            executionId: randomUUID(),
            model: 'summary',
            startedAt: Date.now(),
            retryAttempt: 1,
          });
          observation!.update({
            promptTokenCount: 30,
            candidatesTokenCount: 10,
            totalTokenCount: 40,
            cachedContentTokenCount: 0,
            thoughtsTokenCount: 0,
          });
          observation!.finish('success');
          if (mode === 'business-failed') throw new Error('Invalid summary');
          await options.onPreparedCompaction?.(structuredClone(candidate));
          return { newHistory: candidate.newHistory, info: candidate.info };
        },
      );
      const request = intent();
      const before = session.authority.committedSequence;
      await compression.admit(request);
      await compression.wait();
      const maintenance = session.authority.extensionRecord(
        'history_maintenance',
        request.operationId,
      )!.record as {
        schemaVersion: number;
        modelStatsRef: import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js').ManagedSessionDurableRef;
      };
      expect(maintenance.schemaVersion).toBe(2);
      expect(maintenance.modelStatsRef.kind).toBe(
        'managed-session-model-stats',
      );
      const saved = JSON.parse(
        (await session.resources.read(maintenance.modelStatsRef)).toString(),
      );
      expect(saved.statistics.sources.compression.requests.success).toBe(
        mode === 'noop' ? 0 : 1,
      );
      expect(saved.statistics.totals.requests.total).toBe(
        mode === 'noop' ? 0 : 1,
      );
      expect(saved.statistics.sources.main.requests.total).toBe(0);
      expect(saved.context).toBeNull();
      expect(
        session.authority
          .eventsInSequenceRange(
            before + 1,
            session.authority.committedSequence,
          )
          .some(
            (event) =>
              event.kind === 'model.attempt' || event.kind === 'turn.settled',
          ),
      ).toBe(false);
      expect(compression.status(request.operationId)).toMatchObject(
        mode === 'business-failed'
          ? { status: 'failed', failureCode: 'context_compression_failed' }
          : { status: 'completed', outcome: mode },
      );
    },
  );

  // 【補足】modelConfig コールバックが Session 固有の接続情報（API キー・ベース URL）を返す場合、
  // それがそのまま loadCliConfig（10 番目の引数）へ渡され、ホスト側に登録済みのモデルへ
  // switchModel しないことを確認する。
  it('compresses with the Session connection without a host model registration', async () => {
    const modelConfiguration = {
      authType: AuthType.USE_OPENAI,
      model: 'session-model',
      apiKey: 'session-key',
      baseUrl: 'https://session.example/v1',
    };
    compression = new HostedContextCompression({
      session,
      cwd: root,
      instructions: async () => '',
      busy: () => false,
      hasPendingHooks: () => false,
      modelConfig: async () => modelConfiguration,
    });
    engine();
    const request = {
      ...intent(),
      modelSelection: { modelId: modelConfiguration.model, revision: 1 },
    };
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)).toMatchObject({
      status: 'completed',
    });
    expect(
      vi.mocked(loadCliConfig).mock.calls[0]?.[9]?.modelConfiguration,
    ).toEqual(modelConfiguration);
    expect(config.switchModel).not.toHaveBeenCalled();
  });

  // 【補足】中断・キャンセルされたターンの「ひとまとまりのメッセージ群」（指示 → ツール呼び出し →
  // ツール結果）を、圧縮の入力に入れるときは丸ごと入れるか丸ごと除くかのどちらかにすること
  // （functionCall と functionResponse が片方だけ残ると API エラーになるため）を確認する。
  // 期待値:
  // - harness_interruption（ハーネス側の中断）で作業あり → 3 メッセージ全て残す
  // - harness_interruption で作業なし（指示のみ）→ 除外
  // - cancelled（ユーザーのキャンセル）→ 除外
  // snapshot=true は、以前の圧縮結果（chat_compression レコード）の末尾にそのグループが
  // 含まれているケースで、その場合も同じ規則が適用されることを確認する。
  // projectModelRecords が「圧縮を受け付けた時点のシーケンス番号（cut）」で 1 回だけ呼ばれる
  // こと（＝受付時点の履歴に固定される）も合わせて確認する。
  it.each(
    [false, true].flatMap((snapshot) =>
      [
        {
          stopReason: 'harness_interruption',
          work: true,
          expectedRoles: ['user', 'model', 'user'],
        },
        { stopReason: 'harness_interruption', work: false, expectedRoles: [] },
        { stopReason: 'cancelled', work: true, expectedRoles: [] },
      ].map((row) => ({ ...row, snapshot })),
    ),
  )(
    'keeps compact source groups whole: $stopReason, work=$work, snapshot=$snapshot',
    async ({ stopReason, work, expectedRoles, snapshot }) => {
      const promptId = randomUUID();
      const instruction = 'review COMPACT_REPRO then fix findings';
      const callId = `${promptId}:agent`;
      const sessionId = session.authority.sessionHeader.sessionKey.sessionId;
      const messages: Content[] = [
        { role: 'user', parts: [{ text: instruction }] },
        {
          role: 'model',
          parts: [{ functionCall: { id: callId, name: 'agent', args: {} } }],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: callId,
                name: 'agent',
                response: { output: 'Child started' },
              },
            },
          ],
        },
      ];
      if (!work) messages.splice(1);
      for (const [index, message] of messages.entries())
        await session.sink.write({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId,
          timestamp: new Date().toISOString(),
          cwd: root,
          version: 'test',
          type: (['user', 'assistant', 'tool_result'] as const)[index]!,
          daemonPromptId: promptId,
          message,
        });
      await session.sink.write({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId,
        timestamp: new Date().toISOString(),
        cwd: root,
        version: 'test',
        type: 'system',
        subtype: 'turn_result',
        daemonPromptId: promptId,
        systemPayload: {
          promptId,
          state: 'cancelled',
          stopReason,
          endedAt: Date.now(),
        },
      });
      if (snapshot) {
        const projected = await session.sink.projectModelHistory();
        const group = projected.apiHistory.filter((entry) =>
          entry.parts?.some(
            (part) =>
              part.text === instruction ||
              part.functionCall?.id === callId ||
              part.functionResponse?.id === callId,
          ),
        );
        await session.sink.write({
          uuid: randomUUID(),
          parentUuid: null,
          sessionId,
          timestamp: new Date().toISOString(),
          cwd: root,
          version: 'test',
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: candidate.info,
            compressedHistory: [...candidate.newHistory, ...group],
            summaryPrefixLength: 2,
            promptIds: [
              null,
              null,
              ...group.map((entry) => getApiHistoryPromptId(entry) ?? null),
            ],
          },
        });
      }
      engine();
      const project = vi.spyOn(session.sink, 'project');
      const projectModel = vi.spyOn(session.sink, 'projectModelRecords');
      const cut = session.authority.committedSequence;
      const request = {
        ...intent(),
        expectedCompactionRevision: compression.revision,
      };
      await compression.admit(request);
      expect(project).not.toHaveBeenCalled();
      expect(projectModel).toHaveBeenCalledExactlyOnceWith(cut);
      await compression.wait();
      expect(compression.status(request.operationId)?.status).toBe('completed');
      const history = chat.setHistory.mock.calls[0]![0];
      expect(
        history.some((entry) =>
          entry.parts?.some(
            (part) =>
              part.text ===
              (snapshot ? 'remember: blue' : 'original blue history'),
          ),
        ),
      ).toBe(true);
      const interruptedGroup = history.filter((entry) =>
        entry.parts?.some(
          (part) =>
            part.text === instruction ||
            part.functionCall?.id === callId ||
            part.functionResponse?.id === callId,
        ),
      );
      expect(interruptedGroup.map((entry) => entry.role)).toEqual(
        expectedRoles,
      );
    },
  );

  // 【補足】基本の成功ケース。次を確認する:
  // 1. 一時 CLI Config が「チャット記録なし・ACP モード・LSP 無効」で作られる
  // 2. 結果が completed / compressed になり、圧縮リビジョンが進む
  // 3. context.compacted イベントが 1 回だけ発生し、ユーザーターンのイベントは発生しない
  // 4. モデルに渡す履歴は圧縮結果に置き換わるが、表示用の記録（user/assistant）は元のまま残る
  // 5. 同じ要求を再送すると（busy 中でも）保存済みの結果を返し、要約を再実行しない（冪等）
  it('durably compresses without a user Turn and replays the exact operation', async () => {
    const summarize = engine();
    const request = intent();
    const before = session.authority.committedSequence;
    await compression.admit(request);
    await compression.wait();
    expect(vi.mocked(loadCliConfig).mock.calls[0]?.[1]).toMatchObject({
      sessionId: session.authority.sessionHeader.sessionKey.sessionId,
      sessionIdGenerated: true,
      chatRecording: false,
      acp: true,
    });
    expect(vi.mocked(loadCliConfig).mock.calls[0]?.[1]).not.toHaveProperty(
      'channel',
    );
    expect(vi.mocked(loadCliConfig).mock.calls[0]?.[9]).toMatchObject({
      lspDisabled: true,
    });
    const result = compression.status(request.operationId)!;
    expect(result).toMatchObject({
      status: 'completed',
      outcome: 'compressed',
    });
    expect(result.compactionRevision).toBeGreaterThan(before);
    expect(compression.busy).toBe(false);
    const events = session.authority.eventsInSequenceRange(
      before + 1,
      session.authority.committedSequence,
    );
    expect(
      events.filter((event) => event.kind === 'context.compacted'),
    ).toHaveLength(1);
    expect(
      events.some(
        (event) =>
          event.kind === 'input.accepted' || event.kind === 'turn.settled',
      ),
    ).toBe(false);
    expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
      candidate.newHistory,
    );
    expect(
      (await session.sink.project()).filter(
        (record) => record.type === 'user' || record.type === 'assistant',
      ),
    ).toHaveLength(2);
    busy = true;
    expect(await compression.admit(request)).toEqual(result);
    await compression.wait();
    expect(summarize).toHaveBeenCalledOnce();
  });

  // 【補足】圧縮結果の先頭 3 メッセージが合成された要約部分（summaryPrefixLength: 3）で、
  // 以降が元の会話から残したメッセージであるという境界情報が、チェックポイントに保存され、
  // Session を開き直しても同じ履歴に復元されることを確認する。
  it('persists the synthetic prefix boundary separately from retained original messages', async () => {
    const prepared: ChatCompressionCandidate = {
      ...candidate,
      newHistory: [
        { role: 'user', parts: [{ text: 'earlier summary' }] },
        { role: 'model', parts: [{ text: 'Understood.' }] },
        { role: 'user', parts: [{ text: 'Recent operation follows.' }] },
        { role: 'model', parts: [{ text: 'latest original response' }] },
      ],
      info: { ...candidate.info, summaryPrefixLength: 3 },
    };
    engine(prepared);
    const request = intent();

    await compression.admit(request);
    await compression.wait();

    expect(compression.status(request.operationId)?.outcome).toBe('compressed');
    const event = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .findLast((event) => event.kind === 'context.compacted')!;
    const checkpoint = JSON.parse(
      (
        await readManagedMessageBody(
          (ref) => session.resources.read(ref),
          event.payload['summaryRef'] as unknown as ManagedSessionDurableRef,
        )
      ).toString(),
    );
    expect(checkpoint.systemPayload).toMatchObject({
      summaryPrefixLength: 3,
      compressedHistory: prepared.newHistory,
    });
    await reopen();
    expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
      prepared.newHistory,
    );
  });

  // 【補足】HTTP ルート経由の圧縮が確定したら onCompactionCommitted コールバックが 1 回呼ばれることを確認する。
  it('notifies the loop resolver seam when a route-driven compaction commits', async () => {
    engine();
    const request = intent();
    expect(onCompactionCommitted).not.toHaveBeenCalled();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)).toMatchObject({
      status: 'completed',
      outcome: 'compressed',
    });
    // A committed compaction is fresh context: the loop resolver must reset
    // so the next fire re-delivers the full guidance, not a dangling reminder.
    //
    // 日本語
    // 圧縮が確定するとコンテキストは新しくなる（以前の指示は要約に埋もれる）。そのため
    // loop リゾルバーをリセットし、次回の発火時に（前提が失われた短いリマインダーではなく）
    // 完全な指示を再送させる必要がある。
    expect(onCompactionCommitted).toHaveBeenCalledOnce();
  });

  // 【補足】Session が実行中（busy）なら session_context_busy、期待リビジョンが現在と違えば
  // compaction_revision_conflict で拒否し、どちらもモデル（要約エンジン）を呼ばないことを確認する。
  it('refuses busy and stale requests before invoking the model', async () => {
    const summarize = engine();
    busy = true;
    await expect(compression.admit(intent())).rejects.toMatchObject({
      code: 'session_context_busy',
    });
    busy = false;
    await expect(
      compression.admit({ ...intent(), expectedCompactionRevision: 1 }),
    ).rejects.toMatchObject({ code: 'compaction_revision_conflict' });
    expect(summarize).not.toHaveBeenCalled();
  });

  // 【補足】要約生成の開始前に phase='generating' が永続化されていること、そして
  // PreCompact フックの結果が不明（未完了のフックあり）なまま失敗した場合は、
  // 自動で失敗扱いにせず recovery_blocked（復旧待ち）で止まり、busy のままになることを確認する。
  // フックの副作用が不明なまま次の操作を受け付けないための安全策。
  it('persists generation before a hook can leave compression blocked', async () => {
    const summarize = engine();
    summarize.mockImplementationOnce(async () => {
      expect(session.authority.activeHistoryMaintenance).toMatchObject({
        phase: 'generating',
        attempt: 1,
        candidateRef: null,
        run: { state: 'running' },
      });
      pendingHooks = true;
      throw new Error('PreCompact outcome unknown');
    });
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)?.status).toBe(
      'recovery_blocked',
    );
    expect(session.authority.activeHistoryMaintenance).toMatchObject({
      phase: 'generating',
      candidateRef: null,
      run: { state: 'recovery_blocked' },
    });
    expect(compression.busy).toBe(true);
  });

  // 【補足】最終コミットは成功したがその応答が失われた（例外になった）場合でも、
  // 権威ストアに残った終端の記録を読んで compressed と判定し、再送時も要約・コミットを
  // やり直さない（context.compacted が 1 回だけ）ことを確認する。
  it('reads the terminal evidence after a lost final reply without committing history twice', async () => {
    const summarize = engine();
    const commit = session.authority.commitHistoryMaintenance.bind(
      session.authority,
    );
    vi.spyOn(session.authority, 'commitHistoryMaintenance').mockImplementation(
      async (...args) => {
        const receipt = await commit(...args);
        if (args[1].compaction) throw new Error('final reply lost');
        return receipt;
      },
    );
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)?.outcome).toBe('compressed');
    await compression.admit(request);
    expect(summarize).toHaveBeenCalledOnce();
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'context.compacted'),
    ).toHaveLength(1);
  });

  // 【補足】CLI Config の作成失敗（モデル設定が無い等）は受付前に分かる失敗なので、
  // エラーコードを返して拒否し、busy や進行中の保守記録（受付の障壁）を残さないことを確認する。
  it('refuses a known configuration failure without leaving an admission barrier', async () => {
    vi.mocked(loadCliConfig).mockRejectedValueOnce(new Error('missing model'));
    await expect(compression.admit(intent())).rejects.toMatchObject({
      code: 'context_compression_configuration_unavailable',
    });
    expect(compression.busy).toBe(false);
    expect(session.authority.activeHistoryMaintenance).toBeUndefined();
  });

  // 【補足】圧縮の入力（履歴）のリソース保存に失敗した場合も、受付記録をコミットする前の失敗なので
  // preparation_failed で拒否し、何も残さないことを確認する。
  it('proves a source-resource failure happened before native admission', async () => {
    vi.spyOn(session.resources, 'publish').mockRejectedValueOnce(
      new Error('resource store unavailable'),
    );
    await expect(compression.admit(intent())).rejects.toMatchObject({
      code: 'context_compression_preparation_failed',
    });
    expect(compression.busy).toBe(false);
    expect(session.authority.activeHistoryMaintenance).toBeUndefined();
  });

  // 【補足】キャンセルされたターンのユーザー入力（ここでは 'cancelled secret input'）は、
  // 直接の履歴にあっても、以前の圧縮結果の末尾（snapshot=true）にあっても、
  // 圧縮の入力から除外されることを確認する。ユーザーが取り消した内容を要約に残さないため。
  it.each([false, true])(
    'excludes cancelled input from the fixed source, including a prior snapshot tail (%s)',
    async (snapshot) => {
      const promptId = randomUUID();
      const envelope = {
        parentUuid: null,
        sessionId: session.authority.sessionHeader.sessionKey.sessionId,
        timestamp: new Date().toISOString(),
        cwd: root,
        version: 'test',
      };
      await session.sink.write({
        ...envelope,
        uuid: randomUUID(),
        type: 'user',
        daemonPromptId: promptId,
        promptId,
        message: { role: 'user', parts: [{ text: 'cancelled secret input' }] },
      });
      await session.sink.write({
        ...envelope,
        uuid: randomUUID(),
        type: 'system',
        subtype: 'turn_result',
        systemPayload: {
          promptId,
          state: 'cancelled',
          stopReason: 'cancelled',
          endedAt: Date.now(),
        },
      });
      if (snapshot)
        await session.sink.write({
          ...envelope,
          uuid: randomUUID(),
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: candidate.info,
            compressedHistory: [
              ...candidate.newHistory,
              { role: 'user', parts: [{ text: 'cancelled secret input' }] },
            ],
            summaryPrefixLength: 2,
            promptIds: [null, null, promptId],
          },
        });
      engine();
      await compression.admit({
        ...intent(),
        expectedCompactionRevision: compression.revision,
      });
      await compression.wait();
      const source = chat.setHistory.mock.calls[0]![0];
      expect(JSON.stringify(source)).not.toContain('cancelled secret input');
      expect(source).toHaveLength(2);
    },
  );

  // 【補足】同じ operationId で内容（期待リビジョン）が違う要求は再試行とみなさず、
  // idempotency_conflict で拒否することを確認する。
  it('does not confuse changed content under an existing operation with a retry', async () => {
    engine();
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    await expect(
      compression.admit({ ...request, expectedCompactionRevision: 1 }),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  // 【補足】圧縮不要（NOOP）は completed/noop、プロバイダー障害は failed として記録され、
  // どちらも履歴を書き換えず（リビジョン 0 のまま）、busy も解除されることを確認する。
  it('persists noop and known failure without rewriting history', async () => {
    const summarize = vi
      .spyOn(ChatCompressionService.prototype, 'compress')
      .mockResolvedValue({
        newHistory: null,
        info: {
          compressionStatus: CompressionStatus.NOOP,
          originalTokenCount: 1,
          newTokenCount: 1,
        },
      });
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)).toMatchObject({
      status: 'completed',
      outcome: 'noop',
      compactionRevision: 0,
    });
    summarize.mockRejectedValueOnce(new Error('provider unavailable'));
    const failed = intent();
    await compression.admit(failed);
    await compression.wait();
    expect(compression.status(failed.operationId)).toMatchObject({
      status: 'failed',
      failureCode: 'context_compression_failed',
    });
    expect(compression.revision).toBe(0);
    expect(compression.busy).toBe(false);
  });

  // 【補足】大きな圧縮結果（約 30 万バイトの文字列）はチャンク分割（managed-message-chunks）で
  // 保存され、次のモデル入力用の履歴として正しく復元されることを確認する。
  it('stores a large snapshot through chunks and restores it for the next model input', async () => {
    const large = structuredClone(candidate);
    large.newHistory[0]!.parts![0]!.text = '中文记录'.repeat(25_000);
    engine(large);
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    expect(compression.status(request.operationId)?.status).toBe('completed');
    const event = session.authority
      .eventsInSequenceRange(1, session.authority.committedSequence)
      .findLast((event) => event.kind === 'context.compacted')!;
    expect(event.payload['summaryRef']).toMatchObject({
      kind: 'managed-message-chunks',
    });
    expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
      large.newHistory,
    );
  });

  // 【補足】候補の保存後に PostCompact フックの配信結果が不明で止まった（recovery_blocked）場合、
  // Session を開き直して resume() すると、保存済みの候補を使って完了させ、
  // 要約生成（LLM 呼び出し）をやり直さないことを確認する。
  it('resumes a saved candidate after reopening without generating the summary again', async () => {
    const commits = vi.spyOn(session.authority, 'commitHistoryMaintenance');
    const summarize = engine();
    summarize.mockImplementationOnce(async (_chat, options) => {
      await options.onPreparedCompaction?.(structuredClone(candidate));
      pendingHooks = true;
      throw new Error('PostCompact delivery unknown');
    });
    const request = intent();
    await compression.admit(request);
    await compression.wait();
    for (const result of commits.mock.results) await result.value;
    expect(compression.status(request.operationId)?.status).toBe(
      'recovery_blocked',
    );
    expect(compression.busy).toBe(true);
    pendingHooks = false;
    await reopen();
    compression.resume();
    await compression.wait();
    expect(compression.status(request.operationId)?.outcome).toBe('compressed');
    expect(summarize).toHaveBeenCalledOnce();
  });

  // 【補足】書き込み担当の引き継ぎ（writer takeover）のケース。手順:
  // 1. 旧インスタンスの要約生成を oldResponse で止めたままにする
  // 2. Session を別ワーカーで開き直し、新インスタンスが resume() で要約をやり直して完了させる
  // 3. その後で旧インスタンスの要約を完了させる
  // 旧インスタンスの遅れて届いた候補は遮断（fence）され、PostCompact まで進まないこと、
  // context.compacted が 1 回だけであることを確認する。古いワーカーによる二重書き込みを防ぐため。
  it('replaces an interrupted summary after writer takeover and fences its late candidate', async () => {
    let finishOld!: () => void;
    const oldResponse = new Promise<void>((resolve) => {
      finishOld = resolve;
    });
    let oldPostCompact = false;
    const summarize = engine().mockImplementationOnce(
      async (_chat, options) => {
        await oldResponse;
        await options.onPreparedCompaction?.(structuredClone(candidate));
        oldPostCompact = true;
        return { newHistory: candidate.newHistory, info: candidate.info };
      },
    );
    const request = intent();
    await compression.admit(request);
    await vi.waitFor(() => expect(summarize).toHaveBeenCalledOnce());
    const old = compression;
    try {
      await reopen();
      compression.resume();
      await compression.wait();
      expect(compression.status(request.operationId)?.outcome).toBe(
        'compressed',
      );
    } finally {
      finishOld();
      await old.wait();
    }
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(oldPostCompact).toBe(false);
    expect(
      session.authority
        .eventsInSequenceRange(1, session.authority.committedSequence)
        .filter((event) => event.kind === 'context.compacted'),
    ).toHaveLength(1);
    expect((await session.sink.projectModelHistory()).apiHistory).toEqual(
      candidate.newHistory,
    );
  });
});
