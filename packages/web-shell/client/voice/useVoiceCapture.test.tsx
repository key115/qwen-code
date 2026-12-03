/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import * as React from 'react';
import { I18nProvider } from '../i18n';
import { DaemonUnavailableError } from '../daemon/availability';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// 【補足】このファイルの役割: voice/useVoiceCapture.ts（音声キャプチャ用カスタムフック）のテスト。
// useVoiceCapture は voice/VoiceButton.tsx から呼ばれ、次の流れで音声入力を行う:
//   1. navigator.mediaDevices.getUserMedia() でマイクの音声ストリームを取得
//   2. Web Audio API（AudioContext + ScriptProcessor）で 16kHz の Float32 音声を Int16 PCM に変換
//   3. WebSocket でデーモンの '<baseUrl>/<streamPath>' に接続し、{type:'start'} → PCM バイナリ → {type:'stop'} を送信
//   4. サーバーから {type:'final', text} を受け取ると onFinal で文字起こし結果を返す（エラーは {type:'error'}）
// jsdom にはマイクも Web Audio も本物の WebSocket 接続も無いため、すべて偽物（Mock クラス）に差し替え、
// onopen / onmessage / onclose をテストから直接呼んでサーバーの振る舞いを再現する。
// 重点は「タイムアウト」「切断」「所有者（セッション）変更」「アンマウント」時にマイク・タイマー・ソケットを
// 確実に解放し、古い結果を誤って届けないこと。

// 【補足】デーモンの到達可否（availability）コントローラーのモック。
// enabled=false ならコントローラー無し（チェックしない）、true なら available フラグで到達可否を切り替える。
// subscribe で登録されたリスナーを保持しておき、テストから呼んで「到達可否が変わった」通知を再現する。
const availabilityMock = vi.hoisted(() => ({
  enabled: false,
  available: true,
  listener: undefined as (() => void) | undefined,
  controller: {
    getSnapshot: () =>
      availabilityMock.available ? 'available' : 'unavailable',
    assertAvailable: () => {
      if (!availabilityMock.available) throw new DaemonUnavailableError();
    },
    check: vi.fn(async () => {}),
    subscribe: (listener: () => void) => {
      availabilityMock.listener = listener;
      return () => {
        availabilityMock.listener = undefined;
      };
    },
  },
}));
vi.mock('../daemon/availability-context', () => ({
  useDaemonAvailabilityController: () =>
    availabilityMock.enabled ? availabilityMock.controller : undefined,
}));

import { useVoiceCapture, type UseVoiceCaptureReturn } from './useVoiceCapture';

// 【補足】React の act() 用テスト環境フラグ（未設定だと act 関連の警告が出る）。
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

// 【補足】WebSocket の偽物。実際には通信せず、send() した内容を sent 配列に記録するだけ。
// 最後に生成されたインスタンスを static latest に保持し、テストから onopen 等を呼べるようにする。
// readyState: 0 = CONNECTING, 1 = OPEN, 3 = CLOSED（close() で 3 になる）。
class MockWebSocket {
  static readonly OPEN = 1;
  static latest: MockWebSocket | undefined;

  readonly OPEN = 1;
  readyState = MockWebSocket.OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: unknown[] = [];

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    MockWebSocket.latest = this;
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }
}

// 【補足】Web Audio のノード（音声処理グラフの部品）の偽物。connect/disconnect の呼び出しだけ記録する。
function node() {
  return { connect: vi.fn(), disconnect: vi.fn() };
}

// 【補足】AudioContext の偽物。sampleRate を 16000 にして、サンプリングレート不一致エラーを起こさないようにしている。
// createScriptProcessor で作られた processor を latestProcessor に保持し、
// テストから onaudioprocess を呼んで「マイクから音声フレームが届いた」状況を再現する。
class MockAudioContext {
  static latest: MockAudioContext | undefined;
  static latestProcessor:
    | (ReturnType<typeof node> & {
        onaudioprocess: ((event: AudioProcessingEvent) => void) | null;
      })
    | undefined;

  state = 'running';
  sampleRate = 16_000;
  readonly destination = {};
  createMediaStreamSource = vi.fn(() => node());
  createScriptProcessor = vi.fn(() => {
    const processor = { ...node(), onaudioprocess: null };
    MockAudioContext.latestProcessor = processor;
    return processor;
  });
  createGain = vi.fn(() => ({ ...node(), gain: { value: 1 } }));
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {
    this.state = 'closed';
  });

  constructor() {
    MockAudioContext.latest = this;
  }
}

// 【補足】テスト間で共有する状態。baseUrl / token / ownerKey / streamPath を書き換えてから
// 描画し直すと、TestHost がその値でフックを呼び直す（ownerKey の変更 = セッション切り替えの再現）。
// capture には直近のフックの戻り値（status, start, stop, abort, flush など）が入る。
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let capture: UseVoiceCaptureReturn | undefined;
const onFinal = vi.fn();
const onError = vi.fn();
const onUnexpectedClose = vi.fn();
const track = { stop: vi.fn() };
let baseUrl = 'http://127.0.0.1:1234';
let token: string | undefined;
let ownerKey = 'workspace-a:session-a';
let streamPath = 'voice/stream';

