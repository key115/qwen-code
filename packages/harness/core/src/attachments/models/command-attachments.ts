/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BaseAttachment } from './base-attachment.js';
import type { AttachmentData } from '../types.js';
import type { ModelStreamUserContent, ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import { wrapContentByOrigin } from '../../input/origin-content-wrapping.js';
import { deriveOrigin } from '../../input/origin-content-wrapping.js';

// 【補足】このファイルの役割:
// - キュー済みコマンド（エージェントの処理中に外部から届いた入力）を表す
//   QueuedCommandAttachment を定義する。
// - 生成元: attachments/get-attachments.ts の buildQueuedCommandAttachments()
//   （画像のリサイズ・アップロード済みの prompt を受け取る）。
// - toUserMessages() では、発信元（origin）に応じて本文を包み直し（wrapContentByOrigin）、
//   ユーザー本人以外からのメッセージであることをモデルが区別できるようにする。

/**
 * A command queued for the agent from an external source (SDK, /loop, Bridge).
 * Normalized as a user message containing the command text.
 *
 * 图片输入直接使用标准模型输入内容块。
 *
 * 日本語
 * 外部ソース（SDK、/loop、Bridge）からエージェント向けにキューされたコマンド。
 * コマンドのテキストを含む user メッセージとして正規化される。
 *
 * （中国語部分の訳）画像入力は標準のモデル入力コンテンツブロックをそのまま使う。
 */
export class QueuedCommandAttachment extends BaseAttachment {
  readonly type = 'queued_command' as const;
  /** Command text or rich content blocks (e.g. with inlined images). （コマンドのテキスト、またはリッチなコンテンツブロック（インライン画像付きなど）） */
  declare prompt: ModelStreamUserContent;
  /** UI-only preview for internal peer messages; ignored by normalization. （内部のピアメッセージ用の UI 専用プレビュー。正規化では無視される） */
  declare displaySummary?: string;
  /** UI-only teammate color; ignored by normalization. （UI 専用のチームメイト表示色。正規化では無視される） */
  declare displayColor?: string;
  /** Image paste IDs for UI rendering (not used in normalization). （UI 描画用の貼り付け画像 ID（正規化では使わない）） */
  declare imagePasteIds?: number[];
  declare source_uuid?: string;
  declare commandMode?: string;
  /** Origin metadata (serialised as string for backward compat, or MessageOrigin object). （発信元のメタデータ。後方互換のための文字列、または MessageOrigin オブジェクト） */
  // 【補足】`import('...').MessageOrigin` は型だけをその場で参照するインポート型（import type の
  // インライン版）。実行時の import は発生しない。
  declare origin?: string | import('../../input/types.js').MessageOrigin;
  declare isMeta?: boolean;
  declare isUserDecision?: boolean;

  constructor(data: AttachmentData<QueuedCommandAttachment>) {
    super(data);
  }

  // 【補足】deriveOrigin() で origin / commandMode などから実際の発信元を求め、
  // wrapContentByOrigin() で必要なら「ユーザー以外からのメッセージ」等の前置きを付ける
  // （midTurn: true はターン途中に届いたことを示す）。文字列なら text ブロック 1 つに包む。
  override toUserMessages(): ModelStreamUserMessage[] {
    const wrapped = wrapContentByOrigin(this.prompt, deriveOrigin(this), {
      midTurn: true,
    });
    return [{
      role: 'user',
      content: typeof wrapped === 'string' ? [{ type: 'text', text: wrapped }] : wrapped,
    }];
  }
}
