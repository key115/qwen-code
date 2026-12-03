/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CustomProvidersState,
  CustomProviderValidationIssue,
} from './types.js';

/**
 * Renders the issues carried by a published state as user-facing warnings.
 *
 * Derived from the issues alone, so this does not depend on the registry having
 * already been brought in line with `state`.
 *
 * 日本語
 * 公開された状態（state）が持つ問題点（issues）を、ユーザー向けの警告文に整形する。
 * 問題点だけから導出するので、レジストリが既に `state` に合わせて更新済みかどうかには依存しない。
 *
 * 【補足】このファイルの役割: カスタムプロバイダー設定の検証エラーを、プロバイダーごとにまとめた警告文字列に変える。
 * 呼び出し元は packages/harness/core/src/config/config.ts（設定の警告として UI に表示される）。
 * 例: `Custom provider "my-llm" was ignored: baseUrl: must be http(s); models: required.`
 * providerId が '*' の問題は特定プロバイダーではなく設定全体に関するもの。
 * `'issues' in state` は「state に issues プロパティがあるか」を調べる型ガードで、state のユニオン型のうち
 * issues を持つ型に絞り込んでからアクセスしている。
 */
export function formatCustomProviderConfigurationWarnings(
  state: CustomProvidersState,
): string[] {
  const issues = ('issues' in state ? state.issues : undefined) ?? [];
  if (issues.length === 0) return [];

  const issuesByProvider = new Map<string, CustomProviderValidationIssue[]>();
  for (const issue of issues) {
    const providerIssues = issuesByProvider.get(issue.providerId) ?? [];
    providerIssues.push(issue);
    issuesByProvider.set(issue.providerId, providerIssues);
  }

  const warnings: string[] = [];
  for (const [providerId, providerIssues] of issuesByProvider) {
    const details = providerIssues
      .map(
        (issue) => `${issue.field ? `${issue.field}: ` : ''}${issue.message}`,
      )
      .join('; ');
    if (providerId === '*') {
      warnings.push(`Custom provider settings were ignored: ${details}.`);
    } else {
      warnings.push(
        `Custom provider "${providerId}" was ignored: ${details}.`,
      );
    }
  }
  return warnings;
}
