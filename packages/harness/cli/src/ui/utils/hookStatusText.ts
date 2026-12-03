/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { I18nService } from '@qwen-code/core';
import stripAnsi from 'strip-ansi';
import type { ActiveHook } from '../types.js';

// 【補足】このファイルの役割: 実行中のフック（hooks: ツール実行前後などにユーザーが登録した
// 外部コマンド）の進捗を、画面下部のステータス行に出す 1 行の文言にする。
// StatusRow.tsx と AppContainer.tsx から呼ばれる。

/** Collapses a hook's custom status message onto a single line. */
// フックが指定したステータスメッセージを 1 行にまとめる。
function normalizeStatusMessage(message: string | undefined): string {
  if (!message) return '';
  // Cc covers CR/LF/TAB and other C0/C1 controls; Zl/Zp are the Unicode
  // line and paragraph separators.
  // Cc は CR、LF、TAB などの C0/C1 制御文字を含む。
  // Zl と Zp は Unicode の行区切りと段落区切り。
  // 【補足】フックのメッセージは外部プロセス由来なので、ANSI カラーコードや改行が含まれ得る。
  // そのまま描画するとステータス行のレイアウトが崩れるため、除去・空白化して 1 行に整える。
  return stripAnsi(message)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
}

/**
 * Status-row text for the displayed hook batch. Uses the first unfinished
 * hook's custom statusMessage when it has one, otherwise names the event.
 * Batches of more than one hook add completed/total progress.
 */
// 表示中のフック群についてステータス行に載せる文言。
// 最初の未完了フックに独自の statusMessage があればそれを使い、なければイベント名を表示する。
// フックが複数あれば、完了数と総数も付ける。
export function getHookStatusText(
  activeHooks: readonly ActiveHook[],
  get: I18nService['get'],
  elapsedSeconds?: number,
): string | undefined {
  const first = activeHooks[0];
  if (!first) return undefined;

  const total = first.total;
  const settled = activeHooks.filter((hook) => hook.settled).length;
  const many = total > 1;
  const message = normalizeStatusMessage(
    activeHooks.find((hook) => !hook.settled)?.statusMessage,
  );

  // 【補足】メッセージの有無 × フックが 1 個か複数か、の 4 通りで i18n キーを選ぶ。
  // 例: 'status.hook.running.many' →「PreToolUse フック実行中 (1/3)」のような文言。
  // elapsedSeconds が指定されれば、さらに経過秒数を付けた文言で包む。
  const text = get(
    message
      ? many
        ? 'status.hook.message.many'
        : 'status.hook.message.one'
      : many
        ? 'status.hook.running.many'
        : 'status.hook.running.one',
    { message, event: first.eventName, settled, total },
  );
  if (elapsedSeconds === undefined) return text;
  return get('status.hook.elapsed', {
    text,
    seconds: elapsedSeconds,
  });
}
