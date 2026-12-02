/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Vision-bridge capability advertisement for ACP initialize responses.
 *
 * Boolean flags describe backend-handled behavior for ACP hosts; numeric
 * thresholds track the same constants enforced by the vision bridge.
 *
 * Placed in `agentCapabilities._meta.imageCapability` of the ACP
 * `initialize` response on both stdio and HTTP paths.
 *
 * 日本語
 * ACP（Agent Client Protocol）の initialize 応答で通知する、Vision Bridge の画像処理能力。
 *
 * 真偽値フラグは ACP ホストに対して「バックエンド側で処理される振る舞い」を表し、
 * 数値の閾値は Vision Bridge が実際に適用しているのと同じ定数を反映する。
 *
 * stdio 経路と HTTP 経路の両方で、ACP `initialize` 応答の
 * `agentCapabilities._meta.imageCapability` に格納される。
 */
// 【補足】このファイルの役割: ACP クライアント（IDE 等）に「このエージェントは画像を
// どう扱えるか」を宣言する定数を提供する。主な利用箇所は
// packages/cli/src/acp-integration/acpAgent.ts（stdio 経路）と
// packages/cli/src/serve/acp-http/dispatch.ts（HTTP 経路）の initialize 応答組み立て。
// 閾値は utils/vision-bridge-constants.ts の定数をそのまま参照するため、
// 実装側の上限を変えると宣言値も自動的に追従する（二重管理を避ける設計）。
import {
  VISION_BRIDGE_MAX_IMAGE_BASE64_BYTES,
  VISION_BRIDGE_MAX_IMAGES,
} from '../../utils/vision-bridge-constants.js';

// 【補足】Object.freeze はオブジェクトを実行時に変更不可にする（Java の
// Collections.unmodifiableMap に近い）。プロパティ値の型も推論されるため、
// 別途 interface を定義していない。
export const IMAGE_CAPABILITY = Object.freeze({
  /** Text-only active models are handled by the vision bridge when configured. （設定されていれば、アクティブなモデルがテキスト専用でも Vision Bridge が画像を処理する。） */
  autoHandlesWrongModel: true,
  /** Current per-image inline base64 payload cap, in bytes. （画像 1 枚あたりのインライン base64 ペイロード上限（バイト）。） */
  maxBytes: VISION_BRIDGE_MAX_IMAGE_BASE64_BYTES,
  /** Current max images processed per turn. （1 ターンで処理する画像の最大枚数。） */
  maxImagesPerTurn: VISION_BRIDGE_MAX_IMAGES,
});
