/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Test cases for orphaned tool calls cleanup
 *
 * 日本語
 * 孤立したツール呼び出し（orphaned tool calls）の除去処理用のテストケース。
 */

// 【補足】このファイルの役割: OpenAI 形式（Chat Completions API）のメッセージ配列で、
// 「assistant の tool_calls に対応する tool 応答が無い」状態（孤立したツール呼び出し）を再現する
// テスト用フィクスチャ（入力データと期待値）を提供する。ファイル名は *Test.ts だが *.test.ts ではないため
// vitest のテスト対象にはならず、それ自体はテストを含まない。
// 対応する本番処理は packages/core/src/core/openaiContentGenerator/converter.ts の
// cleanOrphanedToolCalls()（OpenAI API は各 tool_call.id に対応する tool メッセージを要求し、
// 欠けていると 400 エラーになるため、送信前に履歴を整える）。
// 【推測】現時点ではリポジトリ内に import している箇所が見当たらず、過去のテストで使われていた
// 名残りの可能性がある。
// `as const` は文字列リテラル型（例: 'system'）に固定するための TypeScript 構文で、
// これにより role が string ではなく 'system' | 'user' ... のユニオン型として扱われる。

// 【補足】除去処理への入力。call_1〜call_3 の 3 つのツール呼び出しのうち、call_3 だけ tool 応答が無い。
export const createTestMessages = () => [
  // System message
  // システムメッセージ
  {
    role: 'system' as const,
    content: 'You are a helpful assistant.',
  },
  // User message
  // ユーザーメッセージ
  {
    role: 'user' as const,
    content: 'Please use a tool to help me.',
  },
  // Assistant message with tool calls (some will be orphaned)
  // ツール呼び出しを含む assistant メッセージ（一部は孤立する）
  {
    role: 'assistant' as const,
    content: 'I will help you with that.',
    tool_calls: [
      {
        id: 'call_1',
        type: 'function' as const,
        function: {
          name: 'search_web',
          arguments: '{"query": "test"}',
        },
      },
      {
        id: 'call_2',
        type: 'function' as const,
        function: {
          name: 'calculate',
          arguments: '{"expression": "2+2"}',
        },
      },
      {
        id: 'call_3', // This will be orphaned （これが孤立する）
        type: 'function' as const,
        function: {
          name: 'send_email',
          arguments: '{"to": "test@example.com"}',
        },
      },
    ],
  },
  // Tool response for call_1
  // call_1 に対するツール応答
  {
    role: 'tool' as const,
    tool_call_id: 'call_1',
    content: 'Search results: Found relevant information.',
  },
  // Tool response for call_2
  // call_2 に対するツール応答
  {
    role: 'tool' as const,
    tool_call_id: 'call_2',
    content: 'Calculation result: 4',
  },
  // Note: No tool response for call_3 (this creates the orphaned tool call issue)
  // 注: call_3 に対するツール応答は無い（これが孤立したツール呼び出しの問題を生む）

  // User continues conversation
  // ユーザーが会話を続ける
  {
    role: 'user' as const,
    content: 'Thank you, that was helpful.',
  },
];

// 【補足】除去後の期待値。call_3 だけが tool_calls から消え、それ以外のメッセージは変わらない。
export const expectedCleanedMessages = () => [
  // System message (unchanged)
  // システムメッセージ（変更なし）
  {
    role: 'system' as const,
    content: 'You are a helpful assistant.',
  },
  // User message (unchanged)
  // ユーザーメッセージ（変更なし）
  {
    role: 'user' as const,
    content: 'Please use a tool to help me.',
  },
  // Assistant message with only valid tool calls
  // 有効なツール呼び出しだけを残した assistant メッセージ
  {
    role: 'assistant' as const,
    content: 'I will help you with that.',
    tool_calls: [
      {
        id: 'call_1',
        type: 'function' as const,
        function: {
          name: 'search_web',
          arguments: '{"query": "test"}',
        },
      },
      {
        id: 'call_2',
        type: 'function' as const,
        function: {
          name: 'calculate',
          arguments: '{"expression": "2+2"}',
        },
      },
      // call_3 removed because it has no response
      // call_3 は応答が無いため削除される
    ],
  },
  // Tool responses (unchanged because they have corresponding calls)
  // ツール応答（対応する呼び出しがあるので変更なし）
  {
    role: 'tool' as const,
    tool_call_id: 'call_1',
    content: 'Search results: Found relevant information.',
  },
  {
    role: 'tool' as const,
    tool_call_id: 'call_2',
    content: 'Calculation result: 4',
  },
  // User message (unchanged)
  // ユーザーメッセージ（変更なし）
  {
    role: 'user' as const,
    content: 'Thank you, that was helpful.',
  },
];