// 【補足】base64url（URL 安全な Base64。'+' → '-'、'/' → '_'）を通常の Base64 に戻してから atob でデコードし、
// UTF-8 バイト列を文字列に変換する。デーモン側の復号処理と同じことをテスト内で再現して往復を確認する。
/** Decode a `qwen-bearer.<base64url>` subprotocol back to the raw token. （`qwen-bearer.<base64url>` 形式のサブプロトコルを元のトークンに復元する） */
function decodeBearerSubprotocol(proto: string): string {
  const b64 = proto
    .slice('qwen-bearer.'.length)
    .replace(/-/g, '+')
    .replace(/_/g, '/');
  const binary = atob(b64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

// 【補足】フックはコンポーネント内でしか呼べないため、フックを呼んで結果を capture に入れるだけのダミー部品。
function TestHost() {
  capture = useVoiceCapture({
    baseUrl,
    token,
    target: { ownerKey, streamPath },
    onFinal,
    onError,
    onUnexpectedClose,
  });
  return null;
}

// 【補足】TestHost を I18nProvider（zh-CN）で包んで描画し、フックの戻り値を返す。
// JSX ではなく React.createElement を直接使っているが、意味は <I18nProvider language="zh-CN"><TestHost /></I18nProvider> と同じ。
async function renderHookHost() {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      React.createElement(
        I18nProvider,
        { language: 'zh-CN' },
        React.createElement(TestHost),
      ),
    );
  });
  if (!capture) throw new Error('hook did not render');
  return capture;
}

// 【補足】各テスト前に、グローバルの WebSocket / AudioContext / navigator.mediaDevices を偽物に差し替える。
// これらはブラウザが提供する読み取り専用寄りのプロパティなので、代入ではなく Object.defineProperty で
// configurable: true（後で再定義可能）として上書きする。getUserMedia は即座にマイクトラックを返す。
beforeEach(() => {
  availabilityMock.enabled = false;
  availabilityMock.available = true;
  availabilityMock.listener = undefined;
  capture = undefined;
  onFinal.mockReset();
  onError.mockReset();
  onUnexpectedClose.mockReset();
  track.stop.mockReset();
  baseUrl = 'http://127.0.0.1:1234';
  token = undefined;
  ownerKey = 'workspace-a:session-a';
  streamPath = 'voice/stream';
  MockWebSocket.latest = undefined;
  MockAudioContext.latest = undefined;
  MockAudioContext.latestProcessor = undefined;
  Object.defineProperty(globalThis, 'WebSocket', {
    value: MockWebSocket,
    configurable: true,
  });
  Object.defineProperty(window, 'AudioContext', {
    value: MockAudioContext,
    configurable: true,
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      getUserMedia: vi.fn(async () => ({
        getTracks: () => [track],
      })),
    },
    configurable: true,
  });
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  vi.useRealTimers();
});

