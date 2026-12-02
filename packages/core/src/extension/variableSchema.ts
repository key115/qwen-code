/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能の設定ファイル（qwen-extension.json 等）内で `${extensionPath}` のように
// 埋め込める「変数」の定義（スキーマ）を置く。実際の置換処理は同ディレクトリの variables.ts
// （recursivelyHydrateStrings / hydrateString）が行い、ここの VARIABLE_SCHEMA のキーが使える変数名になる。
// CLAUDE_PLUGIN_ROOT は Claude Code 互換プラグインのための別名。

// 【補足】1 つの変数の定義（型・説明・既定値・必須か）。
export interface VariableDefinition {
  type: 'string';
  description: string;
  default?: string;
  required?: boolean;
}

export interface VariableSchema {
  [key: string]: VariableDefinition;
}

export interface LoadExtensionContext {
  extensionDir: string;
  workspaceDir?: string;
}

const PATH_SEPARATOR_DEFINITION = {
  type: 'string',
  description: 'The path separator.',
} as const;

// 【補足】`as const` を付けると、オブジェクトの各値がリテラル型・readonly として推論される。
// variables.ts では `keyof typeof VARIABLE_SCHEMA` でキー名の型を取り出し、置換に使う値の型を作っている。
// `'/'` と `pathSeparator` はどちらもパス区切り文字（Windows なら `\`、それ以外は `/`）。
export const VARIABLE_SCHEMA = {
  extensionPath: {
    type: 'string',
    description: 'The path of the extension in the filesystem.',
  },
  CLAUDE_PLUGIN_ROOT: {
    type: 'string',
    description: 'The path of the extension in the filesystem.',
  },
  workspacePath: {
    type: 'string',
    description: 'The absolute path of the current workspace.',
  },
  '/': PATH_SEPARATOR_DEFINITION,
  pathSeparator: PATH_SEPARATOR_DEFINITION,
} as const;
