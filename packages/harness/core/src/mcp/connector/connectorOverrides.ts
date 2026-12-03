/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 既存のコネクター（McpConnector）を包み、接続ごとの追加要素
// （現状は progressReporter のみ）を差し込んだ新しいコネクターを作る。
// 呼び出し元: mcpManager.ts（サーバーごとに McpProgressTracker を付けたコネクターを作る）。
// 元のコネクターは複数サーバーで共有されるため、直接書き換えずにラップする（デコレーターパターン）。
import type { McpConnector } from './types.js';

/**
 * Wraps a connector with per-connection contributions without changing its
 * transport. The pool uses this to attach the reporter that receives the
 * connection's progress notifications.
 *
 * 日本語
 * transport を変えずに、接続ごとの追加要素をコネクターに付け加えてラップする。
 * 接続プールはこれを使って、その接続の進捗通知を受け取るレポーターを取り付ける。
 *
 * 【補足】`Pick<McpConnector, 'progressReporter'>` は McpConnector 型から指定プロパティだけを抜き出した型。
 * `.bind(connector)` は、メソッドを別オブジェクトから呼んでも this が元のコネクターを指すよう固定する
 * （JavaScript の this は呼び出し方で変わるため。Java には無い注意点）。
 * `?.bind` なので、元にメソッドが無ければ undefined のままになる。
 */
export function withConnectorOverrides(
  connector: McpConnector,
  overrides: Pick<McpConnector, 'progressReporter'>,
): McpConnector {
  return {
    connect: (request, ctx) => connector.connect(request, ctx),
    clientExtensions: connector.clientExtensions?.bind(connector),
    authenticate: connector.authenticate?.bind(connector),
    progressReporter: overrides.progressReporter ?? connector.progressReporter,
  };
}
