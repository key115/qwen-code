/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for searching for images.
 *
 * Reaches outside the session and has no finer key than its own name: asks
 * once, and the prompt offers to allow the tool from then on.
 *
 * 日本語
 * 画像検索の権限チェック。
 *
 * セッションの外に作用し、ツール名より細かいキーを持たない: 一度確認を求め、プロンプトでは
 * 以後このツールを許可する選択肢を提案する。
 *
 * 【補足】このファイルの役割: ImageSearch ツール用のチェッカーを askWithSelfAllowChecker()
 * （rule-precedence.ts）で作る。checker-registry.ts で登録される。
 */

import {
  askWithSelfAllowChecker,
  type HostToolChecker,
} from '../rule-precedence.js';

export function createImageSearchToolChecker(
  toolName: string,
): HostToolChecker {
  return askWithSelfAllowChecker(
    toolName,
    'Allow searching for images?',
    'image_search.no_rule.ask',
  );
}
