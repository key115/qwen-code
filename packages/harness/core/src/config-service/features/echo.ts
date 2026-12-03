/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { runLogger } from '../../utils/runLogger.js';
import { subscribeConfigValue } from '../index.js';

// 【補足】このファイルの役割: 'echo' という疎通確認用の機能ゲート。値を受け取ったらログに出すだけで、
// 機能の動作には影響しない。設定配信経路（リモート設定 → ConfigService → 購読者）が届いているかの確認用と思われる【推測】。
// EnvConfigService は onValueChange を呼ばないので、環境変数実装ではこのログは出ない。

/** Register the echo feature gate (called by features/index.ts) （echo 機能ゲートを登録する。features/index.ts から呼ばれる） */
export function registerEchoFeature(): void {
  subscribeConfigValue('echo', (value) => {
    if (value === undefined) {
      return;
    }

    runLogger.log('[config-service] Echo feature gate value received', {
      value,
    });
  });
}