describe('useVoiceCapture', () => {
  // 【補足】デーモンの到達可否と連動する動作の確認。
  // 1. 到達不能の間は start() してもマイク取得も WebSocket 接続もせず、'Cannot reach the service.' エラーにする
  // 2. 到達可能になってから start() すると接続する
  // 3. 録音中に到達不能の通知が来たらマイクを止めて error 状態にする
  // 4. その後到達可能に戻っても、勝手に録音を再開しない（ユーザーの意図しない録音を防ぐ）
  it('blocks capture while unavailable and ends an active microphone without restarting on recovery', async () => {
    availabilityMock.enabled = true;
    availabilityMock.available = false;
    const result = await renderHookHost();
    await act(async () => result.start());
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(MockWebSocket.latest).toBeUndefined();
    expect(capture!.errorMessage).toBe('Cannot reach the service.');
    availabilityMock.available = true;
    await act(async () => capture!.start());
    const ws = MockWebSocket.latest;
    expect(ws).toBeDefined();
    await act(async () => {
      availabilityMock.available = false;
      availabilityMock.listener?.();
    });
    expect(track.stop).toHaveBeenCalled();
    expect(capture!.status).toBe('error');
    expect(capture!.errorMessage).toBe('Cannot reach the service.');
    await act(async () => {
      availabilityMock.available = true;
      availabilityMock.listener?.();
    });
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.latest).toBe(ws);
  });

  // 【補足】リバースプロキシ配下（https://example.test/qwen/）で動かす場合でも、パス '/qwen/' を保ったまま
  // https → wss に変換した WebSocket URL を組み立てることを確認する。
  it('preserves reverse-proxy base paths in the websocket URL', async () => {
    baseUrl = 'https://example.test/qwen/';
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });

    expect(MockWebSocket.latest?.url).toBe(
      'wss://example.test/qwen/voice/stream',
    );
  });

  // 【補足】streamPath は呼び出し側（voice-workspace-target.ts）でエンコード済みなので、
  // URL 組み立て時に再エンコード（'%' → '%25'）しないことを確認する。
  it('uses a workspace-qualified stream path without double encoding', async () => {
    baseUrl = 'https://example.test/qwen/';
    streamPath = 'workspaces/%2Frepo%2F%E4%BA%8C%20%E6%AC%A1/voice/stream';
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });

    expect(MockWebSocket.latest?.url).toBe(
      'wss://example.test/qwen/workspaces/%2Frepo%2F%E4%BA%8C%20%E6%AC%A1/voice/stream',
    );
  });

  // 【補足】ブラウザの WebSocket API は Authorization ヘッダーを付けられないため、
  // 認証トークンを Sec-WebSocket-Protocol（サブプロトコル）の候補に埋め込んで送る方式を検証する。
  // 1 番目は秘密でない目印 'qwen-ws'（サーバーが応答で選ぶ値）、2 番目が 'qwen-bearer.<base64url トークン>'。
  // サーバーが選ぶのは 1 番目なので、トークンが応答ヘッダーに反射されることはない。
  it('carries the bearer token as a Sec-WebSocket-Protocol subprotocol', async () => {
    token = 'secret-token-123';
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });

    const protocols = MockWebSocket.latest?.protocols;
    expect(Array.isArray(protocols)).toBe(true);
    const list = protocols as string[];
    // Non-secret marker first (what the daemon selects), then the bearer token.
    // 先頭は秘密でない目印（デーモンが選択する値）、その次が bearer トークン。
    expect(list).toHaveLength(2);
    expect(list[0]).toBe('qwen-ws');
    expect(list[1].startsWith('qwen-bearer.')).toBe(true);
    // Round-trips back to the raw token (what the daemon decodes + hashes).
    // デコードすると元のトークンに戻る（デーモンはこれを復号してハッシュ照合する）。
    expect(decodeBearerSubprotocol(list[1])).toBe('secret-token-123');
  });

  // 【補足】トークン未設定（ローカル接続など）ならサブプロトコルを一切付けない。
  it('offers no subprotocol when no token is configured', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });

    expect(MockWebSocket.latest?.protocols).toBeUndefined();
  });

  // 【補足】ブラウザ（特にモバイル Safari）は、ユーザー操作（クリック等）の同期処理中でないと
  // AudioContext を再開（resume）させない自動再生制限がある。そのため start() を呼んだ同じ同期処理内で
  // resume() を呼び、マイク許可の Promise 解決を待たないことを確認する。
  // 手順: getUserMedia を保留にして start() → 同期的に resume 済み・'connecting' → ストリーム解決 → onopen で 'recording'。
  // `override` は親クラスのプロパティ上書きを明示する TypeScript のキーワード（Java の @Override に近い）。
  it('resumes audio during the start gesture before mic permission resolves', async () => {
    let resolveStream: (stream: {
      getTracks: () => (typeof track)[];
    }) => void = () => undefined;
    const getUserMedia = vi.fn(
      () =>
        new Promise<{ getTracks: () => (typeof track)[] }>((resolve) => {
          resolveStream = resolve;
        }),
    );
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia },
      configurable: true,
    });
    const resume = vi.fn(async () => {});
    class SuspendedAudioContext extends MockAudioContext {
      override state = 'suspended';
      override resume = resume;
    }
    Object.defineProperty(window, 'AudioContext', {
      value: SuspendedAudioContext,
      configurable: true,
    });
    const result = await renderHookHost();

    act(() => {
      result.start();
    });

    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      resolveStream({ getTracks: () => [track] });
      await Promise.resolve();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');
  });

  // 【補足】resume() が永遠に終わらない（モバイルで起きうる）場合、開始タイムアウト（60 秒）で
  // エラーにし、マイクトラックと AudioContext を解放することを確認する。
  // vi.advanceTimersByTimeAsync は偽タイマーの時間を進め、その間の Promise も処理する非同期版。
  it('times out and cleans up when mobile audio resume stalls', async () => {
    vi.useFakeTimers();
    const close = vi.fn(async () => {});
    class StalledAudioContext extends MockAudioContext {
      override state = 'suspended';
      override resume = vi.fn(() => new Promise<void>(() => undefined));
      override close = close;
    }
    Object.defineProperty(window, 'AudioContext', {
      value: StalledAudioContext,
      configurable: true,
    });
    const result = await renderHookHost();

    await act(async () => {
      result.start();
      await Promise.resolve();
    });
    expect(capture?.status).toBe('connecting');
    expect(MockWebSocket.latest).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(onError).toHaveBeenCalledWith(
      'Voice capture timed out while starting.',
    );
    expect(capture?.status).toBe('error');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  // 【補足】サーバーから {type:'error', message} フレームが届いたら、その message を onError に渡して error 状態にする。
  it('uses server error frame messages', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'error',
          message: 'No voice model is configured.',
        }),
      } as MessageEvent);
    });

    expect(onError).toHaveBeenCalledWith('No voice model is configured.');
    expect(capture?.status).toBe('error');
  });

  // 【補足】正常系: {type:'final', text} を受け取ると onFinal に文字起こし結果を渡し、idle に戻る。
  it('delivers final transcripts and returns to idle', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
      ws.onmessage?.({
        data: JSON.stringify({
          type: 'final',
          text: 'hello from voice',
        }),
      } as MessageEvent);
    });

    expect(onFinal).toHaveBeenCalledWith('hello from voice');
    expect(onError).not.toHaveBeenCalled();
    expect(capture?.status).toBe('idle');
  });

  // 【補足】stop() 後の文字起こし待ち（transcribing）中に、結果が届く前にソケットが閉じた場合は、
  // 'transcribing' のまま固まらずに切断コードと理由（空なら 'none'）付きのエラーにすることを確認する。
  it('fails instead of staying transcribing when the socket closes early', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
    });
    await act(async () => {
      result.stop();
    });
    expect(capture?.status).toBe('transcribing');

    await act(async () => {
      ws.onclose?.({ code: 1006, reason: '' } as CloseEvent);
    });

    expect(onError).toHaveBeenCalledWith(
      'Voice connection closed (code=1006, reason=none).',
    );
    expect(capture?.status).toBe('error');
  });

  // 【補足】予期しない切断時に呼ぶ onUnexpectedClose（呼び出し側 = VoiceButton のコールバック）が例外を投げても、
  // マイク停止・AudioContext の close・ソケットの close といった後片付けが必ず行われることを確認する。
  it('cleans up when the unexpected-close callback throws', async () => {
    onUnexpectedClose.mockImplementation(() => {
      throw new Error('close callback failed');
    });
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    const context = MockAudioContext.latest;
    if (!ws || !context) throw new Error('capture resources were not created');

    await act(async () => {
      ws.onopen?.();
    });
    await act(async () => {
      ws.onclose?.({ code: 1006, reason: '' } as CloseEvent);
    });

    expect(onUnexpectedClose).toHaveBeenCalledWith({
      code: 1006,
      reason: 'none',
    });
    expect(capture?.status).toBe('error');
    expect(track.stop).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(ws.readyState).toBe(3);
  });

  // 【補足】WebSocket 接続完了前（readyState=0）に録音された音声はメモリにためておき、
  // 接続後に start → ためた PCM → stop の順で送ることを確認する。接続前に stop() された場合も
  // 停止を保留し、音声処理（onaudioprocess）はすぐ切り離す。
  // Float32 の 0.5 / -0.5 は Int16 PCM では 0.5*0x7fff=16383 / -0.5*0x8000=-16384 に変換される。
  it('flushes buffered audio before a pending stop when the socket opens', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;
    const processor = MockAudioContext.latestProcessor;
    if (!processor?.onaudioprocess) {
      throw new Error('Audio processor was not ready');
    }

    expect(processor.connect).toHaveBeenCalledOnce();
    await act(async () => {
      processor.onaudioprocess?.({
        inputBuffer: {
          getChannelData: () => new Float32Array([0.5, -0.5]),
        },
      } as AudioProcessingEvent);
      result.stop();
    });
    expect(capture?.status).toBe('connecting');
    expect(processor.onaudioprocess).toBeNull();

    ws.readyState = MockWebSocket.OPEN;
    await act(async () => {
      ws.onopen?.();
    });

    expect(ws.sent[0]).toBe(JSON.stringify({ type: 'start' }));
    expect(Array.from(new Int16Array(ws.sent[1] as ArrayBuffer))).toEqual([
      16383, -16384,
    ]);
    expect(ws.sent[2]).toBe(JSON.stringify({ type: 'stop' }));
    expect(capture?.status).toBe('transcribing');
  });

  // 【補足】接続前にためる音声には上限がある（16kHz × 2 バイト × 60 秒 = 1,920,000 バイト）。
  // 4096 サンプル（8192 バイト）のフレームを 235 回送ると上限を超えるので、
  // onError を 1 回だけ呼び、録音を止め、何も送信せずにマイクを解放することを確認する（メモリ枯渇の防止）。
  it('fails and stops buffering when pre-open audio exceeds the limit', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    const processor = MockAudioContext.latestProcessor;
    if (!ws || !processor?.onaudioprocess) {
      throw new Error('Voice capture was not ready');
    }
    ws.readyState = 0;

    const event = {
      inputBuffer: {
        getChannelData: () => new Float32Array(4096),
      },
    } as AudioProcessingEvent;
    await act(async () => {
      for (let frame = 0; frame < 235; frame += 1) {
        processor.onaudioprocess?.(event);
      }
    });

    expect(onError).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(
      'Voice capture buffer limit reached while starting.',
    );
    expect(capture?.status).toBe('error');
    expect(processor.onaudioprocess).toBeNull();
    expect(ws.sent).toEqual([]);
    expect(track.stop).toHaveBeenCalledOnce();
  });

  // 【補足】マイク許可待ちの間に stop()（hold モードでボタンを離した等）された場合、
  // 許可が下りても音声処理を接続せず（processor.connect が呼ばれない）、
  // 接続後は start と stop だけを送って空の録音として確定させることを確認する。
  it('does not start capturing after release while microphone access is pending', async () => {
    let resolveStream: (stream: {
      getTracks: () => (typeof track)[];
    }) => void = () => undefined;
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn(
          () =>
            new Promise<{ getTracks: () => (typeof track)[] }>((resolve) => {
              resolveStream = resolve;
            }),
        ),
      },
      configurable: true,
    });
    const result = await renderHookHost();

    await act(async () => {
      result.start();
      result.stop();
    });
    await act(async () => {
      resolveStream({ getTracks: () => [track] });
      await Promise.resolve();
    });
    const ws = MockWebSocket.latest;
    const processor = MockAudioContext.latestProcessor;
    if (!ws || !processor) throw new Error('Voice capture was not ready');

    expect(processor.connect).not.toHaveBeenCalled();
    await act(async () => {
      ws.onopen?.();
    });

    expect(ws.sent).toEqual([
      JSON.stringify({ type: 'start' }),
      JSON.stringify({ type: 'stop' }),
    ]);
    expect(capture?.status).toBe('transcribing');
  });

  // 【補足】接続前の保留中 stop の後に abort() された場合、保留中の stop を破棄し、
  // 後から onopen が来ても何も送信せず idle のままであることを確認する。
  it('clears a pending stop when capture is aborted', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;

    await act(async () => {
      result.stop();
      result.abort();
    });
    ws.readyState = MockWebSocket.OPEN;
    await act(async () => {
      ws.onopen?.();
    });

    expect(ws.sent).toEqual([]);
    expect(capture?.status).toBe('idle');
  });

  // 【補足】stop が接続待ちで保留された時点で開始タイムアウトを解除することを確認する。
  // 60 秒経っても「開始タイムアウト」エラーにならず、その後接続すれば start → stop が送られる。
  it('clears the start timeout when stop is deferred until connect', async () => {
    vi.useFakeTimers();
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;

    await act(async () => {
      result.stop();
    });
    expect(capture?.status).toBe('connecting');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(onError).not.toHaveBeenCalled();
    expect(capture?.status).toBe('connecting');

    ws.readyState = MockWebSocket.OPEN;
    await act(async () => {
      ws.onopen?.();
    });

    expect(ws.sent[0]).toBe(JSON.stringify({ type: 'start' }));
    expect(ws.sent[1]).toBe(JSON.stringify({ type: 'stop' }));
    expect(capture?.status).toBe('transcribing');
  });

  // 【補足】stop() を 2 回呼んでも、文字起こし待ちのタイマーが 2 つにならない（タイマーのリーク防止）。
  // vi.getTimerCount() は偽タイマーで登録中のタイマー数を返す。
  it('does not leak a transcription timer when stop is called twice', async () => {
    vi.useFakeTimers();
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
      result.stop();
    });
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      result.stop();
    });
    expect(vi.getTimerCount()).toBe(1);
  });

  // 【補足】録音開始後、サーバーから 60 秒間何も応答が無い場合は
  // 「音声モデルが動いているか確認してください」というエラーにする（無限に待ち続けない）。
  it('fails when the server sends no response after recording starts', async () => {
    vi.useFakeTimers();
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');

    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });

    expect(onError).toHaveBeenCalledWith(
      'No response from server. Check that the voice model is running.',
    );
    expect(capture?.status).toBe('error');
  });

  // 【補足】1 回目のキャプチャが失敗した後に 2 回目を開始した場合、1 回目のソケットの onmessage
  // （古いハンドラー関数を変数に保持しておく）が後から呼ばれても、2 回目の状態や onFinal に影響しないことを確認する。
  it('ignores stale socket callbacks after a new capture starts', async () => {
    const result = await renderHookHost();

    await act(async () => {
      result.start();
    });
    const firstWs = MockWebSocket.latest;
    if (!firstWs?.onmessage) throw new Error('first WebSocket was not ready');
    const staleMessage = firstWs.onmessage;

    await act(async () => {
      staleMessage({
        data: JSON.stringify({ type: 'error', message: 'first failed' }),
      } as MessageEvent);
    });
    expect(capture?.status).toBe('error');

    await act(async () => {
      capture?.start();
    });
    const secondWs = MockWebSocket.latest;
    if (!secondWs || secondWs === firstWs) {
      throw new Error('second WebSocket was not created');
    }

    await act(async () => {
      staleMessage({
        data: JSON.stringify({ type: 'final', text: 'stale transcript' }),
      } as MessageEvent);
    });

    expect(capture?.status).toBe('connecting');
    expect(secondWs.readyState).toBe(MockWebSocket.OPEN);
    expect(onFinal).not.toHaveBeenCalled();
  });

  // 【補足】録音中に所有者（ownerKey = ワークスペース + セッション）が変わったら、サーバーに {type:'abort'} を送り、
  // マイクを止めて idle に戻す。旧所有者向けの文字起こし結果が後から届いても onFinal に渡さない
  // （セッション A で話した内容がセッション B の入力欄に入るのを防ぐ）。
  it('aborts and drops an old final when the owner changes', async () => {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const firstWs = MockWebSocket.latest;
    const staleMessage = firstWs?.onmessage;
    if (!firstWs || !staleMessage) throw new Error('socket was not ready');

    ownerKey = 'workspace-b:session-b';
    await act(async () => {
      root?.render(
        React.createElement(
          I18nProvider,
          { language: 'zh-CN' },
          React.createElement(TestHost),
        ),
      );
    });

    expect(firstWs.sent).toContain(JSON.stringify({ type: 'abort' }));
    expect(track.stop).toHaveBeenCalled();
    expect(capture?.status).toBe('idle');

    await act(async () => {
      staleMessage({
        data: JSON.stringify({ type: 'final', text: 'wrong owner' }),
      } as MessageEvent);
    });
    expect(onFinal).not.toHaveBeenCalled();
  });

  // 【補足】旧所有者で発生したエラー表示は、所有者が変わったらクリアして idle に戻す（新しいセッションに持ち越さない）。
  it('clears an old owner error before the new owner can retry', async () => {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const firstWs = MockWebSocket.latest;
    if (!firstWs) throw new Error('socket was not ready');
    await act(async () => {
      firstWs.onmessage?.({
        data: JSON.stringify({ type: 'error', message: 'owner A failed' }),
      } as MessageEvent);
    });
    expect(capture?.status).toBe('error');

    ownerKey = 'workspace-b:session-b';
    await act(async () => {
      root?.render(
        React.createElement(
          I18nProvider,
          { language: 'zh-CN' },
          React.createElement(TestHost),
        ),
      );
    });

    expect(capture?.status).toBe('idle');
    expect(capture?.errorMessage).toBeUndefined();
  });

  // 【補足】マイク許可待ちの間に所有者が変わり、その後でストリームが届いた場合、
  // そのストリームはすぐ停止し（マイクの使用中ランプを消す）、WebSocket も作らないことを確認する。
  it('stops a pending microphone stream after the owner changes', async () => {
    let resolveStream:
      | ((stream: { getTracks: () => Array<typeof track> }) => void)
      | undefined;
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn(
          () =>
            new Promise<{ getTracks: () => Array<typeof track> }>((resolve) => {
              resolveStream = resolve;
            }),
        ),
      },
      configurable: true,
    });
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });

    ownerKey = 'workspace-b:session-b';
    await act(async () => {
      root?.render(
        React.createElement(
          I18nProvider,
          { language: 'zh-CN' },
          React.createElement(TestHost),
        ),
      );
    });
    await act(async () => {
      resolveStream?.({ getTracks: () => [track] });
    });

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.latest).toBeUndefined();
    expect(onFinal).not.toHaveBeenCalled();
  });

  // 【補足】録音中にコンポーネントがアンマウントされたら、すべての資源を解放することを確認する:
  // マイクトラック停止、音声ノード（source / processor / sink）の切断、AudioContext の close、
  // ソケットの close とハンドラー解除、タイマー全消去。さらに古いハンドラーが呼ばれてもコールバックは発火しない。
  // mock.results[0]?.value は「モック関数の 1 回目の呼び出しが返した値」を取り出す vitest の機能。
  it('releases an active capture when the hook unmounts', async () => {
    vi.useFakeTimers();
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    const context = MockAudioContext.latest;
    if (!ws || !context) throw new Error('capture resources were not created');
    const staleMessage = ws.onmessage;
    const source = context.createMediaStreamSource.mock.results[0]?.value;
    const processor = context.createScriptProcessor.mock.results[0]?.value;
    const sink = context.createGain.mock.results[0]?.value;

    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');
    expect(vi.getTimerCount()).toBe(1);

    await act(async () => {
      root?.unmount();
    });
    root = null;

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(source?.disconnect).toHaveBeenCalledOnce();
    expect(processor?.disconnect).toHaveBeenCalledOnce();
    expect(sink?.disconnect).toHaveBeenCalledOnce();
    expect(context.close).toHaveBeenCalledOnce();
    expect(ws.readyState).toBe(3);
    expect(ws.onmessage).toBeNull();
    expect(ws.onerror).toBeNull();
    expect(ws.onclose).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    staleMessage?.({
      data: JSON.stringify({ type: 'final', text: 'after unmount' }),
    } as MessageEvent);
    expect(onFinal).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  // 【補足】マイク許可待ちの間にアンマウントされ、その後でストリームが届いた場合も、
  // ストリームを停止し AudioContext を閉じ、ソケットは作らずコールバックも呼ばないことを確認する。
  it('stops a microphone stream that resolves after unmount', async () => {
    let resolveStream:
      | ((stream: { getTracks: () => Array<typeof track> }) => void)
      | undefined;
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn(
          () =>
            new Promise<{ getTracks: () => Array<typeof track> }>((resolve) => {
              resolveStream = resolve;
            }),
        ),
      },
      configurable: true,
    });
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const context = MockAudioContext.latest;
    if (!context) throw new Error('audio context was not created');
    await act(async () => {
      root?.unmount();
    });
    root = null;

    await act(async () => {
      resolveStream?.({ getTracks: () => [track] });
    });

    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.latest).toBeUndefined();
    expect(context.close).toHaveBeenCalledOnce();
    expect(onFinal).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});

