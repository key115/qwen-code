/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SDKMessage } from '@qwen-code/core';

// 【補足】このファイルの役割: SDK（TypeScript/Python などから CLI を子プロセスとして操作するライブラリ）と
// CLI の間で、stdin/stdout の 1 行 1 JSON（stream-json）でやり取りする「制御プロトコル」の型定義と、
// その組み立て・解析ヘルパー。通常の会話メッセージ（SDKMessage）とは別に、
//  - control_request: 片方から相手への要求（例: ツール使用許可 can_use_tool、割り込み interrupt、
//    モデル変更など）。request_id で応答と対応付ける（Java の RPC の相関 ID と同じ考え方）。
//  - control_response: 要求への成功/失敗応答。
//  - control_cancel_request: 未応答の要求の取り消し。
//  - keep_alive / transcript_mirror: 接続維持やトランスクリプト同期のための内部フレーム。
// が流れる。主な利用箇所: headless/controlStream.ts、daemon-host.ts。

export type ControlResponseSubtype = 'success' | 'error';

export interface ControlRequestEnvelope {
  type: 'control_request';
  request_id: string;
  request: Record<string, unknown>;
}

export interface ControlResponseEnvelope {
  type: 'control_response';
  response: {
    subtype: ControlResponseSubtype;
    request_id: string;
    response?: Record<string, unknown>;
    error?: string;
    code?: string;
    pending_permission_requests?: ControlRequestEnvelope[];
  };
}

export interface ControlCancelRequestEnvelope {
  type: 'control_cancel_request';
  request_id: string;
}

export interface KeepAliveMessage {
  type: 'keep_alive';
}

/** Internal frame carrying transcript entries committed by the CLI. */
// CLI が確定したトランスクリプトの項目を運ぶ内部フレーム。
export interface TranscriptMirrorMessage {
  type: 'transcript_mirror';
  /**
   * Present on the daemon route, where many Sessions share one connection and
   * the SDK must attribute every frame to a Session. Absent on the legacy
   * single-session stdout, which needs no routing key.
   */
  // デーモン経路では、多数のセッションが１本の接続を共有し、SDK が各フレームの
  // 所属セッションを識別する必要があるため、この値を含める。従来の単一セッションの
  // 標準出力には振り分け用のキーが不要なので含めない。
  session_id?: string;
  filePath: string;
  entries: unknown[];
}

// 【補足】stdout に流れうる全メッセージのユニオン型。`type` フィールドで種類を見分ける。
export type SdkStdoutMessage =
  | SDKMessage
  | ControlRequestEnvelope
  | ControlResponseEnvelope
  | ControlCancelRequestEnvelope
  | KeepAliveMessage
  | TranscriptMirrorMessage;

export type StdoutMessage = SdkStdoutMessage;

// 【補足】制御系フレームでなければ通常の SDK メッセージとみなす型ガード。
export function isSdkMessage(message: StdoutMessage): message is SDKMessage {
  return (
    message.type !== 'control_request' &&
    message.type !== 'control_response' &&
    message.type !== 'control_cancel_request' &&
    message.type !== 'keep_alive' &&
    message.type !== 'transcript_mirror'
  );
}

export interface ParsedControlRequest {
  requestId: string;
  request: Record<string, unknown>;
  subtype?: string;
}

export interface ParsedControlResponse {
  requestId: string;
  subtype: ControlResponseSubtype;
  response?: Record<string, unknown>;
  error?: string;
  code?: string;
  pendingPermissionRequests?: ControlRequestEnvelope[];
}

// 【補足】キー名の揺れを吸収する。クライアントによっては camelCase の requestId で送ってくるため、
// トップレベルと response 内の requestId を、正規の snake_case の request_id に書き換える。
// 注意: 新しいオブジェクトを作らず、受け取ったオブジェクトをその場で変更（破壊的変更）する。
export function normalizeControlMessageKeys(obj: unknown): unknown {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }

  const record = obj as Record<string, unknown>;
  if ('requestId' in record && !('request_id' in record)) {
    record['request_id'] = record['requestId'];
    delete record['requestId'];
  }

  if ('response' in record && isRecord(record['response'])) {
    const response = record['response'];
    if ('requestId' in response && !('request_id' in response)) {
      response['request_id'] = response['requestId'];
      delete response['requestId'];
    }
  }

  return obj;
}

// 【補足】要求の種類（'can_use_tool' 等）を subtype から取り、無ければ type を代用する。
export function getControlRequestSubtype(
  request: Record<string, unknown>,
): string | undefined {
  return asString(request['subtype']) ?? asString(request['type']);
}

