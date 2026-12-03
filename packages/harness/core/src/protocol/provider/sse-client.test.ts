/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SSE_BODY_PREVIEW_CHARS,
  streamSSE,
  type SseStreamDiagnosticEvent,
} from './sse-client.js';

// 【補足】このファイルの役割: ./sse-client.ts の streamSSE()（HTTP レスポンス本文を SSE
// （Server-Sent Events: `data: ...` 行を空行で区切るストリーム形式）のイベント列に分解する
// 非同期ジェネレーター）の単体テスト。本番では client/impl/inference/inferenceSse.ts が
// LLM のストリーミング応答を読むのに使う。主な検証観点:
//   1. タイムアウト: 無通信（idle）検出の既定 OFF / 有効化の条件 / 初回ペイロード待ちタイムアウトとの区別
//   2. キャンセル: 中断シグナル（AbortSignal）や呼び出し側の return() を「エラー」でなく「cancel」と記録すること
//   3. サイズ上限: 1 行・1 イベントのバイト数上限（メモリ枯渇対策）を UTF-8 バイトで数えること
//   4. 本文サンプル: SSE イベントが 1 つも無い本文（例: JSON のエラー応答）だけを先頭サンプルとして
//      渡し、モデル出力（機密になりうる）は決してサンプルしないこと
// 実際のネットワークは使わず、Web 標準の Response / ReadableStream でレスポンス本文を自作して与える。
// ファイル末尾のヘルパー関数群が「一度だけ送って以後沈黙する」「永久に応答しない」等の擬似サーバー役。

// 【補足】文字列を UTF-8 バイト列（Uint8Array）に変換するための標準 API。
const encoder = new TextEncoder();

