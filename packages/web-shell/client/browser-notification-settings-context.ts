/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createContext, useContext } from 'react';
import type { WebShellLanguage } from './i18n';

// 【補足】このファイルの役割:
// ブラウザのデスクトップ通知（Web Notifications API）設定を React Context で共有するための型と Context。
// - 値を供給するのは browser-turn-notifications.tsx の StandaloneNotifications（Provider）。
// - 読み取るのは components/messages/BrowserNotificationControl.tsx（設定 UI）や App.tsx など。
// - 型と Context だけを別ファイルに分けているのは、設定 UI 側が通知の実装本体
//   （browser-turn-notifications.tsx）を import せずに済むようにするため【推測】。

// 【補足】ブラウザ標準の通知許可状態 NotificationPermission（'default' | 'granted' | 'denied'）に、
// 「この環境では通知が使えない（非セキュアコンテキストや API 非対応）」を表す 'unavailable' を加えたユニオン型。
export type BrowserNotificationPermissionState =
  | NotificationPermission
  | 'unavailable';

// 【補足】設定 UI が参照・操作する通知設定。
// - enabled: ユーザーが通知を ON にしているか（localStorage に保存）。
// - permission: ブラウザの通知許可状態。
// - pending: 許可ダイアログの応答待ち中か。
// - persistent: 設定が localStorage に保存できる（ブラウザを閉じても残る）か。
// - error: 有効化や通知表示に失敗したか。
// - setEnabled: ON/OFF の切り替え（ON 時は必要なら許可ダイアログを出すので async）。
// - requestPermissionOnce: 初回だけ自動で許可を求める。
// - refreshPermission: 許可状態を再読み込みする。
// - syncLanguage: 通知文言の言語をアプリの表示言語に合わせる。
export interface BrowserNotificationSettings {
  enabled: boolean;
  permission: BrowserNotificationPermissionState;
  pending: boolean;
  persistent: boolean;
  error: boolean;
  setEnabled(enabled: boolean): Promise<void>;
  requestPermissionOnce(): void;
  refreshPermission(): void;
  syncLanguage(language: WebShellLanguage): void;
}

// 【補足】既定値 undefined は「通知機能が無効（iframe 内や非アクティブなペイン）」を表す。
// 利用側は undefined を考慮して `?.` で呼び出す必要がある。
export const BrowserNotificationSettingsContext = createContext<
  BrowserNotificationSettings | undefined
>(undefined);

export function useBrowserNotificationSettings() {
  return useContext(BrowserNotificationSettingsContext);
}
