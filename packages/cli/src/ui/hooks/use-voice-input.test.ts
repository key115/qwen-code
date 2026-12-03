/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { renderHook, act, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { useVoiceInput } from './use-voice-input.js';
import type { Key } from './useKeypress.js';

// 【補足】このファイルの役割: useVoiceInput（use-voice-input.ts）の単体テスト。
// このフックは use-prompt-voice-input.ts から呼ばれる音声入力（push-to-talk ディクテーション）の状態機械で、
// 「Space キー → 録音開始 → 停止 → 文字起こし（ASR）→ 整形（refine）→ 入力欄へ挿入（tap モードなら送信）」
// を制御する。状態は idle → recording → transcribing →（refine があれば）refining → idle と遷移する。
// 録音器（createRecorder）・文字起こし（transcribe）・整形（refine）・ストリーミング接続（openStream）は
// すべて引数で注入される（依存性注入）ので、テストではモックを渡し、実際のマイクや API は使わない。
// モード: tap = Space で開始、もう一度 Space で停止して送信（無音検出で自動停止もする）。
//         hold = Space を押し続ける間だけ録音（キーリピートが止まったら離したとみなす）、送信はしない。
// 検証の中心は、キャンセル・エラー・非同期処理の競合（遅れて届いた結果を捨てる）の扱い。

// 【補足】外から resolve / reject できる Promise を作るヘルパー（Deferred パターン）。
// 録音開始や文字起こしの完了タイミングをテスト側で自由に制御するために使う。
// Java の CompletableFuture を手動で complete() するのに近い。
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// 【補足】音声入力のトリガーとなる Space キーと、キャンセル用の Esc キーの入力イベント。
const voiceKey: Key = {
  name: 'space',
  sequence: ' ',
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
};

const escapeKey: Key = {
  name: 'escape',
  sequence: '\x1b',
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
};

// 【補足】入力欄（TextBuffer）の最小モック。insert されたら text に追記し、挿入内容を検証できるようにする。
function createBuffer(text = '') {
  const testBuffer = {
    text,
    insert: vi.fn((value: string) => {
      testBuffer.text += value;
    }),
  };
  return testBuffer;
}

let buffer = createBuffer();

describe('use-voice-input', () => {
  // 【補足】音声入力が有効ならマウント時に warmup（バックエンドへの事前接続など）を呼び、
  // 最初の録音までの待ち時間を減らす。無効なら呼ばない（無駄な接続をしない）。
  it('warms up the backend when voice is enabled', () => {
    buffer = createBuffer();
    const warmup = vi.fn();
    renderHook(() =>
      useVoiceInput({
        enabled: true,
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: vi.fn(),
        transcribe: vi.fn(),
        warmup,
      }),
    );
    expect(warmup).toHaveBeenCalled();
  });

  it('does not warm up the backend when voice is disabled', () => {
    buffer = createBuffer();
    const warmup = vi.fn();
    renderHook(() =>
      useVoiceInput({
        enabled: false,
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: vi.fn(),
        transcribe: vi.fn(),
        warmup,
      }),
    );
    expect(warmup).not.toHaveBeenCalled();
  });

  // 【補足】マイク権限の確認は、起動時ではなく実際に録音を始めるときまで遅らせる。
  // 音声入力を使わないユーザーに OS の権限ダイアログを出さないため。
  // handleKeypress が true を返す＝このキー入力を音声入力が消費した（入力欄に Space を入れない）ことを表す。
  it('does not check microphone permission until a recording starts', async () => {
    buffer = createBuffer();
    const checkMicrophonePermission = vi.fn();
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue({
        data: new Uint8Array([1]),
        mimeType: 'audio/wav',
      }),
    };
    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: vi.fn(() => recorder),
        transcribe: vi.fn().mockResolvedValue(''),
        warmup: vi.fn(),
        checkMicrophonePermission,
      }),
    );

    expect(checkMicrophonePermission).not.toHaveBeenCalled();

    await act(async () => {
      expect(result.current.handleKeypress(voiceKey)).toBe(true);
    });

    expect(checkMicrophonePermission).toHaveBeenCalledTimes(1);
  });

  // 【補足】無効時は Space を横取りせず false を返し、通常の文字入力として扱わせる。
  it('does not intercept Space when voice input is disabled', () => {
    buffer = createBuffer();
    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: false,
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: vi.fn(),
        transcribe: vi.fn(),
      }),
    );

    expect(result.current.handleKeypress(voiceKey)).toBe(false);
  });

  // 【補足】tap モードの基本フロー: 1 回目の Space で録音開始、2 回目で停止 → 文字起こし → 挿入 → 送信。
  // 既存テキスト 'explain' の末尾が空白でないので、区切りの空白を付けた ' the diff' が挿入される。
  it('tap mode: records on first Space, transcribes and submits on second', async () => {
    buffer = createBuffer('explain');
    const stop = vi.fn().mockResolvedValue({
      data: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav',
    });
    const recorder = { start: vi.fn().mockResolvedValue(undefined), stop };
    const createRecorder = vi.fn(() => recorder);
    const transcribe = vi.fn().mockResolvedValue('the diff');
    const onSubmit = vi.fn();

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder,
        transcribe,
        onSubmit,
      }),
    );

    await act(async () => {
      expect(result.current.handleKeypress(voiceKey)).toBe(true);
    });

    expect(createRecorder).toHaveBeenCalledTimes(1);
    // Tap mode arms silence auto-stop.
    // tap モードでは無音検出による自動停止を有効にする。
    expect(recorder.start).toHaveBeenCalledWith({
      silenceDetection: true,
      onAutoStop: expect.any(Function),
    });
    expect(result.current.status).toBe('recording');

    await act(async () => {
      expect(result.current.handleKeypress(voiceKey)).toBe(true);
    });

    await waitFor(() => {
      expect(transcribe).toHaveBeenCalledWith(
        {
          data: new Uint8Array([1, 2, 3]),
          mimeType: 'audio/wav',
        },
        { voiceModel: 'qwen3-asr-flash' },
      );
      expect(buffer.insert).toHaveBeenCalledWith(' the diff');
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(result.current.status).toBe('idle');
    });
  });

  // 【補足】文字起こし結果に ANSI 制御コード（ESC[8m = 文字を隠す 等）が含まれていても、
  // そのまま端末に流さず `\u001b` という文字列にエスケープしてから挿入・送信する。
  // 音声認識結果は外部サービスからの入力なので、端末表示の改ざん（エスケープシーケンス注入）を防ぐ。
  it('sanitizes ASR transcripts before inserting and submitting', async () => {
    buffer = createBuffer();
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue({
        data: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/wav',
      }),
    };
    const transcribe = vi
      .fn()
      .mockResolvedValue('send this\x1b[8m hidden\x1b[0m');
    const onSubmit = vi.fn();

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: () => recorder,
        transcribe,
        onSubmit,
      }),
    );

    await act(async () => {
      result.current.handleKeypress(voiceKey);
      result.current.handleKeypress(voiceKey);
    });

    await waitFor(() => {
      expect(buffer.insert).toHaveBeenCalledWith(
        'send this\\u001b[8m hidden\\u001b[0m',
      );
      expect(onSubmit).toHaveBeenCalledWith(
        'send this\\u001b[8m hidden\\u001b[0m',
      );
    });
  });

  it('hold mode: starts the recorder without silence detection', async () => {
    buffer = createBuffer();
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue({
        data: new Uint8Array([1]),
        mimeType: 'audio/wav',
      }),
    };

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'hold',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: () => recorder,
        transcribe: vi.fn().mockResolvedValue('hold text'),
        onSubmit: vi.fn(),
      }),
    );

    await act(async () => {
      result.current.handleKeypress(voiceKey);
    });

    // Hold mode never arms silence auto-stop; release is driven by key repeats.
    // hold モードでは無音による自動停止は使わない。キーを離したかどうかはキーリピートの有無で判断する。
    expect(recorder.start).toHaveBeenCalledWith({
      silenceDetection: false,
      onAutoStop: expect.any(Function),
    });
    expect(result.current.status).toBe('recording');
  });

  // 【補足】録音中は一定間隔（100ms 程度）で録音器の音量（audioLevel）を読み取り、UI の音量メーター用に
  // 公開することを確認する。偽タイマーで時間を進めてポーリングを発生させている。
  it('updates audio level while recording with a batch model', async () => {
    vi.useFakeTimers();
    try {
      buffer = createBuffer();
      const recorder = {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue({
          data: new Uint8Array([1]),
          mimeType: 'audio/wav',
        }),
        audioLevel: vi.fn().mockReturnValue(0.42),
      };

      const { result } = renderHook(() =>
        useVoiceInput({
          enabled: true,
          mode: 'hold',
          voiceModel: 'qwen3-asr-flash',
          buffer,
          createRecorder: () => recorder,
          transcribe: vi.fn().mockResolvedValue('hold text'),
        }),
      );

      await act(async () => {
        result.current.handleKeypress(voiceKey);
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });

      expect(recorder.audioLevel).toHaveBeenCalled();
      expect(result.current.audioLevel).toBe(0.42);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】hold モードの終了判定: 端末は「キーを離した」イベントを送らないため、キーリピート
  // （押しっぱなしで繰り返し届く Space）が一定時間（HOLD_REPEAT_RELEASE_MS = 250ms）途切れたら離したとみなす。
  // 手順: 1 回目の押下 → 400ms 後にリピート → 249ms では停止しない → 250ms で停止・文字起こし・挿入。
  // hold モードは挿入のみで送信（onSubmit）はしない（ユーザーが内容を確認してから送れるように）。
  it('hold mode: finalizes after key repeat stops', async () => {
    vi.useFakeTimers();
    try {
      buffer = createBuffer();
      const recorder = {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue({
          data: new Uint8Array([1, 2, 3]),
          mimeType: 'audio/wav',
        }),
      };
      const transcribe = vi.fn().mockResolvedValue('hold text');
      const onSubmit = vi.fn();

      const { result } = renderHook(() =>
        useVoiceInput({
          enabled: true,
          mode: 'hold',
          voiceModel: 'qwen3-asr-flash',
          buffer,
          createRecorder: () => recorder,
          transcribe,
          onSubmit,
        }),
      );

      await act(async () => {
        expect(result.current.handleKeypress(voiceKey)).toBe(true);
      });
      expect(result.current.status).toBe('recording');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
        expect(result.current.handleKeypress(voiceKey)).toBe(true);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(249);
      });
      expect(recorder.stop).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(recorder.stop).toHaveBeenCalledTimes(1);
      expect(transcribe).toHaveBeenCalledWith(
        {
          data: new Uint8Array([1, 2, 3]),
          mimeType: 'audio/wav',
        },
        { voiceModel: 'qwen3-asr-flash' },
      );
      expect(buffer.insert).toHaveBeenCalledWith('hold text');
      expect(onSubmit).not.toHaveBeenCalled();
      expect(result.current.status).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】録音停止で失敗（マイク拒否など）したら、エラーを履歴に表示し、何も挿入せず idle に戻る。
  it('surfaces recorder errors without inserting text', async () => {
    buffer = createBuffer();
    const addItem = vi.fn();
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockRejectedValue(new Error('microphone denied')),
    };

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        addItem,
        createRecorder: () => recorder,
        transcribe: vi.fn(),
      }),
    );

    await act(async () => {
      result.current.handleKeypress(voiceKey);
      result.current.handleKeypress(voiceKey);
    });

    await waitFor(() => {
      expect(addItem).toHaveBeenCalledWith(
        {
          type: 'error',
          text: 'Voice transcription failed: microphone denied',
        },
        expect.any(Number),
      );
      expect(buffer.insert).not.toHaveBeenCalled();
      expect(result.current.status).toBe('idle');
    });
  });

  // 【補足】録音開始に失敗した直後は、一定時間（VOICE_ERROR_RETRY_DELAY_MS = 2000ms）再試行しない。
  // Space を連打したときに毎回エラーが出て履歴が埋まるのを防ぐ。Date.now をスパイして時刻を制御し、
  // 500ms 後（1500）は録音器を作らず、2100ms 後（3100）には再び作ることを確認する。
  // Space はクールダウン中も消費される（true）ので、入力欄に空白が入ることもない。
  it('does not restart recording during the start error cooldown', async () => {
    buffer = createBuffer();
    const addItem = vi.fn();
    const createRecorder = vi.fn(() => ({
      start: vi.fn().mockRejectedValue(new Error('missing recorder')),
      stop: vi.fn(),
    }));
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);

    try {
      const { result } = renderHook(() =>
        useVoiceInput({
          enabled: true,
          voiceModel: 'qwen3-asr-flash',
          buffer,
          addItem,
          createRecorder,
          transcribe: vi.fn(),
        }),
      );

      await act(async () => {
        expect(result.current.handleKeypress(voiceKey)).toBe(true);
      });

      await waitFor(() => {
        expect(addItem).toHaveBeenCalledTimes(1);
      });
      expect(createRecorder).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1500);
      act(() => {
        expect(result.current.handleKeypress(voiceKey)).toBe(true);
      });
      expect(createRecorder).toHaveBeenCalledTimes(1);

      now.mockReturnValue(3100);
      act(() => {
        expect(result.current.handleKeypress(voiceKey)).toBe(true);
      });
      expect(createRecorder).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  // 【補足】録音開始（start）が完了する前に 2 回目の Space が来た場合、すぐ停止せず開始完了を待ってから
  // 停止する。開始前に stop を呼ぶと録音器の状態が壊れたり、音声が失われたりするため。
  it('waits for recorder startup before stopping on a quick second Space', async () => {
    buffer = createBuffer();
    const start = deferred<void>();
    const stop = vi.fn().mockResolvedValue({
      data: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav',
    });
    const recorder = { start: vi.fn(() => start.promise), stop };
    const transcribe = vi.fn().mockResolvedValue('hello');

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: () => recorder,
        transcribe,
      }),
    );

    act(() => {
      result.current.handleKeypress(voiceKey);
      result.current.handleKeypress(voiceKey);
    });

    expect(stop).not.toHaveBeenCalled();

    await act(async () => {
      start.resolve();
      await start.promise;
    });

    await waitFor(() => {
      expect(stop).toHaveBeenCalledTimes(1);
      expect(transcribe).toHaveBeenCalled();
      expect(result.current.status).toBe('idle');
    });
  });

  // 【補足】ストリーミング文字起こし（録音しながら音声を逐次送るリアルタイム ASR）の競合ケース。
  // ストリーム接続（openStream）が開く前に停止操作が来ても、接続完了を待ち、録音器に溜まった音声
  // （drain で取り出す PCM データ）を pushAudio で送ってから finish で結果を受け取る。
  // stop が「空の音声」エラーを返すのは、ストリーミング時は音声を drain で取り出し済みのため。
  // バッチ用の transcribe は使われないことも確認する。
  it('waits for a pending stream session before finalizing quick streaming input', async () => {
    buffer = createBuffer();
    const start = deferred<void>();
    const streamOpen = deferred<{
      pushAudio: (pcm: Uint8Array) => void;
      finish: () => Promise<string>;
      abort: () => void;
    }>();
    const stop = vi
      .fn()
      .mockRejectedValue(
        new Error('Native audio capture produced empty audio.'),
      );
    const drain = vi
      .fn()
      .mockReturnValueOnce(new Uint8Array([1, 2, 3]))
      .mockReturnValue(new Uint8Array(0));
    const recorder = { start: vi.fn(() => start.promise), stop, drain };
    const streamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn().mockResolvedValue('streamed text'),
      abort: vi.fn(),
    };
    const transcribe = vi.fn();

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash-realtime',
        buffer,
        createRecorder: () => recorder,
        transcribe,
        streaming: true,
        openStream: vi.fn(() => streamOpen.promise),
      }),
    );

    act(() => {
      result.current.handleKeypress(voiceKey);
      result.current.handleKeypress(voiceKey);
    });

    await act(async () => {
      start.resolve();
      await start.promise;
    });

    expect(transcribe).not.toHaveBeenCalled();
    expect(streamSession.finish).not.toHaveBeenCalled();

    await act(async () => {
      streamOpen.resolve(streamSession);
      await streamOpen.promise;
    });

    await waitFor(() => {
      expect(streamSession.pushAudio).toHaveBeenCalledWith(
        new Uint8Array([1, 2, 3]),
      );
      expect(streamSession.finish).toHaveBeenCalledTimes(1);
      expect(transcribe).not.toHaveBeenCalled();
      expect(buffer.insert).toHaveBeenCalledWith('streamed text');
      expect(result.current.status).toBe('idle');
    });
  });

  // 【補足】ストリーミングで得た文字起こしも、refine（フィラー語 'um' の除去などを行う整形。高速な LLM を
  // 使う）を通してから挿入・送信する。refine には中断用の AbortSignal が渡される。
  it('refines streamed transcripts before inserting and submitting', async () => {
    buffer = createBuffer();
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue({
        data: new Uint8Array(),
        mimeType: 'audio/wav',
      }),
      drain: vi.fn().mockReturnValue(new Uint8Array(0)),
    };
    const streamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn().mockResolvedValue('um streamed text'),
      abort: vi.fn(),
    };
    const transcribe = vi.fn();
    const refine = vi.fn().mockResolvedValue('streamed text');
    const onSubmit = vi.fn();

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash-realtime',
        buffer,
        createRecorder: () => recorder,
        transcribe,
        refine,
        onSubmit,
        streaming: true,
        openStream: vi.fn().mockResolvedValue(streamSession),
      }),
    );

    await act(async () => {
      result.current.handleKeypress(voiceKey);
    });
    await act(async () => {
      result.current.handleKeypress(voiceKey);
    });

    await waitFor(() => {
      expect(streamSession.finish).toHaveBeenCalledTimes(1);
      expect(transcribe).not.toHaveBeenCalled();
      expect(refine).toHaveBeenCalledWith(
        'um streamed text',
        expect.any(AbortSignal),
      );
      expect(buffer.insert).toHaveBeenCalledWith('streamed text');
      expect(onSubmit).toHaveBeenCalledWith('streamed text');
      expect(result.current.status).toBe('idle');
    });
  });

  // 【補足】ストリーミング用モデルが選ばれているのに録音器がストリーミング非対応（ネイティブ音声キャプチャ
  // が無い）場合、録音を止めて接続も開かず、対処法（モジュールの再ビルドかバッチ用モデルへの切替）を
  // 含むエラーを表示する。
  it('stops the recorder when streaming requires an unsupported backend', async () => {
    buffer = createBuffer();
    const addItem = vi.fn();
    const stop = vi.fn().mockResolvedValue({
      data: new Uint8Array([1]),
      mimeType: 'audio/wav',
    });
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop,
      supportsStreaming: vi.fn(() => false),
    };
    const openStream = vi.fn();

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash-realtime',
        buffer,
        addItem,
        createRecorder: () => recorder,
        transcribe: vi.fn(),
        streaming: true,
        openStream,
      }),
    );

    await act(async () => {
      result.current.handleKeypress(voiceKey);
    });

    await waitFor(() => {
      expect(stop).toHaveBeenCalledTimes(1);
      expect(openStream).not.toHaveBeenCalled();
      expect(addItem).toHaveBeenCalledWith(
        {
          type: 'error',
          text: 'Voice transcription failed: Streaming voice transcription requires native audio capture. Install/rebuild @qwen-code/audio-capture or switch voiceModel to qwen3-asr-flash for batch transcription.',
        },
        expect.any(Number),
      );
      expect(result.current.status).toBe('idle');
    });
  });

  // 【補足】ストリーミング中は定期タイマーで録音データを drain → pushAudio する（ポンプ処理）。
  // その中で例外が起きても、タイマーのコールバックから例外を投げ出さず（未捕捉例外でプロセスを落とさない）、
  // ストリームを中断・録音を停止してエラーを表示し、idle に戻ることを確認する。
  it('reports streaming pump errors without throwing from the timer', async () => {
    vi.useFakeTimers();
    try {
      buffer = createBuffer();
      const addItem = vi.fn();
      const stop = vi.fn().mockResolvedValue({
        data: new Uint8Array([1]),
        mimeType: 'audio/wav',
      });
      const recorder = {
        start: vi.fn().mockResolvedValue(undefined),
        stop,
        supportsStreaming: vi.fn(() => true),
        drain: vi.fn(() => {
          throw new Error('native drain failed');
        }),
      };
      const streamSession = {
        pushAudio: vi.fn(),
        finish: vi.fn().mockResolvedValue('streamed text'),
        abort: vi.fn(),
      };

      const { result } = renderHook(() =>
        useVoiceInput({
          enabled: true,
          mode: 'tap',
          voiceModel: 'qwen3-asr-flash-realtime',
          buffer,
          addItem,
          createRecorder: () => recorder,
          transcribe: vi.fn(),
          streaming: true,
          openStream: vi.fn().mockResolvedValue(streamSession),
        }),
      );

      await act(async () => {
        result.current.handleKeypress(voiceKey);
      });
      await act(async () => {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(100);
      });

      expect(streamSession.abort).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(addItem).toHaveBeenCalledWith(
        {
          type: 'error',
          text: 'Voice transcription failed: native drain failed',
        },
        expect.any(Number),
      );
      expect(result.current.status).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】録音中にコンポーネントがアンマウントされたら録音器を停止する（マイクを掴んだままにしない）。
  // ただし結果を挿入する先が無いので文字起こしはしない（無駄な API 呼び出しをしない）。
  it('stops an active recorder when unmounted without transcribing', async () => {
    buffer = createBuffer();
    const stop = vi.fn().mockResolvedValue({
      data: new Uint8Array([1, 2, 3]),
      mimeType: 'audio/wav',
    });
    const recorder = { start: vi.fn().mockResolvedValue(undefined), stop };
    const transcribe = vi.fn();

    const { result, unmount } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: () => recorder,
        transcribe,
      }),
    );

    act(() => {
      result.current.handleKeypress(voiceKey);
    });

    unmount();

    await waitFor(() => {
      expect(stop).toHaveBeenCalledTimes(1);
    });
    expect(transcribe).not.toHaveBeenCalled();
  });

  // 【補足】録音が空（すぐ停止した等）の場合はエラー扱いせず、何も表示せずに idle へ戻る。
  // 誤タップのたびにエラーが出ると煩わしいため。
  it('treats an empty-audio capture as a silent no-op (no error item)', async () => {
    buffer = createBuffer();
    const addItem = vi.fn();
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi
        .fn()
        .mockRejectedValue(
          new Error('Native audio capture produced empty audio.'),
        ),
    };

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        addItem,
        createRecorder: () => recorder,
        transcribe: vi.fn(),
      }),
    );

    await act(async () => {
      result.current.handleKeypress(voiceKey);
      result.current.handleKeypress(voiceKey);
    });

    await waitFor(() => {
      expect(result.current.status).toBe('idle');
    });
    expect(addItem).not.toHaveBeenCalled();
    expect(buffer.insert).not.toHaveBeenCalled();
  });

  // 【補足】文字起こし中に Esc でキャンセルしたら即座に idle に戻り、その後に届いた結果は挿入しない。
  it('cancels transcription and ignores a late transcript', async () => {
    buffer = createBuffer();
    const transcript = deferred<string>();
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue({
        data: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/wav',
      }),
    };

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: () => recorder,
        transcribe: vi.fn(() => transcript.promise),
      }),
    );

    await act(async () => {
      result.current.handleKeypress(voiceKey);
      result.current.handleKeypress(voiceKey);
    });

    await waitFor(() => {
      expect(result.current.status).toBe('transcribing');
    });

    act(() => {
      expect(result.current.handleKeypress(escapeKey)).toBe(true);
    });
    expect(result.current.status).toBe('idle');

    await act(async () => {
      transcript.resolve('late text');
      await transcript.promise;
    });

    expect(buffer.insert).not.toHaveBeenCalled();
  });

  // 【補足】同じ録音器インスタンスを使い回す場合（シングルトン）でも、キャンセル後に始めた新しい録音中に
  // 古いセッションの文字起こし結果が届いたら捨てる。録音ごとのセッション ID で新旧を区別している。
  it('ignores stale transcription when a singleton recorder starts a new session', async () => {
    buffer = createBuffer();
    const transcript = deferred<string>();
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue({
        data: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/wav',
      }),
    };

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: () => recorder,
        transcribe: vi.fn(() => transcript.promise),
      }),
    );

    await act(async () => {
      result.current.handleKeypress(voiceKey);
      result.current.handleKeypress(voiceKey);
    });
    await waitFor(() => {
      expect(result.current.status).toBe('transcribing');
    });

    act(() => {
      result.current.handleKeypress(escapeKey);
    });
    await act(async () => {
      result.current.handleKeypress(voiceKey);
      await Promise.resolve();
    });
    expect(result.current.status).toBe('recording');

    await act(async () => {
      transcript.resolve('stale text');
      await transcript.promise;
    });

    expect(buffer.insert).not.toHaveBeenCalled();
    expect(result.current.status).toBe('recording');
  });

  // 【補足】前回の録音停止（stop）が永遠に完了しない（ネイティブ側のハングなど）場合でも、
  // 次の録音開始は最大 PREVIOUS_STOP_WAIT_TIMEOUT_MS（5000ms）待てば進む（永久に固まらない）ことを確認する。
  // `new Promise<never>(() => {})` は決して解決しない Promise。
  it('does not wait forever for a previous stop before starting again', async () => {
    vi.useFakeTimers();
    try {
      buffer = createBuffer();
      const firstRecorder = {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn(() => new Promise<never>(() => {})),
      };
      const secondRecorder = {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn(),
      };
      const createRecorder = vi
        .fn()
        .mockReturnValueOnce(firstRecorder)
        .mockReturnValueOnce(secondRecorder);

      const { result } = renderHook(() =>
        useVoiceInput({
          enabled: true,
          mode: 'tap',
          voiceModel: 'qwen3-asr-flash',
          buffer,
          createRecorder,
          transcribe: vi.fn(),
        }),
      );

      await act(async () => {
        result.current.handleKeypress(voiceKey);
      });
      act(() => {
        result.current.handleKeypress(escapeKey);
      });
      act(() => {
        result.current.handleKeypress(voiceKey);
      });

      expect(secondRecorder.start).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });

      expect(secondRecorder.start).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】refine がある場合、整形が終わるまで status は 'refining' で止まり、生の文字起こしは挿入しない。
  // 整形結果が返ってから挿入・送信する（生テキストが一瞬表示されて書き換わるのを避ける）。
  it('refines the transcript before inserting and submitting (tap mode)', async () => {
    buffer = createBuffer();
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue({
        data: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/wav',
      }),
    };
    const transcribe = vi.fn().mockResolvedValue('um the diff');
    const refineDeferred = deferred<string>();
    const refine = vi.fn(() => refineDeferred.promise);
    const onSubmit = vi.fn();

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: vi.fn(() => recorder),
        transcribe,
        refine,
        onSubmit,
      }),
    );

    await act(async () => {
      result.current.handleKeypress(voiceKey);
    });
    await act(async () => {
      result.current.handleKeypress(voiceKey);
    });

    // Status parks at 'refining' until the fast model returns, and nothing is
    // inserted until the refined text is ready.
    //
    // 日本語
    // 高速モデルが応答するまで status は 'refining' に留まり、整形済みテキストが用意できるまで何も挿入しない。
    await waitFor(() => {
      expect(refine).toHaveBeenCalledWith(
        'um the diff',
        expect.any(AbortSignal),
      );
      expect(result.current.status).toBe('refining');
    });
    expect(buffer.insert).not.toHaveBeenCalled();

    await act(async () => {
      refineDeferred.resolve('the diff');
      await refineDeferred.promise;
    });

    await waitFor(() => {
      expect(buffer.insert).toHaveBeenCalledWith('the diff');
      expect(onSubmit).toHaveBeenCalledWith('the diff');
      expect(result.current.status).toBe('idle');
    });
  });

  // 【補足】整形中にキャンセルした場合、結果を捨てるだけでなく AbortSignal で整形リクエスト自体を中断する
  // （LLM 呼び出しを無駄に続けない）。モックの refine は abort されたときだけ解決するように作ってあり、
  // 中断が実際に行われたことを確認できる。
  it('drops the refined transcript when cancelled mid-refine', async () => {
    buffer = createBuffer();
    const recorder = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue({
        data: new Uint8Array([1, 2, 3]),
        mimeType: 'audio/wav',
      }),
    };
    const transcribe = vi.fn().mockResolvedValue('hello');
    const onSubmit = vi.fn();
    const refineDeferred = deferred<string>();
    let capturedSignal: AbortSignal | undefined;
    // Resolve only once the hook aborts the refine on cancel.
    // フックがキャンセル時に refine を中断（abort）したときにだけ解決する。
    const refine = vi.fn((_raw: string, signal: AbortSignal) => {
      capturedSignal = signal;
      signal.addEventListener('abort', () => refineDeferred.resolve('hello'));
      return refineDeferred.promise;
    });

    const { result } = renderHook(() =>
      useVoiceInput({
        enabled: true,
        mode: 'tap',
        voiceModel: 'qwen3-asr-flash',
        buffer,
        createRecorder: vi.fn(() => recorder),
        transcribe,
        refine,
        onSubmit,
      }),
    );

    await act(async () => {
      result.current.handleKeypress(voiceKey);
    });
    await act(async () => {
      result.current.handleKeypress(voiceKey);
    });
    await waitFor(() => {
      expect(refine).toHaveBeenCalled();
      expect(result.current.status).toBe('refining');
    });

    await act(async () => {
      result.current.handleKeypress(escapeKey);
      await refineDeferred.promise;
    });

    // Cancel must actually abort the in-flight refine, not just drop its result.
    // キャンセルは実行中の refine を実際に中断しなければならない。結果を捨てるだけでは不十分。
    expect(capturedSignal?.aborted).toBe(true);
    expect(buffer.insert).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(result.current.status).toBe('idle');
  });

  // 【補足】hold モードでも refine は適用されるが、送信はしない。1 回押しただけでリピートが来なければ、
  // 初回押下用の待ち時間（HOLD_FIRST_PRESS_RELEASE_MS = 800ms）後に離したとみなして確定する。
  it('hold mode: refines without submitting', async () => {
    vi.useFakeTimers();
    try {
      buffer = createBuffer();
      const recorder = {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue({
          data: new Uint8Array([1, 2, 3]),
          mimeType: 'audio/wav',
        }),
      };
      const transcribe = vi.fn().mockResolvedValue('um hold text');
      const refine = vi.fn().mockResolvedValue('hold text');
      const onSubmit = vi.fn();

      const { result } = renderHook(() =>
        useVoiceInput({
          enabled: true,
          mode: 'hold',
          voiceModel: 'qwen3-asr-flash',
          buffer,
          createRecorder: () => recorder,
          transcribe,
          refine,
          onSubmit,
        }),
      );

      await act(async () => {
        result.current.handleKeypress(voiceKey);
      });
      // No further key repeats: the release timer fires and finalizes.
      // それ以上キーリピートが来ないので、離した判定のタイマーが発火して確定する。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(800);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(refine).toHaveBeenCalledWith(
        'um hold text',
        expect.any(AbortSignal),
      );
      expect(buffer.insert).toHaveBeenCalledWith('hold text');
      expect(onSubmit).not.toHaveBeenCalled();
      expect(result.current.status).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });
});
