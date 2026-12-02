/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 廃止済みの `qwen auth` コマンド（およびその旧サブコマンド）を受け付け、
// 「このコマンドは削除された。代わりに /auth や環境変数で設定せよ」という案内を表示して終了する。
// register-top-level-commands.ts の registerTopLevelCommands() から、引数に auth が含まれるときだけ
// 遅延 import（dynamic import）される。認証の実際の設定は対話モードの /auth スラッシュコマンド
// （packages/cli/src/ui/commands/authCommand.ts）や環境変数・settings.json で行う。

import { authCommandMetadata } from './auth-command-metadata.js';
import type { Argv, CommandModule } from 'yargs';
import { t } from '../i18n/index.js';

// 【補足】色付けは標準出力が端末（TTY）で、かつ NO_COLOR 環境変数（色を無効化する慣習的な変数）が
// 未設定のときだけ行う。パイプやファイルへのリダイレクト時に ANSI エスケープが混入するのを防ぐ。
// `process.env['NO_COLOR']` とブラケット記法なのは、tsconfig.json の noPropertyAccessFromIndexSignature 設定のため。
const shouldUseColor = () =>
  Boolean(process.stdout.isTTY && !process.env['NO_COLOR']);

const color = (value: string, code: string) =>
  shouldUseColor() ? `\x1b[${code}m${value}\x1b[0m` : value;

const cyan = (value: string) => color(value, '36');
const yellow = (value: string) => color(value, '33');

export const buildRemovalNotice = (): string =>
  [
    '',
    yellow(t('⚠  qwen auth has been removed.')),
    '',
    `  ${cyan(t('Interactive'))}   →  ${t('run qwen and use /auth to configure providers')}`,
    `  ${cyan(t('CI / Headless'))} →  ${t('set provider environment variables, for example OPENAI_API_KEY + OPENAI_BASE_URL + OPENAI_MODEL')}`,
    `                     ${t('or pass --openai-api-key, --openai-base-url, --model')}`,
    `  ${cyan(t('Coding Plan'))}   →  ${t('set BAILIAN_CODING_PLAN_API_KEY and use the Coding Plan base URL for your region')}`,
    `                     ${t('China: https://coding.dashscope.aliyuncs.com/v1')}`,
    `                     ${t('International: https://coding-intl.dashscope.aliyuncs.com/v1')}`,
    `  ${cyan(t('Token Plan'))}    →  ${t('set BAILIAN_TOKEN_PLAN_API_KEY and use the Token Plan base URL for your region')}`,
    `                     ${t('China: https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')}`,
    `                     ${t('International: https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1')}`,
    `  ${cyan(t('OpenRouter'))}    →  ${t('set OPENROUTER_API_KEY and OPENAI_BASE_URL=https://openrouter.ai/api/v1')}`,
    `  ${cyan(t('Requesty'))}      →  ${t('set REQUESTY_API_KEY and OPENAI_BASE_URL=https://router.requesty.ai/v1')}`,
    `  ${cyan(t('Qwen OAuth'))}    →  ${t('run qwen interactively and use /auth; OAuth cannot be configured with env vars alone')}`,
    `  ${cyan(t('Scripted'))}      →  ${t('edit ~/.qwen/settings.json, or run qwen interactively once')}`,
    '',
    `  ${t('Check auth status')} → ${cyan('/doctor')}`,
    '',
  ].join('\n');

// 【補足】process.exit(0) を write のコールバック内で呼ぶのは、出力がパイプ等で非同期に
// 書き出される場合でも、書き込み完了前にプロセスが終了して案内文が欠けないようにするため。
export const printRemovalNotice = () => {
  process.stdout.write(buildRemovalNotice(), () => process.exit(0));
};

// 【補足】以前存在したサブコマンド名。`qwen auth status` のように旧サブコマンドを指定しても
// yargs の「不明なコマンド」エラーにせず、同じ削除案内を表示するために非表示（describe: false）で登録する。
const legacySubcommands = [
  'status',
  'coding-plan',
  'openrouter',
  'requesty',
  'api-key',
  'qwen-oauth',
];

// 【補足】CommandModule は yargs のコマンド定義型（Java でいえばコマンドを表すインターフェース実装）。
// strict(false) で未知のオプションや位置引数（[legacyArgs..]）を許容し、どんな旧形式の呼び出しでも
// 必ず printRemovalNotice に到達させる。
export const authCommand: CommandModule = {
  ...authCommandMetadata,
  builder: (yargs: Argv) => {
    let y = yargs.version(false).strict(false);
    for (const name of legacySubcommands) {
      y = y.command({
        command: `${name} [legacyArgs..]`,
        describe: false,
        builder: (subYargs: Argv) => subYargs.strict(false),
        handler: printRemovalNotice,
      });
    }
    return y;
  },
  handler: printRemovalNotice,
};
