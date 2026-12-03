/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// A missing build makes every run throw, which would satisfy every pending
// case; stop the whole run instead. Kept free of vitest imports, which
// globalSetup cannot load.
//
// 日本語
// ビルドが無いと全実行が例外になり、それで pending（未実装項目）のケースが「期待どおり失敗」として
// すべて通ってしまう。それを避けるため、テスト全体をここで止める。globalSetup からは vitest を
// import できないので、このファイルは vitest に依存しないようにしている。
//
// 【補足】このファイルの役割: e2e/vitest.config.ts の globalSetup として、全テスト開始前に 1 回だけ実行され、
// テスト対象の CLI（packages/qwen/dist/main.js）がビルド済みかを確認する。
export default function setup(): void {
  const cli = fileURLToPath(new URL('../../dist/main.js', import.meta.url));
  if (!existsSync(cli)) {
    throw new Error(`${cli} is missing; run \`npm run build\` first.`);
  }
}
