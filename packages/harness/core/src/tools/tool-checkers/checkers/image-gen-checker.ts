/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for generating an image.
 *
 * The baseline has no permission self-check for this tool, so this aligns
 * with it: absent a rule the call runs silently. Rules still apply, so a user
 * can deny or ask for it.
 *
 * 日本語
 * 画像生成の権限チェック。
 *
 * 基準となる実装（baseline）はこのツールに権限の自己チェックを持たないので、それに合わせる:
 * ルールがなければ確認なしで実行する。ルールは適用されるので、ユーザーは deny や ask を指定できる。
 *
 * 【補足】このファイルの役割: ImageGen ツール用のチェッカーを alwaysAllowChecker() で作る。
 * checker-registry.ts で登録される。
 */

import { alwaysAllowChecker, type HostToolChecker } from '../rule-precedence.js';

export function createImageGenToolChecker(toolName: string): HostToolChecker {
  return alwaysAllowChecker(toolName, 'image_gen_default.allow');
}
