/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core パッケージの全テストの前に実行される共通セットアップ。
// packages/harness/core/vitest.config.ts の `setupFiles: ['./src/test-utils/setup.ts']` で指定されており、
// 各テストファイルの読み込み前にグローバルな環境（環境変数、イベント、ストレージのモック）を整える。
// ここを変えると core の全テストに影響する点に注意。

// Unset NO_COLOR environment variable to ensure consistent theme behavior between local and CI test runs
// 環境変数 NO_COLOR を削除し、ローカルと CI でテーマ（色付け）の挙動を揃える。
// 【補足】CI 環境では NO_COLOR が設定されていることがあり、色付き出力のスナップショットが環境差で崩れるのを防ぐ。
// import より前に書かれているが、ESM の import は巻き上げられるため実行順は import の後になる点に注意。
if (process.env['NO_COLOR'] !== undefined) {
  delete process.env['NO_COLOR'];
}

import { setSimulate429 } from '../utils/testUtils.js';
import { vi, afterEach } from 'vitest';
import { coreEvents } from '../utils/events.js';

// Core tests use the static constants exported by config/brand.ts.
// core のテストは config/brand.ts が export する静的な定数（ブランド名など）をそのまま使う。
// 【補足】つまりブランド設定をテスト用に差し替える処理はここでは行わない、という明示。

// Increase max listeners to avoid warnings in large test suites
// 大規模なテストスイートで警告が出ないよう、リスナー上限を引き上げる。
// 【補足】Node の EventEmitter は同一イベントのリスナーが 10 を超えると MaxListenersExceededWarning を出す。
// coreEvents（core 全体で共有するイベントバス）には多数のテストが購読を登録するため 100 にしている。
coreEvents.setMaxListeners(100);

// Disable 429 simulation globally for all tests
// 全テストで 429（レート制限）エラーのシミュレーションを無効にする。
// 【補足】utils/testUtils.ts には意図的に 429 を発生させてリトライ処理を試す仕組みがあり、
// 通常のテストに混入しないよう既定でオフにしている。
setSimulate429(false);

// 【補足】各テスト後に vi.stubEnv() で差し替えた環境変数を元に戻し、テスト間の汚染を防ぐ。

afterEach(() => {
  vi.unstubAllEnvs();
});

// Default mocks for Storage to prevent disk access in most tests.
// These can be overridden in specific tests using vi.unmock().
//
// 日本語
// 大半のテストでディスクアクセスを防ぐための、Storage の既定モック。
// 個別のテストでは vi.unmock() で上書き（解除）できる。
// 【補足】本物の Storage は ~/.qwen 配下などにディレクトリを作るため、initialize() を何もしない関数にし、
// プロジェクト識別子も固定値 'project-slug' を返すようにして、テスト結果を環境非依存にしている。
// importOriginal() で本物のモジュールを取り、prototype（クラスのメソッド定義）を直接書き換える方式。

vi.mock('../config/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/storage.js')>();
  actual.Storage.prototype.initialize = vi.fn(() => Promise.resolve(undefined));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (actual.Storage.prototype as any).getProjectIdentifier = vi.fn(
    () => 'project-slug',
  );
  return actual;
});
