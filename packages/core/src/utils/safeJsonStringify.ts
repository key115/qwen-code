/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テレメトリーのログ出力やチャット記録など、任意のオブジェクトを
// JSON 化する場面で、循環参照による TypeError を避けるために使う。主な呼び出し元:
// packages/core/src/telemetry/loggers.ts、packages/core/src/telemetry/file-exporters.ts、
// packages/core/src/confirmation-bus/message-bus.ts。

/**
 * Safely stringifies an object to JSON, handling circular references by replacing them with [Circular].
 *
 * Only true cycles (an object reachable from itself along the current ancestor
 * path) are replaced. Duplicate references (the same object appearing in
 * multiple sibling positions) are preserved as full copies, matching the
 * behavior of `JSON.stringify` on acyclic graphs.
 *
 * 日本語
 * オブジェクトを JSON 文字列に安全に変換する。循環参照は [Circular] に置き換えて処理する。
 *
 * 置き換えるのは本当の循環（現在の祖先の経路上で、オブジェクトが自分自身から到達できるもの）だけである。
 * 重複参照（同じオブジェクトが兄弟の複数の位置に現れるもの）は完全なコピーとして保持し、
 * 非循環のグラフに対する `JSON.stringify` の振る舞いと一致させる。
 *
 * 【補足】JSON.stringify の第 2 引数（replacer 関数）は各プロパティごとに呼ばれ、`this` には
 * その値を持つ親オブジェクトが入る（そのためアロー関数ではなく function で書いている）。
 *
 * @param obj - The object to stringify （文字列に変換するオブジェクト）
 * @param space - Optional space parameter for formatting (defaults to no formatting) （整形用の任意の space 引数（既定は整形なし））
 * @returns JSON string with circular references replaced by [Circular] （循環参照を [Circular] に置き換えた JSON 文字列）
 */
export function safeJsonStringify(
  obj: unknown,
  space?: string | number,
): string {
  const ancestors: object[] = [];
  return JSON.stringify(
    obj,
    function (this: unknown, _key, value) {
      if (typeof value !== 'object' || value === null) {
        return value;
      }
      // `this` is the parent of `value`. As JSON.stringify's DFS walk unwinds
      // back up the tree, pop any ancestors that are no longer on the path
      // to `this` so the stack reflects only the current chain of ancestors.
      //
      // 日本語
      // `this` は `value` の親である。JSON.stringify の深さ優先の走査が木を遡って戻るときに、`this` への
      // 経路上にもう無い祖先を取り除き、スタックが現在の祖先の連鎖だけを表すようにする。
      // 【補足】その後、value が祖先スタックに含まれていれば循環なので '[Circular]' に置き換える。
      while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
        ancestors.pop();
      }
      if (ancestors.includes(value as object)) {
        return '[Circular]';
      }
      ancestors.push(value as object);
      return value;
    },
    space,
  );
}
