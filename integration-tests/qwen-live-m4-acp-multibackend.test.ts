/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * qwen-live M4 — multiple backends coexisting: qwen serve as the default
 * plus the ACP child as a named secondary. session_list shows both with
 * their backend names; a handoff routes to the named backend's session;
 * and a dead secondary contributes zero rows without emptying the list.
 *
 * 日本語
 * qwen-live M4 — 複数バックエンドの共存: qwen serve を既定とし、ACP 子プロセスを名前付きの
 * 2 番目のバックエンドとして併用する。session_list は両方をバックエンド名付きで表示し、
 * handoff は指定したバックエンドのセッションへ振り分けられる。また、2 番目のバックエンドが
 * 停止していても、その分の行が 0 件になるだけで一覧全体が空にはならない。
 *
 * 【補足】このファイルの役割: bootAcpLiveStack（mode: 'multi'）で serve と ACP の両方を起動し、
 * バックエンドの振り分けと一覧表示を検証する。
 * 【注意: 実装との差異】冒頭の説明にある「停止した 2 番目のバックエンド（dead secondary）」の
 * ケースは、このファイル内のテストでは検証していない。
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  contextTextOf,
  functionCallOutputOf,
  type FakeDashScopeConnection,
} from './fake-dashscope-server.js';
import {
  bootAcpLiveStack,
  startLiveCall,
  waitForLiveResponseAfter,
  type AcpLiveStack,
} from './qwen-live-harness.js';

const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX'].toLowerCase() !== 'false',
  );
// 【補足】Windows とコンテナサンドボックスではスキップ（理由は qwen-live-m1-call.test.ts の SKIP の説明と同じ）。
const describeE2E = SKIP ? describe.skip : describe;

describeE2E('qwen-live M4 — multi-backend coexistence', () => {
  let stack: AcpLiveStack;
  let conn: FakeDashScopeConnection;

  beforeAll(async () => {
    stack = await bootAcpLiveStack({
      mode: 'multi',
      makeOpenAIHandler:
        () =>
        ({ body }) => {
          const messages = JSON.stringify(body['messages'] ?? []);
          if (messages.includes('multi-acp-task')) {
            return { content: 'multi acp task done' };
          }
          if (messages.includes('multi-serve-task')) {
            return { content: 'multi serve task done' };
          }
          return { content: 'ok' };
        },
    });
    conn = (await startLiveCall(stack)).conn;
  }, 180_000);

  afterAll(async () => {
    await stack?.dispose();
  }, 60_000);

  // 【補足】音声 LLM に任意のツールを 1 回呼ばせ、受領通知を JSON で返すヘルパー
  // （qwen-live-m2-steering.test.ts の toolCall と同じ考え方）。handoff 以外は継続応答の完了まで待つ。
  const toolCall = async (
    name: string,
    callId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    const fromIndex = stack.fakeDash.inbox.length;
    conn.queueFunctionCall({
      name,
      argumentsJson: JSON.stringify(args),
      callId,
    });
    conn.speakTranscript(`Please ${name}: ${JSON.stringify(args)}`);
    const receiptMessage = await stack.fakeDash.waitForMessage(
      (message) => functionCallOutputOf(message)?.callId === callId,
      {
        fromIndex,
        timeoutMs: 30_000,
        description: `${name} receipt ${callId}`,
      },
    );
    if (name !== 'handoff') {
      await waitForLiveResponseAfter(
        stack,
        receiptMessage,
        'tool_continuation',
      );
    }
    return JSON.parse(functionCallOutputOf(receiptMessage)!.output) as Record<
      string,
      unknown
    >;
  };

  // 【補足】手順: ACP 側にセッションを作成 → 既定（serve）へ handoff → ACP セッションを指定して
  // handoff → 両方の完了と発話を順に待つ → session_list に両バックエンドが現れることを確認。
  it('runs a task on each backend and reports both in session_list', async () => {
    // A session on the ACP secondary (explicitly named)…
    // 2 番目の ACP バックエンドにセッションを作る（バックエンド名を明示）…
    const acpCreate = await toolCall('session_create', 'call-c1', {
      backend: 'qwen-acp',
      label: 'acp worker',
    });
    expect(acpCreate['status']).toBe('ok');
    const acpHandle = String(acpCreate['handle']);

    // …and a default handoff (no session arg) that lands on serve.
    // …そして session 引数無しの既定の handoff は serve に届く。
    const serveReceipt = await toolCall('handoff', 'call-h1', {
      task: 'multi-serve-task',
    });
    expect(serveReceipt['status']).toBe('accepted');
    const serveHandle = String(serveReceipt['session']);

    // A handoff naming the acp session routes to the acp child.
    // acp のセッションを指定した handoff は acp 子プロセスへ振り分けられる。
    const acpReceipt = await toolCall('handoff', 'call-h2', {
      task: 'multi-acp-task',
      session: acpHandle,
    });
    expect(acpReceipt['status']).toBe('accepted');
    expect(acpReceipt['session']).toBe(acpHandle);

    // Both completions flow back.
    // 両方の完了が戻ってくる。
    // 【補足】`as const` を付けた配列は各要素が読み取り専用のタプル型になり、分割代入
    // `[job, marker]` の型が string として正しく推論される。完了順は不定なので fromIndex は指定しない。
    for (const [job, marker] of [
      [String(serveReceipt['job']), 'multi serve task done'],
      [String(acpReceipt['job']), 'multi acp task done'],
    ] as const) {
      const complete = await stack.fakeDash.waitForMessage(
        (message) =>
          contextTextOf(message)?.includes(`[COMPLETE ${job}]`) ?? false,
        {
          timeoutMs: 60_000,
          description: `[COMPLETE ${job}]`,
        },
      );
      expect(contextTextOf(complete)).toContain(marker);
      const spoken = await stack.fakeDash.waitForMessage(
        (message) => {
          const text = contextTextOf(message);
          return (
            text?.startsWith('[SPEAK_TO_USER] ') === true &&
            text.includes(marker)
          );
        },
        { fromIndex: stack.fakeDash.inbox.indexOf(complete) + 1 },
      );
      await waitForLiveResponseAfter(stack, spoken, 'backend_speech');
    }

    // session_list shows both backends.
    // session_list に両方のバックエンドが表示される。
    const list = await toolCall('session_list', 'call-l1', {});
    expect(list['status']).toBe('ok');
    const sessions = list['sessions'] as Array<Record<string, unknown>>;
    const backends = new Set(sessions.map((row) => row['backend']));
    expect(backends.has('qwen-code')).toBe(true);
    expect(backends.has('qwen-acp')).toBe(true);
    // The acp worker carries its label.
    // acp 側のワーカーには作成時に付けたラベルが付いている。
    const acpRow = sessions.find((row) => row['backend'] === 'qwen-acp');
    expect(acpRow?.['label']).toBe('acp worker');
    expect(serveHandle).toMatch(/^session_\d+$/);
  });
});
