/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Leaf module for the omni delivery activation check, split out of
 * `omni/index.ts` so lightweight consumers (system-prompt assembly in
 * client.ts, media-guidance.ts) can evaluate the gate without statically
 * pulling in the whole delivery pipeline (storage, upload, ffmpeg,
 * policy orchestrator).
 *
 * 日本語
 * omni 配信（delivery）を有効化するかどうかの判定だけを切り出した末端（leaf）モジュール。
 * `omni/index.ts` から分離してあるので、軽量な利用側（client.ts でのシステムプロンプト
 * 組み立てや media-guidance.ts）が、配信パイプライン全体（storage、upload、ffmpeg、
 * ポリシーオーケストレーター）を静的 import で引き込まずにゲートを評価できる。
 */

// 【補足】このファイルの役割: 「omni 配信パイプライン（マルチモーダル入力を DashScope へ
// アップロードして URL 参照でモデルに渡す仕組み）」を使ってよいかを判定する
// isOmniDeliveryActive() を提供する。
// 主な呼び出し元:
//   - packages/core/src/utils/fileUtils.ts（ファイル読み込み時に omni 経路へ分岐するか）
//   - packages/core/src/omni/media-guidance.ts / tool-result-media.ts / reactive-degrade.ts
//   - packages/cli/src/ui/hooks/atCommandProcessor.ts（@URL 参照の処理）
// false の場合は omni 導入前の「インライン（base64 埋め込み）」挙動にフォールバックする。

import type { Config } from '../config/config.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { getEffectiveOmniUploadConfig } from './upload-config.js';

const debugLogger = createDebugLogger('omni:delivery-gate');

/**
 * Gate for the omni delivery path. All conditions must hold:
 *
 * 1. omni enabled (settings or QWEN_CODE_ENABLE_OMNI=1);
 * 2. trusted workspace (the pipeline writes .qwen/omni/ and uploads
 *    workspace bytes off-machine);
 * 3. a resolved DashScope upload channel, either explicitly separated from
 *    inference or inherited from the legacy static DashScope inference
 *    configuration.
 *
 * Any failed condition falls back to the pre-omni inline behavior.
 * Modality support is checked by the caller (fileUtils) alongside the
 * existing modality gate.
 *
 * 日本語
 * omni 配信経路のゲート。以下の条件をすべて満たす必要がある:
 *
 * 1. omni が有効であること（設定、または環境変数 QWEN_CODE_ENABLE_OMNI=1）。
 * 2. 信頼済みワークスペースであること（パイプラインは .qwen/omni/ に書き込み、
 *    ワークスペースのバイト列をマシン外へアップロードするため）。
 * 3. DashScope のアップロードチャネルが解決できていること。推論設定と明示的に分離された
 *    ものか、従来の静的な DashScope 推論設定から引き継いだもののいずれか。
 *
 * どれか 1 つでも満たさなければ、omni 導入前のインライン挙動にフォールバックする。
 * モダリティ（画像・音声・動画など）の対応可否は、呼び出し側（fileUtils）が既存の
 * モダリティゲートと合わせてチェックする。
 */
export function isOmniDeliveryActive(config: Config): boolean {
  // Optional calls so stub Configs in tests (and embedders constructing
  // partial configs) don't need the omni accessors to process files.
  // テスト用のスタブ Config（や部分的な Config を組み立てる埋め込み利用者）が
  // omni 用アクセサを実装していなくてもファイル処理できるよう、オプショナル呼び出しにしている。
  // 【補足】`config.isOmniEnabled?.()` はメソッドが undefined なら呼ばずに undefined を返す
  // （オプショナルチェーン）。Java ならメソッド存在チェック＋null チェックに相当する。
  // 信頼フォルダ判定は `=== false` で比較しているので、未実装（undefined）の場合は信頼扱いで通過する。
  if (!config.isOmniEnabled?.()) return false;
  if (config.isTrustedFolder?.() === false) {
    debugLogger.debug('omni delivery inactive: untrusted workspace');
    return false;
  }
  // 【補足】アップロード先（DashScope の API キー・エンドポイント等）が解決できなければ
  // URL 参照で渡すことができないため、omni 配信は使わない。
  if (!getEffectiveOmniUploadConfig(config)) {
    debugLogger.debug(
      'omni delivery inactive: no usable DashScope upload configuration',
    );
    return false;
  }
  return true;
}
