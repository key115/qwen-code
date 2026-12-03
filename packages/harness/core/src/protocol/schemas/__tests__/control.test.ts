/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  SDKControlRequestEnvelopeSchema,
  SDKControlResponseEnvelopeSchema,
  SDKControlCancelRequestSchema,
  SDKKeepAliveSchema,
} from '../control.js';

// 【補足】このファイルの役割: ../control.ts にある「制御プロトコル（control protocol）」の外枠
// （エンベロープ）用 zod スキーマのテスト。SDK（親プロセスや IDE 拡張）と CLI は標準入出力で
// NDJSON（1 行 1 JSON）をやり取りし、その中の制御メッセージ（初期化・割り込み・権限モード変更・
// キャンセル・生存確認など）を io/structured-io-reader.ts がこのスキーマで検証する。
// 方針の確認ポイント:
//   1. 外枠は厳密（余分なキーや型違いは拒否）
//   2. 内側の request 本体は type か subtype のどちらかがあれば通す（細かい検証は各ハンドラー側）
//   3. session_id は省略可（直接接続）だが、指定するなら空文字は不可（ルーティング用）
// 各テストは safeParse（例外を投げずに { success, data/error } を返す）で結果だけを見ている。

describe('control protocol envelopes', () => {
  // 【補足】SDK → CLI 方向の制御リクエスト { type: 'control_request', request_id, request } の検証。
  describe('SDKControlRequestEnvelopeSchema', () => {
    it('accepts a valid initialize request', () => {
      const result = SDKControlRequestEnvelopeSchema().safeParse({
        type: 'control_request',
        request_id: 'req-1',
        request: {
          type: 'initialize',
          model: 'gpt-4',
        },
      });
      expect(result.success).toBe(true);
    });

    it('accepts a valid set_permission_mode request', () => {
      const result = SDKControlRequestEnvelopeSchema().safeParse({
        type: 'control_request',
        request_id: 'req-2',
        request: { type: 'set_permission_mode', mode: 'acceptEdits' },
      });
      expect(result.success).toBe(true);
    });

    // 【補足】複数セッションを束ねる経路では session_id で宛先を指定する。検証後の data に
    // session_id が落とされずに残ること（strip されないこと）を toMatchObject で確認している。
    it('accepts and preserves a routed request session_id', () => {
      const result = SDKControlRequestEnvelopeSchema().safeParse({
        type: 'control_request',
        session_id: 'session-1',
        request_id: 'req-routed',
        request: { type: 'interrupt' },
      });
      expect(result).toMatchObject({
        success: true,
        data: { session_id: 'session-1' },
      });
    });

    // 【補足】古い形式では内側の本体が type ではなく subtype で種類を表す（例: ツール使用許可の問い合わせ
    // can_use_tool）。後方互換のためこれも受け入れる必要がある。
    it('accepts the legacy can_use_tool subtype variant', () => {
      const result = SDKControlRequestEnvelopeSchema().safeParse({
        type: 'control_request',
        request_id: 'req-3',
        request: {
          subtype: 'can_use_tool',
          tool_name: 'Read',
          tool_use_id: 't-1',
          input: {},
        },
      });
      expect(result.success).toBe(true);
    });

    // 【補足】request_id はレスポンスと対応付けるためのキー。無いと応答を返せないので拒否する。
    it('rejects when request_id is missing', () => {
      const result = SDKControlRequestEnvelopeSchema().safeParse({
        type: 'control_request',
        request: { type: 'interrupt' },
      });
      expect(result.success).toBe(false);
    });

    // 【補足】内側本体は緩く検証するが、種類を判別する type / subtype が両方無いものは振り分け不能なので拒否。
    it('rejects when inner request lacks both type and subtype', () => {
      const result = SDKControlRequestEnvelopeSchema().safeParse({
        type: 'control_request',
        request_id: 'req-bad',
        request: { foo: 'bar' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects an outer type mismatch', () => {
      const result = SDKControlRequestEnvelopeSchema().safeParse({
        type: 'user',
        request_id: 'req-4',
        request: { type: 'interrupt' },
      });
      expect(result.success).toBe(false);
    });

    // 【補足】外枠は strict（未定義キー禁止）。入力の打ち間違いや想定外の拡張を黙って通さないため。
    it('rejects an unexpected request envelope key', () => {
      const result = SDKControlRequestEnvelopeSchema().safeParse({
        type: 'control_request',
        request_id: 'req-unexpected-key',
        request: { type: 'interrupt' },
        unexpected: true,
      });
      expect(result.success).toBe(false);
    });

    it('rejects an empty request session_id', () => {
      const result = SDKControlRequestEnvelopeSchema().safeParse({
        type: 'control_request',
        session_id: '',
        request_id: 'req-empty-session',
        request: { type: 'interrupt' },
      });
      expect(result.success).toBe(false);
    });

    // 【補足】session_id を付けない従来の直接接続のリクエストが引き続き有効であること（後方互換）。
    it('keeps a direct request without session_id valid', () => {
      const result = SDKControlRequestEnvelopeSchema().safeParse({
        type: 'control_request',
        request_id: 'req-direct',
        request: { type: 'interrupt' },
      });
      expect(result.success).toBe(true);
    });
  });

  // 【補足】制御リクエストへの応答 { type: 'control_response', response: { subtype: 'success' | 'error', ... } } の検証。
  describe('SDKControlResponseEnvelopeSchema', () => {
    it('accepts a success response', () => {
      const result = SDKControlResponseEnvelopeSchema().safeParse({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-1',
          response: { ok: true },
        },
      });
      expect(result.success).toBe(true);
    });

    it('accepts an error response', () => {
      const result = SDKControlResponseEnvelopeSchema().safeParse({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: 'req-1',
          error: 'boom',
        },
      });
      expect(result.success).toBe(true);
    });

    // 【補足】エラー応答には「再試行してよいか（retryable）」と詳細（例: 何ミリ秒後に再試行するか）を
    // 付けられる。これらと session_id が検証後も保持されることを確認する。
    it('accepts and preserves a routed error response with retry details', () => {
      const result = SDKControlResponseEnvelopeSchema().safeParse({
        type: 'control_response',
        session_id: 'session-2',
        response: {
          subtype: 'error',
          request_id: 'req-error',
          error: 'try again',
          retryable: true,
          details: { retry_after_ms: 1000 },
        },
      });
      expect(result).toMatchObject({
        success: true,
        data: {
          session_id: 'session-2',
          response: {
            retryable: true,
            details: { retry_after_ms: 1000 },
          },
        },
      });
    });

    it('rejects when subtype is missing', () => {
      const result = SDKControlResponseEnvelopeSchema().safeParse({
        type: 'control_response',
        response: { request_id: 'req-1' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects an unexpected response envelope key', () => {
      const result = SDKControlResponseEnvelopeSchema().safeParse({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-unexpected-key',
        },
        unexpected: true,
      });
      expect(result.success).toBe(false);
    });

    it('rejects an empty response session_id', () => {
      const result = SDKControlResponseEnvelopeSchema().safeParse({
        type: 'control_response',
        session_id: '',
        response: {
          subtype: 'success',
          request_id: 'req-empty-session',
        },
      });
      expect(result.success).toBe(false);
    });

    it('keeps a direct response without session_id valid', () => {
      const result = SDKControlResponseEnvelopeSchema().safeParse({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-direct',
        },
      });
      expect(result.success).toBe(true);
    });
  });

  // 【補足】処理中の制御リクエストを取り消すメッセージの検証。
  describe('SDKControlCancelRequestSchema', () => {
    // 【補足】キャンセルの type には 2 つの綴りが存在し、どちらも受け入れる（送信側の実装差への互換対応）。
    it('accepts both control_cancel_request and control_cancel', () => {
      expect(
        SDKControlCancelRequestSchema().safeParse({
          type: 'control_cancel_request',
          request_id: 'r1',
        }).success,
      ).toBe(true);
      expect(
        SDKControlCancelRequestSchema().safeParse({
          type: 'control_cancel',
          request_id: 'r2',
        }).success,
      ).toBe(true);
    });

    it('rejects an unrelated type', () => {
      const result = SDKControlCancelRequestSchema().safeParse({
        type: 'foo',
        request_id: 'r1',
      });
      expect(result.success).toBe(false);
    });

    it('rejects an unexpected cancel envelope key', () => {
      const result = SDKControlCancelRequestSchema().safeParse({
        type: 'control_cancel',
        request_id: 'req-unexpected-key',
        unexpected: true,
      });
      expect(result.success).toBe(false);
    });

    it('accepts and preserves a routed cancel session_id', () => {
      const result = SDKControlCancelRequestSchema().safeParse({
        type: 'control_cancel',
        session_id: 'session-3',
        request_id: 'req-cancel',
      });
      expect(result).toMatchObject({
        success: true,
        data: { session_id: 'session-3' },
      });
    });

    it('rejects an empty cancel session_id', () => {
      const result = SDKControlCancelRequestSchema().safeParse({
        type: 'control_cancel_request',
        session_id: '',
        request_id: 'req-empty-session',
      });
      expect(result.success).toBe(false);
    });

    it('keeps a direct cancel without session_id valid', () => {
      const result = SDKControlCancelRequestSchema().safeParse({
        type: 'control_cancel',
        request_id: 'req-direct',
      });
      expect(result.success).toBe(true);
    });
  });

  // 【補足】接続維持（keep-alive）用の空メッセージ。type: 'keep_alive' だけを受け入れる。
  describe('SDKKeepAliveSchema', () => {
    it('accepts a keep_alive', () => {
      expect(
        SDKKeepAliveSchema().safeParse({ type: 'keep_alive' }).success,
      ).toBe(true);
    });

    it('rejects a non-keep_alive', () => {
      expect(SDKKeepAliveSchema().safeParse({ type: 'user' }).success).toBe(
        false,
      );
    });
  });
});
