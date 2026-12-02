/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings.json の permissions（allow / ask / deny のツール権限ルール）を、
// デーモンの HTTP API や ACP 経由で読み書きするときの読み取り・検証・正規化の共通処理。
// 主な呼び出し元: packages/cli/src/serve/routes/workspace-permissions.ts、packages/cli/src/serve/acp-http/dispatch.ts、
// packages/cli/src/serve/workspace-service/index.ts、packages/cli/src/acp-integration/acpAgent.ts。
// ルール文字列の構文解析は core 側の parseRule()（権限マネージャーと同じ解釈）に任せる。
import { parseRule } from '@qwen-code/qwen-code-core';
import type { LoadedSettings } from './settings.js';

// 【補足】ルールの種類（許可 / 確認 / 拒否）と、外部から受け付ける件数・長さの上限（巨大な入力による負荷の防止）。
export const PERMISSION_RULE_TYPES = ['allow', 'ask', 'deny'] as const;
export const MAX_PERMISSION_RULES_COUNT = 500;
export const MAX_PERMISSION_RULE_LENGTH = 512;

// 【補足】`(typeof 配列)[number]` は配列要素の型を取り出す書き方で、ここでは 'allow' | 'ask' | 'deny' になる。
// 配列と型を 1 か所で定義でき、実行時の値（配列）と型がずれない。
export type PermissionRuleType = (typeof PERMISSION_RULE_TYPES)[number];
export type PermissionSettingsScope = 'user' | 'workspace';

export interface PermissionRuleSet {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface PermissionSettingsScopeState {
  path: string;
  rules: PermissionRuleSet;
}

// 【補足】API で返す権限設定の全体像。v はレスポンス形式のバージョン、merged は全スコープをマージした実効ルール、
// isTrusted はワークスペースが信頼済みか（未信頼ならワークスペース設定は適用されない）。
export interface QwenPermissionSettings {
  v: 1;
  user: PermissionSettingsScopeState;
  workspace: PermissionSettingsScopeState;
  merged: PermissionRuleSet;
  isTrusted: boolean;
}

// 【補足】ルール検証エラー。code はエラー種別を表す固定値で、HTTP API がエラー応答を組み立てるときに使う【推測】。
// コンストラクター引数の `readonly code` はパラメータープロパティ（同名の読み取り専用フィールドを自動定義）。
export class PermissionRulesValidationError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid_rules',
  ) {
    super(message);
    this.name = 'PermissionRulesValidationError';
  }
}

// 【補足】値が 'allow' / 'ask' / 'deny' のいずれかかを判定する型ガード。
export function isPermissionRuleType(
  value: unknown,
): value is PermissionRuleType {
  return (
    typeof value === 'string' &&
    PERMISSION_RULE_TYPES.includes(value as PermissionRuleType)
  );
}

// 【補足】設定オブジェクトから permissions を読み、種類ごとの文字列配列にする。
// 型が不正な値は例外にせず無視する（読み取りは寛容に、書き込み時の normalizePermissionRules() は厳格に）。
export function readPermissionRuleSet(settings: unknown): PermissionRuleSet {
  const permissions =
    settings && typeof settings === 'object'
      ? (
          settings as {
            permissions?: Partial<Record<PermissionRuleType, unknown>>;
          }
        ).permissions
      : undefined;

  const readRules = (type: PermissionRuleType): string[] => {
    const value = permissions?.[type];
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string')
      : [];
  };

  return {
    allow: readRules('allow'),
    ask: readRules('ask'),
    deny: readRules('deny'),
  };
}

// 【補足】書き込むルール配列を検証・正規化する（前後空白の除去、重複の除去、順序は維持）。
// 構文が不正なルールは基本的に例外にするが、既に保存されているルール（existingRules）と同じものは
// そのまま残す。既存の設定に不正なルールが 1 つあるだけで、他のルールを編集・保存できなくなるのを防ぐため。
export function normalizePermissionRules(
  value: unknown,
  opts?: { existingRules?: readonly string[] },
): string[] {
  const inputRules = normalizePermissionRuleInputs(value);
  const result: string[] = [];
  const seen = new Set<string>();
  const existingRules = new Set(
    (opts?.existingRules ?? []).map((rule) => rule.trim()),
  );
  for (const rule of inputRules) {
    if (parseRule(rule).invalid) {
      if (existingRules.has(rule)) {
        if (!seen.has(rule)) {
          seen.add(rule);
          result.push(rule);
        }
        continue;
      }
      throw new PermissionRulesValidationError(
        `Malformed permission rule: ${rule}`,
        'invalid_rules',
      );
    }
    if (!seen.has(rule)) {
      seen.add(rule);
      result.push(rule);
    }
  }
  return result;
}

// 【補足】入力の形だけを検証する: 配列であること、件数の上限、空でない文字列であること、長さの上限。
// 構文の検証はしない（normalizePermissionRules() が行う）。
export function normalizePermissionRuleInputs(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new PermissionRulesValidationError(
      'rules must be an array',
      'invalid_rules',
    );
  }
  if (value.length > MAX_PERMISSION_RULES_COUNT) {
    throw new PermissionRulesValidationError(
      `rules array exceeds ${MAX_PERMISSION_RULES_COUNT} entries`,
      'invalid_rules',
    );
  }

  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) {
      throw new PermissionRulesValidationError(
        'rules must contain only non-empty strings',
        'invalid_rules',
      );
    }
    const rule = item.trim();
    if (rule.length > MAX_PERMISSION_RULE_LENGTH) {
      throw new PermissionRulesValidationError(
        `rule exceeds ${MAX_PERMISSION_RULE_LENGTH}-character limit`,
        'invalid_rules',
      );
    }
    result.push(rule);
  }
  return result;
}

// 【補足】読み込み済みの設定（LoadedSettings）から、ユーザー / ワークスペース / マージ後のルールをまとめた
// API 応答用のオブジェクトを作る。
export function buildPermissionSettings(
  settings: LoadedSettings,
): QwenPermissionSettings {
  return {
    v: 1,
    user: {
      path: settings.user.path,
      rules: readPermissionRuleSet(settings.user.settings),
    },
    workspace: {
      path: settings.workspace.path,
      rules: readPermissionRuleSet(settings.workspace.settings),
    },
    merged: readPermissionRuleSet(settings.merged),
    isTrusted: settings.isTrusted,
  };
}
