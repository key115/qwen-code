/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ビジョンブリッジ（vision bridge。テキスト専用のメインモデルに代わって、画像を
// 画像対応モデルで説明文に変換する仕組み）で使う上限値の定数。
// 利用箇所: packages/core/src/services/visionBridge/image-capability.ts、image-part-utils.ts、
// vision-bridge-service.ts、および packages/core/src/utils/fileUtils.ts（PDF をページ画像化する際の 1 回あたりのページ数上限）。

// 【補足】1 ターンでビジョンブリッジに渡す画像の最大枚数。これを超える分は切り捨てられる。
export const VISION_BRIDGE_MAX_IMAGES = 4;

/**
 * Conservative cap on a single image part's base64 payload before the vision
 * bridge refuses it. Measured on the inline base64 string, which is what ACP
 * transports over the wire.
 *
 * 日本語
 * ビジョンブリッジが拒否するまでの、画像 Part 1 つあたりの base64 データサイズの控えめな上限（約 9.9 MiB）。
 * ACP が通信路で実際に運ぶのはインラインの base64 文字列なので、その文字列の長さで測る。
 * 【補足】【推測】多くの API の 10 MB 制限に余裕を持たせた値と思われる。
 */
export const VISION_BRIDGE_MAX_IMAGE_BASE64_BYTES = Math.floor(
  9.9 * 1024 * 1024,
);
