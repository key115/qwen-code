/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { StreamingState } from '../ui/types.js';
import { BRAND_CLI_NAME } from '@qwen-code/core';

// 【補足】このファイルの役割: 端末ウィンドウ（タブ）のタイトル文字列を作る。
// 動的タイトルが有効なら「▲ 操作待ち / ◇ 待機中 / ✦ 作業中」のような状態アイコンとセッションのタイトルを表示し、
// 複数ウィンドウで作業していても状態がひと目で分かるようにする。
// 主な呼び出し元: ui/AppContainer.tsx、interactiveCli.tsx（OSC エスケープシーケンスで端末にタイトルを設定する）。

// 【補足】タイトル計算の入力。streamingState は LLM 応答の進行状態、isConfirming はツール承認待ちかどうか。
export interface TerminalTitleOptions {
  streamingState: StreamingState;
  isConfirming: boolean;
  sessionTitle: string;
  useDynamicTitle: boolean;
}

const MAX_TITLE_LENGTH = 80;
const MAX_PROVISIONAL_TITLE_LENGTH = 60;
const MAX_STATUS_DESCRIPTION_LENGTH = 32;

// 【補足】Windows 上、または Windows Terminal（環境変数 WT_SESSION がある）で動いているかを判定する。
// 引数の既定値に process.platform 等を使うことで、テストでは任意の値を渡して判定を検証できる。
export function isWindowsTerminalHost(
  platform: NodeJS.Platform = process.platform,
  wtSession: string | undefined = process.env['WT_SESSION'],
): boolean {
  return platform === 'win32' || Boolean(wtSession);
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  return text.substring(0, maxLen - 1) + '…';
}

// 【補足】制御文字（\x00-\x1F、\x7F）を空白に置き換え、連続空白を 1 つにまとめて前後を除去する。
// 制御文字がタイトルに混じると、エスケープシーケンスが途中で終わって端末が誤動作する恐れがあるため。
export function sanitizeTitleText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// 【補足】セッションの正式なタイトルが決まる前に、ユーザーが送信したプロンプトから仮のタイトルを作る（最大 60 文字）。
export function createProvisionalTerminalTitle(
  submittedPrompt: string,
): string | null {
  const normalized = sanitizeTitleText(submittedPrompt);
  return normalized
    ? truncate(normalized, MAX_PROVISIONAL_TITLE_LENGTH)
    : null;
}

/**
 * Computes the dynamic terminal window title based on the current CLI state.
 *
 * @param options - The current state of the CLI and environment context
 * @returns A formatted string padded to 80 characters for the terminal title
 */
// 現在の CLI の状態と環境情報を受け取り、端末ウィンドウのタイトルを動的に求める。
// 端末タイトル用に全体を80文字にそろえた文字列を返す。
export function computeTerminalTitle({
  streamingState,
  isConfirming,
  sessionTitle,
  useDynamicTitle,
}: TerminalTitleOptions): string {
  const cliName = BRAND_CLI_NAME;
  const displayTitle =
    sanitizeTitleText(process.env['CLI_TITLE'] || sessionTitle) || cliName;

  if (!useDynamicTitle) {
    const base = `${cliName} `;
    // Max context length is 80 - base.length - 2 (for brackets)
    // 文脈を示す文字列の最大長は 80 - base.length - 2。
    // 最後の 2 文字は括弧の分。
    const maxContextLen = MAX_TITLE_LENGTH - base.length - 2;
    return `${base}(${truncate(displayTitle, maxContextLen)})`.padEnd(
      MAX_TITLE_LENGTH,
      ' ',
    );
  }

  // 【補足】状態に応じてアイコンと状態名を決める: 承認待ち → ▲ Action Required、待機中 → ◇ Ready、それ以外 → ✦ Working。
  let icon: string;
  let statusDescription: string;
  if (
    isConfirming ||
    streamingState === StreamingState.WaitingForConfirmation
  ) {
    icon = '▲';
    statusDescription = 'Action Required';
  } else if (streamingState === StreamingState.Idle) {
    icon = '◇';
    statusDescription = 'Ready';
  } else {
    icon = '✦';
    statusDescription = 'Working';
  }

  const compactStatus = truncate(
    statusDescription,
    MAX_STATUS_DESCRIPTION_LENGTH,
  );
  const prefix = `${icon} `;
  const suffix = ` | ${compactStatus}`;
  const maxSessionTitleLength = Math.max(
    1,
    MAX_TITLE_LENGTH - prefix.length - suffix.length,
  );
  const title = `${prefix}${truncate(
    displayTitle,
    maxSessionTitleLength,
  )}${suffix}`;

  // Fixed width prevents taskbar icon resizing/jitter.
  // タスクバーのアイコンのサイズが変わったり、表示位置が揺れたりしないよう幅を固定する。
  return title.padEnd(MAX_TITLE_LENGTH, ' ').substring(0, MAX_TITLE_LENGTH);
}
