/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-tool-calls.ts の readSessionToolCalls()（1 ターン分のツール呼び出しを
// 永続化トランスクリプトから再構成する。HTTP の tool-calls API 本体で routes/session.ts から呼ばれる）の単体テスト。
// 実際の一時ディレクトリに JSONL トランスクリプトを書き、本物の SessionTranscriptReader でページ読みさせて検証する:
// - 複数ページにまたがる結果・計測（timing）の対応付け、注入メッセージの除外、次のプロンプトでの停止
// - サブエージェント（agent ツール）結果の要約化と、通常ツール結果の保持
// - 不正なアンカー・別セッションのページ・終わらないページング・部分リプレイ・サイズ超過のエラー
// - スケジュール（cron）/realtime 境界でのターン分割
// - 中断シグナル（AbortSignal）の伝搬
// readPage などは vi.spyOn で必要な時だけ差し替え、afterEach の vi.restoreAllMocks() で元に戻す。

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  SessionTranscriptCursorCodec,
  SessionTranscriptReader,
} from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core';
import * as historyReplay from '../acp-integration/session/history-replay-page.js';
import {
  readSessionToolCalls,
  SessionToolCallsLimitError,
  SessionToolCallsReplayError,
} from './session-tool-calls.js';

const sessionId = '550e8400-e29b-41d4-a716-446655440000';
const timestamp = '2026-09-21T08:00:00.000Z';
let directory: string;
let reader: SessionTranscriptReader;
// 【補足】ページングカーソルを符号化/復号するコーデック。32 バイトの固定鍵（全バイト 7）で決定的にしている。
const codec = new SessionTranscriptCursorCodec(Buffer.alloc(32, 7));

beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-turn-calls-'));
  reader = new SessionTranscriptReader(directory, codec, directory);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

// 【補足】トランスクリプトレコードを作るヘルパー群:
// - record: 既定は user メッセージ（テキストに uuid を入れる）。uuid はターン ID としても使われる。
// - call: モデル（assistant）が functionCall でツールを呼んだレコード。
// - result: tool_result レコード（functionResponse と toolCallResult を持つ）。
function record(
  uuid: string,
  fields: Record<string, unknown> = {},
): ChatRecord {
  return {
    uuid,
    parentUuid: null,
    sessionId,
    timestamp,
    type: 'user',
    cwd: '/workspace',
    version: '1.0.0',
    message: { role: 'user', parts: [{ text: uuid }] },
    ...fields,
  } as ChatRecord;
}
function call(uuid: string, id: string, name: string, args = {}): ChatRecord {
  return record(uuid, {
    type: 'assistant',
    message: { role: 'model', parts: [{ functionCall: { id, name, args } }] },
  });
}
function result(
  uuid: string,
  id: string,
  name: string,
  output: unknown,
): ChatRecord {
  return record(uuid, {
    type: 'tool_result',
    message: {
      role: 'user',
      parts: [{ functionResponse: { id, name, response: { output } } }],
    },
    toolCallResult: {
      callId: id,
      responseParts: [],
      resultDisplay: output,
    },
  });
}
// 【補足】レコードを JSONL として書き出す。parentUuid を直前レコードの uuid に付け替え、
// 1 本の会話の連鎖（親子リンク）として読み取れるようにする。
async function write(records: ChatRecord[]) {
  const file = reader.getSessionFilePath(sessionId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(
    file,
    records
      .map((entry, index) =>
        JSON.stringify({
          ...entry,
          parentUuid: records[index - 1]?.uuid ?? null,
        }),
      )
      .join('\n') + '\n',
  );
}
// 【補足】既定の引数（turn-1、プロンプト実行中でない）で readSessionToolCalls を呼ぶ短縮形。
const read = () =>
  readSessionToolCalls({
    sessionId,
    turnId: 'turn-1',
    reader,
    codec,
    hasActivePrompt: () => false,
  });

// 【補足】ツール呼び出しの後に 248 件のフィラーを挟み、結果と計測（ui_telemetry）が次のページに来るようにする。
// 検証内容: readPage が 2 回呼ばれる（実際にページをまたぐ）こと、ラップされたツール（tool_call 経由の
// mcp__db__query）の結果と timing が同じ call_id で対応付くこと、ターン途中の注入メッセージ
// （mid_turn_user_message）やモデルのテキスト（'working'）は含まれないこと、次のターン（turn-2）の
// ツール呼び出し（'excluded'）は含まれないこと。
it('keeps wrapped tool timings across real pages, ignores injections, and stops before the next prompt', async () => {
  await write([
    record('turn-1'),
    call('call-record', 'wrapped-call', 'tool_call', {
      name: 'mcp__db__query',
      arguments: { sql: 'select 1' },
    }),
    ...Array.from({ length: 248 }, (_, index) =>
      record(`filler-${index}`, {
        type: 'assistant',
        message: { role: 'model', parts: [{ text: 'working' }] },
      }),
    ),
    record('injected', { subtype: 'mid_turn_user_message' }),
    result('result-record', 'wrapped-call', 'tool_call', '{"answer":42}'),
    record('timing', {
      type: 'system',
      subtype: 'ui_telemetry',
      systemPayload: {
        uiEvent: {
          'event.name': 'qwen-code.tool_call',
          call_id: 'wrapped-call',
          function_name: 'mcp__db__query',
          started_at_ms: 1000,
          duration_ms: 42,
          status: 'success',
        },
      },
    }),
    record('turn-2'),
    call('other-call', 'excluded', 'read_file'),
  ]);
  const readPage = vi.spyOn(reader, 'readPage');
  const events = await read();
  expect(readPage).toHaveBeenCalledTimes(2);
  const updates = events.map((event) => event.data);
  expect(updates).toContainEqual(
    expect.objectContaining({
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'turn-1' },
    }),
  );
  expect(updates).toContainEqual(
    expect.objectContaining({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'wrapped-call',
      rawOutput: '{"answer":42}',
    }),
  );
  expect(updates).toContainEqual(
    expect.objectContaining({
      _meta: expect.objectContaining({
        timing: expect.objectContaining({
          callId: 'wrapped-call',
          toolName: 'mcp__db__query',
          startedAt: 1000,
          durationMs: 42,
        }),
      }),
    }),
  );
  expect(JSON.stringify(events)).not.toContain('excluded');
  expect(JSON.stringify(events)).not.toContain('working');
  expect(JSON.stringify(events)).not.toContain('injected');
});

