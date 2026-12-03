/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ConfigurationError, resolveConfig } from './config.js';
import { runMcp } from './mcp.js';
import { installEnvironmentProxy } from './proxy.js';

// 【補足】このファイルの役割: Qwen Code 本体に同梱（bundle）される Mem0 用 MCP サーバーのエントリーポイント。
// ユーザー設定 `memory.mem0` を使う「通常の Mem0 連携」はこちらを使う（README 冒頭参照）。
// esbuild.config.js でビルド対象に指定され、packages/cli/src/config/mem0-settings.ts が
// MCP サーバー定義を組み立てて子プロセスとして起動する。
// main.ts との違い:
//   - 設定をファイルではなく環境変数 QWEN_BUNDLED_MEM0_CONFIG（JSON 文字列）で受け取る
//   - version 1 かつ type 'mem0' の設定だけを受け付ける
// 処理の流れ:
//   1. 環境変数を読み、空や 64 KiB 超なら拒否（config.ts の MAX_CONFIG_BYTES と同じ上限）
//   2. JSON.parse → resolveConfig()（zod 検証 + 資格情報の環境変数読み込み）
//   3. Mem0 用の設定であることを確認
//   4. プロキシ設定を適用し、runMcp(config) で MCP サーバーを開始
// 【補足】JSON.parse の構文エラーは ConfigurationError ではないため、"Mem0 startup failed." になる。
try {
  const source = process.env['QWEN_BUNDLED_MEM0_CONFIG'];
  if (!source || Buffer.byteLength(source) > 64 * 1024) {
    throw new ConfigurationError(
      'Bundled Mem0 configuration is missing or invalid.',
    );
  }
  const config = await resolveConfig(JSON.parse(source));
  if (config.version !== 1 || config.provider.type !== 'mem0') {
    throw new ConfigurationError('Bundled Mem0 requires a Mem0 configuration.');
  }
  installEnvironmentProxy();
  await runMcp(config);
} catch (error) {
  process.stderr.write(
    '[mem0] ' +
      (error instanceof ConfigurationError
        ? error.message
        : 'Mem0 startup failed.') +
      '\n',
  );
  process.exitCode = 1;
}
