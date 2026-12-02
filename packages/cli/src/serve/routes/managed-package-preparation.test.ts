/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./managed-package-preparation.ts の registerManagedPackagePreparation()
// が登録する 2 つのルートの結合テスト。
//   - POST {base}/managed-packages/prepare : 拡張機能（extension）の元ソースからマネージド
//     パッケージ（package.tar.gz）を一時ディレクトリに準備し、取得用 archiveUrl を返す
//   - GET  {base}/managed-packages/:preparationId/archive : 準備済みアーカイブをストリーム配信する
// 検証の焦点は「準備を要求したワークスペースのコントローラー（ExtensionsController）だけが
// アーカイブを取得できること」と「準備中にコントローラーが入れ替わったら結果を破棄すること」。
// 本番では ./workspace-extensions.ts から registerManagedPackagePreparation() が呼ばれる。
// supertest ではなく実ポート（127.0.0.1 のランダムポート）で listen し、グローバル fetch で叩いている。
import express from 'express';
import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { registerManagedPackagePreparation } from './managed-package-preparation.js';
import type { ExtensionsController } from './workspace-extensions-controller.js';

// 【補足】vi.hoisted() で作ったモック関数は、ファイル先頭へ巻き上げられる vi.mock() のファクトリから
// 参照できる（通常の const は巻き上げ時点では未初期化のため参照できない）。
// core の prepareManagedExtensionPackage（実際に git clone やアーカイブ作成を行う重い処理）を
// 差し替え、ネットワークやビルドなしでルートの制御フローだけを検証する。
// ManagedPackageCompatibilityError は instanceof 判定に使われるため、空のクラスとして提供する。
const prepare = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/extension/managed-package.js', () => ({
  prepareManagedExtensionPackage: prepare,
  ManagedPackageCompatibilityError: class extends Error {},
}));

// 【補足】各テストで共有する状態:
// - server/base: テスト用 HTTP サーバーとそのベース URL
// - selected: resolve() が返す「現在選択中のワークスペースのコントローラー」。テスト中に
//   別インスタンスへ差し替えることで、ワークスペース切り替えを模擬する
// - directories: 後片付けで削除する一時ディレクトリの一覧
// - owner(): 拡張機能の変更要求クライアント検証を常に通すコントローラーのスタブを新規生成する
//   （毎回別オブジェクトなので、参照の同一性 !== で「別のコントローラー」と判定される）
let server: Server;
let base: string;
let selected: ExtensionsController;
let originalSource: string;
const directories: string[] = [];
const owner = () =>
  ({
    validateExtensionMutationClient: () => true,
  }) as unknown as ExtensionsController;

// 【補足】各テスト前の準備:
// 1. 元ソースとして qwen-extension.json を置いた一時ディレクトリを作る
// 2. prepare モックを、destination（ルート側が mkdtemp した一時ディレクトリ）に
//    'archive' という中身の package.tar.gz を書き込む実装に初期化する
// 3. registerManagedPackagePreparation() を登録した Express アプリを空きポート（0 指定）で起動する
//    （resolve は常に selected を返し、mutate は何もしない passthrough）
beforeEach(async () => {
  selected = owner();
  originalSource = await fs.mkdtemp(
    path.join(os.tmpdir(), 'managed-prepare-test-'),
  );
  directories.push(originalSource);
  await fs.writeFile(
    path.join(originalSource, 'qwen-extension.json'),
    '{"name":"fixture","version":"1"}',
  );
  prepare.mockReset().mockImplementation(async (_source, options) => {
    directories.push(options.destination);
    await fs.writeFile(
      path.join(options.destination, 'package.tar.gz'),
      'archive',
    );
    return {
      packageDigest: 'a'.repeat(64),
      manifest: {},
      sourceRevision: 'original',
    };
  });
  const app = express();
  app.use(express.json());
  registerManagedPackagePreparation(
    app,
    '/workspace/extensions',
    () => selected,
    () => (_req, _res, next) => next(),
  );
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing test port');
  base = `http://127.0.0.1:${address.port}`;
});

// 【補足】各テスト後に、残っている接続を強制切断してサーバーを閉じ、作成した一時ディレクトリを
// すべて削除する。splice(0) は配列を空にしつつ中身を取り出すイディオム。
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

// 【補足】準備要求を送るヘルパー。consent: true（ユーザー同意）と linux/x64 のターゲットを指定する。
// source は絶対パスのローカルディレクトリなので、ルート側の「元ソース必須」チェックを通過する。
const publish = () =>
  fetch(`${base}/workspace/extensions/managed-packages/prepare`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: originalSource,
      consent: true,
      target: { platform: 'linux', arch: 'x64' },
    }),
  });

// 【補足】準備成功（201）後、返された archiveUrl から 'archive' を取得できること、
// 選択中のコントローラーを別インスタンスへ差し替えると 404（他ワークスペースからは見えない）、
// 元に戻すと再び 200 で取得できることを検証する。準備結果がワークスペース間で漏れないための保証。
it('streams the prepared archive only to its original Workspace controller', async () => {
  const original = selected;
  const response = await publish();
  expect(response.status).toBe(201);
  const result = (await response.json()) as { archiveUrl: string };
  expect(await (await fetch(base + result.archiveUrl)).text()).toBe('archive');
  selected = owner();
  expect((await fetch(base + result.archiveUrl)).status).toBe(404);
  selected = original;
  expect((await fetch(base + result.archiveUrl)).status).toBe(200);
});

// 【補足】準備処理（prepare モック）の実行中に selected を別コントローラーへ差し替え、
// 完了時点で要求元と異なるワークスペースになっていた場合に 409 managed_package_target_changed を
// 返すこと、さらに準備した一時ディレクトリが finally で削除される（stat が ENOENT になる）ことを検証する。
// 削除は非同期なので vi.waitFor() で条件が満たされるまで再試行して待つ。
it('discards a preparation whose Workspace controller changed before completion', async () => {
  prepare.mockImplementationOnce(async (_source, options) => {
    directories.push(options.destination);
    selected = owner();
    return {
      packageDigest: 'a'.repeat(64),
      manifest: {},
      sourceRevision: 'original',
    };
  });
  const response = await publish();
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    code: 'managed_package_target_changed',
  });
  await vi.waitFor(async () => {
    await expect(fs.stat(directories.at(-1)!)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
