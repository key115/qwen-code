/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { UIState } from '../contexts/UIStateContext.js';
import type { InputState } from '../contexts/InputContext.js';
import { TransientMessageType } from '../../utils/events.js';
import { SHORTCUT_HINTS } from '../constants/shortcuts.js';
import type { I18nService } from '@qwen-code/core';

// 【補足】このファイルの役割: 画面下部のステータス行（StatusRow）に一時的に出す
// 「トースト（toast）」メッセージを、UI 状態と入力状態から 1 件だけ選ぶ純粋関数を提供する。
// 主な呼び出し元: packages/harness/cli/src/ui/components/StatusRow.tsx。
// 戻り値が null なら StatusRow は通常のヒント表示に戻る。
// React コンポーネントではなく普通の関数なので、副作用はなく単体テストしやすい。

// 【補足】トーストの色合い（トーン）。文字列リテラルのユニオン型（union type）で、
// Java の enum に近いが実体はただの文字列。StatusRow 側でテーマ色に対応付けられる【推測】。
export type ToastTone = 'warning' | 'success' | 'error' | 'secondary';

export interface ToastMessage {
  text: string;
  tone: ToastTone;
}

/**
 * Selects the single transient message that temporarily replaces the normal
 * StatusRow tip or shortcut hint.
 */
// 通常の StatusRow のヒントやショートカット案内に一時的に代えて表示するメッセージを1件選ぶ。
export function getToastMessage(
  uiState: UIState,
  inputState: InputState,
  t: I18nService['get'],
): ToastMessage | null {
  // 【補足】if を上から順に評価し、最初に当てはまったものだけを返す＝上にあるほど優先度が高い。
  // 優先順位: 1. Ctrl+C 1 回目（もう一度押すと終了）→ 2. 警告の一時メッセージ →
  // 3. Ctrl+D 1 回目 → 4. Esc 1 回目の案内 → 5. 成功メッセージ → 6. ヒント →
  // 7. キュー（queue）投入エラー → 8. 「Ctrl+O で全文表示できる」案内。
  // 終了確認のような取りこぼすと危険な表示を、成功通知などより先に出すための並びである。
  // t は I18nService['get'] 型（インデックスアクセス型で、I18nService の get メソッドの型を取り出したもの）で、
  // メッセージキーを現在の言語の文字列に変換する。
  if (uiState.ctrlCPressedOnce) {
    return {
      text: t('status.toast.exitAgain', { shortcut: 'Ctrl+C' }),
      tone: 'warning',
    };
  }

  if (
    uiState.transientMessage?.type === TransientMessageType.Warning &&
    uiState.transientMessage.text
  ) {
    return { text: uiState.transientMessage.text, tone: 'warning' };
  }

  if (uiState.ctrlDPressedOnce) {
    return {
      text: t('status.toast.exitAgain', { shortcut: 'Ctrl+D' }),
      tone: 'warning',
    };
  }

  if (inputState.showEscapePrompt) {
    const isPromptEmpty = inputState.buffer.text.length === 0;
    // 【補足】入力欄が空なら「もう一度 Esc で巻き戻し（rewind）」、入力があれば
    // 「もう一度 Esc で入力をクリア」と案内する。入力も履歴も空なら案内することがないので出さない。
    if (!isPromptEmpty || uiState.history.length > 0) {
      return {
        text: t(
          isPromptEmpty
            ? 'status.toast.escapeRewind'
            : 'status.toast.escapeClear',
          { shortcut: 'Esc' },
        ),
        tone: 'secondary',
      };
    }
  }

  if (
    uiState.transientMessage?.type === TransientMessageType.Success &&
    uiState.transientMessage.text
  ) {
    return { text: uiState.transientMessage.text, tone: 'success' };
  }

  if (
    uiState.transientMessage?.type === TransientMessageType.Hint &&
    uiState.transientMessage.text
  ) {
    return { text: uiState.transientMessage.text, tone: 'secondary' };
  }

  if (uiState.queueErrorMessage) {
    return { text: uiState.queueErrorMessage, tone: 'error' };
  }

  if (uiState.showIsExpandableHint) {
    return {
      text: t('status.transcript.view', {
        shortcut: SHORTCUT_HINTS.CTRL_O_KEY,
      }),
      tone: 'secondary',
    };
  }

  return null;
}
