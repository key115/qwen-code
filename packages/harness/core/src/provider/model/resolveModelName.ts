/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ユーザーが入力したモデル名（/model コマンド、設定ファイル、
// エージェント定義など）をカタログ中のモデルに解決する。呼び出し元:
// provider/impl/modelProviderManager.ts、agents/agentModelConfig.ts、config/config.ts。

// 【補足】照合に必要な最小限の形。ジェネリクス `T extends ModelNameCandidate` により、
// この形を満たす任意の型（Model など）を受け取り、同じ型のまま返せる（構造的型付け）。
interface ModelNameCandidate {
  readonly key: string;
  readonly displayName: string;
  readonly aliases?: readonly string[];
}

/** Resolve user input against a catalog; internal provider lookups remain key-only. （ユーザー入力をカタログと照合して解決する。プロバイダー内部の検索は key のみで行う） */
// 【補足】照合の優先順位:
// 1. key の完全一致（大文字小文字も一致）→ 即決。
// 2. key の大文字小文字を無視した一致。
// 3. 2 が無ければ、別名（aliases）または表示名（displayName）の大文字小文字を無視した一致。
// 同じ key の重複は Map で除去し、候補が 2 件以上なら ambiguous（曖昧）、0 件なら model は undefined。
export function resolveModelName<T extends ModelNameCandidate>(
  models: readonly T[],
  name: string,
): { model?: T; ambiguous?: readonly T[] } {
  const exactKey = models.find((model) => model.key === name);
  if (exactKey) return { model: exactKey };
  const normalized = name.toLowerCase();
  const matchesKey = models.filter(
    (model) => model.key.toLowerCase() === normalized,
  );
  const matches = matchesKey.length
    ? matchesKey
    : models.filter(
        (model) =>
          model.aliases?.some((alias) => alias.toLowerCase() === normalized) ||
          model.displayName.toLowerCase() === normalized,
      );
  const unique = [
    ...new Map(matches.map((model) => [model.key, model])).values(),
  ];
  return unique.length > 1 ? { ambiguous: unique } : { model: unique[0] };
}