describe('streamSSE', () => {
  // 【補足】一部のテストは vi.useFakeTimers() で偽の時計を使うので、各テスト後に本物の時計に戻す。
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】idleTimeoutMs を渡さなければ無通信タイムアウトは働かないことの確認。
  // 偽タイマーで 5 分（300_000ms）進めても timeout 診断が出ず、その後に呼び出し側が abort したら
  // その理由（reason）がそのまま reject され、診断の最後が 'cancel' になる。
  // iterator.next() は「次のイベントを待つ Promise」。await せずに保持しておき後で結果を検証している。
  it('does not install an idle deadline by default', async () => {
    vi.useFakeTimers();
    const diagnostics: SseStreamDiagnosticEvent[] = [];
    const controller = new AbortController();
    const iterator = streamSSE(createPendingResponse(), controller.signal, {
      onDiagnostic: (event) => diagnostics.push(event),
    });
    const pending = iterator.next();

    await vi.advanceTimersByTimeAsync(300_000);

    expect(diagnostics.some((event) => event.phase === 'timeout')).toBe(false);
    const reason = new Error('caller cancelled');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(diagnostics.at(-1)).toMatchObject({ phase: 'cancel' });
  });

  // 【補足】idleTimeoutMs=2 秒を指定すると、1 つ目のイベント受信後に 2 秒以上データが来なければ
  // ModelStreamIdleTimeoutError で失敗することの確認。HTTP ステータス由来のエラーではないので
  // status は未設定であること、診断の timeoutKind が 'body_idle' であることも見ている。
  // .catch((error) => error) で reject を値に変換しておくと、未処理 reject 警告を避けつつ後で検証できる。
  it('times out between raw chunks when idle detection is active', async () => {
    vi.useFakeTimers();
    const diagnostics: SseStreamDiagnosticEvent[] = [];
    const iterator = streamSSE(
      createOneChunkThenPendingResponse('data: hello\n\n'),
      undefined,
      {
        idleTimeoutMs: 2_000,
        onDiagnostic: (event) => diagnostics.push(event),
      },
    );

    await expect(iterator.next()).resolves.toMatchObject({
      value: { data: 'hello' },
      done: false,
    });

    const nextError = iterator.next().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2_001);

    await expect(nextError).resolves.toMatchObject({
      name: 'ModelStreamIdleTimeoutError',
      message: 'Model stream idle timeout after 2s without data',
      phase: 'stream_idle',
      timeoutMs: 2_000,
    });
    expect(
      (await nextError as { status?: number }).status,
    ).toBeUndefined();
    expect(diagnostics.at(-1)).toMatchObject({
      phase: 'timeout',
      timeoutKind: 'body_idle',
      timeoutMs: 2_000,
    });
  });

  // 【補足】isIdleTimeoutActive が false の間は idle 判定をしないことの確認。
  // 最初のチャンクは 2 秒後に届く（idle 上限 1 秒を超える）が、まだ「初回ペイロード前」扱いなので
  // タイムアウトしない。active=true にした後は 1 秒の無通信でタイムアウトする。
  // 初回応答までの待ちは別の first_payload タイムアウトの担当で、二重に判定しないための仕組み。
  it('activates idle detection only after the transport reports first payload', async () => {
    vi.useFakeTimers();
    const diagnostics: SseStreamDiagnosticEvent[] = [];
    let active = false;
    const iterator = streamSSE(
      createDelayedChunkThenPendingResponse('data: hello\n\n', 2_000),
      undefined,
      {
        idleTimeoutMs: 1_000,
        isIdleTimeoutActive: () => active,
        onDiagnostic: (event) => diagnostics.push(event),
      },
    );
    const first = iterator.next();

    await vi.advanceTimersByTimeAsync(2_000);
    await expect(first).resolves.toMatchObject({
      value: { data: 'hello' },
      done: false,
    });
    expect(diagnostics.some((event) => event.phase === 'timeout')).toBe(false);

    active = true;
    const nextError = iterator.next().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1_001);

    await expect(nextError).resolves.toMatchObject({
      phase: 'stream_idle',
      timeoutMs: 1_000,
    });
  });

  // 【補足】サーバーが 100ms ごとに送る `: ping`（SSE のコメント行＝ハートビート）は、イベントには
  // ならなくても「通信がある」とみなして idle タイマーをリセットすることの確認。
  // 500ms 上限で 2 秒進めてもタイムアウトしない。最後は abort で終了させ cancel 診断を確認する。
  it('treats incomplete comments and heartbeats as raw-chunk activity', async () => {
    vi.useFakeTimers();
    const diagnostics: SseStreamDiagnosticEvent[] = [];
    const controller = new AbortController();
    const iterator = streamSSE(
      createEventThenTrickleResponse('data: hello\n\n', ': ping\n', 100),
      controller.signal,
      {
        idleTimeoutMs: 500,
        onDiagnostic: (event) => diagnostics.push(event),
      },
    );

    await expect(iterator.next()).resolves.toMatchObject({
      value: { data: 'hello' },
      done: false,
    });
    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(2_000);

    expect(diagnostics.some((event) => event.phase === 'timeout')).toBe(false);
    const reason = new Error('test complete');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(diagnostics.at(-1)).toMatchObject({ phase: 'cancel' });
  });

  // 【補足】呼び出し側が途中で for await を抜ける（= iterator.return() が呼ばれる）のは正常な中断なので、
  // 診断は 'cancel' として記録し、'error' は出さないことの確認。誤ってエラー扱いすると監視ノイズになる。
  it('reports clean consumer return as cancellation instead of a stream error', async () => {
    const diagnostics: SseStreamDiagnosticEvent[] = [];
    const iterator = streamSSE(
      createOneChunkThenPendingResponse('data: hello\n\n'),
      undefined,
      { onDiagnostic: (event) => diagnostics.push(event) },
    );

    await expect(iterator.next()).resolves.toMatchObject({
      value: { data: 'hello' },
      done: false,
    });
    await iterator.return(undefined);

    expect(diagnostics.at(-1)).toMatchObject({
      phase: 'cancel',
      done: false,
    });
    expect(diagnostics.some((event) => event.phase === 'error')).toBe(false);
  });

  // 【補足】上位層（通信層）が「初回ペイロード待ちタイムアウト」を abort の reason として渡したとき、
  // streamSSE はその reason をそのまま投げ、診断では timeoutKind: 'first_payload' に分類することの確認。
  // Object.assign で Error に name/phase/timeoutMs を付けて、上位層が作るエラーを模している。
  it('reports an external first-payload deadline using the supplied abort reason', async () => {
    const diagnostics: SseStreamDiagnosticEvent[] = [];
    const controller = new AbortController();
    const iterator = streamSSE(createPendingResponse(), controller.signal, {
      onDiagnostic: (event) => diagnostics.push(event),
    });
    const pending = iterator.next();
    const timeout = Object.assign(
      new Error('Model stream timed out before first payload after 1s'),
      {
        name: 'ModelFirstPayloadTimeoutError',
        phase: 'first_payload',
        timeoutMs: 1_000,
      },
    );

    controller.abort(timeout);

    await expect(pending).rejects.toBe(timeout);
    expect(diagnostics.at(-1)).toMatchObject({
      phase: 'timeout',
      timeoutKind: 'first_payload',
      timeoutMs: 1_000,
    });
  });

  // 【補足】reader.cancel() を呼んでも保留中の read() が永遠に終わらない「非協力的な」ストリームでも、
  // abort されたら next() がすぐ reject されることの確認（ハングしないこと）。
  // Promise.resolve() を 1 回 await して、streamSSE 内部が read() 待ちに入るまで進めてから abort している。
  it('rejects on abort when reader cancellation does not settle the pending read', async () => {
    const diagnostics: SseStreamDiagnosticEvent[] = [];
    const controller = new AbortController();
    const { response, cancel } = createNonCooperativeResponse();
    const iterator = streamSSE(response, controller.signal, {
      onDiagnostic: (event) => diagnostics.push(event),
    });
    const pending = iterator.next();
    const reason = Object.assign(new Error('hard first-payload deadline'), {
      name: 'ModelFirstPayloadTimeoutError',
      phase: 'first_payload',
      timeoutMs: 60_000,
    });

    await Promise.resolve();
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalled();
    expect(diagnostics.at(-1)).toMatchObject({
      phase: 'timeout',
      timeoutKind: 'first_payload',
      timeoutMs: 60_000,
    });
  });

  // 【補足】fetch 実装側が本文の無通信タイムアウトを DOMException('TimeoutError') で報告した場合も、
  // 統一メッセージ「Model stream idle timeout after 120s without data」に変換し、
  // メッセージ中のミリ秒数（120000ms）から timeoutMs を読み取って body_idle に分類することの確認。
  it('classifies fetch body-idle errors as body_idle', async () => {
    const diagnostics: SseStreamDiagnosticEvent[] = [];
    const iterator = streamSSE(
      createErroredResponse(
        new DOMException(
          'Response body idle timeout after 120000ms',
          'TimeoutError',
        ),
      ),
      undefined,
      {
        onDiagnostic: (event) => diagnostics.push(event),
      },
    );

    await expect(iterator.next()).rejects.toThrow(
      'Model stream idle timeout after 120s without data',
    );
    expect(diagnostics.at(-1)).toMatchObject({
      phase: 'timeout',
      timeoutKind: 'body_idle',
      timeoutMs: 120_000,
    });
  });

  // 【補足】Node.js の fetch（undici）は本文タイムアウトを TypeError('terminated') の cause に
  // BodyTimeoutError（code: UND_ERR_BODY_TIMEOUT）を入れて報告する。cause を辿って body_idle と
  // 判定し、診断に cause の名前・メッセージ・コードも載せることの確認（原因調査に必要な情報）。
  it('includes reader timeout cause fields in diagnostics', async () => {
    const diagnostics: SseStreamDiagnosticEvent[] = [];
    const cause = Object.assign(new Error('Body Timeout Error'), {
      name: 'BodyTimeoutError',
      code: 'UND_ERR_BODY_TIMEOUT',
    });
    const iterator = streamSSE(
      createErroredResponse(new TypeError('terminated', { cause })),
      undefined,
      {
        idleTimeoutMs: 120_000,
        onDiagnostic: (event) => diagnostics.push(event),
      },
    );

    await expect(iterator.next()).rejects.toThrow(
      'Model stream idle timeout after 120s without data',
    );
    expect(diagnostics.at(-1)).toMatchObject({
      phase: 'timeout',
      timeoutKind: 'body_idle',
      errorName: 'TypeError',
      errorMessage: 'Model stream idle timeout after 120s without data',
      errorCauseName: 'BodyTimeoutError',
      errorCauseMessage: 'Body Timeout Error',
      errorCauseCode: 'UND_ERR_BODY_TIMEOUT',
    });
  });

  // 【補足】改行が来ないまま 1 行が上限（8 バイト）を超えたら ProtocolLimitError（limitKind: 'sse_line'）で
  // 失敗することの確認。悪意ある/壊れたサーバーが改行なしで送り続けてもメモリを食い尽くさないための上限。
  it('rejects an unfinished SSE line above the configured bound', async () => {
    const iterator = streamSSE(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('data: 123456789'));
            controller.close();
          },
        }),
      ),
      undefined,
      { maxLineBytes: 8 },
    );

    await expect(iterator.next()).rejects.toMatchObject({
      name: 'ProtocolLimitError',
      code: 'protocol_limit',
      phase: 'protocol',
      limitKind: 'sse_line',
      limitBytes: 8,
    });
  });

  // 【補足】各行は短くても、複数の data: 行を連結した 1 イベント分の合計が上限を超えたら
  // limitKind: 'sse_event' で失敗することの確認（'1234' + '\n' + '5678' = 9 バイト > 8）。
  it('rejects a multi-line SSE event above the configured bound', async () => {
    const iterator = streamSSE(
      new Response('data: 1234\ndata: 5678\n\n'),
      undefined,
      { maxEventBytes: 8 },
    );

    await expect(iterator.next()).rejects.toMatchObject({
      name: 'ProtocolLimitError',
      code: 'protocol_limit',
      phase: 'protocol',
      limitKind: 'sse_event',
      limitBytes: 8,
    });
  });

  // 【補足】上限は文字数ではなく UTF-8 バイト数で数えることの確認。'data: 你' は 7 文字だが
  // '你' が 3 バイトなので 9 バイト。しかも '你' のバイト列をチャンク境界で 2 つに分割して送っても
  // 正しく 9 バイトと数える（マルチバイト文字の途中切れに強い）ことを見ている。
  it('measures SSE line limits in UTF-8 bytes across input chunks', async () => {
    const encoded = encoder.encode('data: 你');
    const iterator = streamSSE(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoded.subarray(0, encoded.length - 1));
            controller.enqueue(encoded.subarray(encoded.length - 1));
            controller.close();
          },
        }),
      ),
      undefined,
      { maxLineBytes: 8 },
    );

    await expect(iterator.next()).rejects.toMatchObject({
      code: 'protocol_limit',
      limitKind: 'sse_line',
      limitBytes: 8,
      actualBytes: 9,
    });
  });

  // 【補足】SSE ではない JSON のエラー本文（例: 401 unauthorized）が返ってきた場合、イベントは 0 件で
  // 正常終了し、本文の先頭サンプルが onEventlessBodyPreview にだけ渡されることの確認。
  // 機密を含みうるので、診断イベント（ログに出る可能性がある）には bodyPreview を載せないことも確認する。
  it('samples the raw body of a stream that produced no SSE event', async () => {
    const diagnostics: SseStreamDiagnosticEvent[] = [];
    const body = '{"code":401,"message":"unauthorized"}';
    const onEventlessBodyPreview = vi.fn();
    const events = await collect(
      streamSSE(new Response(body), undefined, {
        onDiagnostic: (event) => diagnostics.push(event),
        onEventlessBodyPreview,
      }),
    );

    expect(events).toEqual([]);
    expect(diagnostics.at(-1)).toMatchObject({
      phase: 'end',
      sseEventCount: 0,
    });
    expect(onEventlessBodyPreview).toHaveBeenCalledWith(body);
    expect(diagnostics.at(-1)).not.toHaveProperty('bodyPreview');
  });

  // 【補足】サンプルは DEFAULT_SSE_BODY_PREVIEW_CHARS 文字で打ち切られることの確認（巨大本文対策）。
  it('bounds the sampled raw body to a fixed preview size', async () => {
    const onEventlessBodyPreview = vi.fn();
    await collect(
      streamSSE(
        new Response('x'.repeat(DEFAULT_SSE_BODY_PREVIEW_CHARS + 500)),
        undefined,
        { onEventlessBodyPreview },
      ),
    );

    expect(onEventlessBodyPreview).toHaveBeenCalledWith(
      'x'.repeat(DEFAULT_SSE_BODY_PREVIEW_CHARS),
    );
  });

  // 【補足】以下の 4 つは「モデル出力（secret model output）を絶対にサンプルしない」ことの確認。
  // まず、SSE イベントが 1 件でも出たストリームではサンプルを渡さない。
  it('never samples the body of a stream that produced an SSE event', async () => {
    const onEventlessBodyPreview = vi.fn();
    const events = await collect(
      streamSSE(new Response('data: secret model output\n\n'), undefined, {
        onEventlessBodyPreview,
      }),
    );

    expect(events).toEqual([{ data: 'secret model output' }]);
    expect(onEventlessBodyPreview).not.toHaveBeenCalled();
  });

  // 【補足】区切りの空行が無いまま EOF になった未完成の data: フレームも、モデル出力の可能性があるので
  // サンプルしない。
  it('never samples an unterminated SSE data frame at clean EOF', async () => {
    const onEventlessBodyPreview = vi.fn();

    await collect(
      streamSSE(new Response('data: secret model output'), undefined, {
        onEventlessBodyPreview,
      }),
    );

    expect(onEventlessBodyPreview).not.toHaveBeenCalled();
  });

  // 【補足】未完成フレームの途中で呼び出し側が abort した場合もサンプルしない（正常 EOF ではないため）。
  it('never samples a partial SSE data frame when the stream is cancelled', async () => {
    const controller = new AbortController();
    const onEventlessBodyPreview = vi.fn();
    const iterator = streamSSE(
      createOneChunkThenPendingResponse('data: secret model output'),
      controller.signal,
      { onEventlessBodyPreview },
    );
    const pending = iterator.next();
    await Promise.resolve();

    const reason = new Error('caller cancelled');
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    expect(onEventlessBodyPreview).not.toHaveBeenCalled();
  });

  // 【補足】未完成フレームの途中で上流の読み取りがエラーになった場合も、エラーをそのまま投げて
  // サンプルはしない。pull() は ReadableStream が次のデータを要求するたびに呼ばれるコールバックで、
  // 1 回目はデータを送り、2 回目で controller.error() により読み取りエラーを起こしている。
  it('never samples a partial SSE data frame when the reader fails', async () => {
    const onEventlessBodyPreview = vi.fn();
    let readCount = 0;
    const iterator = streamSSE(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            if (readCount++ === 0) {
              controller.enqueue(encoder.encode('data: secret model output'));
              return;
            }
            controller.error(new Error('upstream reset'));
          },
        }),
      ),
      undefined,
      { onEventlessBodyPreview },
    );

    await expect(iterator.next()).rejects.toThrow('upstream reset');
    expect(onEventlessBodyPreview).not.toHaveBeenCalled();
  });
});

