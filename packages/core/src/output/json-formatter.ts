/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import stripAnsi from 'strip-ansi';
import type { SessionMetrics } from '../telemetry/uiTelemetry.js';
import type { JsonError, JsonOutput } from './types.js';

// 【補足】このファイルの役割: 非対話モード（`--output-format json`）で、最終応答・統計・エラーを
// 1 つの JSON 文字列に整形する。主な呼び出し元は packages/cli/src/utils/errors.ts の
// エラーハンドラ群（handleError など）で、`config.getOutputFormat() === OutputFormat.JSON` の時に使う。
// 出力の形は ./types.ts の JsonOutput / JsonError で定義されている。

// 【補足】状態を持たない整形クラス。Java のユーティリティクラスに近いが、呼び出し側で new して使う。
export class JsonFormatter {
  // 【補足】response / stats / error のうち渡されたものだけを含むオブジェクトを作り、
  // インデント 2 の JSON にする。response とエラーメッセージは stripAnsi で
  // 端末用の色コード（ANSI エスケープシーケンス）を除去し、機械可読な純粋テキストにする。
  // response は空文字も有効値なので `!== undefined` で判定している（`if (response)` だと空文字が落ちる）。
  format(response?: string, stats?: SessionMetrics, error?: JsonError): string {
    const output: JsonOutput = {};

    if (response !== undefined) {
      output.response = stripAnsi(response);
    }

    if (stats) {
      output.stats = stats;
    }

    if (error) {
      output.error = error;
    }

    return JSON.stringify(output, null, 2);
  }

  // 【補足】Error オブジェクトを JsonError に変換して format() に渡す。
  // type には `error.constructor.name`（例: 'FatalAuthenticationError'）を入れ、エラー種別を識別できるようにする。
  // `...(code && { code })` は code が truthy の時だけ code プロパティを追加するスプレッド構文のイディオム
  // （falsy なら `...false` となり何も追加されない）。そのため code=0 や空文字は含まれない点に注意。
  formatError(error: Error, code?: string | number): string {
    const jsonError: JsonError = {
      type: error.constructor.name,
      message: stripAnsi(error.message),
      ...(code && { code }),
    };

    return this.format(undefined, undefined, jsonError);
  }
}
