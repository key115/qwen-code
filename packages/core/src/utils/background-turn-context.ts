/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';

// 【補足】このファイルの役割: バックグラウンド通知ターン（サブエージェント・モニター・シェル・
// ワークフロー完了などの通知を受けてモデルを再度動かすターン）の情報を、非同期呼び出しチェーン全体で
// 暗黙に共有するためのコンテキストを定義する。
// AsyncLocalStorage は Java の ThreadLocal に近いが、スレッドではなく「非同期処理の連鎖」
// （await / Promise / コールバック）単位で値を引き継ぐ仕組み。
// 主な利用箇所: packages/core/src/services/chatRecordingService.ts（記録に backgroundTurn を刻む）、
// packages/core/src/core/turn-interruption.ts、packages/cli/src/acp-integration/session/Session.ts
// （getStore() で現在のターンが通知ターンかを判定）。

// 【補足】1 回のバックグラウンド通知ターンを表すメタデータ。
export interface BackgroundNotificationTurn {
  // 【補足】ターン自体の ID。
  turnId: string;
  // 【補足】ターンを発生させたタスクの ID（kind が 'peer' の場合はメッセージ ID）。
  taskId: string;
  /**
   * What produced the turn. `peer` is a message another session sent to
   * this one, which the cross-session gate accepted; it is not a task, so
   * its `taskId` is the message id and nothing in the task registry
   * answers to it.
   *
   * 日本語
   * このターンを生み出した発生源。`peer` は別のセッションからこのセッションへ送られ、
   * セッション間ゲート（cross-session gate）が受け入れたメッセージを表す。これはタスクではないので
   * `taskId` にはメッセージ ID が入り、タスクレジストリ（task registry）には対応するエントリが存在しない。
   * 【補足】`'agent' | 'monitor' | ...` は文字列リテラルのユニオン型で、Java の enum に近い用途で使われる。
   */
  kind: 'agent' | 'monitor' | 'shell' | 'workflow' | 'peer';
  toolUseId?: string;
  sourceTurnId?: string;
  label?: string;
  startedAt: number;
}

// 【補足】通知ターン実行中は backgroundTurnContext.run({...}, fn) で値を設定し、fn 内から呼ばれる
// 任意の非同期処理が getStore() で取り出せる。exit(fn) を使うと fn の中では値が見えなくなる
// （turn-interruption.ts のコメント参照）。active は当該ターンがまだ実行中かを示すフラグで、
// Session.ts が run() の前に true で作り、ターン終了時の finally で false にする。
export const backgroundTurnContext = new AsyncLocalStorage<{
  sessionId: string;
  turn: BackgroundNotificationTurn;
  active: boolean;
}>();