// 【補足】非同期イテラブルを最後まで読み切って配列にするヘルパー（for await は非同期版の拡張 for 文）。
async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of stream) {
    items.push(item);
  }
  return items;
}

// 【補足】ここから下はテスト用の擬似レスポンス生成関数。
// createPendingResponse: 何も送らず永久に待たせる本文（pull が決して解決しない Promise を返す）。
// 応答が来ないサーバーを再現し、タイムアウトや abort の挙動を確認するのに使う。
function createPendingResponse(): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>(() => {});
      },
    }),
  );
}

// 【補足】read() も cancel() も永久に解決しない reader を持つ偽の Response。
// 本物の Response ではなく必要な部分だけを持つオブジェクトを as unknown as Response で型変換している
// （TS の型を無理やり合わせる書き方。Java のダウンキャストに近いが実行時チェックは無い）。
// streamSSE が cancel に頼らず abort で抜け出せるかを試すために使う。
function createNonCooperativeResponse(): {
  response: Response;
  cancel: ReturnType<typeof vi.fn>;
} {
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const reader = {
    read: () =>
      new Promise<ReadableStreamReadResult<Uint8Array>>(() => {}),
    cancel,
  };
  return {
    response: {
      body: {
        getReader: () => reader,
      },
    } as unknown as Response,
    cancel,
  };
}

