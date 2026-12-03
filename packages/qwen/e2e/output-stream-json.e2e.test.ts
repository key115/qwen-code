/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { reply } from './helpers/fake-model.js';
import { frames, runQwen } from './helpers/run-qwen.js';

// 【補足】このファイルの役割: --output-format stream-json（1 行 1 JSON の NDJSON 形式）の出力が
// 旧 CLI（0.28）との互換契約を満たすかを確認する E2E テスト。frames()（helpers/run-qwen.ts）は
// stdout を行ごとに JSON パースし、非 JSON 行が混じれば例外にする（stdout 汚染の検出も兼ねる）。
describe('stream-json output', () => {
  // 【補足】system/init フレーム（開始情報）、assistant フレーム（応答）、最後に result フレーム
  // （subtype: success、is_error: false、result: 応答本文）が出ること。
  it('[H-OUT-sj-ndjson] one JSON per line with init, assistant and result frames', async () => {
    const r = await runQwen({
      args: ['-p', 'say hi', '--output-format', 'stream-json'],
      model: [reply('hi')],
    });
    expect(r.exitCode).toBe(0);
    const all = frames(r.stdout);
    expect(
      all.some((f) => f['type'] === 'system' && f['subtype'] === 'init'),
    ).toBe(true);
    expect(all.some((f) => f['type'] === 'assistant')).toBe(true);
    const result = all.at(-1)!;
    expect(result).toMatchObject({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'hi',
    });
  });

  // 【補足】--include-partial-messages を付けると、トークン単位の差分（delta）を表す stream_event フレームも出る。
  it('[H-ARG-include-partial-messages] --include-partial-messages adds delta frames', async () => {
    const r = await runQwen({
      args: [
        '-p',
        'say hi',
        '--output-format',
        'stream-json',
        '--include-partial-messages',
      ],
      model: [reply('hi')],
    });
    expect(r.exitCode).toBe(0);
    expect(frames(r.stdout).some((f) => f['type'] === 'stream_event')).toBe(
      true,
    );
  });

  // 0.28 also emitted one goal_state stream_event without the flag; the
  // ledger accepts dropping it.
  // 0.28 はこのフラグが無くても goal_state の stream_event を 1 つ出していたが、
  // それを出さなくなる差分は台帳上で許容している。
  it('[H-OUT-partial] without --include-partial-messages there are no delta frames', async () => {
    const r = await runQwen({
      args: ['-p', 'say hi', '--output-format', 'stream-json'],
      model: [reply('hi')],
    });
    expect(r.exitCode).toBe(0);
    expect(frames(r.stdout).some((f) => f['type'] === 'stream_event')).toBe(
      false,
    );
  });
});
