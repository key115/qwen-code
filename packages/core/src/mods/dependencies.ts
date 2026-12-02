/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Mod（拡張機能プラグイン）のマニフェストに書かれた依存関係
// （dependencies）の解析・解決・依存順の並べ替えを行う。
// - parseModDependencies: マニフェストの dependencies を検証して ModDependency[] に変換する
//   （呼び出し元: packages/core/src/mods/discovery.ts）
// - resolveModDependency: 依存先の名前・マーケットプレイスから、インストール済みのプラグインを 1 つ特定する
// - orderModPlugins: 依存関係のグラフをトポロジカルソートし、循環があれば拒否する
//   （呼び出し元: packages/cli/src/services/mod-session.ts）
// 【補足】zod は実行時のスキーマ検証ライブラリ。TypeScript の型は実行時に消えるので、
// 外部入力（JSON）の検証には zod のような仕組みが必要になる。semver はバージョン範囲の判定に使う。
import { satisfies, validRange } from 'semver';
import { z } from 'zod';
import type { ModDependency } from './types.js';

// 【補足】依存の書き方は 2 通り:
// - 文字列: "name" または "name@marketplace"
// - オブジェクト: { name, marketplace?, version? }（.strict() で未知のキーを拒否）
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
const dependency = z.union([
  z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/),
  z
    .object({
      name,
      marketplace: name.optional(),
      version: z.string().optional(),
    })
    .strict(),
]);

// 【補足】dependencies を検証して正規化する。未指定（undefined）は空配列扱い。
// 文字列形式は "@" で名前とマーケットプレイスに分割する。オブジェクト形式で version がある場合は
// semver の範囲指定（例: "^1.2.0"）として正しいかを validRange で確認する。
// safeParse は例外を投げずに成否を返す zod の検証メソッド。
export function parseModDependencies(value: unknown): ModDependency[] {
  const parsed = z
    .array(dependency)
    .safeParse(value === undefined ? [] : value);
  if (!parsed.success) throw new Error('Invalid Mod dependencies declaration.');
  return parsed.data.map((item) => {
    if (typeof item === 'string') {
      const [name, marketplace] = item.split('@');
      return { name, marketplace };
    }
    if (item.version !== undefined && !validRange(item.version)) {
      throw new Error(`Invalid Mod dependency version range for ${item.name}.`);
    }
    return item;
  });
}

interface ModPlugin {
  name: string;
  marketplace?: string;
  version: string;
  dependencies: ModDependency[];
}

// 【補足】依存先のプラグインを 1 つに特定する。
// 1. マーケットプレイスを持たないローカルのプラグインで同名のものがあれば、それを優先する。
// 2. 無ければ、依存側の指定（未指定なら依存元プラグインと同じ）マーケットプレイスの同名プラグインを探す。
// 3. 一致がちょうど 1 件でなければエラー。
// 4. マーケットプレイス由来で version 範囲が指定されていれば、インストール済みバージョンが
//    範囲を満たすか semver の satisfies で確認する（ローカルのプラグインはバージョンを確認しない）。
// 【補足】`<T extends ModPlugin>` は上限付きジェネリクス（Java の <T extends X> と同じ考え方）。
// 呼び出し元が渡した具体的な型（追加プロパティ付き）のまま返せる。
export function resolveModDependency<T extends ModPlugin>(
  plugins: readonly T[],
  plugin: T,
  dependency: ModDependency,
): T {
  const marketplace = dependency.marketplace ?? plugin.marketplace;
  const local = plugins.filter(
    (item) => item.name === dependency.name && !item.marketplace,
  );
  const matches = local.length
    ? local
    : plugins.filter(
        (item) =>
          item.name === dependency.name && item.marketplace === marketplace,
      );
  if (matches.length !== 1) {
    throw new Error(
      `Mod ${plugin.name}: dependency ${dependency.name} must identify one installed, enabled plugin.`,
    );
  }
  const target = matches[0];
  if (
    target.marketplace &&
    dependency.version &&
    !satisfies(target.version, dependency.version)
  ) {
    throw new Error(
      `Mod ${plugin.name}: dependency ${dependency.name} has an incompatible installed version.`,
    );
  }
  return target;
}

// 【補足】依存関係に基づきプラグインを並べ替える（カーンのアルゴリズムによるトポロジカルソート）。
// edges[i] は「プラグイン i が依存するプラグインの番号」の集合、incoming[j] は「j に依存している
// プラグインの数」。incoming が 0 のもの（誰からも依存されていないもの）から順に取り出すので、
// 結果は「依存する側が先、依存される側が後」の順になる。取り出せるものが無いのに残りがある場合は
// 循環依存なので例外を投げる。
// 【補足】mod-session.ts では、結果を使わずに循環検出のためだけに呼ぶ箇所もある。
export function orderModPlugins<T extends ModPlugin>(
  plugins: readonly T[],
): T[] {
  const edges = plugins.map(() => new Set<number>());
  const incoming = plugins.map(() => 0);
  for (const [index, plugin] of plugins.entries()) {
    for (const dependency of plugin.dependencies) {
      const targetIndex = plugins.indexOf(
        resolveModDependency(plugins, plugin, dependency),
      );
      if (!edges[index].has(targetIndex)) {
        edges[index].add(targetIndex);
        incoming[targetIndex]++;
      }
    }
  }
  const ordered: T[] = [];
  const remaining = new Set(plugins.map((_, index) => index));
  while (remaining.size) {
    const next = [...remaining].find((index) => incoming[index] === 0);
    if (next === undefined)
      throw new Error('Mod dependency cycle: activation refused.');
    remaining.delete(next);
    ordered.push(plugins[next]);
    for (const target of edges[next]) incoming[target]--;
  }
  return ordered;
}
