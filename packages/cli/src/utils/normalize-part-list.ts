/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part, PartListUnion } from '@google/genai';

/**
 * Normalizes various part list formats into a consistent Part[] array.
 *
 *
 * 日本語
 * さまざまなパーツ一覧の形式を Part[] に統一する。
 * @param parts - Input parts in various formats (string, Part, Part[], or null)
 *
 * さまざまな形式の入力（string、Part、Part[] または null）
 * @returns Normalized array of Part objects
 *
 * 正規化した Part オブジェクトの配列
 */
export function normalizePartList(parts: PartListUnion | null): Part[] {
  if (!parts) {
    return [];
  }

  if (typeof parts === 'string') {
    return [{ text: parts }];
  }

  if (Array.isArray(parts)) {
    return parts.map((part) =>
      typeof part === 'string' ? { text: part } : (part as Part),
    );
  }

  return [parts as Part];
}
