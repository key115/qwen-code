/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment node

import { afterEach, describe, it, expect, vi } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core';
import { createVoiceWsConnectionHandler } from './voice-ws.js';
import { WorkspaceVoiceCoordinator } from './workspace-voice-coordinator.js';
import type { DaemonVoiceContext } from './resolve-voice-config.js';
import type { VoiceStreamSession } from '../../ui/voice/voice-stream-session.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

// 【補足】このファイルの役割: voice-ws.ts の createVoiceWsConnectionHandler()
// （Web Shell からの音声 WebSocket `/voice/stream` を処理するハンドラー）の単体テスト。
// - クライアントは JSON テキストフレーム（start / stop / abort）とバイナリ PCM フレームを送り、
//   サーバーは ready / interim / final / error を JSON で返して close コードで終了を伝える。
// - 前半の describe は openStream / transcribe / loadContext を差し替え、状態遷移・エラー秘匿・
//   タイムアウト・メモリ上限・同時接続数上限・リース解放を検証する。
// - 後半の describe は差し替えずに本番既定実装を動かし、プライベートネットワーク向け
//   baseUrl のガード（許可リスト）が正しく配線されているかを検証する。
// - 同時実行管理は workspace-voice-coordinator.ts、本番での配線は packages/cli/src/serve/server.ts。

// The daemon defaults (defaultOpenStream/defaultTranscribe) pass the resolved
// config into assertVoiceBaseUrlNetworkAllowed; the default-wiring tests below
// drive them without injected openStream/transcribe, so the upstream `ws`
// module is swapped for a dial-recording fake to keep the tests offline.
//
// 日本語
// デーモンの既定実装（defaultOpenStream / defaultTranscribe）は解決済み設定を
// assertVoiceBaseUrlNetworkAllowed に渡す。下の既定配線テストは openStream / transcribe を
// 注入せずにそれらを動かすので、テストをオフラインに保つため、上流の `ws` モジュールを
// 接続先 URL を記録するだけの偽物（fake）に差し替える。
// 【補足】FakeUpstreamSocket は生成された全インスタンスを static 配列に記録し、
// テストは最後のインスタンスの url を見て「どこへ接続しようとしたか」を確認する。
const { FakeUpstreamSocket } = vi.hoisted(() => {
  class FakeUpstreamSocket {
    static instances: FakeUpstreamSocket[] = [];
    readonly OPEN = 1;
    readyState = this.OPEN;
    readonly url: string;
    readonly sent: Array<string | Uint8Array> = [];
    private readonly handlers = new Map<
      string,
      Array<(...args: unknown[]) => void>
    >();

    constructor(url: string, _options?: unknown) {
      this.url = url;
      FakeUpstreamSocket.instances.push(this);
    }

    send(data: string | Uint8Array): void {
      this.sent.push(data);
    }

    close(): void {
      this.readyState = 3;
    }

    on(event: string, cb: (...args: unknown[]) => void): void {
      const list = this.handlers.get(event) ?? [];
      list.push(cb);
      this.handlers.set(event, list);
    }

    emit(event: string, ...args: unknown[]): void {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(...args);
      }
    }
  }
  return { FakeUpstreamSocket };
});

vi.mock('ws', () => ({ default: FakeUpstreamSocket }));

/** Minimal stand-in for a `ws` WebSocket the handler attaches to. （ハンドラーが接続する `ws` WebSocket の最小限の代用品） */
// 【補足】クライアント側ソケットの偽物。send されたデータを sent に記録し、close() で
// close コード/理由を記録する。emitCloseOnClose=false にすると close() しても 'close' イベントを
// 発火しない（「close を無視する壊れたソケット」を再現し、スロット解放の堅牢性を検証するため）。
class FakeWs {
  readonly OPEN = 1;
  readyState = 1;
  readonly sent: Array<string | 'binary'> = [];
  closeCode: number | undefined;
  closeReason: string | undefined;
  private handlers: Record<string, Array<(...args: unknown[]) => void>> = {};

