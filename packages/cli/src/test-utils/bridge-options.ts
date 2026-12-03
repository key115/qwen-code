/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';

// 【補足】このファイルの役割: テスト専用ヘルパー。`qwen serve` が組み立てる Bridge
// （ACP ブリッジ）群の生成オプションを「比較可能な値」に変換する。
// 関数やクラスインスタンスは毎回新しく作られるため、そのまま toEqual で比べると必ず不一致になる。
// そこで関数はソースのハッシュ、インスタンスはクラス名に置き換え、さらに「同じ値を共有しているか」
// を連番で表すことで、2 回の組み立て結果が構造的に同じかを検証できるようにする。
// 主な利用元: packages/cli/src/serve/run-qwen-serve.test.ts、
// packages/cli/src/serve/server-default-bridge-wiring.test.ts。

/**
 * The options of the Bridges one construction built, other than their
 * channels, for comparing it with another construction of the same Bridges.
 * Values are kept as they are. A function is described by its source and a
 * class instance by its class, each with a number that the Bridges built by
 * that construction share exactly when they share the value, so a Bridge
 * that swaps in a different function or instance, or stops sharing one,
 * differs even though every construction creates its own.
 *
 * 日本語
 * 1 回の組み立て（construction）で作られた Bridge 群のオプション（チャネル関連を除く）を、
 * 同じ Bridge 群を別の組み立てで作った結果と比較できる形に変換する。
 * 通常の値はそのまま残す。関数は「ソースコード（のハッシュ）」、クラスインスタンスは「クラス名」で表し、
 * それぞれに番号を付ける。この番号は、同じ組み立ての中で同じ値を共有している Bridge 同士で一致する。
 * そのため、組み立てごとに関数やインスタンスは新しく作られるにもかかわらず、
 * ある Bridge だけ別の関数・インスタンスに差し替わった場合や、共有をやめた場合には差分として検出できる。
 * 【補足】例: Bridge A と B が同じ logger インスタンスを共有していれば両方 `instance of Logger #1`、
 * B だけ別インスタンスになると `#2` になり比較で不一致になる。
 */
export function comparableBridgeOptions(
  optionsList: readonly object[],
): unknown[] {
  // 【補足】オブジェクト → 連番 の対応表。初めて見たオブジェクトに次の番号を割り振る。
  // Map のキーはオブジェクトの参照（Java の IdentityHashMap 相当）で比較される。
  const identities = new Map<object, number>();
  const identity = (value: object) => {
    let id = identities.get(value);
    if (id === undefined) {
      id = identities.size + 1;
      identities.set(value, id);
    }
    return id;
  };
  // 【補足】値を再帰的に比較用表現へ変換する。ancestors は現在たどっている親オブジェクトの列で、
  // 循環参照（自分の祖先を指す参照）を検出して無限再帰を防ぐために使う。
  // 処理の順序:
  //   1. 関数 → `function <ソースの sha256 先頭12桁> #<番号>`
  //   2. null・プリミティブ → そのまま
  //   3. 祖先に同じオブジェクトがある → 'cycle'
  //   4. 配列 → 要素ごとに再帰
  //   5. プレーンオブジェクト以外（クラスインスタンス）→ `instance of <クラス名> #<番号>`
  //   6. プレーンオブジェクト → 各プロパティを再帰
  const comparable = (
    value: unknown,
    ancestors: readonly object[],
  ): unknown => {
    if (typeof value === 'function') {
      const source = createHash('sha256')
        .update(Function.prototype.toString.call(value))
        .digest('hex')
        .slice(0, 12);
      return `function ${source} #${identity(value)}`;
    }
    if (value === null || typeof value !== 'object') return value;
    if (ancestors.includes(value)) return 'cycle';
    const within = [...ancestors, value];
    if (Array.isArray(value)) {
      return value.map((entry) => comparable(entry, within));
    }
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) {
      return `instance of ${prototype.constructor.name} #${identity(value)}`;
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        comparable(entry, within),
      ]),
    );
  };
  // 【補足】channelFactory と executionEngines はチャネル（通信路）側の設定なので比較対象から外す。
  return optionsList.map((options) =>
    comparable(
      Object.fromEntries(
        Object.entries(options).filter(
          ([key]) => key !== 'channelFactory' && key !== 'executionEngines',
        ),
      ),
      [],
    ),
  );
}
