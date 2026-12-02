/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: remoteInput ディレクトリの公開窓口（バレル export）。
// 外部からは './remoteInput/index.js' 経由で Watcher 本体と Context/フックを import できる。
// （ESM では import パスに .js 拡張子を書く。TypeScript ソースでも出力後のパスで指定する点が Java と異なる）

export { RemoteInputWatcher } from './RemoteInputWatcher.js';
export { RemoteInputContext, useRemoteInput } from './RemoteInputContext.js';