  constructor(private readonly emitCloseOnClose = true) {}

  on(event: string, cb: (...args: unknown[]) => void): this {
    (this.handlers[event] ??= []).push(cb);
    return this;
  }
  send(data: string | Uint8Array): void {
    this.sent.push(typeof data === 'string' ? data : 'binary');
  }
  close(code?: number, reason?: string): void {
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = 3;
    if (this.emitCloseOnClose) this.emit('close');
  }
  emit(event: string, ...args: unknown[]): void {
    (this.handlers[event] ?? []).forEach((cb) => cb(...args));
  }

  // ── test drivers ──
  // ── テスト用の操作メソッド ──
  // 【補足】text() は JSON をテキストフレーム（isBinary=false）、binary() は PCM を
  // バイナリフレーム（isBinary=true）として受信させる。frames() は送信済みの JSON だけを取り出す。
  text(obj: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(obj)), false);
  }
  binary(bytes: number[]): void {
    this.emit('message', Buffer.from(bytes), true);
  }
  binaryBuffer(buffer: Buffer): void {
    this.emit('message', buffer, true);
  }
  frames(): Array<Record<string, unknown>> {
    return this.sent
      .filter((s): s is string => s !== 'binary')
      .map((s) => JSON.parse(s) as Record<string, unknown>);
  }
}

// 【補足】setImmediate で 1 回イベントループを進め、保留中の Promise（マイクロタスク）を消化させる。
const tick = () => new Promise((resolve) => setImmediate(resolve));

// 【補足】外部から resolve できる Promise を作るヘルパー。openStream の完了タイミングを
// テスト側で制御し、「接続確立前に abort / close が来た」競合状態を再現するのに使う。
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// 【補足】streamingCtx はリアルタイム（ストリーミング）モデル、batchCtx は停止時に
// まとめて文字起こしするバッチモデルの音声コンテキストを返す。
function streamingCtx(): DaemonVoiceContext {
  return {
    settings: {} as DaemonVoiceContext['settings'],
    models: { getAllConfiguredModels: () => [] },
    voiceModel: 'paraformer-realtime-v2',
    streaming: true,
  };
}

function batchCtx(): DaemonVoiceContext {
  return {
    settings: {} as DaemonVoiceContext['settings'],
    models: { getAllConfiguredModels: () => [] },
    voiceModel: 'qwen3-asr-flash',
    streaming: false,
  };
}

