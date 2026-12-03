/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト専用の `lodash-es/noop.js` 代替実装。
// vitest.config.ts の resolve.alias で、テスト時だけ本物の lodash-es の代わりに読み込まれる。
// noop は「何もしない関数」で、コールバックの既定値などに使われる。
export default function noop(): void {}
