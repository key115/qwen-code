/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Replicating the bits of UpdateInfo we need from update-notifier
// update-notifier の UpdateInfo から必要な部分をここに再現する。
export interface UpdateInfo {
  latest: string;
  current: string;
  name: string;
  type?: string;
}

export type UpdateStatus = 'updating' | 'success' | 'failed';

export interface UpdateObject {
  message: string;
  update: UpdateInfo;
  isUpdating?: boolean;
  /** Current display status — drives the header inline indicator. */
  // 現在の表示状態。
  // ヘッダー内のインジケーターを制御する。
  status?: UpdateStatus;
}
