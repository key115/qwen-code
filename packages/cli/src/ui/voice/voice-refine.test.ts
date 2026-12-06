/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core';
import { refineVoiceTranscript } from './voice-refine.js';
import * as interactiveMods from '../../services/interactive-mod-session.js';

// 【補足】このファイルの役割: voice-refine.ts の refineVoiceTranscript() のテスト。
// この関数は音声認識の生テキスト（「えー」「um」などを含む）を、副問い合わせ（runSideQuery、本筋の会話とは別の
// 単発 LLM 呼び出し）で清書する。呼び出し元は ui/hooks/use-prompt-voice-input.ts。
// 失敗・タイムアウト・中断・不審な出力（スラッシュコマンド化、文の肥大化）のときは、例外を投げず生テキストを返す設計。
// LLM は呼ばず、core の runSideQuery をモックして出力を自由に差し替える。
// vi.importActual で本物の core を読み込み、createDebugLogger と runSideQuery だけを上書きする（部分モック）。
const mockRunSideQuery = vi.hoisted(() => vi.fn());
const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core', async () => {
  const actual = await vi.importActual<
    typeof import('@qwen-code/qwen-code-core')
  >('@qwen-code/qwen-code-core');
  return {
    ...actual,
    createDebugLogger: vi.fn(() => mockLogger),
    runSideQuery: mockRunSideQuery,
  };
});

// 【補足】runSideQuery はモックなので Config の中身は使われない。空オブジェクトを型アサーションで Config 扱いにしている。
const config = {} as Config;

