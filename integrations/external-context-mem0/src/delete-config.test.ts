/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 削除機能（context_get / context_forget）用の設定読み込み
// （delete-config.ts の loadDeleteRuntimeConfiguration と schemas.ts の parseDeleteInstanceConfig /
// parseDeleteDialect）のテスト。削除用インスタンス設定は schemaVersion 5 で、環境変数
// QWEN_EXTERNAL_CONTEXT_MEM0_DELETE_CONFIG で場所を指定する。破壊的操作なので検証は特に厳しく、
//   - 他バージョン（検索 v2 / Auto Recall v3 / 書き込み v4）と取り違えない
//   - ダイアレクトはレコード単位の GET/DELETE だけ（拡張的な指定は拒否）
//   - パスや接続先に危険な値（../ や // や %2e、認証情報入り URL 等）を許さない
//   - 作業ディレクトリが repositoryRoot 配下でなければ動かない
//   - これらの検証は資格情報（環境変数のトークン）を読む前に行う
// ことを確認する。fixture は test/fixtures/synthetic-delete-v1.json（合成データ）。

import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line import/no-internal-modules -- package-owned synthetic protocol fixture
import fixture from '../test/fixtures/synthetic-delete-v1.json' with { type: 'json' };
import {
  parseDeleteDialect,
  parseDeleteInstanceConfig,
  parseInstanceConfig,
  parseAutoRecallInstanceConfig,
  parseWriteInstanceConfig,
} from './schemas.js';
import { loadDeleteRuntimeConfiguration } from './delete-config.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});
// 【補足】一時ディレクトリ（realpath 済み）に instance.json / dialect.json を書き出し、
// テストで使う各パス・インスタンス設定・環境変数をまとめて返す。repositoryRoot は一時ディレクトリ自身。
async function configuration() {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'mem0-delete-config-')),
  );
  directories.push(root);
  const configPath = join(root, 'instance.json');
  const dialectPath = join(root, 'dialect.json');
  const instance = {
    ...structuredClone(fixture.instance),
    repositoryRoot: root,
    dialectPath,
  };
  const env = {
    QWEN_EXTERNAL_CONTEXT_MEM0_DELETE_CONFIG: configPath,
    SYNTHETIC_MEMORY_TOKEN: 'synthetic-token',
  };
  await writeFile(configPath, JSON.stringify(instance));
  await writeFile(dialectPath, JSON.stringify(fixture.dialect));
  return { root, configPath, dialectPath, instance, env };
}

