/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: plugins ディレクトリ配下のモジュール構造（import 関係）を検査する
// アーキテクチャテスト。実際のソースファイルを読み、次の 2 点を自動で守らせる。
// 1. 実装モジュールが公開窓口の index.ts（バレル barrel ファイル）を import しない
//    （import すると循環参照や、初期化順の問題が起きやすい）
// 2. 既知の 1 組以外に、新しい依存関係の循環（cycle）を増やさない
// Java の ArchUnit で書くパッケージ依存ルールのテストに近い。

// 【補足】ESM では __dirname が無いため、import.meta.url（このファイルの URL）からディレクトリを求める。
const PLUGINS_DIR = dirname(fileURLToPath(import.meta.url));

// 【補足】ディレクトリを再帰的にたどり、テスト（*.test.ts）と index.ts を除く .ts ファイルの絶対パスを集める。
function listProductionModules(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return listProductionModules(path);
    if (
      !entry.name.endsWith('.ts') ||
      entry.name.endsWith('.test.ts') ||
      path === resolve(PLUGINS_DIR, 'index.ts')
    ) {
      return [];
    }
    return [path];
  });
}

// 【補足】ファイル本文から `from '...'` の相対 import を正規表現で抜き出し、
// 拡張子 .js を .ts に読み替えて絶対パス化する（ESM では import 先を .js で書くため）。
// plugins ディレクトリの外（'..' で始まる相対パス）を指すものは除外する。
function getRelativePluginImports(modulePath: string): string[] {
  const source = readFileSync(modulePath, 'utf8');
  const imports: string[] = [];
  const importPattern = /\bfrom\s+['"]([^'"]+)['"]/g;

  for (const match of source.matchAll(importPattern)) {
    const specifier = match[1];
    if (!specifier.startsWith('.')) continue;

    const target = resolve(dirname(modulePath), specifier.replace(/\.js$/, '.ts'));
    const targetRelativePath = relative(PLUGINS_DIR, target);
    if (
      targetRelativePath !== '' &&
      !targetRelativePath.startsWith('..') &&
      !targetRelativePath.startsWith('/')
    ) {
      imports.push(target);
    }
  }

  return imports;
}

// 【補足】Tarjan のアルゴリズムで強連結成分（strongly connected components）を求める。
// 強連結成分とは「互いにたどり合える」モジュールの集まりで、要素が 2 つ以上あれば循環依存がある。
// 手順:
// 1. 深さ優先探索で各ノードに訪問順の番号（indices）を振り、スタックに積む
// 2. lowLinks に「そのノードから到達できる、スタック上の最小番号」を記録する
// 3. lowLink が自分の番号と等しいノードが成分の根。スタックから自分まで取り出したものが 1 成分
// 戻り値は要素数 2 以上（＝循環）の成分だけをソートしたもの。`!` は「undefined ではない」と
// コンパイラに伝える非 null アサーション（実行時のチェックは無い）。
function findStronglyConnectedComponents(
  graph: ReadonlyMap<string, readonly string[]>,
): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const components: string[][] = [];

  function visit(modulePath: string): void {
    indices.set(modulePath, nextIndex);
    lowLinks.set(modulePath, nextIndex);
    nextIndex++;
    stack.push(modulePath);
    onStack.add(modulePath);

    for (const dependency of graph.get(modulePath) ?? []) {
      if (!graph.has(dependency)) continue;
      if (!indices.has(dependency)) {
        visit(dependency);
        lowLinks.set(
          modulePath,
          Math.min(lowLinks.get(modulePath)!, lowLinks.get(dependency)!),
        );
      } else if (onStack.has(dependency)) {
        lowLinks.set(
          modulePath,
          Math.min(lowLinks.get(modulePath)!, indices.get(dependency)!),
        );
      }
    }

    if (lowLinks.get(modulePath) !== indices.get(modulePath)) return;

    const component: string[] = [];
    let current: string;
    do {
      current = stack.pop()!;
      onStack.delete(current);
      component.push(relative(PLUGINS_DIR, current));
    } while (current !== modulePath);
    components.push(component.sort());
  }

  for (const modulePath of graph.keys()) {
    if (!indices.has(modulePath)) visit(modulePath);
  }

  return components.filter((component) => component.length > 1).sort();
}

describe('plugin module architecture', () => {
  const modules = listProductionModules(PLUGINS_DIR);
  const graph = new Map(
    modules.map((modulePath) => [
      modulePath,
      getRelativePluginImports(modulePath),
    ]),
  );

  // 【補足】index.ts を import している実装モジュールがあれば、そのファイル名が violations に入る。
  it('does not import the public plugin barrel from implementation modules', () => {
    const violations = modules.flatMap((modulePath) =>
      (graph.get(modulePath) ?? [])
        .filter((dependency) => dependency === resolve(PLUGINS_DIR, 'index.ts'))
        .map(() => relative(PLUGINS_DIR, modulePath)),
    );

    expect(violations).toEqual([]);
  });

  it('does not introduce dependency cycles beyond the existing baseline', () => {
    // Remove this allowlisted component when dependency installation no longer
    // calls back into pluginOperations.
    // 依存プラグインのインストール処理が pluginOperations を呼び返さなくなったら、
    // この許可済みの循環（pluginDependencies.ts ⇔ pluginOperations.ts）を一覧から削除すること。
    // 【補足】既存の循環はこの 1 組だけ許容し、新しい循環が増えたら一覧と一致せずテストが失敗する。
    expect(findStronglyConnectedComponents(graph)).toEqual([
      [
        'management/pluginDependencies.ts',
        'management/pluginOperations.ts',
      ],
    ]);
  });
});
