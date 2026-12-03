/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../protocol/transcript/message.js';
import { isEnvironmentMessage } from './models/environment-attachment.js';
import { isSessionContextMessage } from './models/session-context-attachment.js';

// 【補足】このファイルの役割: トランスクリプト中の「コンテキスト添付メッセージ」
// （環境情報 environment / セッションコンテキスト session-context の添付）かどうかを判定する。
// 主な呼び出し元:
//   - event-bus/llm/request-preparation.ts（リクエスト組み立て時に該当メッセージだけを抽出）
//   - agents/run-agent.ts（フォーク型サブエージェントに親のコンテキスト添付だけを引き継ぐ）

// 【補足】`import type` は型情報のみの import で、コンパイル後の JS からは消える
// （実行時の依存を生まない）。Java には直接対応する構文がない TypeScript 固有の仕組み。

/** Structured baselines whose rendered text already belongs to a fork prefix. （描画済みテキストがすでにフォークのプレフィックス（共有される先頭部分）に含まれている、構造化されたベースライン情報。） */
export function isContextAttachmentMessage(message: Message): boolean {
  return isEnvironmentMessage(message) || isSessionContextMessage(message);
}
