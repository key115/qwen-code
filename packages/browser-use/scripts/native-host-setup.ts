#!/usr/bin/env node
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fileURLToPath } from 'node:url';
import {
  installChromeNativeHost,
  nativeHostInstallHome,
  statusChromeNativeHost,
  uninstallChromeNativeHost,
} from '../src/native-host-installer.js';

// 【補足】このファイルの役割: Chrome の Native Messaging Host マニフェストを導入・確認・削除する CLI。
// build.mjs で dist/scripts/native-host-setup.js にバンドルされ、package.json の
// native-host:install / status / uninstall スクリプトから実行される。実処理は
// src/native-host-installer.ts にあり、ここは引数の振り分けと JSON 出力だけを行う。
// nativeHostPath は同じ dist/ にある native-host.js（Chrome が起動する Host 本体）を指す。
const command = process.argv[2] ?? 'status';
const options = {
  homeDir: nativeHostInstallHome(),
  nativeHostPath: fileURLToPath(new URL('../native-host.js', import.meta.url)),
};

const result =
  command === 'install'
    ? await installChromeNativeHost(options)
    : command === 'uninstall'
      ? await uninstallChromeNativeHost(options)
      : command === 'status'
        ? await statusChromeNativeHost(options)
        : null;

// 【補足】未知のコマンドでは result が null になり、使い方を表示して終了コード 2 で終える。
// install 成功時は「既に動いている Host は次回起動まで古いまま」である旨の通知を出力に含める。
if (!result) {
  process.stderr.write(
    'Usage: native-host-setup.js install|status|uninstall\n',
  );
  process.exit(2);
}
process.stdout.write(
  JSON.stringify({
    command,
    ...result,
    ...(command === 'install'
      ? {
          activation: 'next-host-start',
          notice:
            'Running Native Hosts and sessions remain active. Reconnect the extension after those sessions finish to use the installed Host.',
        }
      : {}),
  }) + '\n',
);
