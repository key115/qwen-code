/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  runLogger,
  writeToStdout,
  BRAND_CLI_NAME,
} from '@qwen-code/core';
import type { LoadedSettings } from '../config/settings.js';
import { sanitizeForDisplay } from '../ui/utils/textUtils.js';
import { TerminalCapabilityManager } from '../ui/utils/terminalCapabilityManager.js';

// 【補足】このファイルの役割: エージェントがユーザーの操作待ち（ツール承認など）になったときや、
// セッションが完了したときに、端末経由でデスクトップ通知を出す。
// 仕組み: OSC 9 エスケープシーケンス（`ESC ] 9 ; メッセージ BEL`）を標準出力に書くと、iTerm2 などの
// 対応端末が OS の通知として表示する。非対応端末では BEL（ベル音）だけを鳴らす。
// 主な呼び出し元: ui/hooks/useRunEventNotifications.ts。設定 general.enableNotifications が true のときのみ動作する。

// 【補足】通知の各部分の最大文字数。長すぎる通知が切れたり端末を乱したりしないよう切り詰める。
export const MAX_NOTIFICATION_TITLE_CHARS = 48;
export const MAX_NOTIFICATION_SUBTITLE_CHARS = 64;
export const MAX_NOTIFICATION_BODY_CHARS = 180;

// 【補足】BEL（\x07）はベル文字で、OSC シーケンスの終端としても使われる。OSC9_PREFIX は ESC ] 9 ;。
const BEL = '\x07';
const OSC9_PREFIX = '\x1b]9;';
const OSC9_SEPARATOR = ' | ';
const MAX_OSC9_MESSAGE_CHARS =
  MAX_NOTIFICATION_TITLE_CHARS +
  MAX_NOTIFICATION_SUBTITLE_CHARS +
  MAX_NOTIFICATION_BODY_CHARS +
  OSC9_SEPARATOR.length * 2;

export interface RunEventNotificationContent {
  title: string;
  subtitle?: string;
  body: string;
}

// 【補足】通知のきっかけとなるイベント（type で種類を区別する判別可能ユニオン型 discriminated union）。
// 'attention' = ユーザーの対応が必要、'session_complete' = 実行完了。
export type RunEventNotificationEvent =
  | {
      type: 'attention';
      heading?: string;
      detail?: string;
    }
  | {
      type: 'session_complete';
      detail?: string;
    };

// 【補足】制御文字の除去と文字数制限を行い（sanitizeForDisplay）、空になった項目には既定の文言を入れる。
// 制御文字が残るとエスケープシーケンスに割り込まれて端末表示が壊れる恐れがあるため、ここで無害化する。
function sanitizeNotificationContent(
  content: RunEventNotificationContent,
): RunEventNotificationContent {
  const cliName = BRAND_CLI_NAME;
  const title = sanitizeForDisplay(content.title, MAX_NOTIFICATION_TITLE_CHARS);
  const subtitle = content.subtitle
    ? sanitizeForDisplay(content.subtitle, MAX_NOTIFICATION_SUBTITLE_CHARS)
    : undefined;
  const body = sanitizeForDisplay(content.body, MAX_NOTIFICATION_BODY_CHARS);

  return {
    title: title || cliName,
    subtitle: subtitle || undefined,
    body: body || `Open ${cliName} for details.`,
  };
}

export function buildRunEventNotificationContent(
  event: RunEventNotificationEvent,
): RunEventNotificationContent {
  const cliName = BRAND_CLI_NAME;
  if (event.type === 'attention') {
    return sanitizeNotificationContent({
      title: `${cliName} needs your attention`,
      subtitle: event.heading ?? 'Action required',
      body: event.detail ?? `Open ${cliName} to continue.`,
    });
  }

  return sanitizeNotificationContent({
    title: `${cliName} session complete`,
    subtitle: 'Run finished',
    body: event.detail ?? 'The session finished successfully.',
  });
}

// 【補足】設定 general.enableNotifications が明示的に true のときだけ通知を有効にする（既定は無効）。
export function isNotificationsEnabled(settings: LoadedSettings): boolean {
  const general = settings.merged.general as
    | { enableNotifications?: boolean }
    | undefined;

  return general?.enableNotifications === true;
}

function buildTerminalNotificationMessage(
  content: RunEventNotificationContent,
): string {
  const pieces = [content.title, content.subtitle, content.body].filter(
    Boolean,
  );
  const combined = pieces.join(OSC9_SEPARATOR);
  return sanitizeForDisplay(combined, MAX_OSC9_MESSAGE_CHARS);
}

// 【補足】端末が OSC 9 通知に対応していれば通知シーケンスを、非対応なら BEL だけを出力する。
function emitOsc9Notification(content: RunEventNotificationContent): void {
  const message = buildTerminalNotificationMessage(content);
  if (!TerminalCapabilityManager.getInstance().supportsOsc9Notifications()) {
    writeToStdout(BEL);
    return;
  }

  writeToStdout(`${OSC9_PREFIX}${message}${BEL}`);
}

// 【補足】通知を出す公開 API。通知が無効、または出力に失敗した場合は false を返す（例外は投げない）。
export async function notifyViaTerminal(
  notificationsEnabled: boolean,
  content: RunEventNotificationContent,
): Promise<boolean> {
  if (!notificationsEnabled) {
    return false;
  }

  try {
    emitOsc9Notification(sanitizeNotificationContent(content));
    return true;
  } catch (error) {
    runLogger.debug('Failed to emit terminal notification:', error);
    return false;
  }
}
