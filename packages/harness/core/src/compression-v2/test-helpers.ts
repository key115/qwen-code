/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Test helpers for constructing runtime Message objects in compression-v2 tests.
 *
 * These replace the old flat `{ role, content }` pattern with properly typed
 * `UserMessage` and `AssistantMessage` objects.
 *
 * 日本語
 * compression-v2 のテストで実行時の Message オブジェクトを組み立てるためのテスト用ヘルパー。
 *
 * 旧来のフラットな `{ role, content }` パターンを、正しく型付けされた
 * `UserMessage` / `AssistantMessage` オブジェクトに置き換えるもの。
 * 【補足】このファイルの役割: テスト専用（本番コードからは使わない）。cleanup.test.ts、pipeline-order.test.ts、
 * boundary.test.ts など compression-v2 配下の多数のテストから import される。
 */

import { randomUUID } from 'node:crypto';
import type {
  UserMessage,
  AssistantMessage,
  ContentBlockParam,
  ContentBlock,
} from '../protocol/transcript/message.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';

// 【補足】makeAssistant が生成するメッセージ ID（msg-test-N）を一意にするためのモジュール内カウンター。
let counter = 0;

/**
 * Create a test UserMessage with content blocks.
 * （content ブロックを持つテスト用 UserMessage を作る。options で要約・メタ等のフラグを指定できる。）
 */
export function makeUser(
  content: ContentBlockParam[] | string,
  options?: {
    timestamp?: string;
    isCompactSummary?: boolean;
    isMeta?: boolean;
    isVisibleInTranscriptOnly?: boolean;
  },
): UserMessage {
  return {
    type: 'user',
    uuid: randomUUID(),
    timestamp: options?.timestamp ?? new Date().toISOString(),
    message: {
      role: 'user',
      content,
    },
    isCompactSummary: options?.isCompactSummary,
    isMeta: options?.isMeta,
    isVisibleInTranscriptOnly: options?.isVisibleInTranscriptOnly,
  };
}

/**
 * Create a test AssistantMessage with content blocks.
 * （content ブロックを持つテスト用 AssistantMessage を作る。usage は cloneUsage() による空の使用量。）
 */
export function makeAssistant(
  content: ContentBlock[],
  options?: { timestamp?: string },
): AssistantMessage {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    timestamp: options?.timestamp ?? new Date().toISOString(),
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: `msg-test-${++counter}`,

      model: 'test-model',
      stop_reason: 'end_turn',

      usage: cloneUsage(),
      content,
    },
  };
}