describe('createVoiceWsConnectionHandler', () => {
  // 【補足】一部のテストが偽タイマー（vi.useFakeTimers）を使うため、毎回実タイマーに戻す。
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】ストリーミングの正常系: start → ready 応答、PCM が上流 pushAudio へ転送、
  // 途中結果（interim）がクライアントへ中継、stop → finish() の結果を final として返し 1000 で閉じる。
  it('streams audio to the upstream session and returns the final transcript', async () => {
    const pushed: Uint8Array[] = [];
    let onInterim: ((t: string) => void) | undefined;
    const session: VoiceStreamSession = {
      pushAudio: (pcm) => pushed.push(pcm),
      finish: vi.fn(async () => 'hello world'),
      abort: vi.fn(),
    };
    const openStream = vi.fn(async (_ctx, callbacks) => {
      onInterim = callbacks.onInterim;
      return session;
    });
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    expect(openStream).toHaveBeenCalledOnce();
    expect(ws.frames()[0]).toMatchObject({ type: 'ready', streaming: true });

    ws.binary([1, 2, 3, 4]);
    await tick();
    expect(pushed).toHaveLength(1);

    onInterim?.('hel');
    expect(
      ws.frames().some((f) => f['type'] === 'interim' && f['text'] === 'hel'),
    ).toBe(true);

    ws.text({ type: 'stop' });
    await tick();
    expect(session.finish).toHaveBeenCalledOnce();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'final',
      text: 'hello world',
    });
    expect(ws.closeCode).toBe(1000);
  });

  // 【補足】start メッセージなしで最初の音声フレームが来ても、その時点で設定読込と
  // セッション開始を行い（遅延開始）、そのフレームを取りこぼさないことを検証する。
  it('lazily starts on the first audio frame', async () => {
    const loadContext = vi.fn(() => streamingCtx());
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => ''),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext,
      openStream: async () => session,
    });
    handler(ws as never, {} as never);

    ws.binary([9, 9]);
    await tick();
    expect(loadContext).toHaveBeenCalledOnce();
    expect(session.pushAudio).toHaveBeenCalledOnce();
  });

  // 【補足】非ストリーミングモデルでは音声をメモリに溜め、stop 時に連結して 1 回だけ
  // transcribe を呼ぶことを検証する。
  it('buffers audio and batch-transcribes non-streaming models on stop', async () => {
    const transcribe = vi.fn(
      async (_ctx, pcm: Uint8Array) => `batched:${pcm.byteLength}`,
    );
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => batchCtx(),
      transcribe,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.binary([1, 2, 3]);
    ws.binary([4, 5]);
    await tick();
    ws.text({ type: 'stop' });
    await tick();

    expect(transcribe).toHaveBeenCalledOnce();
    // The two 3- and 2-byte frames concatenate to 5 bytes.
    // 3 バイトと 2 バイトの 2 フレームが連結されて 5 バイトになる。
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'final',
      text: 'batched:5',
    });
  });

  // 【補足】「音声モデル未設定」エラーだけはユーザー向けの安全な文言なので、そのまま
  // クライアントへ返し、1011（サーバー内部エラー）で閉じることを検証する。
  it('reports no-model voice config errors to the client', async () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => {
        throw new Error('No voice model is configured for this workspace.');
      },
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'No voice model is configured for this workspace.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  // 【補足】想定外のエラー（API キー名やローカルパスを含みうる）はクライアントへ漏らさず、
  // 汎用メッセージに置き換えることを検証する（情報漏えい防止）。
  it('keeps unexpected voice config errors generic', async () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => {
        throw new Error('DASHSCOPE_API_KEY from /private/config is invalid');
      },
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Voice transcription failed. Please try again.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  // 【補足】上流の finish() が失敗しても、内部の詳細（エンドポイント等）は隠して汎用エラーを返す。
  it('reports a generic error frame when streaming finalization fails', async () => {
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => {
        throw new Error('upstream private endpoint failed');
      }),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => session,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.text({ type: 'stop' });
    await tick();

    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Voice transcription failed. Please try again.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  // 【補足】クライアントの abort メッセージで上流セッションを中断し、正常終了（1000）で閉じる。
  it('aborts the upstream session on abort', async () => {
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => ''),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => session,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.text({ type: 'abort' });
    await tick();
    expect(session.abort).toHaveBeenCalledOnce();
    expect(ws.closeCode).toBe(1000);
  });

  // 【補足】競合状態の検証: openStream が完了する前に abort が来た場合、後から確立された
  // セッションも確実に abort される（上流接続がリークしない）ことを確認する。
  it('lets abort preempt a pending streaming start', async () => {
    const sessionReady = deferred<VoiceStreamSession>();
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => ''),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => sessionReady.promise,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.text({ type: 'abort' });
    await tick();
    sessionReady.resolve(session);
    await tick();

    expect(ws.closeCode).toBe(1000);
    expect(session.abort).toHaveBeenCalledOnce();
  });

  // 【補足】接続確立待ちの間に stop → abort の順で届いた場合、abort が優先され、
  // 遅れて確立したセッションで finish() を呼んだり final を送ったりしないことを検証する。
  it('does not finalize after abort closes a pending streaming start', async () => {
    const sessionReady = deferred<VoiceStreamSession>();
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => 'late final'),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => sessionReady.promise,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'stop' });
    await tick();
    ws.text({ type: 'abort' });
    await tick();
    sessionReady.resolve(session);
    await tick();

    expect(session.abort).toHaveBeenCalledOnce();
    expect(session.finish).not.toHaveBeenCalled();
    expect(ws.frames().some((frame) => frame['type'] === 'final')).toBe(false);
  });

  // 【補足】クライアントのソケットが先に閉じた後でセッションが確立した場合も abort される。
  it('aborts a streaming session that resolves after the socket closed', async () => {
    const sessionReady = deferred<VoiceStreamSession>();
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => ''),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => sessionReady.promise,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.close();
    sessionReady.resolve(session);
    await tick();

    expect(session.abort).toHaveBeenCalledOnce();
  });

  // 【補足】接続処理中（openStream 実行中）に切断されたら、openStream に渡した AbortSignal が
  // 発火して上流接続を中止し、コーディネーターのリース（ワークスペースの利用カウント）も
  // 0 に戻ることを検証する。リースが残るとワークスペース削除時の待機などに影響する。
  it('aborts an in-flight upstream open and releases the lease on disconnect', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const runtime = { workspaceId: 'secondary' } as WorkspaceRuntime;
    let openSignal: AbortSignal | undefined;
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      acquireVoiceLease: () => coordinator.acquire(runtime),
      openStream: async (_ctx, _callbacks, abortSignal) => {
        openSignal = abortSignal;
        return await new Promise<VoiceStreamSession>((_resolve, reject) => {
          abortSignal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          );
        });
      },
    });
    handler(ws as never, {} as never);
    ws.text({ type: 'start' });
    await tick();
    expect(coordinator.getWorkspaceActivity(runtime)).toBe(1);

    ws.close();
    await tick();
    await tick();

    expect(openSignal?.aborted).toBe(true);
    expect(coordinator.getWorkspaceActivity(runtime)).toBe(0);
  });

  // 【補足】finish() が永遠に解決しない場合でも、接続全体の上限時間（6 分、MAX_CONNECTION_MS）
  // で打ち切ってセッションを abort し、エラーを返すことを偽タイマーで検証する。
  it('aborts the streaming session if finalization times out', async () => {
    vi.useFakeTimers();
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(() => new Promise<string>(() => {})),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => session,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await vi.runAllTicks();
    ws.text({ type: 'stop' });
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(6 * 60_000);

    expect(session.abort).toHaveBeenCalledOnce();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Voice session exceeded the time limit.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  // 【補足】バッチモードで上限（10 MiB、MAX_BATCH_AUDIO_BYTES）を 1 バイト超える音声は
  // バッファに積む前に拒否する（メモリ枯渇攻撃への対策）。
  it('fails oversized batch audio before buffering it', async () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => batchCtx(),
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.binaryBuffer(Buffer.alloc(10 * 1024 * 1024 + 1));
    await tick();

    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Recording is too long for transcription (max ~5 minutes).',
    });
    expect(ws.closeCode).toBe(1011);
  });

  // 【補足】ストリーミング接続確立待ちの間に溜まる音声キューにも上限（20 MiB、
  // MAX_QUEUED_AUDIO_BYTES）があり、超えたら失敗させることを検証する。
  it('rejects queued audio while streaming start is pending', async () => {
    const sessionReady = deferred<VoiceStreamSession>();
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => sessionReady.promise,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();
    ws.binaryBuffer(Buffer.alloc(20 * 1024 * 1024 + 1));
    await tick();

    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Queued voice audio exceeded the memory limit.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  // 【補足】stop が来ないまま 6 分経過したら、ハードタイマーでセッションを中断しエラー終了する。
  it('fails and cleans up when the hard timer fires', async () => {
    vi.useFakeTimers();
    const session: VoiceStreamSession = {
      pushAudio: vi.fn(),
      finish: vi.fn(async () => ''),
      abort: vi.fn(),
    };
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => session,
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await vi.runAllTicks();
    await vi.advanceTimersByTimeAsync(6 * 60_000);

    expect(session.abort).toHaveBeenCalledOnce();
    expect(ws.frames().at(-1)).toMatchObject({
      type: 'error',
      message: 'Voice session exceeded the time limit.',
    });
    expect(ws.closeCode).toBe(1011);
  });

  // 【補足】上限 8 本の接続がタイムアウトで失敗し、しかもソケットが 'close' イベントを
  // 発火しない（FakeWs(false)）場合でも、同時接続スロットが解放されて次の接続が
  // 1013（混雑）で拒否されないことを検証する。'close' 頼みの解放だとスロットが漏れるため。
  it('frees a voice slot when a failed socket ignores close', async () => {
    vi.useFakeTimers();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => ({
        pushAudio: vi.fn(),
        finish: vi.fn(async () => ''),
        abort: vi.fn(),
      }),
    });
    const open = Array.from({ length: 8 }, () => new FakeWs(false));
    for (const ws of open) handler(ws as never, {} as never);

    await vi.advanceTimersByTimeAsync(6 * 60_000);

    const next = new FakeWs();
    handler(next as never, {} as never);
    expect(next.closeCode).not.toBe(1013);
  });

  // 【補足】acquireVoiceLease を注入しない場合のローカル同時接続上限
  // （MAX_CONCURRENT_VOICE_SESSIONS = 8）を検証する。
  it('rejects connections past the concurrency cap and frees slots on close', async () => {
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => ({
        pushAudio: vi.fn(),
        finish: vi.fn(async () => ''),
        abort: vi.fn(),
      }),
    });
    // Open the cap (8) and hold them; the 9th must be refused with 1013.
    // 上限（8）まで接続を開いて保持する。9 本目は 1013 で拒否されなければならない。
    const open = Array.from({ length: 8 }, () => new FakeWs());
    for (const ws of open) handler(ws as never, {} as never);
    const overflow = new FakeWs();
    handler(overflow as never, {} as never);
    expect(overflow.closeCode).toBe(1013);
    expect(overflow.frames().at(-1)).toMatchObject({ type: 'error' });

    // Closing one frees a slot for a new connection.
    // 1 本閉じると、新しい接続用のスロットが空く。
    open[0].close();
    const next = new FakeWs();
    handler(next as never, {} as never);
    expect(next.closeCode).not.toBe(1013);
  });

  // 【補足】正常に final まで完了したセッションは、ソケットが 'close' を発火しなくても
  // スロットを解放する。その後 8 本すべて受け付けられることで確認する。
  it('releases a finalized session even when the socket never emits close', async () => {
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => streamingCtx(),
      openStream: async () => ({
        pushAudio: vi.fn(),
        finish: vi.fn(async () => 'done'),
        abort: vi.fn(),
      }),
    });
    const finalized = new FakeWs(false);
    handler(finalized as never, {} as never);
    finalized.text({ type: 'stop' });
    await tick();
    await tick();
    expect(finalized.closeCode).toBe(1000);

    const next = Array.from({ length: 8 }, () => new FakeWs());
    for (const ws of next) handler(ws as never, {} as never);
    expect(next.every((ws) => ws.closeCode !== 1013)).toBe(true);
  });

  // 【補足】ここから下は acquireVoiceLease（ワークスペース単位のリース取得）の結果に応じた
  // close コードの検証。draining（ランタイム停止処理中）なら 1012（サービス再起動）で、
  // エラーフレームは送らずに閉じる。
  it('closes with restart semantics when the target runtime is draining', () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => ({ kind: 'rejected', reason: 'draining' }),
    });

    handler(ws as never, {} as never);

    expect(ws.closeCode).toBe(1012);
    expect(ws.frames()).toEqual([]);
  });

  // 【補足】容量超過（capacity）なら error フレームを送ってから 1013（混雑、後で再試行）で閉じる。
  it('closes with busy semantics when Voice capacity is exhausted', () => {
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => ({ kind: 'rejected', reason: 'capacity' }),
    });

    handler(ws as never, {} as never);

    expect(ws.closeCode).toBe(1013);
    expect(ws.frames()).toEqual([expect.objectContaining({ type: 'error' })]);
  });

  // 【補足】コーディネーターがランタイムを破棄（disposeRuntime）すると、そのランタイムの
  // 音声セッションが 1012 と理由文 'Workspace removed' で閉じられ、リースが解放される。
  // 下の 2 テストは破棄理由ごとの close 理由文（信頼設定変更 / デーモン停止）を検証する。
  it('closes only the disposed runtime session and releases its lease', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const runtime = { workspaceId: 'secondary' } as WorkspaceRuntime;
    const ws = new FakeWs(false);
    const handler = createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => coordinator.acquire(runtime),
    });
    handler(ws as never, {} as never);
    expect(coordinator.getWorkspaceActivity(runtime)).toBe(1);

    await coordinator.disposeRuntime(runtime, 'workspace_removed');

    expect(ws.closeCode).toBe(1012);
    expect(ws.closeReason).toBe('Workspace removed');
    expect(coordinator.getWorkspaceActivity(runtime)).toBe(0);
  });

  it('reports trust reconfiguration when replacing a runtime', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const runtime = { workspaceId: 'primary' } as WorkspaceRuntime;
    const ws = new FakeWs(false);
    const handler = createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => coordinator.acquire(runtime),
    });
    handler(ws as never, {} as never);

    await coordinator.disposeRuntime(runtime, 'trust_reconfigured');

    expect(ws.closeCode).toBe(1012);
    expect(ws.closeReason).toBe('Workspace trust reconfigured');
  });

  it('reports daemon shutdown when its runtime lease is aborted on shutdown', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const runtime = { workspaceId: 'primary' } as WorkspaceRuntime;
    const ws = new FakeWs(false);
    const handler = createVoiceWsConnectionHandler('/ws', {
      acquireVoiceLease: () => coordinator.acquire(runtime),
    });
    handler(ws as never, {} as never);

    await coordinator.disposeRuntime(runtime, 'daemon_shutdown');

    expect(ws.closeCode).toBe(1012);
    expect(ws.closeReason).toBe('Server shutting down');
  });
});

