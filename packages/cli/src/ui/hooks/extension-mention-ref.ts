/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 入力欄で `@` を打ったときの補完候補に「拡張機能（extension）」を
// 出すための関数を提供する。参照文字列の組み立て・解析ロジック本体は utils/extension-mention.ts にあり、
// ここではそれを再 export しつつ、補完候補（Suggestion）への変換を担当する。
// 主な呼び出し元: ui/hooks/useAtCompletion.ts（@ 補完）。

import type { Config } from '@qwen-code/qwen-code-core';
import {
  MAX_SUGGESTIONS_TO_SHOW,
  type Suggestion,
} from '../utils/suggestions.js';
import { t } from '../../i18n/index.js';
export {
  EXTENSION_REF_PREFIX,
  parseExtensionRef,
  buildExtensionRef,
  matchExtensionByRef,
  sanitizeDisplayText,
  buildExtensionContextText,
} from '../../utils/extension-mention.js';
import {
  buildExtensionRef,
  sanitizeDisplayText,
} from '../../utils/extension-mention.js';

/**
 * Returns autocomplete suggestions for extensions matching the given pattern.
 * Unlike MCP server suggestions (which require a non-empty pattern to avoid
 * flooding), extensions show on bare `@` because their count is typically small.
 *
 * 日本語
 * 指定パターンに一致する拡張機能の補完候補を返す。
 * MCP サーバーの候補（候補が溢れないよう空でないパターンを必須とする）とは異なり、
 * 拡張機能は通常数が少ないため、`@` だけ入力した段階でも表示する。
 *
 * 【補足】処理の流れ:
 * 1. config 未設定、または信頼されていないフォルダ（isTrustedFolder() === false）なら空配列。
 *    `?.()` はメソッドが存在しない場合に呼び出しを省略するオプショナルチェーン。
 * 2. 表示名を sanitizeDisplayText で無害化（制御文字等を除去）し、空になったら name にフォールバック。
 * 3. 表示名または name に部分一致するものを残し、前方一致を優先、次に辞書順でソート。
 * 4. 上位 MAX_SUGGESTIONS_TO_SHOW 件を Suggestion 形式に変換。value は `extension:<name>` 形式の参照文字列。
 *    `'extension' as const` はリテラル型として固定するための指定（string に広がらないようにする）。
 */
export function getExtensionSuggestions(
  config: Config | undefined,
  pattern: string,
): Suggestion[] {
  if (!config) return [];
  if (config.isTrustedFolder?.() === false) return [];
  const extensions = config.getActiveExtensions?.() ?? [];
  if (extensions.length === 0) return [];

  const query = pattern.toLowerCase();
  return extensions
    .map((ext) => ({
      ext,
      safeLabel: sanitizeDisplayText(ext.displayName || ext.name) || ext.name,
    }))
    .filter(({ safeLabel, ext }) => {
      const label = safeLabel.toLowerCase();
      const name = ext.name.toLowerCase();
      return label.includes(query) || name.includes(query);
    })
    .sort((a, b) => {
      const aName = a.safeLabel.toLowerCase();
      const bName = b.safeLabel.toLowerCase();
      const aPrefix = aName.startsWith(query) ? 0 : 1;
      const bPrefix = bName.startsWith(query) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      return aName.localeCompare(bName);
    })
    .slice(0, MAX_SUGGESTIONS_TO_SHOW)
    .map(({ ext, safeLabel }) => ({
      label: safeLabel,
      value: buildExtensionRef(ext.name),
      description: ext.config.description
        ? (sanitizeDisplayText(ext.config.description) ?? undefined)
        : undefined,
      sourceBadge: t('Extension'),
      isDirectory: false,
      category: 'extension' as const,
    }));
}
