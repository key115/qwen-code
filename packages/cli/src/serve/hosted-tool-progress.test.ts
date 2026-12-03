/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import type {
  ManagedSessionDurableRef,
  ManagedSessionEvent,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { hostedToolProgress } from './hosted-tool-progress.js';

// 【補足】このファイルの役割: hosted-tool-progress.ts の hostedToolProgress() のテスト。
// この関数は、セッションのジャーナルイベント 1 件を、クライアント向けのツール進捗通知
// （sessionUpdate: 'tool_call' = 開始 / 'tool_call_update' = 状態更新）に変換する。
// 特に重要なのは情報漏えい防止で、通知にはツール名・モデル側の呼び出し ID・状態だけを載せ、
// ツール引数・出力・内部の実行 ID（broker-execution-*）を決して含めないことを繰り返し確認している。

// 【補足】ジャーナルとリソースストアの偽物を作るヘルパー。イベント列は次の 5 件:
// [0] message.committed: モデルの応答（シェルと read_file の 2 つの並列ツール呼び出しを含む）
// [1][2] tool.intent: 各ツール呼び出しの実行開始（batchId + ordinal で応答内の何番目かを指す）
// [3] tool.receipt: 2 つ目（read_file）の実行結果の受領。toolOutcomeRef が結果本体を指す
// [4] message.committed: ツール結果（tool_result）メッセージ
// 引数: outcome = 受領書が指す結果本体、resultName / resultBody = tool_result の中身。
// 本体には 'secret' / 'private' などの文字列を仕込み、通知に漏れていないかを検査できるようにしている。
// read は vi.fn なので、リソースを読んだかどうかも確認できる。
function fixture(
  outcome: unknown = { envelope: { executionStatus: 'success' } },
  resultName = 'read_file',
  resultBody: Record<string, unknown> = { output: 'private file contents' },
) {
  const bodies = new Map<string, Buffer>();
  const resource = (id: string, body: unknown) => {
    const bytes = Buffer.from(JSON.stringify(body));
    bodies.set(id, bytes);
    return {
      resourceId: id,
      kind: 'managed-message',
      schemaVersion: 1,
      byteLength: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex'),
    };
  };
  const batchRef = resource('batch-body', {
    uuid: 'batch',
    type: 'assistant',
    daemonPromptId: 'prompt',
    message: {
      parts: [
        { text: 'Checking the workspace' },
        {
          functionCall: {
            id: 'model-call-1',
            name: 'run_shell_command',
            args: { command: 'secret command' },
          },
        },
        {
          functionCall: {
            id: 'model-call-2',
            name: 'read_file',
            args: { path: '/private/file' },
          },
        },
      ],
    },
  });
  const outcomeRef = resource('outcome-body', {
    ...Object(outcome),
    secret: 'private output',
  });
  const resultRef = resource('result-body', {
    type: 'tool_result',
    daemonPromptId: 'prompt',
    message: {
      parts: [
        {
          functionResponse: {
            id: 'model-call-2',
            name: resultName,
            response: resultBody,
          },
        },
      ],
    },
  });
  const events = [
    {
      kind: 'message.committed',
      sequence: 1,
      payload: { messageId: 'batch', role: 'assistant', contentRef: batchRef },
    },
    {
      kind: 'tool.intent',
      sequence: 2,
      payload: {
        executionCallId: 'broker-execution-1',
        batchId: 'batch',
        ordinal: 0,
      },
    },
    {
      kind: 'tool.intent',
      sequence: 3,
      payload: {
        executionCallId: 'broker-execution-2',
        batchId: 'batch',
        ordinal: 1,
      },
    },
    {
      kind: 'tool.receipt',
      sequence: 4,
      payload: {
        executionCallId: 'broker-execution-2',
        toolOutcomeRef: outcomeRef,
      },
    },
    {
      kind: 'message.committed',
      sequence: 5,
      payload: { role: 'tool_result', contentRef: resultRef },
    },
  ] as unknown as ManagedSessionEvent[];
  const read = vi.fn(
    async (ref: ManagedSessionDurableRef) => bodies.get(ref.resourceId)!,
  );
  const session = {
    authority: {
      eventsInSequenceRange: (from: number, through: number) =>
        events.filter(
          (event) => event.sequence >= from && event.sequence <= through,
        ),
    },
    resources: { read },
  } as unknown as Pick<ManagedSession, 'authority' | 'resources'>;
  return { session, events, read };
}

describe('Hosted tool lifecycle metadata', () => {
  // 【補足】受領書（receipt）を書かない従来経路のファイル系ツールでも、コミット済みのツール結果
  // メッセージから「完了」を通知できること。出力内容（private file contents）は含めない。
  it('finishes file tools from committed history when the legacy path has no receipt', async () => {
    const { session, events } = fixture();
    const progress = await hostedToolProgress(session, events[4]);
    expect(progress).toEqual({
      promptId: 'prompt',
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'model-call-2',
        name: 'read_file',
        status: 'completed',
      },
    });
    expect(JSON.stringify(progress)).not.toMatch(/private|contents/);
  });
  // 【補足】並列ツール呼び出しを、内部の実行 ID ではなくモデルが付けた呼び出し ID で識別すること。
  // intent は in_progress の 'tool_call'、receipt は completed の 'tool_call_update' になる。
  // 引数・出力・内部 ID は含めず、同じイベントを再変換しても同じ結果になる（決定的）こと。
  it('names parallel calls by model IDs and never exposes their arguments or output', async () => {
    const { session, events } = fixture();
    const first = await hostedToolProgress(session, events[1]);
    const second = await hostedToolProgress(session, events[2]);
    expect(first).toEqual({
      promptId: 'prompt',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'model-call-1',
        name: 'run_shell_command',
        status: 'in_progress',
      },
    });
    expect(second?.update).toMatchObject({
      toolCallId: 'model-call-2',
      name: 'read_file',
    });
    const receipt = await hostedToolProgress(session, events[3]);
    expect(receipt?.update).toEqual({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'model-call-2',
      name: 'read_file',
      status: 'completed',
    });
    expect(JSON.stringify([first, second, receipt])).not.toMatch(
      /secret|private|broker-execution/,
    );
    expect(await hostedToolProgress(session, events[1])).toEqual(first);
  });

  // 【補足】永続化された結果本体のいろいろな形（envelope 形式、functionResponse 形式、直接の
  // executionStatus、error フィールド）から最終状態（failed / cancelled / completed）を正しく導くこと。
  // not_started（起動すらしなかった）は failed として扱う。
  it.each([
    [{ envelope: { executionStatus: 'error' } }, 'failed'],
    [{ envelope: { executionStatus: 'cancelled' } }, 'cancelled'],
    [
      { functionResponse: { response: { executionStatus: 'not_started' } } },
      'failed',
    ],
    [{ executionStatus: 'success' }, 'completed'],
    [
      { functionResponse: { response: { error: 'redacted failure' } } },
      'failed',
    ],
  ])('uses durable terminal status for %j', async (outcome, status) => {
    const { session, events } = fixture(outcome);
    expect((await hostedToolProgress(session, events[3]))?.update.status).toBe(
      status,
    );
  });

  // 【補足】判断できない場合は通知しない（undefined）。未知の状態値、対応する intent が無い受領書、
  // 応答内に存在しない ordinal を指す intent では、推測で「完了」などを作らないこと。
  it('does not invent completion for unknown outcomes or unmatched receipts', async () => {
    const { session, events } = fixture({
      envelope: { executionStatus: 'unknown' },
    });
    expect(await hostedToolProgress(session, events[3])).toBeUndefined();
    expect(
      await hostedToolProgress(session, {
        ...events[3],
        payload: { ...events[3].payload, executionCallId: 'another-execution' },
      }),
    ).toBeUndefined();
    expect(
      await hostedToolProgress(session, {
        ...events[1],
        payload: { ...events[1].payload, ordinal: 9 },
      }),
    ).toBeUndefined();
  });

  // 【補足】関係ないイベント（モデル応答そのもの）は、リソースを一切読まずに無視すること
  // （全イベントで呼ばれるため、無駄な I/O を避ける）。
  it('ignores unrelated events without reading resources', async () => {
    const { session, events, read } = fixture();
    expect(await hostedToolProgress(session, events[0])).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });
});

// 【補足】todo_write ツールが成功した場合だけ、TODO 一覧のスナップショット（JSON 文字列）を通知に
// 付ける。結果本体の他のフィールド（privateField）は漏らさず、失敗時はスナップショットを付けない。
it('carries only the committed Todo list on the journal completion feed', async () => {
  const todos = [{ id: 'a', content: 'first', status: 'pending' }];
  const success = fixture(undefined, 'todo_write', {
    executionStatus: 'success',
    todos,
    privateField: 'must-not-leak',
  });
  const progress = await hostedToolProgress(success.session, success.events[4]);
  expect(progress?.update.todoSnapshot).toBe(JSON.stringify(todos));
  expect(JSON.stringify(progress)).not.toContain('must-not-leak');
  const failure = fixture(undefined, 'todo_write', {
    executionStatus: 'error',
    todos,
  });
  expect(
    (await hostedToolProgress(failure.session, failure.events[4]))?.update,
  ).not.toHaveProperty('todoSnapshot');
});
