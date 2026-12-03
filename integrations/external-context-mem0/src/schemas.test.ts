/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: オンデマンド検索用の設定（インスタンス設定 v2 + ダイアレクト v1）の
// スキーマ検証（schemas.ts）と読み込み（config.ts の loadRuntimeConfiguration / buildSearchUrl）のテスト。
// 設定は管理者が用意する 2 つのファイル:
//   - インスタンス設定: 接続先（endpoint）、資格情報を入れた環境変数名（credentialEnv）、スコープ、タイムアウトなど
//   - ダイアレクト: 検索 API の形（メソッド・パス・クエリの置き場所・応答のフィールド名）を宣言する JSON
// 一時ディレクトリに書き出した設定を、環境変数 QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG 経由で実際に読み込ませ、
// 「不正・危険な設定は必ず起動時に失敗する（fail closed）」ことを網羅的に確認する。

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv, type AnySchema } from 'ajv';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSearchUrl, loadRuntimeConfiguration } from './config.js';
import {
  ConfigurationError,
  parseDialect,
  parseInstanceConfig,
} from './schemas.js';
import type { DialectV1, InstanceConfigV2 } from './types.js';

// 【補足】設定ファイル（インスタンス・ダイアレクトとも）の最大サイズ 64 KiB。config.ts 側の上限と同じ値。
const MAX_CONFIG_BYTES = 64 * 1024;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe('Mem0 Extension schemas', () => {
  // 【補足】合成 fixture 2 種（POST 型・GET 型）が、公開 JSON Schema（Ajv で検証）と実装のパーサーの両方で
  // 受理されることを確認する。公開スキーマと実装がずれていないかを保証するテスト。
  it('accepts InstanceConfigV2 and both synthetic dialect contracts', async () => {
    const ajv = new Ajv({ allErrors: true, strict: true });
    const [instanceSchema, dialectSchema, post, get] = await Promise.all([
      readJson('../schemas/instance-config.schema.json'),
      readJson('../schemas/dialect.schema.json'),
      readFixture('synthetic-filtered-post-v1.json'),
      readFixture('synthetic-query-get-v1.json'),
    ]);
    const validateInstance = ajv.compile(instanceSchema as AnySchema);
    const validateDialect = ajv.compile(dialectSchema as AnySchema);

    for (const fixture of [post, get]) {
      expect(validateInstance(fixture.instance)).toBe(true);
      expect(validateInstance.errors).toBeNull();
      expect(validateDialect(fixture.dialect)).toBe(true);
      expect(validateDialect.errors).toBeNull();
      expect(parseInstanceConfig(fixture.instance).schemaVersion).toBe(2);
      expect(parseDialect(fixture.dialect).dialectVersion).toBe(1);
    }
  });

  // 【補足】旧版 v1（プリセット方式）、v3（Auto Recall 用）、インスタンス設定への資格情報の直書き（apiKey）、
  // 未知のダイアレクト版、任意ヘッダーの追加、JSONPath によるフィールド指定をすべて拒否する。
  // ダイアレクトの文法を意図的に狭く（closed grammar）保つための検証。
  it('rejects v1, v3, extra instance fields, and invalid dialects', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');

    expect(() =>
      parseInstanceConfig({
        ...fixture.instance,
        schemaVersion: 1,
        preset: 'legacy-preset-v1',
      }),
    ).toThrow('instance configuration is invalid');
    expect(() =>
      parseInstanceConfig({ ...fixture.instance, schemaVersion: 3 }),
    ).toThrow('instance configuration is invalid');
    expect(() =>
      parseInstanceConfig({
        ...fixture.instance,
        apiKey: 'credential-must-not-be-stored-here',
      }),
    ).toThrow('instance configuration is invalid');
    expect(() =>
      parseDialect({ ...fixture.dialect, dialectVersion: 2 }),
    ).toThrow('dialect configuration is invalid');
    expect(() =>
      parseDialect({
        ...fixture.dialect,
        headers: { 'x-tenant': '${MODEL_SELECTED_TENANT}' },
      }),
    ).toThrow('dialect configuration is invalid');
    expect(() =>
      parseDialect({
        ...fixture.dialect,
        response: {
          ...fixture.dialect.response,
          contentField: '$.results[*].memory',
        },
      }),
    ).toThrow('dialect configuration is invalid');
  });

  // 【補足】endpoint の省略項目（basePath・allowInsecureHttp）に既定値が入り、ダイアレクトと
  // 資格情報（環境変数から取得）が読み込まれることを確認する。
  it('loads the instance, dialect, credential, endpoint, and scope at startup', async () => {
    const fixture = await readFixture('synthetic-query-get-v1.json');
    const instance = structuredClone(fixture.instance) as unknown as Record<
      string,
      unknown
    >;
    const endpoint = instance['endpoint'] as Record<string, unknown>;
    delete endpoint['basePath'];
    delete endpoint['allowInsecureHttp'];
    endpoint['origin'] = 'https://memory.example.com';
    const { configPath } = await writeRuntimeConfiguration(
      instance,
      fixture.dialect,
    );

    const runtime = await loadRuntimeConfiguration({
      env: runtimeEnvironment(configPath),
    });

    expect(runtime.instance.endpoint).toEqual({
      origin: 'https://memory.example.com',
      basePath: '',
      allowInsecureHttp: false,
    });
    expect(runtime.dialect.id).toBe('synthetic-query-get-v1');
    expect(runtime.credential).toBe('runtime-token');
  });

  // 【補足】ダイアレクトの id は任意の名前でよい（組み込みプリセットを探すキーではなく、記録用のラベル）。
  it('treats the dialect id as an audit label rather than a lookup key', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const dialect = { ...fixture.dialect, id: 'customer-audit-label-v1' };
    const { configPath } = await writeRuntimeConfiguration(
      fixture.instance,
      dialect,
    );

    await expect(
      loadRuntimeConfiguration({ env: runtimeEnvironment(configPath) }),
    ).resolves.toMatchObject({ dialect: { id: 'customer-audit-label-v1' } });
  });

  // 【補足】設定ファイルのパスとダイアレクトのパスは絶対パス必須。相対パス・未展開の `${...}`・URL は拒否する。
  it('fails closed for relative instance and dialect paths', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');

    await expect(
      loadRuntimeConfiguration({
        env: {
          QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG: 'relative.json',
        },
      }),
    ).rejects.toThrow('configuration path must be absolute');

    for (const dialectPath of [
      'relative.json',
      '${DIALECT_PATH}',
      'https://memory.example.com/dialect.json',
    ]) {
      const { configPath } = await writeRuntimeConfiguration(
        { ...fixture.instance, dialectPath },
        fixture.dialect,
        { preserveDialectPath: true },
      );
      await expect(
        loadRuntimeConfiguration({ env: runtimeEnvironment(configPath) }),
      ).rejects.toThrow('dialect path must be absolute');
    }
  });

  // 【補足】資格情報の環境変数が未設定・空白のみ・未展開のプレースホルダーなら 'unavailable' で拒否する。
  // 一方、前後に空白がある本物の値はトリムせずそのまま使う。最後に、ダイアレクトが不正な場合は
  // 資格情報が無くても先に 'path is invalid' になる（= 資格情報の確認は設定の検証の後）ことを確認する。
  it('rejects blank, unresolved, and missing credentials after validation', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const { configPath } = await writeRuntimeConfiguration(
      fixture.instance,
      fixture.dialect,
    );

    for (const credential of [
      undefined,
      '   ',
      '${SYNTHETIC_MEMORY_TOKEN}',
      '  ${SYNTHETIC_MEMORY_TOKEN}  ',
    ]) {
      await expect(
        loadRuntimeConfiguration({
          env: {
            QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG: configPath,
            SYNTHETIC_MEMORY_TOKEN: credential,
          },
        }),
      ).rejects.toThrow('configuration is unavailable');
    }

    const preservedCredential = '  actual-token  ';
    await expect(
      loadRuntimeConfiguration({
        env: {
          QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG: configPath,
          SYNTHETIC_MEMORY_TOKEN: preservedCredential,
        },
      }),
    ).resolves.toMatchObject({ credential: preservedCredential });

    const invalidDialect = {
      ...fixture.dialect,
      search: { ...fixture.dialect.search, path: '/safe/%2e' },
    };
    const invalid = await writeRuntimeConfiguration(
      fixture.instance,
      invalidDialect,
    );
    await expect(
      loadRuntimeConfiguration({
        env: { QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG: invalid.configPath },
      }),
    ).rejects.toThrow('path is invalid');
  });

  // 【補足】インスタンス設定ファイルが無い・ディレクトリ・壊れた JSON・64 KiB 超ならエラー。
  // ちょうど 64 KiB は受理する（境界値）。
  it('bounds unavailable, malformed, and oversized instance files', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const directory = await makeTemporaryDirectory();

    await expect(
      loadRuntimeConfiguration({
        env: runtimeEnvironment(join(directory, 'missing.json')),
      }),
    ).rejects.toThrow('instance configuration is unavailable');
    await expect(
      loadRuntimeConfiguration({ env: runtimeEnvironment(directory) }),
    ).rejects.toThrow('instance configuration is unavailable');

    const malformedPath = await writeStandaloneFile('instance.json', '{');
    await expect(
      loadRuntimeConfiguration({ env: runtimeEnvironment(malformedPath) }),
    ).rejects.toThrow('instance configuration is invalid');

    const exact = await writeRuntimeConfiguration(
      fixture.instance,
      fixture.dialect,
      {
        instanceSource: (instance) =>
          JSON.stringify(instance).padEnd(MAX_CONFIG_BYTES, ' '),
      },
    );
    await expect(
      loadRuntimeConfiguration({ env: runtimeEnvironment(exact.configPath) }),
    ).resolves.toMatchObject({ dialect: { id: fixture.dialect.id } });

    const oversized = await writeRuntimeConfiguration(
      fixture.instance,
      fixture.dialect,
      {
        instanceSource: (instance) =>
          JSON.stringify(instance).padEnd(MAX_CONFIG_BYTES + 1, ' '),
      },
    );
    await expect(
      loadRuntimeConfiguration({
        env: runtimeEnvironment(oversized.configPath),
      }),
    ).rejects.toThrow('instance configuration is invalid');
  });

  // 【補足】ダイアレクトファイルについても同様に、無い・ディレクトリ・壊れた JSON・サイズ超過を拒否し、
  // ちょうど 64 KiB は受理することを確認する。
  it('bounds unavailable, malformed, and oversized dialect files', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const missingDirectory = await makeTemporaryDirectory();
    const missing = await writeRuntimeConfiguration(
      {
        ...fixture.instance,
        dialectPath: join(missingDirectory, 'missing.json'),
      },
      fixture.dialect,
      { preserveDialectPath: true },
    );
    await expect(
      loadRuntimeConfiguration({ env: runtimeEnvironment(missing.configPath) }),
    ).rejects.toThrow('dialect configuration is unavailable');

    const unreadable = await writeRuntimeConfiguration(
      { ...fixture.instance, dialectPath: missingDirectory },
      fixture.dialect,
      { preserveDialectPath: true },
    );
    await expect(
      loadRuntimeConfiguration({
        env: runtimeEnvironment(unreadable.configPath),
      }),
    ).rejects.toThrow('dialect configuration is unavailable');

    const malformed = await writeRuntimeConfiguration(
      fixture.instance,
      fixture.dialect,
      { dialectSource: '{' },
    );
    await expect(
      loadRuntimeConfiguration({
        env: runtimeEnvironment(malformed.configPath),
      }),
    ).rejects.toThrow('dialect configuration is invalid');

    const exact = await writeRuntimeConfiguration(
      fixture.instance,
      fixture.dialect,
      {
        dialectSource: JSON.stringify(fixture.dialect).padEnd(
          MAX_CONFIG_BYTES,
          ' ',
        ),
      },
    );
    await expect(
      loadRuntimeConfiguration({ env: runtimeEnvironment(exact.configPath) }),
    ).resolves.toMatchObject({ dialect: { id: fixture.dialect.id } });

    const oversized = await writeRuntimeConfiguration(
      fixture.instance,
      fixture.dialect,
      {
        dialectSource: JSON.stringify(fixture.dialect).padEnd(
          MAX_CONFIG_BYTES + 1,
          ' ',
        ),
      },
    );
    await expect(
      loadRuntimeConfiguration({
        env: runtimeEnvironment(oversized.configPath),
      }),
    ).rejects.toThrow('dialect configuration is invalid');
  });

  // 【補足】basePath が '/' で終わっていても、検索パスと連結した URL に '//' ができないことを確認する。
  it('joins a trailing-slash base path without introducing a double slash', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const instance = structuredClone(fixture.instance);
    instance.endpoint.basePath = '/tenant-a/';
    const { configPath } = await writeRuntimeConfiguration(
      instance,
      fixture.dialect,
    );
    const runtime = await loadRuntimeConfiguration({
      env: runtimeEnvironment(configPath),
    });

    expect(buildSearchUrl(runtime.instance, runtime.dialect).href).toBe(
      'https://memory.example.com/tenant-a/v2/memories/search/',
    );
  });

  // 【補足】平文 HTTP は allowInsecureHttp: true で明示的に許可した場合だけ使える（GET 型 fixture がその例）。
  it('accepts explicitly opted-in plain HTTP', async () => {
    const fixture = await readFixture('synthetic-query-get-v1.json');
    const { configPath } = await writeRuntimeConfiguration(
      fixture.instance,
      fixture.dialect,
    );

    const runtime = await loadRuntimeConfiguration({
      env: runtimeEnvironment(configPath),
    });

    expect(runtime.instance.endpoint).toMatchObject({
      origin: 'http://memory.internal:8080',
      allowInsecureHttp: true,
    });
  });

  // 【補足】危険な接続先設定を拒否する: 許可なしの平文 HTTP、origin 内のユーザー名/パスワード・パス・
  // クエリ・フラグメント、basePath 内のエンコードされたパス走査（二重エンコード %252e も含む）、紛らわしい '//'。
  // mutate で 1 か所だけ壊した設定を作り、ConfigurationError になることを確認する。$name はケース名に置換される。
  it.each([
    {
      name: 'plain HTTP without opt-in',
      mutate: (instance: InstanceConfigV2) => {
        instance.endpoint.origin = 'http://memory.internal';
        instance.endpoint.allowInsecureHttp = false;
      },
    },
    {
      name: 'credentials in the origin',
      mutate: (instance: InstanceConfigV2) => {
        instance.endpoint.origin = 'https://user:password@memory.example.com';
      },
    },
    {
      name: 'path in the origin',
      mutate: (instance: InstanceConfigV2) => {
        instance.endpoint.origin = 'https://memory.example.com/api';
      },
    },
    {
      name: 'query in the origin',
      mutate: (instance: InstanceConfigV2) => {
        instance.endpoint.origin = 'https://memory.example.com?tenant=x';
      },
    },
    {
      name: 'fragment in the origin',
      mutate: (instance: InstanceConfigV2) => {
        instance.endpoint.origin = 'https://memory.example.com#tenant';
      },
    },
    {
      name: 'encoded base-path traversal, including double encoding',
      mutate: (instance: InstanceConfigV2) => {
        instance.endpoint.basePath = '/safe/%252e%252e/private';
      },
    },
    {
      name: 'ambiguous double slash',
      mutate: (instance: InstanceConfigV2) => {
        instance.endpoint.basePath = '/safe//private';
      },
    },
  ])('rejects $name', async ({ mutate }) => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const instance = parseInstanceConfig(structuredClone(fixture.instance));
    mutate(instance);
    const { configPath } = await writeRuntimeConfiguration(
      instance,
      fixture.dialect,
    );

    await expect(
      loadRuntimeConfiguration({ env: runtimeEnvironment(configPath) }),
    ).rejects.toThrow(ConfigurationError);
  });

  // 【補足】ダイアレクトの検索パスに '..'（エンコード含む）、クエリ、バックスラッシュ、'//' があれば拒否する。
  it.each([
    '/safe/../private',
    '/safe/%2e%2e/private',
    '/safe?tenant=x',
    '/safe\\private',
    '/safe//private',
  ])('rejects unsafe dialect search path %s', async (searchPath) => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const dialect = structuredClone(fixture.dialect);
    dialect.search.path = searchPath;
    const { configPath } = await writeRuntimeConfiguration(
      fixture.instance,
      dialect,
    );

    await expect(
      loadRuntimeConfiguration({ env: runtimeEnvironment(configPath) }),
    ).rejects.toThrow('path is invalid');
  });

  // 【補足】インスタンス設定のスコープと、ダイアレクトがスコープを置く場所の指定は完全に対応していなければならない:
  // ダイアレクトが userId を要求するのに設定に無い場合も、ダイアレクトが使わない appId が設定にある場合も拒否する
  // （使われないスコープ値があると、管理者が「絞り込めている」と誤解するため）。
  it('rejects scope fields not consumed exactly by the dialect', async () => {
    const fixture = await readFixture('synthetic-filtered-post-v1.json');
    const missing = structuredClone(fixture.instance);
    delete missing.scope.userId;
    const missingRuntime = await writeRuntimeConfiguration(
      missing,
      fixture.dialect,
    );
    await expect(
      loadRuntimeConfiguration({
        env: runtimeEnvironment(missingRuntime.configPath),
      }),
    ).rejects.toThrow('scope is invalid');

    const extra = structuredClone(fixture.instance);
    extra.scope.appId = 'model-must-not-select-this';
    const extraRuntime = await writeRuntimeConfiguration(
      extra,
      fixture.dialect,
    );
    await expect(
      loadRuntimeConfiguration({
        env: runtimeEnvironment(extraRuntime.configPath),
      }),
    ).rejects.toThrow('scope is invalid');
  });

  // 【補足】GET リクエストは本文を持たないので、クエリを JSON 本文に置くダイアレクトは矛盾として拒否する。
  it('rejects JSON placement in a GET dialect', async () => {
    const fixture = await readFixture('synthetic-query-get-v1.json');
    const dialect = structuredClone(fixture.dialect);
    dialect.search.queryLocation = 'json';
    const { configPath } = await writeRuntimeConfiguration(
      fixture.instance,
      dialect,
    );

    await expect(
      loadRuntimeConfiguration({ env: runtimeEnvironment(configPath) }),
    ).rejects.toThrow('dialect is invalid');
  });
});