// 【補足】サブエージェント（agent ツール）の結果は要約される: リプレイ直後（射影前）には content に
// プロンプト全文が含まれるが、最終出力では content が空、rawOutput から入れ子の toolCalls が除かれ、
// 'private long task' が一切含まれないこと。一方、通常のツール（read_file）の出力は残ること。
// replayTranscriptRecordPage をスパイして、変換前の中間結果も検証している。
it('returns agent summaries and keeps ordinary tool results intact', async () => {
  const replay = vi.spyOn(historyReplay, 'replayTranscriptRecordPage');
  await write([
    record('turn-1'),
    call('agent-call', 'agent-1', 'agent', {
      prompt: 'private long task',
      description: 'inspect',
    }),
    result('agent-result', 'agent-1', 'agent', {
      type: 'task_execution',
      status: 'completed',
      taskPrompt: 'private long task',
      toolCalls: [{ callId: 'child', toolName: 'read_file' }],
      summary: 'done',
    }),
    call('read-call', 'read-1', 'read_file', { file_path: '/tmp/result' }),
    result(
      'read-result',
      'read-1',
      'read_file',
      '{"complete":"ordinary output"}',
    ),
  ]);
  const events = await read();
  const beforeProjection: Awaited<
    ReturnType<typeof historyReplay.replayTranscriptRecordPage>
  > = await replay.mock.results[0].value;
  const agentResult = beforeProjection.updates.find(
    (update) =>
      'toolCallId' in update &&
      update.toolCallId === 'agent-1' &&
      'rawOutput' in update,
  );
  expect(
    agentResult && 'content' in agentResult && agentResult.content,
  ).toMatchObject([
    {
      type: 'content',
      content: {
        type: 'text',
        text: expect.stringContaining('private long task'),
      },
    },
  ]);
  const tool = events.find(
    (event) =>
      (event.data as Record<string, unknown>)['rawOutput'] &&
      (event.data as Record<string, unknown>)['toolCallId'] === 'agent-1',
  );
  expect(tool?.data).toMatchObject({
    rawOutput: { type: 'task_execution', status: 'completed', summary: 'done' },
    content: [],
  });
  expect(
    (tool?.data as Record<string, unknown>)['rawOutput'],
  ).not.toHaveProperty('toolCalls');
  expect(JSON.stringify(events)).not.toContain('private long task');
  expect(JSON.stringify(events)).toContain('ordinary output');
});