describe('Mem0 deletion configuration', () => {
  // 【補足】正常に v5 設定を読み込めること、endpoint の省略項目に既定値（basePath ''、
  // allowInsecureHttp false）が入ること、削除用設定を他用途のパーサーに渡すと拒否され、
  // 逆に schemaVersion 2/3/4 を削除用パーサーに渡しても拒否されることを確認する。
  it('loads V5 and defaults while keeping other versions separate', async () => {
    const config = await configuration();
    const cwd = join(config.root, 'child');
    await mkdir(cwd);
    expect(
      await loadDeleteRuntimeConfiguration({ env: config.env, cwd }),
    ).toEqual({
      instance: config.instance,
      dialect: fixture.dialect,
      credential: 'synthetic-token',
    });
    expect(
      parseDeleteInstanceConfig({
        ...fixture.instance,
        endpoint: { origin: 'https://memory.example.com' },
      }).endpoint,
    ).toEqual({
      origin: 'https://memory.example.com',
      basePath: '',
      allowInsecureHttp: false,
    });
    for (const parser of [
      parseInstanceConfig,
      parseAutoRecallInstanceConfig,
      parseWriteInstanceConfig,
    ])
      expect(() => parser(fixture.instance)).toThrow('invalid');
    for (const schemaVersion of [2, 3, 4])
      expect(() =>
        parseDeleteInstanceConfig({ ...fixture.instance, schemaVersion }),
      ).toThrow('invalid');
  });

  // 【補足】インスタンス設定の不正値: scope が空・userId が空・未知のスコープキー、timeoutMs が範囲外
  // （100〜30000 の整数以外）、未定義のプロパティ（delete）を拒否する。%j は値を JSON 表示する書式。
  it.each([
    { scope: {} },
    { scope: { userId: '' } },
    { scope: { arbitrary: 'scope' } },
    { timeoutMs: 99 },
    { timeoutMs: 30001 },
    { timeoutMs: 1.5 },
    { delete: true },
  ])('rejects invalid instance %j', (patch) => {
    expect(() =>
      parseDeleteInstanceConfig({ ...fixture.instance, ...patch }),
    ).toThrow('delete configuration is invalid');
  });

  // 【補足】ダイアレクトの record 定義を少しでも広げる変更（パスの形、404 以外を「無い」とみなす、
  // ID/本文フィールドの差し替え、スコープ位置、HTTP メソッドや本文の追加）を拒否する。
  // 削除の手順を管理者設定で自由に変えられないよう、許される形を 1 つに固定している。
  it.each([
    { pathPrefix: '/memories' },
    { pathSuffix: '/other' },
    { notFound: 'any-2xx' },
    { idField: 'metadata.id' },
    { contentField: 'summary' },
    { scopeLocation: 'metadata' },
    { method: 'POST' },
    { body: {} },
  ])('rejects expanded dialect %j', (patch) => {
    expect(() =>
      parseDeleteDialect({
        ...fixture.dialect,
        record: { ...fixture.dialect.record, ...patch },
      }),
    ).toThrow('delete dialect is invalid');
  });

  // 【補足】安全でないパス接頭辞（親ディレクトリ参照、別ホストを指す `//`、エンコードされた `.`（%2e）、
  // バックスラッシュ、`?` や `#`、改行）を拒否する。env を Proxy（プロパティ読み取りを横取りする仕組み）で包み、
  // 資格情報を読んだ時点で例外を投げることで、「資格情報を読む前に」拒否していることも同時に検証している。
  it.each([
    '/../memories/',
    '//other.example.com/',
    '/%2e/',
    '/a\\b/',
    '/memories/?/',
    '/memories/#/',
    '/memories/\n',
  ])(
    'rejects unsafe record prefix %j before credentials',
    async (pathPrefix) => {
      const config = await configuration();
      await writeFile(
        config.dialectPath,
        JSON.stringify({
          ...fixture.dialect,
          record: { ...fixture.dialect.record, pathPrefix },
        }),
      );
      const env = new Proxy<NodeJS.ProcessEnv>(config.env, {
        get(target, key) {
          if (key === 'SYNTHETIC_MEMORY_TOKEN')
            throw new Error('credential read too early');
          return typeof key === 'string' ? target[key] : undefined;
        },
      });
      await expect(
        loadDeleteRuntimeConfiguration({ env, cwd: config.root }),
      ).rejects.toThrow('invalid');
    },
  );

  // 【補足】作業ディレクトリ（cwd）が別リポジトリ・外部を指すシンボリックリンク（Windows ではジャンクション）・
  // 相対パス・ファイルの場合は 'outside its repository' で拒否する。repositoryRoot がファイルシステムのルート・
  // ファイル・存在しないパス・相対パスの場合は 'repository root is invalid' で拒否する。いずれも資格情報を読む前。
  it('rejects roots, outside cwd and symlink escape before credentials', async () => {
    const config = await configuration();
    const outside = await configuration();
    const link = join(config.root, 'escape');
    await symlink(
      outside.root,
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const env = new Proxy<NodeJS.ProcessEnv>(config.env, {
      get(target, key) {
        if (key === 'SYNTHETIC_MEMORY_TOKEN')
          throw new Error('credential read too early');
        return typeof key === 'string' ? target[key] : undefined;
      },
    });
    for (const cwd of [outside.root, link, 'relative', config.configPath])
      await expect(
        loadDeleteRuntimeConfiguration({ env, cwd }),
      ).rejects.toThrow('outside its repository');
    for (const repositoryRoot of [
      parse(config.root).root,
      config.configPath,
      join(config.root, 'missing'),
      'relative',
    ]) {
      await writeFile(
        config.configPath,
        JSON.stringify({ ...config.instance, repositoryRoot }),
      );
      await expect(
        loadDeleteRuntimeConfiguration({ env, cwd: config.root }),
      ).rejects.toThrow('repository root is invalid');
    }
  });

  // 【補足】危険な接続先を拒否する: 平文 http、URL 内のユーザー名/パスワード、origin へのパスやクエリの混入、
  // basePath でのパス走査や別ホスト指定。
  it.each([
    { origin: 'http://memory.example.com' },
    { origin: 'https://user:password@memory.example.com' },
    { origin: 'https://memory.example.com/path' },
    { origin: 'https://memory.example.com?query=bad' },
    { basePath: '/../escape' },
    { basePath: '//host' },
    { basePath: '/%2e' },
  ])('rejects unsafe endpoint %j', async (endpoint) => {
    const config = await configuration();
    await writeFile(
      config.configPath,
      JSON.stringify({
        ...config.instance,
        endpoint: { ...config.instance.endpoint, ...endpoint },
      }),
    );
    await expect(
      loadDeleteRuntimeConfiguration({ env: config.env, cwd: config.root }),
    ).rejects.toThrow('invalid');
  });

  // 【補足】設定ファイルのパスはディレクトリ・存在しないファイルなら 'unavailable'、相対パスなら拒否。
  // ファイルが 64 KiB 超（65537 バイト）や壊れた JSON なら拒否。dialectPath も絶対パス必須。
  it('bounds config files and requires absolute regular paths', async () => {
    const config = await configuration();
    for (const file of [config.root, join(config.root, 'missing')])
      await expect(
        loadDeleteRuntimeConfiguration({
          env: {
            ...config.env,
            QWEN_EXTERNAL_CONTEXT_MEM0_DELETE_CONFIG: file,
          },
          cwd: config.root,
        }),
      ).rejects.toThrow('unavailable');
    await expect(
      loadDeleteRuntimeConfiguration({
        env: {
          ...config.env,
          QWEN_EXTERNAL_CONTEXT_MEM0_DELETE_CONFIG: 'relative',
        },
        cwd: config.root,
      }),
    ).rejects.toThrow('must be absolute');
    for (const file of [config.configPath, config.dialectPath]) {
      for (const content of [' '.repeat(65537), '{bad']) {
        await writeFile(file, content);
        await expect(
          loadDeleteRuntimeConfiguration({ env: config.env, cwd: config.root }),
        ).rejects.toThrow('invalid');
      }
      await writeFile(config.configPath, JSON.stringify(config.instance));
    }
    await writeFile(
      config.configPath,
      JSON.stringify({ ...config.instance, dialectPath: 'relative' }),
    );
    await expect(
      loadDeleteRuntimeConfiguration({ env: config.env, cwd: config.root }),
    ).rejects.toThrow('dialect path must be absolute');
  });

  // 【補足】資格情報の環境変数が `${SYNTHETIC_MEMORY_TOKEN}` のような未展開のプレースホルダーのままなら、
  // 本物のトークンではないので 'unavailable' として拒否する（設定ミスで文字列そのものを送らないように）。
  it('rejects unresolved credentials after loading an otherwise valid binding', async () => {
    const config = await configuration();
    await expect(
      loadDeleteRuntimeConfiguration({
        env: {
          ...config.env,
          SYNTHETIC_MEMORY_TOKEN: '${SYNTHETIC_MEMORY_TOKEN}',
        },
        cwd: config.root,
      }),
    ).rejects.toThrow('unavailable');
  });
});
