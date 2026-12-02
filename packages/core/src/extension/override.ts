/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能の有効/無効をディレクトリ（ワークスペースパス）単位で指定する
// 「上書きルール（override）」の表現と照合。ルールは文字列で保存される:
//   "/home/me/proj/"   → そのディレクトリだけで有効
//   "!/home/me/proj/*" → そのディレクトリ以下（サブディレクトリ含む）で無効（先頭 `!` が無効、末尾 `*` が配下全体）
// 主な利用箇所: extension-store.ts の setLegacyPathActivation() / clearWorkspaceActivation() など
// （旧形式のパスルール legacyPathRules の読み書き）、extensionManager.ts（fromFileRule() でルールを復元して判定）。

// 【補足】拡張機能 1 つ分の上書きルール（文字列）のリスト。
export interface ExtensionEnablementConfig {
  overrides: string[];
}

// 【補足】拡張機能名 → ルール設定 のマップ。`[extensionName: string]` はインデックスシグネチャで、
// 任意の文字列キーを持てるオブジェクト型を表す（Java の Map<String, ...> に相当）。
export interface AllExtensionsEnablementConfig {
  [extensionName: string]: ExtensionEnablementConfig;
}

// 【補足】上書きルール 1 件。baseRule は先頭・末尾を `/` で囲んだパス、isDisable は無効化ルールか、
// includeSubdirs はサブディレクトリにも適用するか。
// constructor の引数に `public` を付けると同名のフィールドが自動で作られる（パラメータプロパティ）。
export class Override {
  constructor(
    public baseRule: string,
    public isDisable: boolean,
    public includeSubdirs: boolean,
  ) {}

  // 【補足】ユーザー入力（`!` 付き可のパス）とサブディレクトリ適用フラグからルールを作る。パスは / で囲んで正規化。
  static fromInput(inputRule: string, includeSubdirs: boolean): Override {
    const isDisable = inputRule.startsWith('!');
    let baseRule = isDisable ? inputRule.substring(1) : inputRule;
    baseRule = ensureLeadingAndTrailingSlash(baseRule);
    return new Override(baseRule, isDisable, includeSubdirs);
  }

  // 【補足】保存済みのルール文字列（output() の形式）を復元する。末尾 `*` を includeSubdirs に変換する。
  static fromFileRule(fileRule: string): Override {
    const isDisable = fileRule.startsWith('!');
    let baseRule = isDisable ? fileRule.substring(1) : fileRule;
    const includeSubdirs = baseRule.endsWith('*');
    baseRule = includeSubdirs
      ? baseRule.substring(0, baseRule.length - 1)
      : baseRule;
    return new Override(baseRule, isDisable, includeSubdirs);
  }

  // 【補足】同じパスに対して適用範囲か有効/無効が異なるルールを「衝突」とみなす。
  conflictsWith(other: Override): boolean {
    if (this.baseRule === other.baseRule) {
      return (
        this.includeSubdirs !== other.includeSubdirs ||
        this.isDisable !== other.isDisable
      );
    }
    return false;
  }

  isEqualTo(other: Override): boolean {
    return (
      this.baseRule === other.baseRule &&
      this.includeSubdirs === other.includeSubdirs &&
      this.isDisable === other.isDisable
    );
  }

  asRegex(): RegExp {
    return globToRegex(`${this.baseRule}${this.includeSubdirs ? '*' : ''}`);
  }

  // 【補足】parent がサブディレクトリ適用ルールで、このルールのパスがその範囲内にあれば true。
  isChildOf(parent: Override) {
    if (!parent.includeSubdirs) {
      return false;
    }
    return parent.asRegex().test(this.baseRule);
  }

  // 【補足】保存用の文字列に戻す（fromFileRule() の逆変換）。
  output(): string {
    return `${this.isDisable ? '!' : ''}${this.baseRule}${this.includeSubdirs ? '*' : ''}`;
  }

  matchesPath(path: string) {
    return this.asRegex().test(path);
  }
}

const ensureLeadingAndTrailingSlash = function (dirPath: string): string {
  // Normalize separators to forward slashes for consistent matching across platforms.
  // 区切り文字をスラッシュ（/）に正規化し、プラットフォーム間で一貫した照合ができるようにする。
  let result = dirPath.replace(/\\/g, '/');
  if (result.charAt(0) !== '/') {
    result = '/' + result;
  }
  if (result.charAt(result.length - 1) !== '/') {
    result = result + '/';
  }
  return result;
};

/**
 * Converts a glob pattern to a RegExp object.
 * This is a simplified implementation that supports `*`.
 *
 * 日本語
 * glob パターンを RegExp オブジェクトに変換する。`*` だけをサポートする簡易実装。
 * 【補足】例: `/a/b/*` → `^/a/b(/.*)?$`（/a/b 自身と、その配下すべてに一致）。
 * `/a/b/`（* なし）→ `^/a/b/$`（完全一致のみ）。
 *
 * @param glob The glob pattern to convert.（変換する glob パターン）
 * @returns A RegExp object.（RegExp オブジェクト）
 */
function globToRegex(glob: string): RegExp {
  const regexString = glob
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&') // Escape special regex characters （正規表現の特殊文字をエスケープ）
    .replace(/(\/?)\*/g, '($1.*)?'); // Convert * to optional group （* を省略可能なグループに変換）

  return new RegExp(`^${regexString}$`);
}
