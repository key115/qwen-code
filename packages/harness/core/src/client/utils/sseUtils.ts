/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: fetch の Response 本文（バイトストリーム）を SSE（Server-Sent Events）の
// イベント列に分解する streamSse() と、各イベントの data を JSON として返す streamJsonSse()。
// 初回ペイロード期限・アイドル期限のタイムアウト付きで読み取る。
// 呼び出し元: response/customResponse.ts の sse()。
// 【補足】推論 API（impl/inference/inferenceSse.ts）は同等の機能を持つ protocol/provider/sse-client.ts の streamSSE() を使っている。
// SSE の形式（1 行ごと）: "data: ..." / "event: ..." / "id: ..." を積み重ね、空行で 1 イベントを確定する。
import {
  ClientError,
  MALFORMED_RESPONSE_CODE,
} from '../clientError.js';
import {
  createModelStreamFirstPayloadTimeoutError,
  createModelStreamIdleTimeoutError,
} from './modelStreamTimeouts.js';

/** SSE 首帧与首帧后 idle 的超时声明；活动续期只作用于 idle。 （SSE の最初のフレームまでと、最初のフレーム以降のアイドルに対するタイムアウト宣言。活動による延長はアイドル側にのみ作用する。） */
export interface SseTimeouts {
  readonly firstPayloadTimeoutMs?: number;
  readonly bodyIdleTimeoutMs?: number;
  /** 首帧之后按任意读取活动续期；首包预算不随活动续期。 （最初のフレーム以降は、何らかの読み取り活動（完全なイベントでなくても）があれば期限を延長する。初回ペイロード予算は活動で延長しない。） */
  readonly resetTimeoutOnStreamActivity?: boolean;
}

import type { SseEvent } from '../../protocol/provider/sse-client.js';

export type { SseEvent } from '../../protocol/provider/sse-client.js';

// 【補足】処理の流れ:
//   1. 本文が無ければ MALFORMED_RESPONSE の ClientError。
//   2. ループで reader.read() をタイムアウト付きで待つ（期限は nextReadTimeoutMs() が残り時間から算出）。
//   3. 受け取ったバイトを TextDecoder で文字列化（stream: true でマルチバイト文字の分断に対応）し、改行で分割。
//      最後の不完全な行は buffer に残して次のチャンクと連結する。
//   4. 各行を acceptLine() で解釈し、空行でイベントが確定したら yield する（CRLF の \r は除去）。
//   5. ストリーム終端で残りの buffer と未確定イベントを吐き出し、finally で reader をキャンセルする。
// 【補足】emit/acceptLine はクロージャー（外側の let 変数を共有・更新する内部関数）として状態を持つ。
export async function* streamSse(
  response: Response,
  operation: string,
  timeouts: SseTimeouts = {},
): AsyncGenerator<SseEvent> {
  if (!response.body) {
    throw new ClientError(`${operation}: missing response body`, {
      code: MALFORMED_RESPONSE_CODE,
      operation,
      statusCode: response.status,
    });
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let dataLines: string[] = [];
  let eventType: string | undefined;
  let eventId: string | undefined;
  let receivedEvent = false;
  let lastEventAt = performance.now();
  let lastActivityAt = lastEventAt;

  const emit = (): SseEvent | undefined => {
    if (
      dataLines.length === 0 &&
      eventType === undefined &&
      eventId === undefined
    ) {
      return undefined;
    }
    const frame: SseEvent = {
      data: dataLines.join('\n'),
      ...(eventType === undefined ? {} : { event: eventType }),
      ...(eventId === undefined ? {} : { id: eventId }),
    };
    dataLines = [];
    eventType = undefined;
    eventId = undefined;
    receivedEvent = true;
    lastEventAt = performance.now();
    return frame;
  };

  const acceptLine = (line: string): SseEvent | undefined => {
    if (line.length === 0) return emit();
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    } else if (line.startsWith('event:')) {
      eventType = line.slice(6).replace(/^ /, '');
    } else if (line.startsWith('id:')) {
      eventId = line.slice(3).replace(/^ /, '');
    }
    return undefined;
  };

  try {
    for (;;) {
      const timeoutMs = nextReadTimeoutMs(
        timeouts,
        receivedEvent,
        receivedEvent && timeouts.resetTimeoutOnStreamActivity
          ? lastActivityAt
          : lastEventAt,
      );
      const { done, value } = await readWithTimeout(
        reader,
        timeoutMs,
        operation,
        response.status,
        receivedEvent ? 'stream idle timeout' : 'first payload timeout',
      );
      if (done) break;
      if (timeouts.resetTimeoutOnStreamActivity)
        lastActivityAt = performance.now();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const event = acceptLine(
          rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine,
        );
        if (event !== undefined) yield event;
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const event = acceptLine(buffer.replace(/\r$/, ''));
      if (event !== undefined) yield event;
    }
    const trailingEvent = emit();
    if (trailingEvent !== undefined) yield trailingEvent;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// 【補足】streamSse の各イベントの data を JSON.parse して返す。壊れた JSON は MALFORMED_RESPONSE の ClientError。
// inferenceSse.ts と違い "[DONE]" や空 data の特別扱いはしない（OpenAI 系の終端マーカーではパースエラーになる）。
export async function* streamJsonSse<T>(
  response: Response,
  operation: string,
  timeouts: SseTimeouts = {},
): AsyncGenerator<T> {
  for await (const frame of streamSse(response, operation, timeouts)) {
    try {
      yield JSON.parse(frame.data) as T;
    } catch (cause) {
      throw new ClientError(`${operation}: invalid SSE event`, {
        code: MALFORMED_RESPONSE_CODE,
        operation,
        statusCode: response.status,
        cause,
      });
    }
  }
}

// 【補足】次の read() に許す待ち時間（ms）を返す。イベント受信前は初回ペイロード期限、受信後はアイドル期限を使い、
// 基準時刻（最後のイベント時刻、または活動延長ありなら最後の読み取り時刻）からの経過分を差し引く。最低 1ms。
function nextReadTimeoutMs(
  timeouts: SseTimeouts,
  receivedEvent: boolean,
  lastProgressAt: number,
): number | undefined {
  const configuredMs = receivedEvent
    ? timeouts.bodyIdleTimeoutMs
    : timeouts.firstPayloadTimeoutMs;
  // 与 sse-client 一致：非正数表示关闭该层超时。
  // sse-client と同じ規則: 0 以下の値はその層のタイムアウトを無効にすることを意味する。
  if (configuredMs === undefined || configuredMs <= 0) return undefined;
  return Math.max(
    1,
    Math.ceil(configuredMs - (performance.now() - lastProgressAt)),
  );
}

// 【補足】reader.read() とタイマーを Promise.race で競争させる。タイマーが先に切れたら種類に応じたタイムアウトエラー
// （modelStreamTimeouts.ts）で reject する。finally で必ず clearTimeout し、タイマーのリークを防ぐ。
// 【補足】タイムアウトしても read() 自体は取り消されないが、呼び出し元 streamSse の finally で reader.cancel() される。
async function readWithTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  timeoutMs: number | undefined,
  operation: string,
  status: number,
  timeoutKind: 'first payload timeout' | 'stream idle timeout',
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (timeoutMs === undefined) return reader.read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            timeoutKind === 'stream idle timeout'
              ? createModelStreamIdleTimeoutError(operation, status)
              : createModelStreamFirstPayloadTimeoutError(operation, status),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
