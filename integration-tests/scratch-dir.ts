/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { rm } from 'node:fs/promises';

// 【補足】このファイルの役割: 統合テストが作る一時ディレクトリ（scratch dir）の
// 命名プレフィックスと、失敗してもテストを落とさない削除関数を提供する。
// プレフィックスは globalSetup.ts の掃除処理（sweepLeakedQwenHomes）と対応しており、
// 名前を変えると取り残された一時ディレクトリが永久に消されなくなる点に注意。
// 主な利用元: cli/acp-integration.test.ts、helpers/hosted-*.ts、scratch-dir.test.ts。

// Prefix of the per-agent QWEN_HOMEs cli/acp-integration.test.ts creates
// directly under the OS temp dir. It must stay nested under the sweeper's
// prefix (HERMETIC_HOME_PREFIX in globalSetup.ts): sweepLeakedQwenHomes
// reclaims exactly the tmpdir entries that start with it and are older than
// a day, so a home outside it is orphaned permanently the moment a worker is
// torn down before its best-effort cleanup runs. globalSetup.test.ts pins
// this nesting.
//
// 日本語
// cli/acp-integration.test.ts が OS の一時ディレクトリ直下に作るエージェントごとの
// QWEN_HOME のプレフィックス。掃除処理のプレフィックス（globalSetup.ts の
// HERMETIC_HOME_PREFIX）の「下」に収まる名前でなければならない。sweepLeakedQwenHomes は
// そのプレフィックスで始まり 1 日以上経過した tmpdir のエントリだけを回収するため、
// 外れた名前のホームは、ワーカーがベストエフォートの後片付け前に終了した時点で
// 永久に放置される。この入れ子関係は globalSetup.test.ts で固定（検証）されている。
export const ACP_HOME_PREFIX = 'qwen-e2e-home-acp-';

// Per-case roots of the Hosted process suite (helpers/hosted-*.ts), under the
// same sweeper contract.
// Hosted プロセススイート（helpers/hosted-*.ts）がテストケースごとに作るルート。
// 上と同じ掃除処理の契約に従う（同じプレフィックス配下に置く）。
export const HOSTED_HOME_PREFIX = 'qwen-e2e-home-hosted-';
export const HOSTED_STORE_PREFIX = 'qwen-e2e-home-hosted-store-';

// 【補足】一時ディレクトリを再帰的に削除する。失敗しても例外を投げず警告ログだけ出す。
// テストの afterEach / afterAll などの後片付けから呼ばれる想定。
export async function removeScratchDir(dir: string): Promise<void> {
  try {
    // A CLI child outliving its test keeps writing under its scratch dir, so
    // the removal walk can reach a directory that refills before the rmdir —
    // retries absorb that. The catch is what matters: a cleanup that cannot
    // finish must not turn an all-green run red, the way the memory-file
    // restore did in #10325.
    //
    // 日本語
    // テスト終了後も生き残った CLI 子プロセスが scratch dir に書き込み続けることがあり、
    // 削除処理がディレクトリを辿っている間に中身が再び増えて rmdir が失敗しうる。
    // リトライ（maxRetries / retryDelay）はそれを吸収するためのもの。
    // 重要なのは catch の方で、終わらない後片付けのせいで全テスト成功の実行を
    // 失敗扱いにしてはならない（#10325 でメモリファイルの復元処理がそうなった）。
    await rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  } catch (e) {
    console.error(`Warning: could not remove ${dir}:`, e);
  }
}
