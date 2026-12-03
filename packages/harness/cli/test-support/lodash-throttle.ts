/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト専用の `lodash-es/throttle.js` 代替実装。
// vitest.config.ts の resolve.alias で、テスト時だけ本物の lodash-es の代わりに読み込まれる。
// 本物の throttle は「指定ミリ秒に 1 回まで」に呼び出し頻度を間引くが、テストでタイマー待ちが入ると
// 結果が不安定・低速になるため、このスタブは間引かずに毎回即座に fn を呼ぶ。

// 【補足】戻り値の型。関数そのものに cancel/flush メソッドが付いた形（交差型 `&`）。
// TS では関数もオブジェクトなのでプロパティを追加できる（Java にはない表現）。
type ThrottledFunction<TArgs extends unknown[]> = ((...args: TArgs) => void) & {
  cancel: () => void;
  flush: () => void;
};

export default function throttle<TArgs extends unknown[]>(
  fn: (...args: TArgs) => void,
  _wait = 0,
): ThrottledFunction<TArgs> {
  // 【補足】待ち時間は使わない。`void` で参照して「未使用変数」の警告を避けている。
  void _wait;

  let lastArgs: TArgs | null = null;

  const wrapped = ((...args: TArgs) => {
    lastArgs = args;
    fn(...args);
  }) as ThrottledFunction<TArgs>;

  // 【補足】cancel: 保留中の呼び出しを破棄する。flush: 保留中の呼び出しがあれば即時実行する。
  // このスタブでは呼び出し時に既に fn を実行済みなので、flush は直前の引数で「もう一度」呼ぶ点が本物と異なる。
  // 【推測】テストでは flush の追加呼び出しが結果に影響しない使われ方をしている。
  wrapped.cancel = () => {
    lastArgs = null;
  };

  wrapped.flush = () => {
    if (lastArgs) {
      fn(...lastArgs);
      lastArgs = null;
    }
  };

  return wrapped;
}
