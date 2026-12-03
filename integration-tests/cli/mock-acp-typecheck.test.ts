/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 統合テストで使うモック ACP（Agent Client Protocol）エージェントの形が、
// `@agentclientprotocol/sdk` の Agent インターフェースの必須メソッドに型レベルで適合していることを確かめるテスト。
// 実質的な検証は TypeScript の型チェック（tsc）時に行われ、SDK のメソッドシグネチャや戻り値の型が変わると
// ここがコンパイルエラーになって気付ける。実行時の expect は形式的なもの。
import { describe, it, expect } from 'vitest';
import type { Agent } from '@agentclientprotocol/sdk';

describe('mock ACP agent type compliance', () => {
  it('satisfies required Agent interface methods', () => {
    // 【補足】`Pick<Agent, 'a' | 'b'>` は Agent 型から指定したメソッドだけを抜き出したユーティリティ型。
    // `'end_turn' as const` は文字列を string ではなくリテラル型 'end_turn' として扱わせ、stopReason のユニオン型に適合させる。
    // `import type` で読み込んだ型は実行時には消える（Java のインターフェースと違い、型情報は実行時に存在しない）。
    const _typeCheck: Pick<
      Agent,
      'initialize' | 'authenticate' | 'newSession' | 'prompt' | 'cancel'
    > = {
      initialize: async () => ({
        protocolVersion: '',
        agentInfo: { name: '', version: '' },
        authMethods: [],
        agentCapabilities: {},
      }),
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: '' }),
      prompt: async () => ({ stopReason: 'end_turn' as const }),
      cancel: async () => {},
    };
    expect(_typeCheck).toBeDefined();
  });
});
