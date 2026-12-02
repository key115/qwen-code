/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: nonInteractive/io ディレクトリのバレル（再エクスポート用の入口）ファイル。
// 現在は StreamJsonOutputAdapter のみを公開する。Java のパッケージ公開 API に近い位置付け。
// 主な利用元: packages/cli/src/dualOutput/DualOutputBridge.ts。
export { StreamJsonOutputAdapter } from './StreamJsonOutputAdapter.js';
