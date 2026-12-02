/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TUI（対話型ターミナル UI）専用の最小のアプリプラグイン。
// /peers スラッシュコマンド（ui/commands/peersCommand.ts）を提供するだけで、
// 初期化・破棄で行う処理は無い。framework/tuiAppFramework.ts で
// 製品プラグインより先頭に `new PeersPlugin()` として登録される。
// `1 as const` はリテラル型 1 として固定する指定（AppPlugin の apiVersion: 1 型に合わせるため）。

import type { AppPlugin } from './types.js';
import { peersCommand } from '../ui/commands/peersCommand.js';

export class PeersPlugin implements AppPlugin {
  readonly apiVersion = 1 as const;
  readonly id = 'cli-peers';

  async initialize(): Promise<void> {}

  async dispose(): Promise<void> {}

  getSlashCommands() {
    return [peersCommand];
  }
}