// 【補足】受信した JSON（型不明の unknown）を control_request として解釈する。
// request_id が無ければ不正として null。request フィールドが無い平坦な形式でも受け付け、
// その場合はメッセージ全体を request とみなす（旧形式・簡易クライアントとの互換のため）。
export function parseControlRequest(
  value: unknown,
): ParsedControlRequest | null {
  const normalized = normalizeControlMessageKeys(value);
  if (!isRecord(normalized)) {
    return null;
  }

  const requestId = asString(normalized['request_id']);
  if (!requestId) {
    return null;
  }

  const request = isRecord(normalized['request'])
    ? normalized['request']
    : normalized;
  const subtype =
    getControlRequestSubtype(request) ??
    asString(normalized['subtype']) ??
    asString(normalized['type']);

  return {
    requestId,
    request,
    subtype,
  };
}

// 【補足】control_response を作る。success なら extra を response 本体に入れ、error なら extra から
// error/code/pending_permission_requests（応答時点で未解決の許可要求一覧）を取り出して載せる。
export function buildControlResponse(
  requestId: string,
  subtype: ControlResponseSubtype,
  extra?: Record<string, unknown>,
): ControlResponseEnvelope {
  const response: ControlResponseEnvelope['response'] = {
    subtype,
    request_id: requestId,
  };

  if (subtype === 'success') {
    if (extra && Object.keys(extra).length > 0) {
      response.response = extra;
    }
  } else if (extra) {
    response.error = asString(extra['error']) ?? 'Unknown error';
    const code = asString(extra['code']);
    if (code) {
      response.code = code;
    }
    if (Array.isArray(extra['pending_permission_requests'])) {
      response.pending_permission_requests = extra[
        'pending_permission_requests'
      ] as ControlRequestEnvelope[];
    }
  } else {
    response.error = 'Unknown error';
  }

  return {
    type: 'control_response',
    response,
  };
}

// 【補足】control_request を作る。request に subtype が無く type だけがある場合は subtype を補う
// （受信側が subtype で振り分けるため）。
export function buildControlRequest(
  requestId: string,
  request: Record<string, unknown>,
): ControlRequestEnvelope {
  const subtype = getControlRequestSubtype(request);
  return {
    type: 'control_request',
    request_id: requestId,
    request:
      subtype && !('subtype' in request)
        ? {
            ...request,
            subtype,
          }
        : request,
  };
}

export function buildControlCancelRequest(
  requestId: string,
): ControlCancelRequestEnvelope {
  return {
    type: 'control_cancel_request',
    request_id: requestId,
  };
}

// 【補足】受信 JSON を control_response として検証・解釈する。type、request_id、subtype のどれかが
// 欠けていれば null を返し、呼び出し側は無視できる。
export function parseControlResponse(
  value: unknown,
): ParsedControlResponse | null {
  const normalized = normalizeControlMessageKeys(value);
  if (!isRecord(normalized) || normalized['type'] !== 'control_response') {
    return null;
  }

  const response = isRecord(normalized['response'])
    ? normalized['response']
    : null;
  if (!response) {
    return null;
  }

  const requestId = asString(response['request_id']);
  const subtype = asControlResponseSubtype(response['subtype']);
  if (!requestId || !subtype) {
    return null;
  }

  return {
    requestId,
    subtype,
    response: isRecord(response['response']) ? response['response'] : undefined,
    error: asString(response['error']),
    code: asString(response['code']),
    pendingPermissionRequests: Array.isArray(
      response['pending_permission_requests'],
    )
      ? (response['pending_permission_requests'] as ControlRequestEnvelope[])
      : undefined,
  };
}

// 【補足】取り消し要求かどうかを判定する。旧名 'control_cancel' も互換のため受け付ける。
export function isControlCancelRequest(value: unknown): value is {
  type: 'control_cancel_request' | 'control_cancel';
  request_id: string;
} {
  const normalized = normalizeControlMessageKeys(value);
  if (!isRecord(normalized)) {
    return false;
  }
  const type = normalized['type'];
  return (
    (type === 'control_cancel_request' || type === 'control_cancel') &&
    asString(normalized['request_id']) !== undefined
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

// 【補足】空白だけの文字列も「値なし」（undefined）として扱う点に注意。
function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function asControlResponseSubtype(
  value: unknown,
): ControlResponseSubtype | undefined {
  return value === 'success' || value === 'error' ? value : undefined;
}
