/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「特定のバルブ自身の処理が失敗した」ことを表すエラー型 ValveError を定義する。
// 例: EndpointValve が端点を解決できなかったとき（valveName='endpoint', step='resolve'）。
// サブクラスに pipeline/valve/ipValve.ts の IpValveError がある。

/** Options carried by a {@link ValveError}. （{@link ValveError} に渡すオプション。） */
export interface ValveErrorOptions extends ErrorOptions {
  /** The valve whose own work failed. （自身の処理が失敗したバルブの名前。） */
  readonly valveName: string;
  /** Which step of the valve's work failed, e.g. `sign` or `decrypt`. （バルブの処理のどの段階が失敗したか。例: `sign`（署名）や `decrypt`（復号）。） */
  readonly step: string;
}

/**
 * Marks one valve's own work as the source of a failure.
 *
 * This is an attribution type, not a wrapping type: never rethrow a
 * downstream valve's error as a ValveError — that rewrites a transport
 * failure into the current valve's failure and inverts the diagnosis.
 * Downstream errors propagate untouched; only wrap errors thrown by work
 * this valve performs itself.
 *
 * 日本語
 * あるバルブ自身の処理が失敗の原因であることを示す。
 *
 * これは「帰属（attribution）」のための型であり、包み直し（wrapping）用の型ではない: 下流バルブのエラーを
 * ValveError として投げ直してはならない。そうすると転送層の失敗が現在のバルブの失敗に書き換わり、診断が逆転する。
 * 下流のエラーはそのまま伝播させ、このバルブ自身が行った処理で発生したエラーだけを包むこと。
 */
export class ValveError extends Error {
  readonly valveName: string;
  readonly step: string;

  constructor(message: string, options: ValveErrorOptions) {
    super(message, options);
    this.name = 'ValveError';
    this.valveName = options.valveName;
    this.step = options.step;
  }
}
