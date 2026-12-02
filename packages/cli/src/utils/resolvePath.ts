/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { expandHomeDir } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: 設定値などのパス文字列の先頭 `~` をホームディレクトリに展開する薄いラッパー。
// 実処理は core の expandHomeDir() に委譲している。CLI 側の呼び出し元（packages/cli/src/config/config.ts、
// packages/cli/src/services/voice-keyterms.ts、packages/cli/src/services/web-shell-brand.ts）が
// core の実装に直接依存しないための窓口になっている【推測】。
export function resolvePath(p: string): string {
  return expandHomeDir(p);
}
