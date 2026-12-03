/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isNotification,
  isRequest,
  isResponse,
  parseInbound,
  QWEN_METHOD_NS,
  RPC,
} from './json-rpc.js';

// 【補足】このファイルの役割: json-rpc.ts の JSON-RPC 2.0 判定・解析ヘルパーの単体テスト。
// ACP-over-HTTP（/acp の POST・WebSocket）で受け取ったメッセージは parseInbound() で検証され、
// isRequest / isNotification / isResponse で種類を振り分けてから dispatch.ts や connection-registry.ts に渡る。
// JSON-RPC 2.0 のメッセージ種別:
//   - リクエスト（request）: id と method がある → 応答を返す必要がある
//   - 通知（notification）: method はあるが id が無い → 応答を返さない
//   - 応答（response）: id と、result か error の「どちらか一方」がある（method は無い）
// 判定を誤ると、応答すべきものに応答しない／クライアントからの応答をリクエストと取り違える、などの不具合になる。
describe('json-rpc helpers', () => {
  it('classifies a request', () => {
    const m = { jsonrpc: '2.0', id: 1, method: 'initialize' };
    expect(isRequest(m)).toBe(true);
    expect(isNotification(m)).toBe(false);
    expect(isResponse(m)).toBe(false);
  });

  it('classifies a notification (no id)', () => {
    const m = { jsonrpc: '2.0', method: 'session/cancel' };
    expect(isNotification(m)).toBe(true);
    expect(isRequest(m)).toBe(false);
  });

  // 【補足】method が無く result がある → 応答。id が負数（-1）でも id として有効に扱われることも兼ねて確認している
  // （JSON-RPC の id は数値・文字列なら符号を問わない）。
  it('classifies a response (result, no method)', () => {
    const m = { jsonrpc: '2.0', id: -1, result: { ok: true } };
    expect(isResponse(m)).toBe(true);
    expect(isRequest(m)).toBe(false);
  });

  it('classifies an error response', () => {
    const m = { jsonrpc: '2.0', id: 2, error: { code: -1, message: 'x' } };
    expect(isResponse(m)).toBe(true);
  });

  // 【補足】JSON-RPC 2.0 の仕様では result と error は排他的（XOR: どちらか一方だけ）。
  // 両方を持つメッセージは応答とみなさず、parseInbound() は INVALID_REQUEST（-32600、HTTP では 400 相当）の
  // エラーを返すことを確認する。`if (!r.ok)` は判別共用体（discriminated union）の型ガードで、
  // ok が false のときだけ r.error にアクセスできるよう TypeScript が型を絞り込む。
  it('rejects a response with BOTH result and error (XOR); parseInbound → 400-shape', () => {
    const m = {
      jsonrpc: '2.0',
      id: 3,
      result: {},
      error: { code: -1, message: 'x' },
    };
    expect(isResponse(m)).toBe(false);
    const r = parseInbound(m);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.error.code).toBe(RPC.INVALID_REQUEST);
  });

  // 【補足】JSON-RPC 2.0 には複数メッセージを配列でまとめて送る「バッチ」があるが、このサーバーは非対応。
  // 配列が来たら INVALID_REQUEST で拒否することを確認する（部分的に処理して不整合になるのを防ぐ）。
  it('rejects JSON-RPC batch arrays', () => {
    const r = parseInbound([{ jsonrpc: '2.0', id: 1, method: 'x' }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.error.code).toBe(RPC.INVALID_REQUEST);
  });

  it('rejects malformed envelopes', () => {
    expect(parseInbound({ foo: 'bar' }).ok).toBe(false);
    expect(parseInbound(null).ok).toBe(false);
  });

  it('accepts a well-formed request', () => {
    const r = parseInbound({ jsonrpc: '2.0', id: 1, method: 'session/new' });
    expect(r.ok).toBe(true);
  });

  // 【補足】Qwen 独自の拡張メソッドは `_qwen/` 接頭辞（例: `_qwen/file/read`）で区別される。
  // ACP の慣習でベンダー拡張は `_` 始まりにするため、この値が変わるとクライアント互換性が壊れる。
  it('exposes the qwen extension namespace', () => {
    expect(QWEN_METHOD_NS).toBe('_qwen/');
  });
});
