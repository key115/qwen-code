/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: SessionWriterState（session-writer-state.ts）の単体テスト。
// SessionWriterState は 1 つの transcript writer を共有するための参照カウント（reference counting）
// 付きの入れ物で、DefaultSessionTranscriptStore が acquireWriter() のたびに retain()、
// ハンドルの close 時に release() し、参照が 0 になったら実際に writer を閉じる。
// writer 本体は close だけ持つ偽物に差し替えている。
import { describe, expect, it, vi } from 'vitest';
import { SessionWriterState } from './session-writer-state.js';

describe('SessionWriterState', () => {
  // 【補足】retain() で参照数が増え、release() で減る。最後の release() だけが true を返し、
  // そのとき状態が 'closed' になって writer.close() がちょうど 1 回呼ばれることを確認する。
  // `as unknown as import('...').X` は型だけを別モジュールから参照してキャストする書き方（実行時の import は発生しない）。
  it('retains and releases with reference counting', async () => {
    const writer = {
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('./session-transcript-writer-impl.js').SessionTranscriptWriterImpl;
    const state = new SessionWriterState('key', '/tmp/t.jsonl', writer);

    expect(state.references).toBe(0);
    expect(state.retain()).toBe(true);
    expect(state.retain()).toBe(true);
    expect(state.references).toBe(2);

    expect(await state.release()).toBe(false);
    expect(state.references).toBe(1);

    expect(await state.release()).toBe(true);
    expect(state.references).toBe(0);
    expect(state.lifecycle).toBe('closed');
    expect(writer.close).toHaveBeenCalledTimes(1);
  });

  // 【補足】forceClose()（強制クローズ）後は retain() が false を返して再利用を拒み、release() も何もしない。
  // 閉じかけの writer を新しい利用者に貸し出してしまう競合を防ぐため。
  it('does not retain a closing/closed state', async () => {
    const writer = {
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('./session-transcript-writer-impl.js').SessionTranscriptWriterImpl;
    const state = new SessionWriterState('key', '/tmp/t.jsonl', writer);

    await state.forceClose();
    expect(state.retain()).toBe(false);
    expect(await state.release()).toBe(false);
  });

  // 【補足】forceClose() を 2 回呼んでも writer.close() は 1 回しか呼ばれない（二重クローズ防止）。
  it('guards double close', async () => {
    const writer = {
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as import('./session-transcript-writer-impl.js').SessionTranscriptWriterImpl;
    const state = new SessionWriterState('key', '/tmp/t.jsonl', writer);

    await state.forceClose();
    await state.forceClose();
    expect(writer.close).toHaveBeenCalledTimes(1);
  });
});
