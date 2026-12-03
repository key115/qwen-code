/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MessageStamp } from './message-stamp.js';

/**
 * Stamp for constructing a {@link Turn} aggregate from external data.
 *
 * All fields are optional so that callers with partial data can still
 * construct a Session projection. When {@link messages} are supplied they
 * are grouped using the same rules as transcript projection.
 *
 * 日本語
 * 外部データから Turn 集約を組み立てるためのスタンプ。
 *
 * 部分的なデータしか持たない呼び出し側でも Session の射影を作れるよう、全フィールドを任意にしている。
 * messages が渡された場合は、トランスクリプトからの射影と同じ規則でグループ化される。
 *
 * 【補足】このファイルの役割: factory/turn-factory.ts への入力型。SessionStamp.turns の要素として使われる。
 */
export interface TurnStamp {
  readonly promptId?: string;
  readonly sessionId?: string;
  readonly requestSetId?: string;
  readonly promptText?: string;
  readonly inputMode?: 'prompt' | 'bash';
  readonly agentId?: string;
  readonly messages?: readonly MessageStamp[];
}
