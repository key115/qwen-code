/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ファイル探索時のフィルタリング既定値と、拡張機能の整合性チェック
// （extension integrity）で使うファイル名・キーチェーン名の定数を集約する。
// DEFAULT_*_FILE_FILTERING_OPTIONS は packages/harness/core/src/config/config.ts の Config から参照され、
// メモリファイル（QWEN.md 等）探索と通常のファイル探索（@ 補完・検索ツール等）で既定値を使い分ける。
import { BRAND_IGNORE_FILE, BRAND_KEYCHAIN_PREFIX } from './brand.js';

// 【補足】ファイル探索のフィルタ設定。respectGitIgnore は .gitignore、respectBrandIgnore は
// .qwenignore（ブランド固有の除外ファイル）を尊重するか。customIgnoreFilePaths は追加の除外ファイル。
export interface FileFilteringOptions {
  respectGitIgnore: boolean;
  respectBrandIgnore: boolean;
  /** @deprecated Recursive @ completion no longer limits its candidate set. （再帰的な @ 補完は候補数をもう制限しない。互換のため残っているフィールド） */
  maxFileCount?: number;
  searchTimeout?: number;
  customIgnoreFilePaths: string[];
}

// For memory files
// メモリファイル用
// 【補足】メモリファイル探索では .gitignore を無視する（false）。git 管理外に置かれた
// QWEN.md なども読み込めるようにするため【推測】。
export const DEFAULT_MEMORY_FILE_FILTERING_OPTIONS: FileFilteringOptions = {
  respectGitIgnore: false,
  respectBrandIgnore: true,
  maxFileCount: 20000,
  searchTimeout: 5000,
  customIgnoreFilePaths: [],
};

// For all other files
// それ以外のすべてのファイル用
export const DEFAULT_FILE_FILTERING_OPTIONS: FileFilteringOptions = {
  respectGitIgnore: true,
  respectBrandIgnore: true,
  maxFileCount: 20000,
  searchTimeout: 5000,
  customIgnoreFilePaths: [],
};

// Generic exclusion file name (canonical name from brand.ts)
// 汎用の除外ファイル名（正式名は brand.ts で定義。既定は `.qwenignore`）
export const BRAND_IGNORE_FILE_NAME = BRAND_IGNORE_FILE;

// Extension integrity constants
// 拡張機能の整合性チェック用定数
// 【補足】整合性情報のファイル名・鍵ファイル名と、OS キーチェーンに秘密鍵を保存する際の
// サービス名/アカウント名。【推測】インストール済み拡張機能の改ざん検知に使う。
export const INTEGRITY_FILENAME = 'extension_integrity.json';
export const INTEGRITY_KEY_FILENAME = 'integrity.key';
export const KEYCHAIN_SERVICE_NAME = `${BRAND_KEYCHAIN_PREFIX}-extension-integrity`;
export const SECRET_KEY_ACCOUNT = 'secret-key';
