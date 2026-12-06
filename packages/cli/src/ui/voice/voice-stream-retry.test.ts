/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { openVoiceStreamWithRetry } from './voice-stream-retry.js';
import type { VoiceStreamSession } from './voice-stream-session.js';

// 【補足】このファイルの役割: voice-stream-retry.ts の openVoiceStreamWithRetry() のテスト。
// この関数はリアルタイム音声認識のストリーム（WebSocket）を開く処理を、一時的な失敗のときだけ
// 200ms 待って 1 回だけ再試行する。呼び出し元は ui/hooks/use-prompt-voice-input.ts と serve/voice/voice-ws.ts。
// 認証エラー（401）・存在しない（404）・レート制限（429）のような再試行しても無駄なエラーは即座に失敗させる。
// open 関数を vi.fn() で作り、何回目に失敗/成功するかを mockRejectedValueOnce / mockResolvedValueOnce で制御する。

// 【補足】ダミーの VoiceStreamSession（音声を送る pushAudio、終了して結果を得る finish、中断する abort）。
function session(): VoiceStreamSession {
  return {
    pushAudio: vi.fn(),
    finish: vi.fn().mockResolvedValue('ok'),
    abort: vi.fn(),
  };
}

describe('openVoiceStreamWithRetry', () => {
  // 【補足】1 回目は失敗、2 回目は成功させ、再試行で開いたセッションが返ることを確認する。
  // 先に result.then(...) でアサーションを仕掛けてから偽タイマーを 200ms 進めることで、
  // 待機（setTimeout）を実時間で待たずに再試行を走らせている。
  it('retries once when opening the realtime stream fails before use', async () => {
    vi.useFakeTimers();
    try {
      const opened = session();
      const open = vi
        .fn<() => Promise<VoiceStreamSession>>()
        .mockRejectedValueOnce(new Error('early connect failed'))
        .mockResolvedValueOnce(opened);

      const result = openVoiceStreamWithRetry(open);
      const assertion = result.then((value) => {
        expect(value).toBe(opened);
      });
      await vi.advanceTimersByTimeAsync(200);

      await assertion;
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】再試行は 1 回だけ。2 回とも失敗したら、最初ではなく 2 回目のエラーを投げることを確認する。
  it('throws the second open error after the retry is exhausted', async () => {
    vi.useFakeTimers();
    try {
      const second = new Error('still failing');
      const open = vi
        .fn<() => Promise<VoiceStreamSession>>()
        .mockRejectedValueOnce(new Error('first failure'))
        .mockRejectedValueOnce(second);

      const result = openVoiceStreamWithRetry(open);
      const assertion = result.then(
        () => {
          throw new Error('Expected retry to reject.');
        },
        (error) => {
          expect(error).toBe(second);
        },
      );
      await vi.advanceTimersByTimeAsync(200);

      await assertion;
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】以下 3 つは、再試行しても結果が変わらないエラー（401 認証失敗 / 404 / 429 レート制限）では
  // open を 1 回しか呼ばずにそのまま失敗することを確認する。429 で再試行するとさらに制限を悪化させるため。
  it('does not retry non-retryable request errors', async () => {
    const error = new Error('401 Unauthorized');
    const open = vi
      .fn<() => Promise<VoiceStreamSession>>()
      .mockRejectedValueOnce(error);

    await expect(openVoiceStreamWithRetry(open)).rejects.toBe(error);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does not retry permanent not found errors', async () => {
    const error = new Error('404 Not Found');
    const open = vi
      .fn<() => Promise<VoiceStreamSession>>()
      .mockRejectedValueOnce(error);

    await expect(openVoiceStreamWithRetry(open)).rejects.toBe(error);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does not retry rate limit errors', async () => {
    const error = new Error('429 rate limit exceeded');
    const open = vi
      .fn<() => Promise<VoiceStreamSession>>()
      .mockRejectedValueOnce(error);

    await expect(openVoiceStreamWithRetry(open)).rejects.toBe(error);
    expect(open).toHaveBeenCalledTimes(1);
  });

  // 【補足】再試行の待機中に中断シグナル（AbortSignal）が発火したら、待機タイマーを解除して
  // 'Voice stream opening was aborted.' で失敗し、2 回目の open を呼ばないことを確認する。
  // vi.getTimerCount() が 0 であることで、タイマーが残っていない（リークしない）ことも検証している。
  it('cancels the retry delay when the runtime is disposed', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const open = vi
        .fn<() => Promise<VoiceStreamSession>>()
        .mockRejectedValueOnce(new Error('early connect failed'))
        .mockResolvedValueOnce(session());

      const result = openVoiceStreamWithRetry(open, {
        abortSignal: controller.signal,
      });
      const assertion = result.then(
        () => {
          throw new Error('Expected aborted retry to reject.');
        },
        (error: unknown) => {
          expect(error).toEqual(new Error('Voice stream opening was aborted.'));
        },
      );
      await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
      controller.abort();

      await assertion;
      expect(open).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
