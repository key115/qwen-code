/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isValidSessionId,
  normalizeSessionIdForLookup,
  parseCallerSuppliedSessionId,
} from './session-id.js';

// 【補足】このファイルの役割: セッション ID の検証・正規化（session-id.ts）の単体テスト。
// 外部の呼び出し元（serve/ 配下の HTTP API など。例: serve/acp-http/dispatch.ts）から渡されるセッション ID は、
// UUID（バージョン 1〜5、RFC バリアント）の形式だけを受け付ける。ID はファイルパスにも使われるため、
// '../../' のようなパストラバーサルや、内部専用の '-agent-xxx' 付き ID を外部から指定されないようにする。
// 一方、内部の Arena エージェント用 ID（UUID + '-agent-名前'）や旧形式の ID は、内部処理では有効なまま扱う。

// 【補足】parseCallerSuppliedSessionId は結果を判別可能なユニオン型（kind: 'absent' | 'invalid' | 'valid'）で返す。
// Java の例外や null の代わりに、呼び出し側が kind で分岐して「未指定」「不正」「正常」を区別できる。
// 大文字の UUID は小文字に正規化され、同じセッションが別 ID と見なされるのを防ぐ。
describe('parseCallerSuppliedSessionId', () => {
  it.each([
    '550e8400-e29b-11d4-a716-446655440000',
    '550e8400-e29b-21d4-a716-446655440000',
    '550e8400-e29b-31d4-a716-446655440000',
    '550e8400-e29b-41d4-a716-446655440000',
    '550e8400-e29b-51d4-a716-446655440000',
  ])('accepts RFC-variant UUID %s', (sessionId) => {
    expect(parseCallerSuppliedSessionId(sessionId)).toEqual({
      kind: 'valid',
      sessionId,
    });
  });

  it('normalizes mixed case and treats nullish values as absent', () => {
    expect(
      parseCallerSuppliedSessionId('550E8400-E29B-41D4-A716-446655440000'),
    ).toEqual({
      kind: 'valid',
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
    });
    expect(parseCallerSuppliedSessionId(undefined)).toEqual({ kind: 'absent' });
    expect(parseCallerSuppliedSessionId(null)).toEqual({ kind: 'absent' });
  });

  // 【補足】拒否されるべき値: 文字列以外、nil UUID（全ゼロ、バージョン 0）、v6/v7 の UUID、
  // バリアントが RFC でないもの（4 つ目のブロック先頭が c）、内部用の '-agent-' 付き、パストラバーサル付き。
  it.each([
    '',
    42,
    false,
    {},
    [],
    '00000000-0000-0000-0000-000000000000',
    '01930000-0000-6000-a000-000000000001',
    '01930000-0000-7000-a000-000000000001',
    '550e8400-e29b-41d4-c716-446655440000',
    '550e8400-e29b-41d4-a716-446655440000-agent-a',
    '../../550e8400-e29b-41d4-a716-446655440000',
  ])('rejects caller value %j', (value) => {
    expect(parseCallerSuppliedSessionId(value)).toEqual({ kind: 'invalid' });
  });
});

describe('normalizeSessionIdForLookup', () => {
  it('lowercases caller-visible UUIDs', () => {
    expect(
      normalizeSessionIdForLookup('550E8400-E29B-41D4-A716-446655440000'),
    ).toBe('550e8400-e29b-41d4-a716-446655440000');
  });

  it.each([
    '550e8400-e29b-41d4-a716-446655440000-agent-WorkerA',
    'legacy-session-ID',
  ])('leaves internal or legacy ID %s unchanged', (sessionId) => {
    expect(normalizeSessionIdForLookup(sessionId)).toBe(sessionId);
  });
});

describe('isValidSessionId', () => {
  it('keeps internal Arena agent session IDs valid', () => {
    expect(
      isValidSessionId('550e8400-e29b-41d4-a716-446655440000-agent-arena_1'),
    ).toBe(true);
  });
});
