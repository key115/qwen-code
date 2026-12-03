/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Auto Recall（ユーザーのプロンプト送信時に自動で外部記憶を検索する
// UserPromptSubmit フック）用の設定読み込み（config.ts の loadAutoRecallRuntimeConfiguration /
// isWithinRepository と schemas.ts の parseAutoRecallInstanceConfig）のテスト。
// Auto Recall のインスタンス設定は schemaVersion 3 で、オンデマンド検索用（v2）に
// autoRecall.repositoryRoot（このリポジトリ配下で作業しているときだけ発動させるための基準ディレクトリ）
// と必須の timeoutMs を加えたもの。一時ディレクトリに設定ファイルとダイアレクトを書き出し、
// 環境変数 QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG で指定して実際に読み込ませて検証する。

import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { Ajv, type AnySchema } from 'ajv';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isWithinRepository,
  loadAutoRecallRuntimeConfiguration,
  loadRuntimeConfiguration,
} from './config.js';
import { parseAutoRecallInstanceConfig } from './schemas.js';
import type { DialectV1, InstanceConfigV2 } from './types.js';

// 【補足】インスタンス設定ファイルの最大サイズ（64 KiB）。config.ts 側の上限と同じ値。
const MAX_CONFIG_BYTES = 64 * 1024;
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('Mem0 Auto Recall configuration', () => {
  // 【補足】正規の v3 設定が、公開用 JSON Schema（schemas/auto-recall-instance-config.schema.json）と
  // 実装側のパーサーの両方で受理され、読み込み結果の repositoryRoot が realpath（シンボリックリンク等を
  // 解決した正規パス）になり、資格情報が環境変数から取得されることを確認する。
  it('accepts the canonical v3 schema and resolves the repository root', async () => {
    const fixture = await readFixture();
    const directory = await makeTemporaryDirectory();
    const instance = autoRecallInstance(fixture.instance, directory);
    const schema = await readJson(
      '../schemas/auto-recall-instance-config.schema.json',
    );
    const validate = new Ajv({ allErrors: true, strict: true }).compile(
      schema as AnySchema,
    );

    expect(validate(instance)).toBe(true);
    expect(parseAutoRecallInstanceConfig(instance).schemaVersion).toBe(3);
    const { configPath } = await writeRuntimeConfiguration(
      instance,
      fixture.dialect,
    );

    await expect(
      loadAutoRecallRuntimeConfiguration({
        env: runtimeEnvironment(configPath),
      }),
    ).resolves.toMatchObject({
      instance: {
        schemaVersion: 3,
        autoRecall: { repositoryRoot: await realpath(directory) },
      },
      dialect: { id: fixture.dialect.id },
      credential: 'runtime-token',
    });
  });

  // 【補足】設定の取り違えを拒否する: v2（オンデマンド用）を Auto Recall として読む、
  // 未知の schemaVersion 4、未定義のプロパティ（dynamicScope）を追加、
  // 逆に v3 をオンデマンド用ローダー（loadRuntimeConfiguration）で読む、のいずれもエラーになる。
  it('rejects on-demand, unknown, and extended configuration shapes', async () => {
    const fixture = await readFixture();
    const directory = await makeTemporaryDirectory();
    const instance = autoRecallInstance(fixture.instance, directory);

    expect(() => parseAutoRecallInstanceConfig(fixture.instance)).toThrow(
      'auto-recall configuration is invalid',
    );
    expect(() =>
      parseAutoRecallInstanceConfig({ ...instance, schemaVersion: 4 }),
    ).toThrow('auto-recall configuration is invalid');
    expect(() =>
      parseAutoRecallInstanceConfig({
        ...instance,
        autoRecall: {
          ...instance.autoRecall,
          dynamicScope: true,
        },
      }),
    ).toThrow('auto-recall configuration is invalid');

    const autoRecall = await writeRuntimeConfiguration(
      instance,
      fixture.dialect,
    );
    await expect(
      loadRuntimeConfiguration({
        env: runtimeEnvironment(autoRecall.configPath),
      }),
    ).rejects.toThrow('instance configuration is invalid');

    const onDemand = await writeRuntimeConfiguration(
      fixture.instance,
      fixture.dialect,
    );
    await expect(
      loadAutoRecallRuntimeConfiguration({
        env: runtimeEnvironment(onDemand.configPath),
      }),
    ).rejects.toThrow('auto-recall configuration is invalid');
  });

  // 【補足】timeoutMs の境界値テスト: 100 と 5000 は受理、99 と 5001 は拒否。
  // フックはプロンプト送信を待たせるので、長すぎるタイムアウトは許さない。
  it('requires an Auto Recall timeout from 100 through 5000 milliseconds', async () => {
    const fixture = await readFixture();
    const repositoryRoot = await makeTemporaryDirectory();
    const instance = autoRecallInstance(fixture.instance, repositoryRoot);

    for (const timeoutMs of [100, 5000]) {
      expect(
        parseAutoRecallInstanceConfig({ ...instance, timeoutMs }).timeoutMs,
      ).toBe(timeoutMs);
    }
    for (const timeoutMs of [99, 5001]) {
      expect(() =>
        parseAutoRecallInstanceConfig({ ...instance, timeoutMs }),
      ).toThrow('auto-recall configuration is invalid');
    }
  });

  // 【補足】repositoryRoot に相対パス・存在しないパス・ファイルシステムのルート（/ や C:\）を
  // 指定したら拒否する（ルートを許すと全ディレクトリで発動してしまう）。
  it('rejects relative, missing, and filesystem-root repositories', async () => {
    const fixture = await readFixture();
    const directory = await makeTemporaryDirectory();
    for (const repositoryRoot of [
      'relative/repository',
      join(directory, 'missing'),
      parse(process.cwd()).root,
    ]) {
      const instance = autoRecallInstance(fixture.instance, repositoryRoot);
      const { configPath } = await writeRuntimeConfiguration(
        instance,
        fixture.dialect,
      );

      await expect(
        loadAutoRecallRuntimeConfiguration({
          env: runtimeEnvironment(configPath),
        }),
      ).rejects.toThrow('repository root is invalid');
    }
  });

  // 【補足】isWithinRepository: リポジトリ配下の子ディレクトリは true、外部や相対パスは false。
  it('allows canonical descendants and rejects paths outside the repository', async () => {
    const repositoryRoot = await makeTemporaryDirectory();
    const canonicalRoot = await realpath(repositoryRoot);
    const child = join(repositoryRoot, 'child');
    const outside = await makeTemporaryDirectory();
    await mkdir(child);

    await expect(isWithinRepository(canonicalRoot, child)).resolves.toBe(true);
    await expect(isWithinRepository(canonicalRoot, outside)).resolves.toBe(
      false,
    );
    await expect(
      isWithinRepository(canonicalRoot, 'relative/repository'),
    ).resolves.toBe(false);
  });

  // 【補足】リポジトリ内に置いたシンボリックリンクが外部を指す場合、見かけ上は配下でも false になる
  // （実パスで判定している）ことを確認する。Windows ではシンボリックリンク作成に権限が要るためスキップ。
  it.skipIf(process.platform === 'win32')(
    'rejects a descendant path that resolves outside through a symbolic link',
    async () => {
      const repositoryRoot = await makeTemporaryDirectory();
      const canonicalRoot = await realpath(repositoryRoot);
      const outside = await makeTemporaryDirectory();
      const escaped = join(repositoryRoot, 'escaped');
      await symlink(outside, escaped, 'dir');

      await expect(isWithinRepository(canonicalRoot, escaped)).resolves.toBe(
        false,
      );
    },
  );

  // 【補足】ファイルサイズ上限の境界値: ちょうど 64 KiB（空白で埋める）なら読み込め、1 バイト超えると拒否する。
  it('keeps the v3 instance file bounded', async () => {
    const fixture = await readFixture();
    const repositoryRoot = await makeTemporaryDirectory();
    const instance = autoRecallInstance(fixture.instance, repositoryRoot);
    const exact = await writeRuntimeConfiguration(instance, fixture.dialect, {
      instanceSource: (configured) =>
        JSON.stringify(configured).padEnd(MAX_CONFIG_BYTES, ' '),
    });
    await expect(
      loadAutoRecallRuntimeConfiguration({
        env: runtimeEnvironment(exact.configPath),
      }),
    ).resolves.toMatchObject({ instance: { schemaVersion: 3 } });

    const oversized = await writeRuntimeConfiguration(
      instance,
      fixture.dialect,
      {
        instanceSource: (configured) =>
          JSON.stringify(configured).padEnd(MAX_CONFIG_BYTES + 1, ' '),
      },
    );
    await expect(
      loadAutoRecallRuntimeConfiguration({
        env: runtimeEnvironment(oversized.configPath),
      }),
    ).rejects.toThrow('instance configuration is invalid');
  });
});