// 【補足】プロンプト実行中（hasActivePrompt が true）なら、結果がまだ書かれていない末尾のツール呼び出しを
// failed として確定（finalize）しないこと。間にスケジュール境界（cron レコード）があってもなくても同じ。
it.each([false, true])(
  'does not finalize a still-running tail call after scheduled boundary=%s',
  async (scheduled) => {
    await write([
      record('turn-1'),
      call('call', 'running', 'read_file'),
      ...(scheduled
        ? [
            record('cron', {
              subtype: 'cron',
              systemPayload: { displayText: 'Scheduled prompt' },
            }),
          ]
        : []),
    ]);
    const events = await readSessionToolCalls({
      sessionId,
      turnId: 'turn-1',
      reader,
      codec,
      hasActivePrompt: () => true,
    });
    expect(events.map((event) => event.data)).not.toContainEqual(
      expect.objectContaining({ toolCallId: 'running', status: 'failed' }),
    );
  },
);

// 【補足】(1) 存在しない turnId なら 'Invalid transcript turn anchor' エラー。
// (2) readPage が別セッションのレコードを返したら（スナップショット不整合）'snapshot is unavailable' エラー。
it('rejects an unknown turn and a page from another session', async () => {
  await write([record('other')]);
  await expect(read()).rejects.toThrow('Invalid transcript turn anchor');
  await write([record('turn-1')]);
  const original = reader.readPage.bind(reader);
  vi.spyOn(reader, 'readPage').mockImplementation(async (...args) => {
    const page = await original(...args);
    return {
      ...page,
      records: page.records.map((entry) => ({
        ...entry,
        sessionId: 'foreign',
      })),
    };
  });
  await expect(read()).rejects.toThrow('snapshot is unavailable');
});

// 【補足】readPage が常に hasMore: true を返し、コーデックが毎回異なるカーソルを返す（無限に続く）場合、
// ページ数上限に達して SessionToolCallsLimitError で明示的に失敗すること（無限ループ防止）。
it('fails explicitly when pagination never completes', async () => {
  await write([record('turn-1')]);
  const original = reader.readPage.bind(reader);
  const page = await original(sessionId);
  vi.spyOn(reader, 'readPage').mockImplementation(
    async (_sessionId, options) => ({
      ...page,
      records: options?.cursor ? [] : page.records,
      hasMore: true,
      nextCursorState: {
        v: 1,
        sessionId,
        fileIdentity: { dev: 1, ino: 1, birthtimeMs: 1 },
        snapshotSize: 1,
        position: 1,
        leafUuid: 'turn-1',
        startTime: timestamp,
        lastUpdated: timestamp,
      },
    }),
  );
  let position = 0;
  const advancingCodec = { encode: () => `cursor-${position++}` };
  await expect(
    readSessionToolCalls({
      sessionId,
      turnId: 'turn-1',
      reader,
      codec: advancingCodec,
      hasActivePrompt: () => false,
    }),
  ).rejects.toBeInstanceOf(SessionToolCallsLimitError);
});

// 【補足】リプレイが partial（不完全）を返したら、欠けた一覧を成功として返さず SessionToolCallsReplayError にすること。
it('rejects partial replay instead of returning a successful partial list', async () => {
  await write([record('turn-1')]);
  vi.spyOn(historyReplay, 'replayTranscriptRecordPage').mockResolvedValue({
    updates: [],
    hasMore: false,
    partial: true,
    replayError: 'broken',
    startTime: timestamp,
    lastUpdated: timestamp,
  });
  await expect(read()).rejects.toThrow(SessionToolCallsReplayError);
});

