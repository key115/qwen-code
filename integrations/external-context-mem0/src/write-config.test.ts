/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 書き込み機能（context_remember）用の設定読み込み
// （write-config.ts の loadWriteRuntimeConfiguration と schemas.ts の parseWriteInstanceConfig /
// parseWriteDialect）のテスト。書き込み用インスタンス設定は schemaVersion 4 で、環境変数
// QWEN_EXTERNAL_CONTEXT_MEM0_WRITE_CONFIG で場所を指定する。削除用（delete-config.test.ts）と同様に
//   - 他用途（検索 v2 / Auto Recall v3）の設定と取り違えない
//   - 書き込みダイアレクトは作成（POST）の決まった形だけを許す
//   - 接続先・パス・作業ディレクトリ（repositoryRoot 配下）を厳格に検証する
//   - 資格情報はすべての検証が通った後にだけ読む
// ことを確認する。fixture は test/fixtures/synthetic-write-v1.json（合成データ）。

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
import fixture from '../test/fixtures/synthetic-write-v1.json' with { type: 'json' };
import {
  loadRuntimeConfiguration,
  loadAutoRecallRuntimeConfiguration,
} from './config.js';
import { parseWriteInstanceConfig, parseWriteDialect } from './schemas.js';
import { loadWriteRuntimeConfiguration } from './write-config.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

// 【補足】一時ディレクトリ（realpath 済み）に書き込み用の instance.json / dialect.json を書き出し、
// パス・設定・環境変数をまとめて返す。repositoryRoot はその一時ディレクトリ自身。
async function configuration() {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'mem0-write-config-')),
  );
  directories.push(root);
  const configPath = join(root, 'instance.json');
  const dialectPath = join(root, 'dialect.json');
  const instance = {
    ...structuredClone(fixture.instance),
    repositoryRoot: root,
    dialectPath,
  };
  const dialect = structuredClone(fixture.dialect);
  const env = {
    QWEN_EXTERNAL_CONTEXT_MEM0_WRITE_CONFIG: configPath,
    SYNTHETIC_MEMORY_TOKEN: 'synthetic-token',
  };
  await writeFile(configPath, JSON.stringify(instance));
  await writeFile(dialectPath, JSON.stringify(dialect));
  return { root, configPath, dialectPath, instance, dialect, env };
}

