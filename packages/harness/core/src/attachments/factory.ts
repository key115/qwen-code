/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Factory function for creating AttachmentMessage instances.
 *
 * createAttachmentMessage() is the ONLY way to create AttachmentMessages.
 * It adds uuid and timestamp automatically.
 *
 * 日本語
 * AttachmentMessage インスタンスを生成するファクトリ関数。
 *
 * createAttachmentMessage() は AttachmentMessage を生成する唯一の手段であり、
 * uuid とタイムスタンプを自動的に付与する。
 *
 * 【補足】このファイルの役割: Attachment（添付情報のドメインオブジェクト）を、トランスクリプトに
 * 保存・送出できる AttachmentMessage（type: 'attachment' のプレーンオブジェクト）へ変換する。
 * 主な呼び出し元: event-bus/conversation/submit.ts、event-bus/llm/request-preparation.ts、
 * compression-v2/post-compact-finalize.ts（圧縮後の添付の再注入）など。
 */

import { randomUUID } from 'node:crypto';
import type { Attachment, AttachmentMessage } from './types.js';

/**
 * Create an AttachmentMessage wrapping the given attachment.
 *
 * This is the sole factory for AttachmentMessage objects. The uuid is
 * cryptographically random and the timestamp is the current UTC time.
 *
 * 日本語
 * 指定された添付（attachment）を包む AttachmentMessage を作成する。
 *
 * AttachmentMessage オブジェクトを作る唯一のファクトリ。uuid は暗号論的に安全な
 * 乱数で生成し、タイムスタンプは現在の UTC 時刻とする。
 *
 * 【補足】処理の流れ:
 *   1. attachment.prepareForTranscript() で保存用の形に整える（添付の種類ごとに実装）。
 *   2. toTranscript() でシリアライズ可能なプレーンデータに変換して attachment フィールドに入れる。
 *   3. randomUUID()（node:crypto）と ISO 8601 形式の現在時刻を付与する。
 */
export function createAttachmentMessage(
  attachment: Attachment,
): AttachmentMessage {
  const prepared = attachment.prepareForTranscript();
  return {
    type: 'attachment',
    attachment: prepared.toTranscript(),
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
  };
}