// 【補足】最初の pull でチャンクを 1 つだけ送り、以後は永久に沈黙する本文。
function createOneChunkThenPendingResponse(chunk: string): Response {
  let readCount = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        if (readCount === 0) {
          readCount++;
          controller.enqueue(encoder.encode(chunk));
          return;
        }
        return new Promise<void>(() => {});
      },
    }),
  );
}

// 【補足】delayMs 後にチャンクを 1 つ送り、以後は沈黙する本文（初回ペイロードが遅いサーバーの再現）。
// cancel 時にはタイマーを解除して後片付けする。
function createDelayedChunkThenPendingResponse(
  chunk: string,
  delayMs: number,
): Response {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        timeout = setTimeout(() => {
          controller.enqueue(encoder.encode(chunk));
        }, delayMs);
      },
      pull() {
        return new Promise<void>(() => {});
      },
      cancel() {
        clearTimeout(timeout);
      },
    }),
  );
}

// 【補足】最初に 1 イベントを送り、その後は intervalMs ごとに chunk（例: ': ping\n' のハートビート）を
// 送り続ける本文。イベントにはならない細切れのデータでも idle タイマーがリセットされるかを試す。
function createEventThenTrickleResponse(
  event: string,
  chunk: string,
  intervalMs: number,
): Response {
  let interval: ReturnType<typeof setInterval> | undefined;
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(event));
        interval = setInterval(() => {
          controller.enqueue(encoder.encode(chunk));
        }, intervalMs);
      },
      cancel() {
        clearInterval(interval);
      },
    }),
  );
}

// 【補足】読み取りを始めた瞬間に指定のエラーで失敗する本文（fetch 側のタイムアウト等の再現）。
function createErroredResponse(error: Error): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(error);
      },
    }),
  );
}
