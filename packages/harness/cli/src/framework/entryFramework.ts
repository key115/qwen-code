/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: CLI の起動モードごとの Framework クラス
// （TUI / ACP / デーモン / SDK / ヘッドレス / リモートワーカー / サブコマンド）を
// 1 つのユニオン型 EntryFramework にまとめる。
// startup/frameworkFactory.ts が起動引数に応じていずれか 1 つを生成し、
// startup/runCli.ts・startup/startupContext.ts・qwen.tsx がこの型で受け取る。
// 【補足】`A | B | C` はユニオン型（Java のように共通の親クラスを要求せず、
// 「いずれかの型」であることを表す）。`import type` は型専用の import で、
// 実行時には消えるため循環 import の副作用を起こさない。

import type { TuiAppFramework } from './tuiAppFramework.js';
import type { AcpAppFramework } from './acpAppFramework.js';
import type { DaemonAppFramework } from './daemonAppFramework.js';
import type { SdkAppFramework } from './sdkAppFramework.js';
import type { HeadlessAppFramework } from './headlessAppFramework.js';
import type { RemoteWorkerAppFramework } from './remoteWorkerAppFramework.js';
import type { CommandAppFramework } from './commandAppFramework.js';
export type EntryFramework =
  | TuiAppFramework
  | AcpAppFramework
  | DaemonAppFramework
  | SdkAppFramework
  | HeadlessAppFramework
  | RemoteWorkerAppFramework
  | CommandAppFramework;
