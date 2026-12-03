/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getConfigValue } from '../index.js';
import { runLogger } from '../../utils/runLogger.js';
import { parseObjectGateValue } from './gateParseUtils.js';
import defaults from './autoModeReviewPresets.defaults.json' with { type: 'json' };

// 【補足】このファイルの役割: Auto モード（自動承認モード）で「承認モデルによる再審査に回すべき危険コマンド」の
// プリセット一覧を設定キー 'auto_mode_review_presets' から読む。不正・欠落時は同梱の
// autoModeReviewPresets.defaults.json（組み込み既定値）に丸ごと戻す（部分マージはしない）。
// 利用元: packages/harness/core/src/permissions/permission-modes/auto/auto-review-policy.ts（審査ごとに 1 回読む）。
// 詳細仕様は config-service/README.md の「Auto mode 审批预设名单」節を参照。
// `with { type: 'json' }` は Import Attributes 構文で、JSON ファイルをモジュールとして読み込むための ESM の指定。

export const AUTO_MODE_REVIEW_PRESETS_KEY = 'auto_mode_review_presets';
// 【補足】直前に警告した不正値（JSON 文字列化したもの）。同じ不正値で警告を繰り返さないための重複抑止に使う。
let lastInvalidValue: string | undefined;

// 【補足】プリセットの形。フィールド名は配信される JSON に合わせて snake_case のまま。
// - commands: 審査対象のコマンド名（小文字、パスや .exe を除いた名前と完全一致）
// - git_subcommands: 審査対象の Git サブコマンドの引数プレフィックス（例: ["reset"], ["stash", "drop"]）
// - find_delete: `find ... -delete` を審査対象にするか
// - mkfs_variants: `mkfs.*` 系コマンドを審査対象にするか
// ReadonlyArray<readonly string[]> は「読み取り専用の配列」の読み取り専用配列（Java の不変 List<List<String>> に近い）。
export interface AutoModeReviewPresets {
  readonly commands: readonly string[];
  readonly git_subcommands: ReadonlyArray<readonly string[]>;
  readonly find_delete: boolean;
  readonly mkfs_variants: boolean;
}

/** Read the current cached value once per review; missing/invalid values reset to defaults. （審査ごとに現在のキャッシュ値を 1 回読む。欠落・不正な値は既定値に戻す） */
export function getAutoModeReviewPresets(): AutoModeReviewPresets {
  const value = getConfigValue(AUTO_MODE_REVIEW_PRESETS_KEY);
  const presets = parsePresets(value);
  warnInvalidPresets(value, presets !== undefined);
  return presets ?? defaults;
}

// 【補足】不正値の警告を出す。有効な値または未設定（undefined）なら重複抑止状態をリセットして何もしない。
// 同じ不正値が続く間は 1 回だけ警告し、不正値の内容が変わったら再度警告する。
// ログには設定値の原文を含めない（機密が含まれうるため【推測】）。
function warnInvalidPresets(value: unknown, valid: boolean): void {
  if (valid || value === undefined) {
    lastInvalidValue = undefined;
    return;
  }
  const serialized = JSON.stringify(value);
  if (lastInvalidValue === serialized) return;
  lastInvalidValue = serialized;
  runLogger.warn(
    '[config-service] Invalid auto_mode_review_presets; using built-in defaults. Expected commands and git_subcommands arrays and find_delete and mkfs_variants booleans.',
  );
}

// 【補足】4 フィールドすべてが正しい型・形式のときだけプリセットを返し、1 つでも不正なら undefined。
// git_subcommands は各要素が 1 個以上のトークンを持つ配列であること。
// `(entry: unknown): entry is string[] => ...` は型ガード（type guard）付きのアロー関数で、
// every() が true なら gitSubcommands を string[][] として扱えるよう型を絞り込む。
function parsePresets(value: unknown): AutoModeReviewPresets | undefined {
  const record = parseObjectGateValue(value);
  if (!record) return undefined;
  const commands = record['commands'];
  const gitSubcommands = record['git_subcommands'];
  const findDelete = record['find_delete'];
  const mkfsVariants = record['mkfs_variants'];
  if (
    !isCommandTokens(commands) ||
    !Array.isArray(gitSubcommands) ||
    !gitSubcommands.every(
      (entry: unknown): entry is string[] =>
        isCommandTokens(entry) && entry.length > 0,
    ) ||
    typeof findDelete !== 'boolean' ||
    typeof mkfsVariants !== 'boolean'
  ) {
    return undefined;
  }
  return {
    commands,
    git_subcommands: gitSubcommands,
    find_delete: findDelete,
    mkfs_variants: mkfsVariants,
  };
}

// 【補足】文字列配列で、各要素が「英小文字/数字で始まり、英小文字・数字・. _ - のみ」からなるかを判定する型ガード。
// パス・空白・ワイルドカード・正規表現などは受け付けない（例: 'rm' は可、'/bin/rm' や 'RM' は不可）。
function isCommandTokens(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (token: unknown) =>
        typeof token === 'string' && /^[a-z0-9][a-z0-9._-]*$/.test(token),
    )
  );
}