// 【補足】test/fixtures/synthetic-filtered-post-v1.json（合成データの v2 インスタンス設定 + ダイアレクト）の型。
interface SyntheticFixture {
  instance: InstanceConfigV2;
  dialect: DialectV1;
}

interface RuntimeWriteOptions {
  instanceSource?: (instance: unknown) => string;
}

// 【補足】v2 のインスタンス設定から v3（Auto Recall 用）設定を作る。structuredClone で深いコピーをし、
// 元の fixture を書き換えないようにしている。
function autoRecallInstance(
  instance: InstanceConfigV2,
  repositoryRoot: string,
) {
  return {
    ...structuredClone(instance),
    schemaVersion: 3 as const,
    autoRecall: { repositoryRoot },
    timeoutMs: 1500,
  };
}

async function readFixture(): Promise<SyntheticFixture> {
  return (await readJson(
    '../test/fixtures/synthetic-filtered-post-v1.json',
  )) as SyntheticFixture;
}

async function readJson(relativePath: string): Promise<unknown> {
  return JSON.parse(
    await readFile(new URL(relativePath, import.meta.url), 'utf8'),
  ) as unknown;
}

// 【補足】一時ディレクトリに instance.json と dialect.json を書き出し、instance.json のパスを返す。
// dialectPath は書き出した dialect.json を指すよう上書きする。options.instanceSource を渡すと
// ファイル内容（文字列）を自由に加工できる（サイズ上限テストで空白を詰めるのに使う）。
async function writeRuntimeConfiguration(
  instance: unknown,
  dialect: unknown,
  options: RuntimeWriteOptions = {},
): Promise<{ configPath: string }> {
  const directory = await makeTemporaryDirectory();
  const configPath = join(directory, 'instance.json');
  const dialectPath = join(directory, 'dialect.json');
  const configuredInstance = {
    ...(instance as Record<string, unknown>),
    dialectPath,
  };
  await writeFile(dialectPath, JSON.stringify(dialect));
  await writeFile(
    configPath,
    options.instanceSource?.(configuredInstance) ??
      JSON.stringify(configuredInstance),
  );
  return { configPath };
}

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'qwen-mem0-auto-config-'));
  temporaryDirectories.push(directory);
  return directory;
}

// 【補足】設定読み込みに渡す環境変数。本物の process.env ではなく、このオブジェクトだけを見せる。
function runtimeEnvironment(configPath: string): NodeJS.ProcessEnv {
  return {
    QWEN_EXTERNAL_CONTEXT_MEM0_CONFIG: configPath,
    SYNTHETIC_MEMORY_TOKEN: 'runtime-token',
  };
}
