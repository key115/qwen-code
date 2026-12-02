#!/usr/bin/env node

/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 公開版 Qwen Code CLI の実行エントリー（ビルド後は dist/bin.js、`qwen` コマンドの本体）。
// 1 行目の `#!/usr/bin/env node`（shebang）で Node.js スクリプトとして直接実行できる。
// 実際の起動処理はすべて src/startup/runCli.ts の runCli() に委譲し、ここでは公開版の既定値だけを渡す:
//   - defaultAuthType: 既定の認証方式
//   - defaultThemePair: ダーク/ライト端末での既定テーマ
//   - declarations: インストール/更新系と認証系のアプリプラグイン（AppPlugin）。動的 import で遅延読み込みし、
//     起動時間を短く保つ。
// 製品（商用）版は同じ runCli() を別の設定・プラグインで呼ぶ（packages/harness/cli/AGENTS.md 参照）。
import { runCli } from './src/startup/runCli.js';

// 【補足】`void` は Promise を意図的に待たない（floating promise の lint 警告を抑える）ための演算子。
// エラー処理は runCli() 内部（handleMainError）で行う。
void runCli({
  defaultAuthType: 'qoder-oauth',
  defaultThemePair: { dark: 'Qwen Dark', light: 'Qwen Light' },
  declarations: async () => {
    const { QwenInstallationPlugin } = await import(
      './src/installation/plugin.js'
    );
    const { AuthPlugin } = await import('./src/auth/authPlugin.js');
    return [new QwenInstallationPlugin(), new AuthPlugin()];
  },
});
