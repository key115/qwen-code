/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Client-initiated tool scheduling tests (/restore, /setup-github parity):
 * the one-shot CoreToolScheduler runs with isClientInitiated requests, its
 * completion feeds tool-result/tool-end events, and the result never becomes
 * a model follow-up (the generator ends with `done`).
 *
 * 日本語
 * クライアント起点のツール実行（/restore や /setup-github と同等の動作）のテスト:
 * 1 回限りの CoreToolScheduler を isClientInitiated（ユーザー/クライアントが直接起動した印）付きの
 * リクエストで実行し、その完了を tool-result / tool-end イベントとして流す。結果はモデルへの
 * 追送（follow-up）には決してならない（ジェネレーターは `done` で終わる）。
 *
 * 【補足】このファイルの役割: ./client-tool-run.ts の clientToolEvents() の単体テスト。
 * 通常のツール呼び出しは LLM が要求し、結果を LLM に返して会話が続く。一方スラッシュコマンドなどから
 * CLI 自身がツールを直接実行する場合は、結果を画面に表示するだけでモデルには送らない。
 * clientToolEvents は非同期ジェネレーター（async function*、値を順に yield する関数）で、
 * 実行の進行を OpenTUI 用のストリームイベントとして順に返す。
 * CoreToolScheduler（core のツール実行管理クラス）はモックに置き換え、テストごとに
 * schedulerBehavior で「どう完了するか」を差し替える。
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import type { OpenTuiStreamEvent } from './event-adapter.js';

interface ScheduledCall {
  request: { callId: string; name: string; args?: unknown };
  status: string;
  response?: { resultDisplay?: unknown };
}

// 【補足】モック CoreToolScheduler.schedule() が呼ばれたときの振る舞い。各テストで代入して、
// 成功・失敗・承認待ちなどのシナリオを作る。
let schedulerBehavior: (
  options: {
    onToolCallsUpdate?: (calls: unknown[]) => void;
    onAllToolCallsComplete?: (calls: ScheduledCall[]) => Promise<void>;
  },
  requests: Array<{ callId: string; name: string; args?: unknown }>,
) => Promise<void>;

// 【補足】core パッケージのうち CoreToolScheduler だけを差し替え、他は本物（importOriginal）を使う。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    CoreToolScheduler: class {
      constructor(
        private readonly options: {
          onToolCallsUpdate?: (calls: unknown[]) => void;
          onAllToolCallsComplete?: (calls: ScheduledCall[]) => Promise<void>;
        },
      ) {}
      async schedule(
        request:
          | { callId: string; name: string; args?: unknown }
          | Array<{ callId: string; name: string; args?: unknown }>,
      ): Promise<void> {
        const requests = Array.isArray(request) ? request : [request];
        await schedulerBehavior(this.options, requests);
      }
    },
  };
});

import { clientToolEvents } from './client-tool-run.js';

// 【補足】非同期ジェネレーターが出すイベントを最後まで集めて配列で返す（for await…of で順に受け取る）。
async function collect(
  generator: AsyncGenerator<OpenTuiStreamEvent>,
): Promise<OpenTuiStreamEvent[]> {
  const events: OpenTuiStreamEvent[] = [];
  for await (const event of generator) events.push(event);
  return events;
}

describe('clientToolEvents', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const config = {} as Config;

  // 【補足】成功時は tool-start → tool-args → tool-result → tool-end → done の順でイベントが出て、
  // 結果表示と成功フラグが正しく伝わることを検証。最後が done であること＝モデルに追送しないこと。
  it('schedules a client-initiated call and streams its result', async () => {
    schedulerBehavior = async (options, requests) => {
      await options.onAllToolCallsComplete?.(
        requests.map((request) => ({
          request,
          status: 'success',
          response: { resultDisplay: 'restored 3 files' },
        })),
      );
    };
    const events = await collect(
      clientToolEvents(config, 'restore_files', { checkpoint: 'c1' }),
    );
    const types = events.map((event) => event.type);
    expect(types).toEqual([
      'tool-start',
      'tool-args',
      'tool-result',
      'tool-end',
      'done',
    ]);
    const start = events[0];
    if (start?.type === 'tool-start') {
      expect(start.tool).toBe('restore_files');
    }
    const result = events[2];
    if (result?.type === 'tool-result') {
      expect(result.display).toBe('restored 3 files');
    }
    const end = events[3];
    if (end?.type === 'tool-end') {
      expect(end.success).toBe(true);
    }
  });

  // 【補足】実行が失敗（status: 'error'）したら tool-end が success:false・要約 'error' になることを検証。
  it('marks failed executions as unsuccessful tool-end events', async () => {
    schedulerBehavior = async (options, requests) => {
      await options.onAllToolCallsComplete?.(
        requests.map((request) => ({
          request,
          status: 'error',
          response: { resultDisplay: 'boom' },
        })),
      );
    };
    const events = await collect(
      clientToolEvents(config, 'run_shell_command', { command: 'false' }),
    );
    const end = events.find((event) => event.type === 'tool-end');
    if (end?.type === 'tool-end') {
      expect(end.success).toBe(false);
      expect(end.summary).toBe('error');
    } else {
      throw new Error('expected a tool-end event');
    }
  });

  // 【補足】ユーザーの承認待ち（awaiting_approval）になったツール呼び出しを、onWaitingCall コールバックで
  // 呼び出し元（承認ダイアログを出す UI）に知らせることを検証。
  it('surfaces awaiting_approval calls through onWaitingCall', async () => {
    const onConfirm = vi.fn();
    schedulerBehavior = async (options, requests) => {
      options.onToolCallsUpdate?.([
        {
          status: 'awaiting_approval',
          request: requests[0],
          confirmationDetails: { type: 'exec', onConfirm },
        },
      ]);
      await options.onAllToolCallsComplete?.(
        requests.map((request) => ({ request, status: 'success' })),
      );
    };
    const waiting: Array<{ name: string }> = [];
    const events = await collect(
      clientToolEvents(
        config,
        'run_shell_command',
        { command: 'gh auth status' },
        undefined,
        {
          onWaitingCall: (call) => {
            waiting.push({ name: call.name });
          },
        },
      ),
    );
    expect(waiting).toEqual([{ name: 'run_shell_command' }]);
    expect(events.map((event) => event.type)).toContain('done');
  });
});
