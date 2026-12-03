/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: compression-v2 内で共有する定数置き場。
// 現在は post-compact-finalize.ts が、圧縮後に復元したファイル内容のテキストを組み立てる／
// 読み戻す（パスを取り出す）際の行頭プレフィックスとして使う。
/** Shared prefix used when serialising and deserialising restored file paths. （復元したファイルパスをシリアライズ／デシリアライズする際に共有するプレフィックス。） */
export const RESTORED_FILE_PATH_PREFIX = 'Path: ';