// 【補足】ターン境界の検証。通常のプロンプトと、表示テキストを持つ cron（スケジュール実行）レコードは
// それぞれ独立したターンになるが、displayText が空の cron（hidden-cron）はターンを区切らず直前の
// スケジュールターンに含まれる。readTurnIndexPage のターン一覧と、各ターンのツール呼び出し ID、
// およびアンカーとなる user_message_chunk の sourceRecordIds を確認する。
it('uses navigation boundaries for ordinary prompts and consecutive visible scheduled prompts', async () => {
  await write([
    record('turn-1'),
    call('normal-call', 'normal', 'read_file'),
    result('normal-result', 'normal', 'read_file', 'normal output'),
    record('scheduled-1', {
      subtype: 'cron',
      systemPayload: { displayText: 'First scheduled prompt' },
    }),
    call('scheduled-call-1', 'scheduled-tool-1', 'read_file'),
    result(
      'scheduled-result-1',
      'scheduled-tool-1',
      'read_file',
      'first schedule output',
    ),
    record('hidden-cron', {
      subtype: 'cron',
      systemPayload: { displayText: '' },
    }),
    call('after-hidden', 'same-schedule', 'read_file'),
    result(
      'after-hidden-result',
      'same-schedule',
      'read_file',
      'same schedule output',
    ),
    record('scheduled-2', {
      subtype: 'cron',
      systemPayload: { displayText: 'Second scheduled prompt' },
    }),
    call('scheduled-call-2', 'scheduled-tool-2', 'read_file'),
    result(
      'scheduled-result-2',
      'scheduled-tool-2',
      'read_file',
      'second schedule output',
    ),
  ]);
  const index = await reader.readTurnIndexPage(sessionId);
  expect(index.turns.map((turn) => turn.turnId)).toEqual([
    'turn-1',
    'scheduled-1',
    'scheduled-2',
  ]);
  for (const [turnId, expectedIds] of [
    ['turn-1', ['normal']],
    ['scheduled-1', ['scheduled-tool-1', 'same-schedule']],
    ['scheduled-2', ['scheduled-tool-2']],
  ] as const) {
    const events = await readSessionToolCalls({
      sessionId,
      turnId,
      reader,
      codec,
      hasActivePrompt: () => false,
    });
    const calls = events
      .map((event) => event.data as Record<string, unknown>)
      .filter((update) => update['sessionUpdate'] === 'tool_call');
    expect(calls.map((update) => update['toolCallId'])).toEqual(expectedIds);
    expect(events.map((event) => event.data)).toContainEqual(
      expect.objectContaining({
        sessionUpdate: 'user_message_chunk',
        _meta: expect.objectContaining({
          qwenTranscript: expect.objectContaining({
            sourceRecordIds: [turnId],
          }),
        }),
      }),
    );
  }
});

// 【補足】ツール呼び出しの後に cron / realtime_message の境界が来て、結果と timing が境界の後
// （しかも 246 件のフィラーを挟んで別ページ）に遅れて届く場合でも、結果は呼び出しを開始したターンに
// 正しく対応付けられること。各ターンには自分が開始した呼び出しだけが 1 件ずつ含まれ、next-prompt 以降は除外される。
it.each(['cron', 'realtime_message'] as const)(
  'pairs late results and timing with calls begun before %s boundaries across pages',
  async (subtype) => {
    const timing = (id: string, duration: number) =>
      record(`timing-${id}`, {
        type: 'system',
        subtype: 'ui_telemetry',
        systemPayload: {
          uiEvent: {
            'event.name': 'qwen-code.tool_call',
            call_id: id,
            function_name: 'read_file',
            duration_ms: duration,
            started_at_ms: 1000,
            status: 'success',
          },
        },
      });
    await write([
      record('turn-1'),
      call('a1', 'call-1', 'read_file', { file_path: '/first' }),
      record('cron-1', {
        subtype,
        systemPayload: { displayText: 'First scheduled prompt' },
      }),
      call('a2', 'call-2', 'read_file', { file_path: '/second' }),
      ...Array.from({ length: 246 }, (_, index) =>
        record(`waiting-${index}`, {
          type: 'assistant',
          message: { role: 'model', parts: [{ text: 'waiting' }] },
        }),
      ),
      result('r1', 'call-1', 'read_file', 'first result'),
      timing('call-1', 42),
      record('cron-2', {
        subtype,
        systemPayload: { displayText: 'Second scheduled prompt' },
      }),
      result('r2', 'call-2', 'read_file', 'second result'),
      timing('call-2', 64),
      call('a3', 'call-3', 'read_file'),
      result('r3', 'call-3', 'read_file', 'third result'),
      record('next-prompt'),
      call('excluded', 'excluded', 'read_file'),
    ]);
    for (const [turnId, callId, output, duration] of [
      ['turn-1', 'call-1', 'first result', 42],
      ['cron-1', 'call-2', 'second result', 64],
      ['cron-2', 'call-3', 'third result', undefined],
    ] as const) {
      const updates = (
        await readSessionToolCalls({
          sessionId,
          turnId,
          reader,
          codec,
          hasActivePrompt: () => false,
        })
      ).map((event) => event.data as Record<string, unknown>);
      expect(
        updates
          .filter((update) => update['sessionUpdate'] === 'tool_call')
          .map((update) => update['toolCallId']),
      ).toEqual([callId]);
      expect(
        updates.filter(
          (update) => update['sessionUpdate'] === 'tool_call_update',
        ),
      ).toEqual([
        expect.objectContaining({
          toolCallId: callId,
          status: 'completed',
          rawOutput: output,
        }),
      ]);
      if (duration !== undefined)
        expect(updates).toContainEqual(
          expect.objectContaining({
            _meta: expect.objectContaining({
              timing: expect.objectContaining({ callId, durationMs: duration }),
            }),
          }),
        );
    }
  },
);

