/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: system-generators.ts の getDateChangeAttachments() のユニットテスト。
// 長時間続くセッションで日付が変わったとき（深夜 0 時をまたぐ等）に date_change 添付で新しい日付をモデルに伝え、
// 「今日」の解釈がずれないようにする処理を検証する。起動時コンテキストにすでに書かれた日付（startupDate）や、
// 履歴に残っている date_change 添付と重複して伝えないことが重点。
// 時刻はフェイクタイマー（vi.useFakeTimers + vi.setSystemTime）で固定し、テスト実行日に依存しないようにしている。
// 注意: JavaScript の new Date(2026, 8, 10) は月が 0 始まりなので「2026 年 9 月 10 日」（Java の旧 Date/Calendar と同じ）。
//
import { DateChangeAttachment } from '../models/system-attachments.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AttachmentToolUseContext } from '../types.js';
import { getDateChangeAttachments } from './system-generators.js';
import type { Config } from '../../config/config.js';
import { createAttachmentMessage } from '../factory.js';

// 【補足】各テスト後に本物のタイマーへ戻し、他のテストへ時刻の固定が漏れないようにする。
afterEach(() => {
  vi.useRealTimers();
});

describe('getDateChangeAttachments', () => {
  // 【補足】startupDate を渡すと、起動時コンテキストの日付を返すメモリ管理を持つ Config スタブを付けた ctx を作る。
  // 省略すると config 無し（起動時コンテキストが使えない状況）になる。
  function createContext(startupDate?: string): AttachmentToolUseContext {
    const ctx = {} as AttachmentToolUseContext;
    if (startupDate) {
      ctx.config = {
        getMemoryContextManager: () => ({
          getStartupDate: () => startupDate,
        }),
      } as unknown as Config;
    }
    return ctx;
  }

  // 【補足】起動時コンテキストの日付と今日が同じなら、同じ日付を二重に伝えない。
  it('does not duplicate the date already present in startup context', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 10, 12, 0, 0));

    const ctx = createContext('2026-09-10');

    await expect(getDateChangeAttachments(ctx)).resolves.toEqual([]);
  });

  // 【補足】長く使われているコンテキストで起動時の日付が古い（9/3、今日は 9/15）なら、最初のターンでも日付変更を伝え、
  // それを履歴に載せた次の呼び出しでは繰り返さないこと。
  it('emits on the first turn when a long-lived context has a stale startup date', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 15, 12, 0, 0));

    const ctx = createContext('2026-09-03');

    const attachments = await getDateChangeAttachments(ctx);
    expect(attachments).toEqual([
      { type: 'date_change', newDate: '2026-09-15' },
    ]);
    await expect(
      getDateChangeAttachments(ctx, attachments.map(createAttachmentMessage)),
    ).resolves.toEqual([]);
  });

  // 【補足】モデルから見える履歴にすでに同じ日付の date_change 添付があれば繰り返さない。
  it('does not repeat a date present in model-visible history', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 15, 12, 0, 0));

    const ctx = createContext('2026-09-03');
    const messages = [
      createAttachmentMessage(
        new DateChangeAttachment({
          type: 'date_change',
          newDate: '2026-09-15',
        }),
      ),
    ];

    await expect(getDateChangeAttachments(ctx, messages)).resolves.toEqual([]);
  });

  // 【補足】ctx 上は「この日付は伝えた」（lastDateSeen）となっていても、圧縮でその添付が履歴から消えていれば
  // モデルはもう知らないので、もう一度伝えること。
  it('re-emits when compaction discarded the visible date attachment', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 15, 12, 0, 0));

    const ctx = createContext('2026-09-03');
    ctx.lastDateSeen = '2026-09-15';

    await expect(getDateChangeAttachments(ctx, [])).resolves.toEqual([
      { type: 'date_change', newDate: '2026-09-15' },
    ]);
  });

  // 【補足】ローカル時刻で深夜 0 時をまたいだら（23:59:59 → 0:00:00）日付変更を 1 回だけ伝えること。
  it('emits one date change after the local calendar crosses midnight', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 10, 23, 59, 59));
    const ctx = createContext('2026-09-10');

    await expect(getDateChangeAttachments(ctx)).resolves.toEqual([]);

    vi.setSystemTime(new Date(2026, 8, 11, 0, 0, 0));
    const attachments = await getDateChangeAttachments(ctx);
    expect(attachments).toEqual([
      { type: 'date_change', newDate: '2026-09-11' },
    ]);
    await expect(
      getDateChangeAttachments(ctx, attachments.map(createAttachmentMessage)),
    ).resolves.toEqual([]);
  });

  // 【補足】起動時コンテキストが使えない場合でも、最初のターンは何も出さず（従来どおり）、
  // その後に日付が変わったときだけ伝えること。
  it('preserves first-turn behavior when startup context is unavailable', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 10, 23, 59, 59));
    const ctx = createContext();

    await expect(getDateChangeAttachments(ctx)).resolves.toEqual([]);

    vi.setSystemTime(new Date(2026, 8, 11, 0, 0, 0));
    await expect(getDateChangeAttachments(ctx)).resolves.toEqual([
      { type: 'date_change', newDate: '2026-09-11' },
    ]);
  });
});