interface SyntheticFixture {
  instance: InstanceConfigV2;
  dialect: DialectV1;
}

// 【補足】writeRuntimeConfiguration のオプション:
//   preserveDialectPath: instance の dialectPath を書き換えずに残す（不正なパスのテスト用）
//   instanceSource / dialectSource: ファイル内容を任意の文字列/バイト列にする（壊れた JSON・サイズ上限のテスト用）
interface RuntimeWriteOptions {
  preserveDialectPath?: boolean;
  instanceSource?: (instance: unknown) => string | Buffer;
  dialectSource?: string | Buffer;
}

async function readFixture(name: string): Promise<SyntheticFixture> {
  return (await readJson(`../test/fixtures/${name}`)) as SyntheticFixture;
}

async function readJson(relativePath: string): Promise<unknown> {
  return JSON.parse(
    await readFile(new URL(relativePath, import.meta.url), 'utf8'),
  ) as unknown;
}

// 【補足】一時ディレクトリに instance.json と dialect.json を書き出し、両方のパスを返す。
// 既定では instance の dialectPath を、書き出した dialect.json の絶対パスに差し替える。
async function writeRuntimeConfiguration(
  instance: unknown,
  dialect: unknown,
  options: RuntimeWriteOptions = {},
): Promise<{ configPath: string; dialectPath: string }> {
  const directory = await makeTemporaryDirectory();
  const configPath = join(directory, 'instance.json');
  const dialectPath = join(directory, 'dialect.json');
  const configuredInstance = {
    ...(instance as Record<string, unknown>),
    dialectPath: options.preserveDialectPath
      ? (instance as Record<string, unknown>)['dialectPath']
      : dialectPath,
  };
  await writeFile(
    dialectPath,
    options.dialectSource ?? JSON.stringify(dialect),
  );
  await writeFile(
    configPath,
    options.instanceSource?.(configuredInstance) ??
      JSON.stringify(configuredInstance),
  );
  return { configPath, dialectPath };
}

async function writeStandaloneFile(
  name: string,
  source: string | Buffer,
): Promise<string> {
  const directory = await makeTemporaryDirectory();
  const path = join(directory, name);
  await writeFile(path, source);
  return path;
}

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-mem0-config-'));
  temporaryDirectories.push(directory);
  return directory;
}

// 【補足】設定読み込みに渡す環境変数（本物の process.env の代わり）。資格情報は runtime-token。
function runtimeEnvironment(configPath: string): NodeJS.ProcessEnv {
  return {
    QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG: configPath,
    SYNTHETIC_MEMORY_TOKEN: 'runtime-token',
  };
}