// 【補足】サブエージェントの起動失敗時は、構造化された要約（resultDisplay）の有無にかかわらず
// failed ステータスとエラー文言（'Agent launch failed'）が残ること。成功時と違い診断情報を消さない。
it.each([false, true])(
  'keeps agent failure diagnostics with structured summary=%s',
  async (structured) => {
    await write([
      record('turn-1'),
      call('agent-call', 'agent-1', 'agent', { description: 'inspect' }),
      record('agent-error', {
        type: 'tool_result',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'agent-1',
                name: 'agent',
                response: { error: 'Agent launch failed' },
              },
            },
          ],
        },
        toolCallResult: {
          callId: 'agent-1',
          responseParts: [],
          error: { message: 'Agent launch failed' },
          status: 'error',
          ...(structured
            ? {
                resultDisplay: {
                  type: 'task_execution',
                  status: 'failed',
                  terminateReason: 'error',
                },
              }
            : {}),
        },
      }),
    ]);
    const events = await read();
    expect(events.map((event) => event.data)).toContainEqual(
      expect.objectContaining({ toolCallId: 'agent-1', status: 'failed' }),
    );
    expect(JSON.stringify(events)).toContain('Agent launch failed');
  },
);

// 【補足】1 MiB のテキストを含むレコードを返させ、バイト数上限を超えたら、リプレイ（イベント生成）を
// 実行する前に 'replay scan exceeds its byte budget' で拒否すること（メモリ保護）。
it('rejects an oversized replay segment before materializing its events', async () => {
  await write([record('turn-1'), call('later', 'later', 'read_file')]);
  const page = await reader.readPage(sessionId, { limit: 1 });
  const payload = 'x'.repeat(1024 * 1024);
  vi.spyOn(reader, 'readPage').mockResolvedValue({
    ...page,
    records: [
      record('turn-1', {
        message: { role: 'user', parts: [{ text: payload }] },
      }),
    ],
  });
  const replay = vi.spyOn(historyReplay, 'replayTranscriptRecordPage');
  let position = 0;
  await expect(
    readSessionToolCalls({
      sessionId,
      turnId: 'turn-1',
      reader,
      codec: { encode: () => `cursor-${position++}` },
      hasActivePrompt: () => false,
    }),
  ).rejects.toThrow('replay scan exceeds its byte budget');
  expect(replay).not.toHaveBeenCalled();
});

// 【補足】中断シグナル（AbortSignal）が readTurnIndexPage と各 readPage に渡され、1 ページ目の読み取り中に
// abort（クライアント切断を想定）されたら、2 ページ目を読まずに AbortError で終わること。
// limit: 1 に強制して確実に複数ページになるようにしている。R2-2 はレビュー指摘番号【推測】。
it('propagates AbortSignal to readTurnIndexPage and each readPage step and stops pagination on abort (R2-2)', async () => {
  await write([
    record('turn-1'),
    call('c1', 'call-1', 'read_file'),
    call('c2', 'call-2', 'read_file'),
    call('c3', 'call-3', 'read_file'),
  ]);
  const controller = new AbortController();
  const capturedSignals: Array<AbortSignal | undefined> = [];
  const origReadTurnIndexPage = reader.readTurnIndexPage.bind(reader);
  const origReadPage = reader.readPage.bind(reader);
  const turnIndexSpy = vi
    .spyOn(reader, 'readTurnIndexPage')
    .mockImplementation(async (sid, opts) => {
      capturedSignals.push(opts?.signal);
      return origReadTurnIndexPage(sid, opts);
    });
  let pageCalls = 0;
  const readPageSpy = vi
    .spyOn(reader, 'readPage')
    .mockImplementation(async (sid, opts) => {
      capturedSignals.push(opts?.signal);
      pageCalls += 1;
      const result = await origReadPage(sid, { ...opts, limit: 1 });
      if (pageCalls === 1) {
        controller.abort(new DOMException('client disconnected', 'AbortError'));
      }
      return result;
    });
  try {
    await expect(
      readSessionToolCalls({
        sessionId,
        turnId: 'turn-1',
        reader,
        codec: { encode: () => 'cursor-1' },
        hasActivePrompt: () => false,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(turnIndexSpy).toHaveBeenCalledTimes(1);
    expect(readPageSpy).toHaveBeenCalledTimes(1);
    expect(capturedSignals).toEqual([controller.signal, controller.signal]);
  } finally {
    turnIndexSpy.mockRestore();
    readPageSpy.mockRestore();
  }
});
