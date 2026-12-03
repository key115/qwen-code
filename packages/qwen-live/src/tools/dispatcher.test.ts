/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolDispatcher } from './dispatcher.js';
import type { ToolContext, ToolHandler } from './dispatcher.js';

// 【補足】このファイルの役割: src/tools/dispatcher.ts の ToolDispatcher のテスト。
// ToolDispatcher は Realtime 音声モデルからのツール呼び出し（関数名＋JSON 文字列の引数）を受け、
// 登録済みハンドラーへ振り分けて、結果を JSON 文字列の「受付票（receipt）」として返す。
// モデルに返す応答が欠けると会話が止まってしまうため、どんな失敗（未登録・引数不正・例外・
// タイムアウト）でも必ず receipt を返すことを重点的に検証している。

// 【補足】ハンドラーへ渡すコンテキスト（ここまでの会話の文字起こし activeTranscript）を作るヘルパー。
// ToolContext['activeTranscript'] は「ToolContext 型の activeTranscript プロパティの型」を取り出す書き方。
function makeContext(
  transcript: ToolContext['activeTranscript'] = [],
): ToolContext {
  return { activeTranscript: transcript };
}

// 【補足】ハンドラーのオブジェクトを Map に変換して ToolDispatcher を作る。timeoutMs が指定された
// ときだけオプションに含める（未指定なら dispatcher 側の既定タイムアウトを使わせる）。
function makeDispatcher(
  handlers: Record<string, ToolHandler>,
  timeoutMs?: number,
): ToolDispatcher {
  return new ToolDispatcher({
    handlers: new Map(Object.entries(handlers)),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ToolDispatcher', () => {
  // 【補足】未登録のツール名を呼ばれても待ち続けず、ツール名を含むエラー receipt を即座に返す。
  it('answers an unregistered tool with an error receipt instead of stalling', async () => {
    const dispatcher = makeDispatcher({});

    const result = await dispatcher.dispatch('mystery', '{}', makeContext());

    expect(result.ok).toBe(false);
    const receipt = JSON.parse(result.receipt) as {
      status: string;
      note: string;
    };
    expect(receipt.status).toBe('error');
    expect(receipt.note).toContain('No handler');
    expect(receipt.note).toContain('mystery');
  });

  // 【補足】モデルが壊れた引数（不正 JSON・空文字・配列・スカラー値）を送ってきても例外にせず、
  // 空オブジェクト {} としてハンドラーに渡す（ハンドラー側で必須引数不足として扱える）。
  it.each([
    ['invalid JSON', '{not json'],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['a JSON array', '[1, 2, 3]'],
    ['a JSON scalar', '"hello"'],
  ])('degrades %s arguments to an empty object', async (_label, raw) => {
    const seen: Array<Record<string, unknown>> = [];
    const dispatcher = makeDispatcher({
      echo: (args) => {
        seen.push(args);
        return { status: 'ok' };
      },
    });

    const result = await dispatcher.dispatch('echo', raw, makeContext());

    expect(result.ok).toBe(true);
    expect(seen).toEqual([{}]);
  });

  // 【補足】正しい JSON オブジェクトはパースしてそのままハンドラーに渡す。
  it('passes well-formed JSON object arguments through to the handler', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const dispatcher = makeDispatcher({
      echo: (args) => {
        seen.push(args);
        return { status: 'ok' };
      },
    });

    await dispatcher.dispatch(
      'echo',
      '{"sessionHandle":"session_1","count":2}',
      makeContext(),
    );

    expect(seen).toEqual([{ sessionHandle: 'session_1', count: 2 }]);
  });

  // 【補足】ハンドラーの戻り値は JSON.stringify されて receipt 文字列になる。
  it('serializes a successful handler result as the JSON receipt', async () => {
    const outcome = { status: 'accepted', jobHandle: 'job_1', queued: false };
    const dispatcher = makeDispatcher({
      start_job: () => outcome,
    });

    const result = await dispatcher.dispatch('start_job', '{}', makeContext());

    expect(result.ok).toBe(true);
    expect(result.receipt).toBe(JSON.stringify(outcome));
  });

  // 【補足】Promise を返す非同期ハンドラーは完了を await してから receipt を作る。
  it('awaits async handlers before building the receipt', async () => {
    const dispatcher = makeDispatcher({
      async_tool: async () => ({ status: 'done' }),
    });

    const result = await dispatcher.dispatch('async_tool', '{}', makeContext());

    expect(result.ok).toBe(true);
    expect(JSON.parse(result.receipt)).toEqual({ status: 'done' });
  });

  // 【補足】ハンドラーが例外を投げたらエラー receipt にし、メッセージは 300 文字で切る
  // （巨大なスタック等でモデルのコンテキストを圧迫しないため）。
  it('turns a thrown handler error into an error receipt with the message truncated to 300 chars', async () => {
    const longMessage = 'x'.repeat(400);
    const dispatcher = makeDispatcher({
      boom: () => {
        throw new Error(longMessage);
      },
    });

    const result = await dispatcher.dispatch('boom', '{}', makeContext());

    expect(result.ok).toBe(false);
    const receipt = JSON.parse(result.receipt) as {
      status: string;
      note: string;
    };
    expect(receipt.status).toBe('error');
    expect(receipt.note).toBe(longMessage.slice(0, 300));
    expect(receipt.note).toHaveLength(300);
  });

  // 【補足】Error 以外の値が throw された場合や、メッセージが空の Error の場合は
  // 汎用メッセージ 'the tool failed' にフォールバックする。
  it('falls back to a generic note for non-Error and empty-message throws', async () => {
    const dispatcher = makeDispatcher({
      raw_throw: () => {
        // A non-Error throw (object, not string — the lint bans literals).
        // Error 以外の値を throw する例（文字列リテラルの throw は lint で禁止されているのでオブジェクトを使う）。
        throw { reason: 'not an error object' };
      },
      empty_message: () => {
        throw new Error('');
      },
    });

    for (const name of ['raw_throw', 'empty_message']) {
      const result = await dispatcher.dispatch(name, '{}', makeContext());
      expect(result.ok).toBe(false);
      expect(JSON.parse(result.receipt)).toEqual({
        status: 'error',
        note: 'the tool failed',
      });
    }
  });

  // 【補足】完了しないハンドラーは timeoutMs（ここでは 50ms）で打ち切り、status: 'pending' の
  // receipt を返す。偽タイマーで時間を進め、advanceTimersByTimeAsync で Promise の解決も進める。
  it('times out a hung handler and returns the timeout receipt', async () => {
    vi.useFakeTimers();
    const dispatcher = makeDispatcher(
      {
        hang: () => new Promise<Record<string, unknown>>(() => {}),
      },
      50,
    );

    const pending = dispatcher.dispatch('hang', '{}', makeContext());
    await vi.advanceTimersByTimeAsync(50);
    const result = await pending;

    expect(result.ok).toBe(false);
    const receipt = JSON.parse(result.receipt) as {
      status: string;
      note: string;
    };
    // The handler keeps running (side effects are real): the receipt must
    // read as "still in progress", never as a retryable failure.
    // ハンドラーは裏で動き続けている（副作用は実際に起きる）。だから receipt は「まだ処理中」と
    // 読めるものでなければならず、再試行してよい失敗に見えてはいけない（二重実行を防ぐ）。
    expect(receipt.status).toBe('pending');
    expect(receipt.note).toContain('Do not retry');
  });

  // 【補足】期限内に終わるハンドラーはタイムアウト扱いにならないことの確認。
  it('does not time out a handler that resolves before the deadline', async () => {
    vi.useFakeTimers();
    const dispatcher = makeDispatcher(
      {
        quick: () => ({ status: 'ok' }),
      },
      50,
    );

    const result = await dispatcher.dispatch('quick', '{}', makeContext());

    expect(result.ok).toBe(true);
    expect(JSON.parse(result.receipt)).toEqual({ status: 'ok' });
  });

  // 【補足】コンテキストの activeTranscript はコピーせず同じ参照（toBe）のままハンドラーへ渡すこと。
  // 委譲ツール（handoff）が会話履歴をバックエンドに渡すときに使う。
  it('threads ctx.activeTranscript through to the handler untouched', async () => {
    const transcript = [
      { role: 'user' as const, text: 'run the tests' },
      { role: 'assistant' as const, text: 'Starting them now.' },
    ];
    let received: ToolContext | undefined;
    const dispatcher = makeDispatcher({
      capture: (_args, ctx) => {
        received = ctx;
        return { status: 'ok' };
      },
    });

    await dispatcher.dispatch('capture', '{}', makeContext(transcript));

    expect(received?.activeTranscript).toBe(transcript);
  });
});