// 【補足】flush() のテスト。flush() はメッセージ送信時に VoiceButton の ref 経由で呼ばれ、
// 録音を停止して文字起こしの確定結果を Promise で返す（onFinal ではなく戻り値で返す）。
// どんな異常（エラー・切断・所有者変更・アンマウント・タイムアウト）でも必ず解決（resolve）し、
// 失敗時は空文字を返すことで、送信処理が永遠に待たされないことを保証する。
describe('useVoiceCapture flush', () => {
  // 【補足】接続して 'recording' 状態になるまで進めるヘルパー。
  async function startRecording(): Promise<MockWebSocket> {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    await act(async () => {
      ws.onopen?.();
    });
    expect(capture?.status).toBe('recording');
    return ws;
  }

  // 【補足】サーバーから最終結果 {type:'final', text} が届いたことを再現する。
  function deliverFinal(ws: MockWebSocket, text: string): void {
    ws.onmessage?.({
      data: JSON.stringify({ type: 'final', text }),
    } as MessageEvent);
  }

  // 【補足】録音中の flush() は stop を送り、最終結果を Promise の値として返す。
  // このとき onFinal は呼ばない（呼ぶと入力欄に二重挿入されてしまうため）。
  it('stops the capture and resolves with the final transcript instead of onFinal', async () => {
    const ws = await startRecording();
    let pending!: Promise<string>;
    await act(async () => {
      pending = capture!.flush();
    });
    expect(ws.sent).toContain(JSON.stringify({ type: 'stop' }));
    expect(capture?.status).toBe('transcribing');
    let flushed: string | undefined;
    await act(async () => {
      deliverFinal(ws, 'send this dictation');
      flushed = await pending;
    });
    expect(flushed).toBe('send this dictation');
    expect(onFinal).not.toHaveBeenCalled();
    expect(capture?.status).toBe('idle');
  });

  // 【補足】録音していない（idle）ときは何も接続せず、即座に空文字で解決する。
  it('resolves empty immediately while idle', async () => {
    await renderHookHost();
    let flushed: string | undefined;
    await act(async () => {
      flushed = await capture!.flush();
    });
    expect(flushed).toBe('');
    expect(MockWebSocket.latest).toBeUndefined();
  });

  // 【補足】すでにエラーで終わったキャプチャに対する flush() は空文字で解決する。
  it('resolves empty after a failed capture', async () => {
    const ws = await startRecording();
    await act(async () => {
      ws.onmessage?.({
        data: JSON.stringify({ type: 'error', message: 'model missing' }),
      } as MessageEvent);
    });
    expect(capture?.status).toBe('error');
    let flushed: string | undefined;
    await act(async () => {
      flushed = await capture!.flush();
    });
    expect(flushed).toBe('');
  });

  // 【補足】まだ接続中（connecting）のときに flush() した場合、接続完了を待って start → stop を送り、
  // 届いた最終結果で解決する。
  it('finalizes a capture that is still connecting when the socket opens', async () => {
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;

    let pending!: Promise<string>;
    await act(async () => {
      pending = capture!.flush();
    });
    expect(capture?.status).toBe('connecting');
    await act(async () => {
      ws.readyState = MockWebSocket.OPEN;
      ws.onopen?.();
    });
    expect(ws.sent).toEqual([
      JSON.stringify({ type: 'start' }),
      JSON.stringify({ type: 'stop' }),
    ]);
    expect(capture?.status).toBe('transcribing');
    let flushed: string | undefined;
    await act(async () => {
      deliverFinal(ws, 'connected then sent');
      flushed = await pending;
    });
    expect(flushed).toBe('connected then sent');
    expect(onFinal).not.toHaveBeenCalled();
  });

  // 【補足】すでに stop() 済みで文字起こし待ちのときは、stop を再送せずに同じ結果を待つ。
  it('waits for an already transcribing capture without sending stop twice', async () => {
    const ws = await startRecording();
    await act(async () => {
      capture!.stop();
    });
    expect(capture?.status).toBe('transcribing');
    const stopFrames = ws.sent.filter(
      (frame) => frame === JSON.stringify({ type: 'stop' }),
    );
    expect(stopFrames).toHaveLength(1);

    let flushed: string | undefined;
    await act(async () => {
      const pending = capture!.flush().then((text) => {
        flushed = text;
      });
      deliverFinal(ws, 'already finalizing');
      await pending;
    });
    expect(flushed).toBe('already finalizing');
    expect(
      ws.sent.filter((frame) => frame === JSON.stringify({ type: 'stop' })),
    ).toHaveLength(1);
  });

  // 【補足】以下 4 つは flush() の待機中に異常が起きるケース。いずれも空文字で解決することを確認する:
  // サーバーエラー（onError にも通知）/ ソケット切断 / 所有者変更（abort を送信）/ アンマウント（ソケットを閉じる）。
  it('resolves empty when the server reports an error mid-flush', async () => {
    const ws = await startRecording();
    let flushed: string | undefined;
    await act(async () => {
      const pending = capture!.flush().then((text) => {
        flushed = text;
      });
      ws.onmessage?.({
        data: JSON.stringify({ type: 'error', message: 'transcribe failed' }),
      } as MessageEvent);
      await pending;
    });
    expect(flushed).toBe('');
    expect(capture?.status).toBe('error');
    expect(onError).toHaveBeenCalledWith('transcribe failed');
  });

  it('resolves empty when the socket closes mid-flush', async () => {
    const ws = await startRecording();
    let flushed: string | undefined;
    await act(async () => {
      const pending = capture!.flush().then((text) => {
        flushed = text;
      });
      ws.onclose?.({ code: 1006, reason: '' } as CloseEvent);
      await pending;
    });
    expect(flushed).toBe('');
    expect(capture?.status).toBe('error');
  });

  it('resolves empty when the owner changes mid-flush', async () => {
    const ws = await startRecording();
    let pending!: Promise<string>;
    await act(async () => {
      pending = capture!.flush();
    });
    await act(async () => {
      ownerKey = 'workspace-b:session-b';
      root?.render(
        React.createElement(
          I18nProvider,
          { language: 'zh-CN' },
          React.createElement(TestHost),
        ),
      );
    });
    expect(await pending).toBe('');
    expect(ws.sent).toContain(JSON.stringify({ type: 'abort' }));
    expect(onFinal).not.toHaveBeenCalled();
  });

  it('resolves empty when the hook unmounts mid-flush', async () => {
    const ws = await startRecording();
    let flushed: string | undefined;
    await act(async () => {
      const pending = capture!.flush().then((text) => {
        flushed = text;
      });
      root?.unmount();
      root = null;
      await pending;
    });
    expect(flushed).toBe('');
    expect(ws.readyState).toBe(3);
  });

  // 【補足】flush() を同時に 2 回呼ぶと同じ Promise オブジェクトを返し、stop も 1 回しか送らない
  // （送信ボタンの連打などで二重処理しないため）。
  it('returns the same promise for concurrent flushes', async () => {
    const ws = await startRecording();
    await act(async () => {
      const first = capture!.flush();
      const second = capture!.flush();
      expect(second).toBe(first);
      deliverFinal(ws, 'once');
      expect(await first).toBe('once');
      expect(await second).toBe('once');
    });
    expect(
      ws.sent.filter((frame) => frame === JSON.stringify({ type: 'stop' })),
    ).toHaveLength(1);
  });

  // 【補足】接続も結果も来ないまま 60 秒経った場合、flush() は空文字で解決し、
  // 'Transcription timed out.' エラーを表示し、タイマーを残さないことを確認する。
  it('surfaces a timeout error and resolves empty when finalization never lands', async () => {
    vi.useFakeTimers();
    const result = await renderHookHost();
    await act(async () => {
      result.start();
    });
    const ws = MockWebSocket.latest;
    if (!ws) throw new Error('WebSocket was not created');
    ws.readyState = 0;

    let flushed: string | undefined;
    await act(async () => {
      const pending = capture!.flush().then((text) => {
        flushed = text;
      });
      await vi.advanceTimersByTimeAsync(60_000);
      await pending;
    });
    expect(flushed).toBe('');
    // The stalled send must tell the user why the dictation is missing —
    // a silent abort would drop the words without any feedback.
    // 送信が止まったときは、音声入力の内容がなぜ入っていないのかをユーザーに伝える必要がある。
    // 何も言わずに abort すると、話した言葉が何の通知もなく失われてしまう。
    expect(capture?.status).toBe('error');
    expect(capture?.errorMessage).toBe('Transcription timed out.');
    expect(onError).toHaveBeenCalledWith('Transcription timed out.');
    expect(vi.getTimerCount()).toBe(0);
  });
});
