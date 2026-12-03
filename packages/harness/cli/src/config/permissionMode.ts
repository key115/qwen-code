/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 権限モード（permission mode。default / plan / yolo などツール実行の
// 承認方針）の文字列を正規化する関数を、@qwen-code/resource パッケージから再エクスポートするだけの薄い窓口。
// config/cliEnvironment.ts から import される。実装本体は resource パッケージ側にあり、
// CLI 側のモジュールが他パッケージの内部配置に直接依存しないようにしている【推測】。

export { normalizePermissionModeValue } from '@qwen-code/resource';
