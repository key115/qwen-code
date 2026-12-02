/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/** Shared JSONC field editing, including comment preservation. */
// コメントを維持しながら JSONC のフィールドを編集する共通処理。
export {
  deleteCommentJsonProperty,
  getCommentJsonProperty,
  setCommentJsonProperty,
  toPlainJsonValue,
  type CommentJsonPath,
  type CommentedRecord,
} from '@qwen-code/resource';
