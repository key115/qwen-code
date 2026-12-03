/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  EDIT_PARAM_NEW_STRING,
  EDIT_PARAM_OLD_STRING,
  EDIT_PARAM_REPLACE_ALL,
  PARAM_FILE_PATH,
} from './base-declarations.js';

// 【補足】このファイルの役割:
// Edit ツール（文字列置換によるファイル編集）の引数を定義する JSON Schema。
// tools/edit.ts の EditTool がこれをスプレッドして（`...EDIT_PARAMETER_SCHEMA`）自分のパラメータスキーマにする。
// - file_path: 編集対象ファイルの絶対パス
// - old_string: 置換前の文字列（ファイル内で一意に特定できる必要がある。一意性の検証は edit.ts 側）
// - new_string: 置換後の文字列（old_string と同じだとエラー）
// - replace_all: true なら一致箇所をすべて置換（既定は false = 1 か所だけ）
// additionalProperties: false により、未定義のキーを LLM が送ると検証エラーになる。

export const EDIT_PARAMETER_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  type: 'object',
  properties: {
    [PARAM_FILE_PATH]: {
      description: 'The absolute path to the file to modify',
      type: 'string',
    },
    [EDIT_PARAM_OLD_STRING]: {
      description: 'The text to replace',
      type: 'string',
    },
    [EDIT_PARAM_NEW_STRING]: {
      description: 'The replacement text (must differ from old_string)',
      type: 'string',
    },
    [EDIT_PARAM_REPLACE_ALL]: {
      description: 'Replace every occurrence of old_string (default false)',
      default: false,
      type: 'boolean',
    },
  },
  required: [PARAM_FILE_PATH, EDIT_PARAM_OLD_STRING, EDIT_PARAM_NEW_STRING],
  additionalProperties: false,
};
