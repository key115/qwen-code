/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildControlRequest,
  buildControlCancelRequest,
  buildControlResponse,
  getControlRequestSubtype,
  isSdkMessage,
  normalizeControlMessageKeys,
  parseControlRequest,
} from './controlProtocol.js';

// 【補足】このファイルの役割: controlProtocol.ts のテスト。SDK と CLI が stdin/stdout の
// stream-json（1 行 1 JSON）でやり取りする「制御プロトコル」のメッセージ組み立て・解析ヘルパーを検証する。
// 主な利用箇所は headless/controlStream.ts。メッセージの形（ネストやキー名）がずれると、
// SDK 側が応答を request_id で対応付けられず、許可待ちや割り込みが永久に返らない不具合になる。

describe('controlProtocol', () => {
  it('builds success control responses with nested response payload', () => {
    // 【補足】成功応答はペイロードを response.response の中に入れ子で持つ（エラー応答とは形が違う）。
    expect(buildControlResponse('req-1', 'success', { models: [] })).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'req-1',
        response: {
          models: [],
        },
      },
    });
  });

  it('builds error control responses with nested error payload', () => {
    // 【補足】エラー応答は response.error に文字列を直接持つ。
    expect(buildControlResponse('req-2', 'error', { error: 'boom' })).toEqual({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: 'req-2',
        error: 'boom',
      },
    });
  });

  it('preserves SDK pending permission requests on error responses', () => {
    // 【補足】エラー応答に「まだ応答待ちのツール許可要求（can_use_tool）」の一覧を添えられること。
    // SDK 側がエラー後も未処理の許可要求を把握して応答できるようにするため。
    const pending = [
      buildControlRequest('pending-1', { subtype: 'can_use_tool' }),
    ];
    const response = buildControlResponse('req-2b', 'error', {
      error: 'needs approval',
      pending_permission_requests: pending,
    });

    expect(response.response.pending_permission_requests).toEqual(pending);
  });

  it('normalizes camelCase requestId keys', () => {
    // 【補足】SDK の実装言語によってはキーが camelCase（requestId）で来ることがあるので、
    // プロトコル正規形の snake_case（request_id）に揃える。
    const value = {
      type: 'control_request',
      requestId: 'req-3',
      request: {
        subtype: 'interrupt',
      },
    };

    expect(normalizeControlMessageKeys(value)).toEqual({
      type: 'control_request',
      request_id: 'req-3',
      request: {
        subtype: 'interrupt',
      },
    });
  });

  it('parses control requests from request.subtype', () => {
    expect(
      parseControlRequest({
        type: 'control_request',
        request_id: 'req-4',
        request: { subtype: 'initialize' },
      }),
    ).toEqual({
      requestId: 'req-4',
      request: { subtype: 'initialize' },
      subtype: 'initialize',
    });
  });

  it('falls back to request.type when subtype is absent', () => {
    // 【補足】要求の種類は通常 request.subtype だが、旧形式の request.type しか無い場合もそれを使う（後方互換）。
    expect(
      parseControlRequest({
        type: 'control_request',
        request_id: 'req-5',
        request: { type: 'interrupt' },
      }),
    ).toEqual({
      requestId: 'req-5',
      request: { type: 'interrupt' },
      subtype: 'interrupt',
    });

    expect(getControlRequestSubtype({ type: 'set_model' })).toBe('set_model');
  });

  it('builds control cancel requests', () => {
    expect(buildControlCancelRequest('req-6')).toEqual({
      type: 'control_cancel_request',
      request_id: 'req-6',
    });
  });

  it('builds control requests with normalized subtype', () => {
    // 【補足】type だけで要求を組み立てても subtype が補完され、受信側がどちらのキーでも判定できる。
    expect(
      buildControlRequest('req-7', {
        type: 'interrupt',
      }),
    ).toEqual({
      type: 'control_request',
      request_id: 'req-7',
      request: {
        type: 'interrupt',
        subtype: 'interrupt',
      },
    });
  });

  it('treats control messages as non-SDK transport messages', () => {
    // 【補足】isSdkMessage は「会話メッセージ（SDKMessage）か、制御用の内部フレームか」を見分ける。
    // control_request は false、system/init のような会話メッセージは true。
    expect(
      isSdkMessage({
        type: 'control_request',
        request_id: 'req-8',
        request: { subtype: 'interrupt' },
      }),
    ).toBe(false);

    expect(
      isSdkMessage({
        type: 'system',
        subtype: 'init',
        session_id: 'session-1',
        uuid: 'uuid-2',
      } as never),
    ).toBe(true);
  });

  it('treats transcript mirror frames as internal transport messages', () => {
    // 【補足】トランスクリプト同期用の transcript_mirror フレームも内部用なので SDK メッセージ扱いしない。
    expect(
      isSdkMessage({
        type: 'transcript_mirror',
        filePath: '/tmp/session.jsonl',
        entries: [],
      }),
    ).toBe(false);
  });
});
