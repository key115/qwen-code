/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  sessionId as generatedInitialSessionId,
  type Config,
} from '@qwen-code/core';
import type { CliArgs } from '../config/config.js';
import type { LoadedSettings } from '../config/settings.js';
import type { StartupPolicy } from './startupPolicy.js';
import type { EntryFramework } from '../framework/entryFramework.js';

// 【補足】このファイルの役割: 起動処理の各段階で受け渡す「起動コンテキスト」の型定義。
// シェル情報（cwd・デバッグ有無・Node メモリ引数）、設定（settings と CLI 引数）、
// 初期セッション ID、起動ポリシーをまとめ、設定完了後は Config と Framework を加えた
// ConfiguredStartupContext になる。
// 主な生成元: packages/harness/cli/src/startup/rootCommandHandler.ts。利用先: startup/options/*.ts、
// startup/route/*.ts。
export interface ShellBootstrap {
  cwd: string;
  isDebugMode: boolean;
  nodeMemoryArgs: string[];
}

export interface SettingsBootstrap {
  settings: LoadedSettings;
  argv: CliArgs;
}

export interface SessionBootstrap {
  initialSessionId: string;
}

// 【補足】--session-id が指定されていればそれを、無ければ core がモジュール読み込み時に
// 生成した ID（generatedInitialSessionId）を初期セッション ID として使う。
export function createSessionBootstrap(
  argv: Pick<CliArgs, 'sessionId'>,
): SessionBootstrap {
  return {
    initialSessionId: argv.sessionId ?? generatedInitialSessionId,
  };
}

interface StartupContextBase {
  shell: ShellBootstrap;
  settings: SettingsBootstrap;
  session: SessionBootstrap;
  policy: StartupPolicy;
}

// 【補足】phase: 'configured' はリテラル型の判別用フィールド。【推測】将来、設定前の
// 段階のコンテキストとユニオンにして phase で区別できるようにするための形。
export type ConfiguredStartupContext = StartupContextBase & {
  phase: 'configured';
  config: Config;
  framework: EntryFramework;
};
