#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 新しい Harness カーネル版 Qwen Code CLI（パッケージ @qwen-code/qwen-code-next、
// コマンド名 qwen）のエントリーポイント。package.json の bin で dist/main.js として公開される。
// 本体のロジックは共通基盤 @qwen-code/cli（packages/harness/cli）の runCli() にあり、ここでは
// Qwen 固有の差分（既定の認証方式・テーマ・設定スキーマの上書き・未対応サブコマンドの案内）だけを渡す。
// 先頭の #! 行（shebang）は、Unix で `qwen` として直接実行したときに node で起動させるための指定。
import { runCli } from '@qwen-code/cli';

// 【補足】void は「戻り値の Promise を意図的に待たない」ことを明示する書き方（lint の floating promise 警告対策）。
// prepareSettings / declarations は動的 import（await import(...)）で遅延読み込みにしており、
// 必要になるまで該当モジュールを読み込まないことで起動を軽くしている。
// - prepareSettings: 設定サービスを Qwen 版（settings-preparation.ts）に差し替える
// - declarations: 追加のサブコマンド定義（command-declarations.ts）を返す
void runCli({
  defaultAuthType: 'openai',
  defaultThemePair: { dark: 'Qwen Dark', light: 'Qwen Light' },
  prepareSettings: async () => {
    const { prepareQwenSettings } = await import('./settings-preparation.js');
    return prepareQwenSettings();
  },
  declarations: async () => {
    const { createCommandDeclarations } = await import(
      './command-declarations.js'
    );
    return createCommandDeclarations();
  },
});
