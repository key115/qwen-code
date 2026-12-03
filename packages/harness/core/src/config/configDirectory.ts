/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定ディレクトリ名（既定は `.qwen` などブランド依存）を
// 環境変数 `*_CONFIG_DIR_NAME` で上書きする際の検証と解決を行う。
// 主な呼び出し元:
//   - packages/harness/core/src/utils/paths.ts のモジュール初期化（CONFIG_DIR の決定）
//   - packages/harness/core/src/tools/filesystem-permissions/internal-path-deps.ts
// 不正な名前（パス区切り・予約名・`.git` 等の保護ディレクトリ）を受け付けると、
// 設定ファイルが想定外の場所に書かれたり VCS 管理ディレクトリを壊したりするため、例外で起動を止める。

// 【補足】resolveConfigDirectoryNames() への入力。rawValue は環境変数の生の値（未設定なら undefined）、
// envName はエラーメッセージ用の環境変数名、userDefault/projectDefault は上書きが無いときの既定名。
export interface ConfigDirectoryNameInput {
  rawValue: string | undefined;
  envName: string;
  userDefault: string;
  projectDefault: string;
}

export interface ConfigDirectoryNames {
  userConfigDirName: string;
  projectConfigDirName: string;
}

// 【補足】許可する文字は Unicode の文字（\p{L}）・数字（\p{N}）・結合文字（\p{M}）と `._ -` のみ。
// `/` や `\` を含められないので、ディレクトリ名に見せかけたパス（../ など）は拒否される。
// RESERVED_... は Windows の予約デバイス名（CON, NUL, COM1 など。拡張子付きも含む）を弾くための正規表現。
const MAX_CONFIG_DIRECTORY_NAME_LENGTH = 64;
const CONFIG_DIRECTORY_NAME_PATTERN = /^[\p{L}\p{N}\p{M}._ -]+$/u;
const RESERVED_CONFIG_DIRECTORY_NAME_PATTERN =
  /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const CONFIG_DIRECTORY_NAME_REQUIREMENTS =
  'must be a valid directory name after NFC normalization: 1-64 Unicode characters using letters, numbers, combining marks, ".", "_", "-", or internal spaces; it must not start or end with a space, end with ".", or use a reserved name';
const PROTECTED_CONFIG_DIRECTORY_NAMES = [
  '.git',
  '.svn',
  '.hg',
  '.vscode',
  '.idea',
  '.husky',
  '.github',
  'node_modules',
  'bower_components',
] as const;
// 【補足】`as const` で配列を読み取り専用のリテラル型タプルにしている（Java の不変リストに近い）。
// 大文字小文字を区別しないファイルシステム（macOS/Windows）を考慮し、比較用に小文字化した Set を作る。
const PROTECTED_CONFIG_DIRECTORY_NAMES_LOWER = new Set(
  PROTECTED_CONFIG_DIRECTORY_NAMES.map((name) => name.toLowerCase()),
);
const PROTECTED_CONFIG_DIRECTORY_NAME_REQUIREMENTS =
  `must not use protected directory name; protected names are ${PROTECTED_CONFIG_DIRECTORY_NAMES.join(', ')}`;

// 【補足】長さは UTF-16 単位（value.length）ではなくコードポイント数（Array.from）で数える。
// サロゲートペアの絵文字などを 1 文字として扱うため。
function isValidConfigDirectoryName(value: string): boolean {
  const codePointLength = Array.from(value).length;
  return (
    codePointLength >= 1 &&
    codePointLength <= MAX_CONFIG_DIRECTORY_NAME_LENGTH &&
    !value.startsWith(' ') &&
    !value.endsWith(' ') &&
    !value.endsWith('.') &&
    value !== '.' &&
    value !== '..' &&
    CONFIG_DIRECTORY_NAME_PATTERN.test(value) &&
    !RESERVED_CONFIG_DIRECTORY_NAME_PATTERN.test(value)
  );
}

// 【補足】処理の流れ:
//   1. 環境変数が未設定/空ならブランド既定名（ユーザー用・プロジェクト用で別々）を返す。
//   2. 値を NFC 正規化（macOS の NFD 表記揺れ対策）してから形式を検証し、不正なら Error を投げる。
//   3. 保護ディレクトリ名なら Error を投げる。
//   4. 上書き時はユーザー用・プロジェクト用の両方に同じ名前を使う。
export function resolveConfigDirectoryNames(
  input: ConfigDirectoryNameInput,
): ConfigDirectoryNames {
  if (input.rawValue === undefined || input.rawValue === '') {
    return {
      userConfigDirName: input.userDefault,
      projectConfigDirName: input.projectDefault,
    };
  }
  const value = input.rawValue.normalize('NFC');
  if (!isValidConfigDirectoryName(value)) {
    throw new Error(
      `${input.envName} ${CONFIG_DIRECTORY_NAME_REQUIREMENTS}; received ${JSON.stringify(input.rawValue)}`,
    );
  }
  if (PROTECTED_CONFIG_DIRECTORY_NAMES_LOWER.has(value.toLowerCase())) {
    throw new Error(
      `${input.envName} ${PROTECTED_CONFIG_DIRECTORY_NAME_REQUIREMENTS}; received ${JSON.stringify(input.rawValue)}`,
    );
  }

  return {
    userConfigDirName: value,
    projectConfigDirName: value,
  };
}