describe('Mem0 writer configuration', () => {
  // 【補足】リポジトリ配下のサブディレクトリから起動すると v4 設定を正しく読み込めること、
  // そして同じ v4 ファイルを検索用・Auto Recall 用のローダーに渡すと拒否されることを確認する。
  it('loads only V4 and validates the canonical startup cwd before reading a credential', async () => {
    const config = await configuration();
    const child = join(config.root, 'subdir');
    await mkdir(child);
    const loaded = await loadWriteRuntimeConfiguration({
      env: config.env,
      cwd: child,
    });
    expect(loaded.instance).toEqual(config.instance);
    expect(loaded.dialect).toEqual(config.dialect);
    expect(loaded.credential).toBe('synthetic-token');
    for (const load of [
      loadRuntimeConfiguration,
      loadAutoRecallRuntimeConfiguration,
    ]) {
      await expect(
        load({
          env: {
            ...config.env,
            QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG: config.configPath,
          },
        }),
      ).rejects.toThrow('configuration is invalid');
    }
  });

  // 【補足】timeoutMs の境界値（100 と 30000 は可）と、v2/v3、空のスコープ、範囲外のタイムアウト、
  // 未定義プロパティ（write）を拒否することを確認する。
  it('requires a fixed nonempty scope and bounded explicit write timeout', () => {
    for (const timeoutMs of [100, 30000])
      expect(
        parseWriteInstanceConfig({ ...fixture.instance, timeoutMs }).timeoutMs,
      ).toBe(timeoutMs);
    for (const value of [
      { ...fixture.instance, schemaVersion: 2 },
      { ...fixture.instance, schemaVersion: 3 },
      { ...fixture.instance, scope: {} },
      { ...fixture.instance, timeoutMs: 99 },
      { ...fixture.instance, timeoutMs: 30001 },
      { ...fixture.instance, write: true },
    ])
      expect(() => parseWriteInstanceConfig(value)).toThrow(
        'write configuration is invalid',
      );
  });

  // 【補足】書き込みダイアレクトの不正な拡張を拒否する: infer（サーバー側の推論で内容を加工させる指定）、
  // POST 以外のメソッド、スコープの置き場所の変更、応答の解釈方法（completion と collection）の矛盾した組み合わせ。
  it('rejects scriptable, inferred, or incompatible write dialects', () => {
    for (const value of [
      { ...fixture.dialect, infer: true },
      {
        ...fixture.dialect,
        create: { ...fixture.dialect.create, method: 'PUT' },
      },
      {
        ...fixture.dialect,
        create: { ...fixture.dialect.create, userIdLocation: 'json.filters' },
      },
      {
        ...fixture.dialect,
        response: {
          ...fixture.dialect.response,
          completion: 'records-or-event',
          collection: 'root-array',
        },
      },
      {
        ...fixture.dialect,
        response: {
          ...fixture.dialect.response,
          completion: 'records-or-event',
          collection: 'root-object',
        },
      },
    ])
      expect(() => parseWriteDialect(value)).toThrow(
        'write dialect is invalid',
      );
  });

  // 【補足】repositoryRoot が相対パス・ファイルシステムのルート・存在しないパスなら拒否し、
  // そのとき資格情報の環境変数を一度も読んでいないことを Proxy で記録して確認する。
  it.each(['relative', '/', '/missing-write-repository'])(
    'rejects invalid repository root %s before credential access',
    async (repositoryRoot) => {
      const config = await configuration();
      await writeFile(
        config.configPath,
        JSON.stringify({
          ...config.instance,
          repositoryRoot:
            repositoryRoot === '/' ? parse(config.root).root : repositoryRoot,
        }),
      );
      let credentialRead = false;
      const env = new Proxy<NodeJS.ProcessEnv>(config.env, {
        get(target, key) {
          if (key === 'SYNTHETIC_MEMORY_TOKEN') credentialRead = true;
          return typeof key === 'string' ? target[key] : undefined;
        },
      });
      await expect(
        loadWriteRuntimeConfiguration({ env, cwd: config.root }),
      ).rejects.toThrow('repository root is invalid');
      expect(credentialRead).toBe(false);
    },
  );

  // 【補足】作業ディレクトリが別のリポジトリ・外部を指すシンボリックリンク（Windows ではジャンクション）・
  // 相対パスなら 'writer is outside its repository' で拒否する。資格情報を読んだら例外になる Proxy で検証。
  it('rejects an outside cwd and symlink escape without reading a credential', async () => {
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
          throw new Error('credential was read');
        return typeof key === 'string' ? target[key] : undefined;
      },
    });
    for (const cwd of [outside.root, link, 'relative']) {
      await expect(loadWriteRuntimeConfiguration({ env, cwd })).rejects.toThrow(
        'writer is outside its repository',
      );
    }
  });

  // 【補足】危険な接続先（URL 内の認証情報、origin のパスやクエリ、平文 http）や basePath の
  // パス走査・別ホスト指定・エンコードされた '..' を拒否する。
  it.each([
    { origin: 'https://credential@memory.example.com' },
    { origin: 'https://memory.example.com/path' },
    { origin: 'http://memory.example.com' },
    { origin: 'https://memory.example.com?query=bad' },
    { basePath: '/../escape' },
    { basePath: '//other.example.com' },
    { basePath: '/%2e%2e' },
  ])('rejects invalid endpoint/path $origin $basePath', async (endpoint) => {
    const config = await configuration();
    await writeFile(
      config.configPath,
      JSON.stringify({
        ...config.instance,
        endpoint: { ...config.instance.endpoint, ...endpoint },
      }),
    );
    await expect(
      loadWriteRuntimeConfiguration({ env: config.env, cwd: config.root }),
    ).rejects.toThrow('invalid');
  });

  // 【補足】設定には userId があるのにダイアレクトがそれを送らない（omit）場合はスコープ不整合として拒否し、
  // dialectPath が相対パスの場合も拒否する。
  it('rejects mismatched scope placement and relative dialect paths', async () => {
    const config = await configuration();
    await writeFile(
      config.dialectPath,
      JSON.stringify({
        ...config.dialect,
        create: { ...config.dialect.create, userIdLocation: 'omit' },
      }),
    );
    await expect(
      loadWriteRuntimeConfiguration({ env: config.env, cwd: config.root }),
    ).rejects.toThrow('scope is invalid');
    await writeFile(
      config.configPath,
      JSON.stringify({ ...config.instance, dialectPath: 'relative.json' }),
    );
    await expect(
      loadWriteRuntimeConfiguration({ env: config.env, cwd: config.root }),
    ).rejects.toThrow('dialect path must be absolute');
  });

  // 【補足】設定ファイルがディレクトリ・存在しない・64 KiB 超・壊れた JSON・相対パスなら拒否する。
  it('rejects unavailable, nonregular, oversized and malformed files', async () => {
    const config = await configuration();
    for (const file of [config.root, join(config.root, 'missing')]) {
      await expect(
        loadWriteRuntimeConfiguration({
          env: { ...config.env, QWEN_EXTERNAL_CONTEXT_MEM0_WRITE_CONFIG: file },
          cwd: config.root,
        }),
      ).rejects.toThrow('configuration is unavailable');
    }
    for (const content of [' '.repeat(65537), '{broken json']) {
      await writeFile(config.configPath, content);
      await expect(
        loadWriteRuntimeConfiguration({ env: config.env, cwd: config.root }),
      ).rejects.toThrow('configuration is invalid');
    }
    await expect(
      loadWriteRuntimeConfiguration({
        env: {
          ...config.env,
          QWEN_EXTERNAL_CONTEXT_MEM0_WRITE_CONFIG: 'relative.json',
        },
        cwd: config.root,
      }),
    ).rejects.toThrow('path must be absolute');
  });

  // 【補足】資格情報が未展開のプレースホルダーなら拒否。一方、平文 HTTP でも allowInsecureHttp: true で
  // 明示許可していれば（ローカル検証用など）正常に読み込めることを確認する。
  it('requires a credential only after the entire valid binding is loaded', async () => {
    const config = await configuration();
    await expect(
      loadWriteRuntimeConfiguration({
        env: {
          ...config.env,
          SYNTHETIC_MEMORY_TOKEN: '${SYNTHETIC_MEMORY_TOKEN}',
        },
        cwd: config.root,
      }),
    ).rejects.toThrow('configuration is unavailable');
    config.instance.endpoint = {
      origin: 'http://127.0.0.1:9999',
      basePath: '',
      allowInsecureHttp: true,
    };
    await writeFile(config.configPath, JSON.stringify(config.instance));
    await expect(
      loadWriteRuntimeConfiguration({ env: config.env, cwd: config.root }),
    ).resolves.toMatchObject({
      instance: { endpoint: config.instance.endpoint },
    });
  });
});
