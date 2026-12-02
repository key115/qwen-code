/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { terminalCapabilityManager } from '../utils/terminalCapabilityManager.js';

export interface KittyProtocolStatus {
  enabled: boolean;
  checking: boolean;
}

/**
 * Hook that returns the cached Kitty keyboard protocol status.
 * Detection is done once at app startup to avoid repeated queries.
 */
// キャッシュしてある Kitty キーボードプロトコルの状態を返すフック。
// 問い合わせを繰り返さずに済むよう、アプリケーションの起動時に一度だけ検出する。
export function useKittyKeyboardProtocol(): KittyProtocolStatus {
  const [status] = useState<KittyProtocolStatus>({
    enabled: terminalCapabilityManager.isKittyProtocolEnabled(),
    checking: false,
  });

  return status;
}