// These tests drive the production defaults (no injected openStream/transcribe)
// so a revert that drops allowInsecureBaseUrl from the default guard wiring
// fails instead of staying green (CLI analogue of the desktop
// voice-ws-handler.isolated.ts default-wiring tests).
//
// 日本語
// これらのテストは本番の既定実装（openStream / transcribe を注入しない）を動かす。
// これにより、既定のガード配線から allowInsecureBaseUrl を落とすような変更（リバート）が
// 入ったときに、テストが通ったままにならず失敗するようにしている
// （デスクトップ版 voice-ws-handler.isolated.ts の既定配線テストの CLI 版）。
// 【補足】プライベート IP（10.0.0.8）宛ての baseUrl は通常ブロックされ、設定
// security.allowedInsecureVoiceBaseUrls に明示的に列挙したときだけ許可される（SSRF 対策）。
describe('daemon default guard wiring', () => {
  const PRIVATE_BASE_URL = 'http://10.0.0.8/v1';

  // 【補足】PRIVATE_BASE_URL を許可リストに入れた設定と、その URL を使うモデルを返すコンテキスト。

  function allowlistedCtx(
    voiceModel: string,
    streaming: boolean,
  ): DaemonVoiceContext {
    return {
      settings: {
        merged: {
          security: { allowedInsecureVoiceBaseUrls: [PRIVATE_BASE_URL] },
        },
      } as unknown as DaemonVoiceContext['settings'],
      models: {
        getAllConfiguredModels: () => [
          {
            id: voiceModel,
            label: 'Private ASR',
            authType: AuthType.USE_OPENAI,
            baseUrl: PRIVATE_BASE_URL,
          },
        ],
      },
      voiceModel,
      streaming,
    };
  }

  // 【補足】許可リストありのバッチモデル: globalThis.fetch を差し替えて送信先を記録し、
  // プライベート URL の /chat/completions へ実際に要求が飛び、結果が final になることを確認する。
  // finally で fetch を元に戻し、他テストへの影響を防ぐ。
  it('reaches the default batch transport when the private-network opt-in is set', async () => {
    const fetchedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: unknown) => {
      fetchedUrls.push(String(input));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'hello gateway' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    try {
      const ws = new FakeWs();
      const handler = createVoiceWsConnectionHandler('/ws', {
        loadContext: () => allowlistedCtx('qwen3-asr-flash', false),
      });
      handler(ws as never, {} as never);

      ws.text({ type: 'start' });
      await tick();
      ws.binary([1, 2, 3, 4]);
      await tick();
      ws.text({ type: 'stop' });
      await tick();

      expect(fetchedUrls).toContain('http://10.0.0.8/v1/chat/completions');
      expect(ws.frames()).toContainEqual({
        type: 'final',
        text: 'hello gateway',
      });
      expect(ws.frames().some((f) => f['type'] === 'error')).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // 【補足】許可リストなしでプライベート IP を指定した場合は fetch が一切呼ばれず、
  // エラーフレームが返ることを検証する。`satisfies` は型に適合するかだけを検査し、
  // 式の型自体は変えない TypeScript の演算子（Java のキャストとは異なる）。
  it('blocks the default batch transport for a private gateway without the opt-in', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn() as typeof fetch;

    try {
      const ws = new FakeWs();
      const handler = createVoiceWsConnectionHandler('/ws', {
        loadContext: () =>
          ({
            settings: {
              merged: {},
            } as unknown as DaemonVoiceContext['settings'],
            models: {
              getAllConfiguredModels: () => [
                {
                  id: 'qwen3-asr-flash',
                  label: 'Private ASR',
                  authType: AuthType.USE_OPENAI,
                  baseUrl: 'https://10.0.0.8/v1',
                },
              ],
            },
            voiceModel: 'qwen3-asr-flash',
            streaming: false,
          }) satisfies DaemonVoiceContext,
      });
      handler(ws as never, {} as never);

      ws.text({ type: 'start' });
      await tick();
      ws.binary([1, 2, 3, 4]);
      await tick();
      ws.text({ type: 'stop' });
      await tick();

      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(ws.frames().some((f) => f['type'] === 'error')).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // 【補足】ストリーミングモデル版: 偽の ws（FakeUpstreamSocket）が生成され、その接続先 URL が
  // プライベートゲートウェイの realtime エンドポイントになっていることを検証する。
  it('reaches the default streaming transport when the private-network opt-in is set', async () => {
    FakeUpstreamSocket.instances.length = 0;
    const ws = new FakeWs();
    const handler = createVoiceWsConnectionHandler('/ws', {
      loadContext: () => allowlistedCtx('qwen3-asr-flash-realtime', true),
    });
    handler(ws as never, {} as never);

    ws.text({ type: 'start' });
    await tick();

    // The guard let the allowlisted gateway through: the production default
    // dialed the upstream realtime socket instead of rejecting.
    //
    // 日本語
    // ガードが許可リスト上のゲートウェイを通したので、本番既定実装は拒否せずに
    // 上流のリアルタイム用ソケットへ接続した。
    const upstream = FakeUpstreamSocket.instances.at(-1);
    expect(upstream?.url).toBe(
      'ws://10.0.0.8/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    );
    expect(ws.frames().some((f) => f['type'] === 'error')).toBe(false);
  });
});
