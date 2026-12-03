/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  FrameworkInitInput,
  FrameworkMode,
} from '../framework/appFramework.js';
import type { SettingsService } from '@qwen-code/resource';
import type { EntryFramework } from '../framework/entryFramework.js';

// 【補足】このファイルの役割: 起動モード（FrameworkMode: tui/acp/sdk/headless/daemon/
// remoteWorker/command）に応じて、対応するエントリー用 Framework クラスを生成する
// ファクトリー。各 Framework は `await import()`（動的 import）で必要になった時だけ
// 読み込むため、使わないモードのコードを起動時に評価せずに済む（起動高速化）。
// 呼び出し元: packages/harness/cli/src/qwen.tsx の main 処理
// （options.createFramework で差し替え可能。runCli.ts の CliFrameworkFactory を参照）。

/** Creates an entry Framework only when its command needs runtime resources. */
// コマンドがランタイムのリソースを必要とする場合だけ、エントリー用の Framework を作成する。
export type CliFrameworkFactory = (
  signal: AbortSignal,
  settings: SettingsService,
  mode: FrameworkMode,
  input: FrameworkInitInput,
) => EntryFramework | Promise<EntryFramework>;

/** Callback owned by main; commands select an entry without owning its lifetime. */
// main が管理するコールバック。コマンドはエントリーを選ぶだけで、存続期間は管理しない。
export type StartFramework = (
  mode: FrameworkMode,
  input: FrameworkInitInput,
) => Promise<EntryFramework>;

// 【補足】signal は起動処理全体の中断シグナル（AbortSignal）、settings は設定サービス、
// input は Framework 初期化に渡す入力。未知の mode は例外にする。
export async function createFramework(
  signal: AbortSignal,
  settings: SettingsService,
  mode: FrameworkMode,
  input: FrameworkInitInput,
): Promise<EntryFramework> {
  switch (mode) {
    case 'tui': {
      const { TuiAppFramework } = await import(
        '../framework/tuiAppFramework.js'
      );
      return new TuiAppFramework(signal, settings, input);
    }
    case 'acp': {
      const { AcpAppFramework } = await import(
        '../framework/acpAppFramework.js'
      );
      return new AcpAppFramework(signal, settings, input);
    }
    case 'sdk': {
      const { SdkAppFramework } = await import(
        '../framework/sdkAppFramework.js'
      );
      return new SdkAppFramework(signal, settings, input);
    }
    case 'headless': {
      const { HeadlessAppFramework } = await import(
        '../framework/headlessAppFramework.js'
      );
      return new HeadlessAppFramework(signal, settings, input);
    }
    case 'daemon': {
      const { DaemonAppFramework } = await import(
        '../framework/daemonAppFramework.js'
      );
      return new DaemonAppFramework(signal, settings, input);
    }
    case 'remoteWorker': {
      const { RemoteWorkerAppFramework } = await import(
        '../framework/remoteWorkerAppFramework.js'
      );
      return new RemoteWorkerAppFramework(signal, settings, input);
    }
    case 'command': {
      const { CommandAppFramework } = await import(
        '../framework/commandAppFramework.js'
      );
      return new CommandAppFramework(signal, settings, input);
    }
    default:
      throw new Error(`Unsupported framework entry: ${mode}`);
  }
}
