/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { ThreadCanUseToolRequest } from '../thread-manager/thread-session/contract/hostContext.js';
import { StdioPermissionChannel } from './controlStream.js';

// 【補足】このファイルの役割: ./controlStream.ts の StdioPermissionChannel のテスト。
// ヘッドレス（stream-json）モードでは、ツール実行の許可を標準入出力越しに呼び出し側
// （SDK など）へ問い合わせる。チャネルは NDJSON（1 行 1 JSON）で
// control_request（subtype: can_use_tool）を出力し、control_response を入力から受け取って
// 許可/拒否の判断（decision）に変換する。本番の生成元は ./headlessSession.ts。
// PassThrough（書いたものがそのまま読める双方向ストリーム）で stdin / stdout を模擬している。

// 【補足】Bash で `ls` を実行する既定のツール許可要求を作る。overrides で一部だけ差し替え可能。
function makeRequest(
  overrides: Partial<ThreadCanUseToolRequest> = {},
): ThreadCanUseToolRequest {
  return {
    toolName: 'Bash',
    input: { command: 'ls' },
    suggestions: [],
    blockedPath: undefined,
    title: undefined,
    description: undefined,
    toolUseId: 'tool-1',
    displayName: 'Bash',
    details: undefined,
    ...overrides,
  };
}

// 【補足】出力ストリームの次の 'data' イベントを once() で待ち、1 フレーム分の JSON として解析する。
async function readFrame(output: PassThrough): Promise<Record<string, unknown>> {
  const [chunk] = await once(output, 'data');
  return JSON.parse(String(chunk)) as Record<string, unknown>;
}

describe('StdioPermissionChannel', () => {
  // 【補足】正常系: 要求フレームの形式（snake_case のフィールド名）を確認し、同じ request_id で
  // allow 応答を返すと、書き換え後の入力（updatedInput）と許可範囲（permissionScope）が
  // decision として返ることを確認する。
  it('sends can_use_tool and decodes an allow response', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const channel = new StdioPermissionChannel(input, output, 'session-1');

    const resultPromise = channel.requestCanUseTool(makeRequest());
    const frame = await readFrame(output);
    expect(frame).toMatchObject({
      type: 'control_request',
      session_id: 'session-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Bash',
        tool_use_id: 'tool-1',
        display_name: 'Bash',
        input: { command: 'ls' },
      },
    });

    input.write(
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: frame['request_id'],
          response: {
            behavior: 'allow',
            updatedInput: { command: 'ls -la' },
            permissionScope: 'session',
          },
        },
      }) + '\n',
    );

    await expect(resultPromise).resolves.toEqual({
      decision: {
        behavior: 'allow',
        updatedInput: { command: 'ls -la' },
        permissionScope: 'session',
      },
    });
    channel.close();
  });

  // 【補足】応答待ちの間に AbortSignal で中断すると、control_cancel_request を送って要求を取り下げ、
  // 結果は deny（interrupt: false）で確定する。その後に遅れて届いた allow 応答は
  // 対応する待ちが無い「孤立（orphaned）」応答として無視され、例外にもならないことを確認する。
  it('withdraws a pending request on abort and treats a late response as orphaned', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const channel = new StdioPermissionChannel(input, output, 'session-1');
    const controller = new AbortController();

    const resultPromise = channel.requestCanUseTool(makeRequest(), {
      signal: controller.signal,
    });
    const requestFrame = await readFrame(output);
    expect(requestFrame['type']).toBe('control_request');

    controller.abort();
    const cancelFrame = await readFrame(output);
    expect(cancelFrame).toEqual({
      type: 'control_cancel_request',
      request_id: requestFrame['request_id'],
      session_id: 'session-1',
    });
    await expect(resultPromise).resolves.toEqual({
      decision: { behavior: 'deny', message: '', interrupt: false },
    });

    input.write(
      JSON.stringify({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestFrame['request_id'],
          response: { behavior: 'allow', updatedInput: {} },
        },
      }) + '\n',
    );
    channel.close();
  });
});