describe('refineVoiceTranscript', () => {
  beforeEach(() => {
    mockRunSideQuery.mockReset();
  });

  // 【補足】Mods（ユーザー拡張）セッションがある場合、その初期化完了（ready Promise）を待ってから清書する。
  // 3 パターンを検証する:
  //   - ready: 初期化成功 → 清書を実行し、清書結果を返す
  //   - failed: 初期化失敗 → 清書せず生テキストを返す
  //   - aborted: 待機中に中断 → 清書せず生テキストを返す
  // `let resolve!: () => void` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  // Promise の resolve / reject を外に取り出し、テスト側で好きなタイミングで完了させている。
  // `void ready.catch(() => {})` は reject 時の「未処理の Promise 拒否」警告を防ぐため。
  // finally では、どのパターンでも pending を確実に終わらせ、spyOn を元に戻している。
  it.each(['failed', 'ready', 'aborted'])(
    'respects Mod startup before refining voice input: %s',
    async (state) => {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const ready = new Promise<void>((done, fail) => {
        resolve = done;
        reject = fail;
      });
      void ready.catch(() => {});
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({ ready } as interactiveMods.InteractiveModSession);
      const controller = new AbortController();
      mockRunSideQuery.mockResolvedValue({ text: 'fix the parser' });
      const pending = refineVoiceTranscript(
        config,
        'um fix the parser',
        controller.signal,
      );
      try {
        await Promise.resolve();
        expect(mockRunSideQuery).not.toHaveBeenCalled();
        if (state === 'aborted') controller.abort();
        else if (state === 'failed') reject(new Error('Mod startup failed'));
        else resolve();
        await expect(pending).resolves.toBe(
          state === 'ready' ? 'fix the parser' : 'um fix the parser',
        );
        expect(mockRunSideQuery).toHaveBeenCalledTimes(
          state === 'ready' ? 1 : 0,
        );
      } finally {
        controller.abort();
        resolve();
        await pending;
        owner.mockRestore();
      }
    },
  );

  // 【補足】成功時は前後の空白を除いた清書結果を返す。runSideQuery には再試行なし（maxAttempts: 1）、
  // 出力言語設定を適用しない（話した言語のまま清書するため）、用途 'voice-refine' が渡されることも確認する。
  it('returns the trimmed refined text on success', async () => {
    mockRunSideQuery.mockResolvedValue({ text: '  fix the parser bug  ' });
    const out = await refineVoiceTranscript(
      config,
      'um fix the uh parser bug',
      new AbortController().signal,
    );
    expect(out).toBe('fix the parser bug');
    expect(mockRunSideQuery).toHaveBeenCalledWith(
      config,
      expect.objectContaining({
        maxAttempts: 1,
        skipOutputLanguagePreference: true,
        purpose: 'voice-refine',
      }),
    );
  });

  // 【補足】安全策: 清書結果が `/quit` や `@workspace` のような CLI のコマンドに化けると、
  // ユーザーが意図しないコマンドが実行されかねない。元のテキストがコマンドでないのに
  // コマンド形式になった場合は生テキストに戻すことを確認する。
  it('falls back to raw when refinement introduces a slash command', async () => {
    mockRunSideQuery.mockResolvedValue({ text: '/quit' });
    const out = await refineVoiceTranscript(
      config,
      'please quit',
      new AbortController().signal,
    );
    expect(out).toBe('please quit');
  });

  it('falls back to raw when refinement introduces an at command', async () => {
    mockRunSideQuery.mockResolvedValue({ text: '@workspace' });
    const out = await refineVoiceTranscript(
      config,
      'workspace',
      new AbortController().signal,
    );
    expect(out).toBe('workspace');
  });

  // 【補足】一方、ユーザー自身がコマンドを口述した場合は、同じコマンドのままなら清書結果を採用する。
  // 別のコマンドに書き換えられた場合（/quit → /clear）は生テキストに戻す。
  it('keeps a slash command the user actually dictated', async () => {
    mockRunSideQuery.mockResolvedValue({ text: '/quit' });
    const out = await refineVoiceTranscript(
      config,
      '/quit',
      new AbortController().signal,
    );
    expect(out).toBe('/quit');
  });

  it('falls back to raw when refinement rewrites a slash command', async () => {
    mockRunSideQuery.mockResolvedValue({ text: '/clear all' });
    const out = await refineVoiceTranscript(
      config,
      '/quit now please',
      new AbortController().signal,
    );
    expect(out).toBe('/quit now please');
  });

  // 【補足】清書で文が大きく伸びた（MAX_GROWTH_FACTOR = 2 倍超）場合は、モデルが内容に回答したり
  // 書き換えたりしたとみなして生テキストに戻す。
  it('falls back to raw when refinement balloons the text', async () => {
    mockRunSideQuery.mockResolvedValue({ text: 'a'.repeat(100) });
    const out = await refineVoiceTranscript(
      config,
      'short',
      new AbortController().signal,
    );
    expect(out).toBe('short');
  });

  it('falls back to the raw transcript when refinement throws', async () => {
    mockRunSideQuery.mockRejectedValue(new Error('model unavailable'));
    const out = await refineVoiceTranscript(
      config,
      'raw words',
      new AbortController().signal,
    );
    expect(out).toBe('raw words');
  });

  it('falls back to the raw transcript when refinement is empty', async () => {
    mockRunSideQuery.mockResolvedValue({ text: '   ' });
    const out = await refineVoiceTranscript(
      config,
      'raw words',
      new AbortController().signal,
    );
    expect(out).toBe('raw words');
  });

  it('returns raw without calling the model when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const out = await refineVoiceTranscript(
      config,
      'raw words',
      controller.signal,
    );
    expect(out).toBe('raw words');
    expect(mockRunSideQuery).not.toHaveBeenCalled();
  });

  // 【補足】呼び出し元の中断シグナルが発火したら、実行中の runSideQuery にも中断が伝わる（内部の abortSignal 経由）
  // ことを、中断されたときだけ reject するモックで確認する。結果は例外ではなく生テキスト。
  it('aborts the in-flight request when the external signal aborts', async () => {
    const controller = new AbortController();
    mockRunSideQuery.mockImplementation(
      (_config, opts: { abortSignal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.abortSignal.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );
    const pending = refineVoiceTranscript(
      config,
      'raw words',
      controller.signal,
    );
    controller.abort();
    await expect(pending).resolves.toBe('raw words');
  });

  // 【補足】タイムアウト（REFINE_TIMEOUT_MS = 2500ms）の検証。偽タイマーで 2500ms 進めると、
  // Mods の初期化待ちが終わらない場合でも、清書の応答が返らない場合でも、生テキストで決着することを確認する。
  // プッシュトゥトークのキーを離した後にユーザーを長く待たせないための上限。
  describe('with fake timers', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('falls back at the same timeout while Mod readiness remains pending', async () => {
      const owner = vi
        .spyOn(interactiveMods, 'getInteractiveModSession')
        .mockReturnValue({
          ready: new Promise<void>(() => {}),
        } as interactiveMods.InteractiveModSession);
      try {
        const pending = refineVoiceTranscript(
          config,
          'raw words',
          new AbortController().signal,
        );
        await vi.advanceTimersByTimeAsync(2500);
        await expect(pending).resolves.toBe('raw words');
        expect(mockRunSideQuery).not.toHaveBeenCalled();
      } finally {
        owner.mockRestore();
      }
    });

    it('falls back to raw when refinement exceeds the timeout', async () => {
      mockRunSideQuery.mockImplementation(
        (_config, opts: { abortSignal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            opts.abortSignal.addEventListener('abort', () =>
              reject(new Error('aborted')),
            );
          }),
      );
      const pending = refineVoiceTranscript(
        config,
        'raw words',
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(2500);
      await expect(pending).resolves.toBe('raw words');
    });
  });
});
