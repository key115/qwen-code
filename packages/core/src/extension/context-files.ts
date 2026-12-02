/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AGENT_CONTEXT_FILENAME,
  DEFAULT_CONTEXT_FILENAME,
} from '../utils/memory-constants.js';
import type { Extension } from './extensionManager.js';

// 【補足】このファイルの役割: 拡張機能（extension）がモデルへ渡すコンテキストファイル名
// （QWEN.md / AGENTS.md など）の一覧を決める小さなヘルパー。
// 呼び出し元: packages/core/src/extension/extensionManager.ts（拡張読み込み時に contextFiles を設定）、
// packages/cli/src/config/extension-file-watcher.ts（監視対象ファイルの決定）。

// 【補足】決定ルール（上から優先）:
//   1. 拡張の設定 `contextFileName` が指定されていればそれを使う（文字列なら 1 要素の配列に正規化）。
//   2. agent-plugins-v1 形式、または Qwen Code 以外（Claude / Gemini 等）から変換された拡張は
//      QWEN.md（DEFAULT_CONTEXT_FILENAME）のみ。
//   3. それ以外（Qwen Code ネイティブ拡張）は QWEN.md と AGENTS.md の両方。
// 【推測】他形式由来の拡張に AGENTS.md を読ませないのは、元のエコシステムでは
// AGENTS.md が別用途のファイルである可能性があり、意図せずコンテキストに混入するのを避けるため。
// `Pick<Extension, ...>` は TypeScript のユーティリティ型で、Extension 型から指定プロパティだけを
// 抜き出した型（Java ならそのフィールドだけを持つインターフェースを別途定義するイメージ）。
export function getExtensionContextFileNames(
  extension: Pick<Extension, 'config' | 'format' | 'installMetadata'>,
): string[] {
  const configured = extension.config.contextFileName;
  if (configured && configured.length !== 0) {
    return Array.isArray(configured) ? configured : [configured];
  }

  const origin = extension.installMetadata?.originSource;
  if (
    extension.format === 'agent-plugins-v1' ||
    (origin && origin !== 'QwenCode')
  ) {
    return [DEFAULT_CONTEXT_FILENAME];
  }
  return [DEFAULT_CONTEXT_FILENAME, AGENT_CONTEXT_FILENAME];
}
