/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_ENV_PREFIX } from '@qwen-code/core';
import { normalizePermissionModeValue } from './permissionMode.js';

// 【補足】このファイルの役割: CLI 引数を環境変数（QWEN_MODEL など、接頭辞はブランドごとの
// BRAND_ENV_PREFIX）で補う小さなユーティリティ群。commands/index.ts の引数前処理と
// interactiveProjectRuntime.ts（プロジェクト切り替え時の再構築）から使われる。
// 「明示的に指定された CLI 引数が常に優先され、未指定のときだけ環境変数で埋める」が基本方針。

// 【補足】環境変数を前後の空白を除いて返す。未設定または空白のみなら undefined。
// `?.trim() || undefined` で「undefined も空文字も undefined に寄せる」書き方になっている。
export function getTrimmedEnv(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

// 【補足】解析済み引数オブジェクトから key の値を文字列としてだけ取り出す（文字列以外は undefined）。
// argv の型が Record<string, unknown> なので、typeof で絞り込む型ガードとして機能する。
export function getStringArg(
  argv: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = argv[key];
  return typeof value === 'string' ? value : undefined;
}

/** 首次启动和项目重建共用环境默认值，不覆盖显式参数。 （初回起動とプロジェクト再構築で共通の環境変数既定値を適用する。明示的な引数は上書きしない。） */
// 【補足】処理内容:
//   1. 対応表（opts のキー → 環境変数の接尾辞）を順に見る。例: model ← QWEN_MODEL。
//   2. excludedKeys に含まれるキー、既に値がある（undefined/false 以外）キーは飛ばす。
//      cwd は `--workspace` が指定されていれば環境変数で埋めない。
//   3. permissionMode は正規化してから設定する。
//   4. 環境変数で埋めたキー名の一覧をソートして返す（呼び出し側で environmentOptionNames として保持し、
//      どの値が環境変数由来かを後で判別するのに使う）。
// opts は引数で受けたオブジェクトを直接書き換える（破壊的変更）点に注意。
export function applyEnvironmentDefaults(
  opts: Record<string, unknown>,
  excludedKeys: readonly string[] = [],
): string[] {
  const populated: string[] = [];
  for (const [key, suffix] of [
    ['model', 'MODEL'],
    ['cwd', 'WORKING_DIR'],
    ['sessionId', 'SESSION_ID'],
    ['name', 'SESSION_NAME'],
    ['permissionMode', 'PERMISSION_MODE'],
    ['appendSystemPrompt', 'APPEND_SYSTEM_PROMPT'],
  ] as const) {
    if (excludedKeys.includes(key)) continue;
    if (key === 'cwd' && getStringArg(opts, 'workspace') !== undefined)
      continue;
    if (opts[key] !== undefined && opts[key] !== false) continue;
    const value = getTrimmedEnv(`${BRAND_ENV_PREFIX}${suffix}`);
    if (value === undefined) continue;
    opts[key] =
      key === 'permissionMode' ? normalizePermissionModeValue(value) : value;
    populated.push(key);
  }
  return populated.sort();
}
