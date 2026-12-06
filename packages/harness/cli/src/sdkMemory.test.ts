/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { permissionRuleValueToString } from '@qwen-code/core';
import { matchingRuleForInput } from '../../core/src/tools/filesystem-permissions/filesystem.js';
import {
  buildSdkMemoryPrompt,
  buildSdkMemoryPermissionUpdates,
  buildNativeSdkMemoryConsumptionResult,
  prepareSdkMemoryRoots,
  loadSdkMemoryConsumption,
  parseSdkMemoryConfig,
  resolveSdkMemoryEnablement,
} from './sdkMemory.js';

// 【補足】このファイルの役割: sdkMemory.ts（SDK クライアントが指定するメモリ＝会話をまたいで残す情報の設定）の単体テスト。
//   - 初期化: parseSdkMemoryConfig() の入力検証、既定値の補完、権限ルールの生成
//   - 生成プロンプト: buildSdkMemoryPrompt() がモデルへ渡す指示文の正確な形
//   - 消費（読み込み）: loadSdkMemoryConsumption() のファイル順序・欠落時の扱い・トークン予算、
//     native モードの結果変換 buildNativeSdkMemoryConsumptionResult()
// ファイル読み込みや mkdir は実際の一時ディレクトリ（os.tmpdir() 配下）で行い、モックは使わない。

// 【補足】テスト中に作った一時ディレクトリを記録し、各テスト後にまとめて削除する。
// splice(0) は配列を空にしつつ中身を取り出すイディオム。force: true で既に無くてもエラーにしない。
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      fs.rm(directory, { recursive: true, force: true }),
    ),
  );
});

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sdk-memory-'));
  temporaryDirectories.push(directory);
  return directory;
}

describe('SDK memory initialization', () => {
  // 【補足】requester: 'sdk' が無い設定は拒否する。SDK 以外の経路から紛れ込んだ設定を受け付けないための目印。
  it('requires the SDK requester marker', () => {
    expect(() =>
      parseSdkMemoryConfig({ mode: 'native' }),
    ).toThrow('memory.requester must be "sdk"');
  });

  // 【補足】native モード（qwen 標準のメモリ機構）の検証規則をまとめて確認する:
  //   - projectScope / userScope の boolean 指定は受け付け、そのまま返す
  //   - generation / consumption の上書きは custom モード専用なので拒否
  //   - スコープに boolean 以外（'yes'）を渡すと項目名入りのエラー
  //   - 両スコープとも false は「何もしない native」になるので拒否し、無効化なら memory: {} を使うよう案内する
  it('accepts PROJECT and USER scopes and rejects nested overrides in native mode', () => {
    expect(
      parseSdkMemoryConfig({
        requester: 'sdk',
        mode: 'native',
        projectScope: false,
        userScope: true,
      }),
    ).toEqual({
      requester: 'sdk',
      mode: 'native',
      projectScope: false,
      userScope: true,
    });
    expect(() =>
      parseSdkMemoryConfig({
        requester: 'sdk',
        mode: 'native',
        consumption: { files: [{ id: 'memory', path: '/tmp/MEMORY.md' }] },
      }),
    ).toThrow(
      'memory mode "native" does not accept generation or consumption overrides',
    );
    expect(() =>
      parseSdkMemoryConfig({
        requester: 'sdk',
        mode: 'native',
        userScope: 'yes',
      }),
    ).toThrow('memory.userScope must be boolean');
    expect(() =>
      parseSdkMemoryConfig({
        requester: 'sdk',
        mode: 'native',
        projectScope: 'yes',
      }),
    ).toThrow('memory.projectScope must be boolean');
    expect(() =>
      parseSdkMemoryConfig({
        requester: 'sdk',
        mode: 'native',
        projectScope: false,
        userScope: false,
      }),
    ).toThrow(
      'memory native mode requires at least one enabled scope; use memory: {} to disable SDK memory',
    );
  });

  // 【補足】custom モードの一連の流れを実ファイルシステムで確認する:
  //   1. parseSdkMemoryConfig() で read-write ルートを含む設定を検証
  //   2. prepareSdkMemoryRoots() で存在しないルートディレクトリが作成され（fs.stat が成功）、実パスに正規化される
  //   3. buildSdkMemoryPermissionUpdates() がセッション単位の Read / Edit 許可ルールを作る
  //   4. そのルールで、ルート配下の MEMORY.md への 'edit' が実際に一致する（matchingRuleForInput が非 null）
  // 作業ディレクトリには親ディレクトリ（parent）を渡し、ルート外を許可していないことの前提にしている。
  it('normalizes custom roots and grants only root-scoped Read/Edit rules', async () => {
    const parent = await makeTemporaryDirectory();
    const root = path.join(parent, 'memory');
    const config = parseSdkMemoryConfig({
      requester: 'sdk',
      mode: 'custom',
      generation: {
        enabled: true,
        prompt: 'Store durable facts.',
        roots: [
          {
            id: 'main',
            path: root,
            access: 'read-write',
            indexFile: 'MEMORY.md',
          },
        ],
      },
    });

    expect(config?.requester).toBe('sdk');
    const preparedRoots = await prepareSdkMemoryRoots(
      config?.generation?.roots ?? [],
    );
    const preparedRoot = preparedRoots[0]?.path;
    expect(preparedRoot).toBeDefined();
    expect(preparedRoots[0]?.indexFile).toBe('MEMORY.md');
    await expect(fs.stat(root)).resolves.toMatchObject({});
    const updates = buildSdkMemoryPermissionUpdates(preparedRoots);
    expect(updates).toMatchObject([
      {
        type: 'addRules',
        destination: 'session',
        behavior: 'allow',
        rules: [
          { toolName: 'Read' },
          { toolName: 'Edit' },
        ],
      },
    ]);
    const [update] = updates;
    if (update?.type !== 'addRules') throw new Error('Expected memory root rules');
    const context = {
      rules: {
        allow: { session: update.rules.map(permissionRuleValueToString) },
        deny: {},
        ask: {},
      },
      additionalDirectories: [],
    };
    expect(
      matchingRuleForInput(
        path.join(preparedRoot!, 'MEMORY.md'),
        context,
        'edit',
        'allow',
        parent,
      ),
    ).not.toBeNull();
  });

  // 【補足】パストラバーサル対策: indexFile に '../MEMORY.md' のようにルートの外を指す相対パスは拒否する。
  // 許すと SDK 経由でメモリ用ディレクトリ外のファイルを書き換えられてしまう。
  it('rejects an index file outside its custom root', () => {
    expect(() =>
      parseSdkMemoryConfig({
        requester: 'sdk',
        mode: 'custom',
        generation: {
          roots: [
            { id: 'main', path: '/tmp/sdk-memory', indexFile: '../MEMORY.md' },
          ],
        },
      }),
    ).toThrow('indexFile must stay within its root');
  });

  // 【補足】custom モードで一部だけ指定した場合、省略した項目は CLI の既定動作（有効）で補われる。
  // prompt や files は undefined のまま（＝標準の指示文・標準の読み込み対象を使う）であることも確認する。
  it('accepts partial custom overrides and defaults omitted blocks to CLI behavior', () => {
    const config = parseSdkMemoryConfig({
      requester: 'sdk',
      mode: 'custom',
      generation: {
        roots: [{ id: 'main', path: '/tmp/sdk-memory-partial' }],
      },
      consumption: {},
    });

    expect(config?.generation?.enabled).toBe(true);
    expect(config?.generation?.prompt).toBeUndefined();
    expect(config?.consumption?.enabled).toBe(true);
    expect(config?.consumption?.files).toBeUndefined();
    expect(resolveSdkMemoryEnablement(config!)).toEqual({
      generationEnabled: true,
      turnCompleteEnabled: true,
      consumptionEnabled: true,
    });
  });

  it('uses CLI defaults when generation and consumption are both omitted', () => {
    const config = parseSdkMemoryConfig({
      requester: 'sdk',
      mode: 'custom',
    });

    expect(resolveSdkMemoryEnablement(config!)).toEqual({
      generationEnabled: true,
      turnCompleteEnabled: true,
      consumptionEnabled: true,
    });
  });

  // 【補足】enabled: false を明示すれば無効になる。生成が無効ならターン完了時の生成（turnComplete）も連動して無効。
  it('honors explicit disable overrides', () => {
    const config = parseSdkMemoryConfig({
      requester: 'sdk',
      mode: 'custom',
      generation: { enabled: false },
      consumption: { enabled: false },
    });

    expect(resolveSdkMemoryEnablement(config!)).toEqual({
      generationEnabled: false,
      turnCompleteEnabled: false,
      consumptionEnabled: false,
    });
  });
});

describe('SDK memory generation prompt', () => {
  // 【補足】SDK が渡した指示文を '# auto memory' セクションに包み、使ってよいルート一覧（アクセス種別と目次ファイル付き）と
  // 「ルートは親ディレクトリへのアクセス権を与えない」という注意書きを付けることを、完全一致（toBe）で確認する。
  // これはモデルに送るプロンプトそのものなので、文言の意図しない変更を検知できるよう全文を固定している。
  it('wraps a custom generation prompt in the auto-memory section', () => {
    const prompt = buildSdkMemoryPrompt('Store durable facts only.', [
      { id: 'shared', path: '/tmp/shared-memory', access: 'read' },
      {
        id: 'worker',
        path: '/tmp/worker-memory',
        access: 'read-write',
        indexFile: 'MEMORY.md',
      },
    ]);

    expect(prompt).toBe(
      [
        '# auto memory',
        '',
        '## SDK-provided generation instructions',
        '',
        'Store durable facts only.',
        '',
        '## SDK-controlled memory roots',
        '',
        '- shared: /tmp/shared-memory (read)',
        '- worker: /tmp/worker-memory (read-write; index: MEMORY.md)',
        '',
        'Use only these roots for persistent memory. A root never grants access to its parent.',
      ].join('\n'),
    );
  });
});

describe('SDK memory consumption', () => {
  // 【補足】consumption.files に列挙したファイルだけを読み（同じディレクトリの UNLISTED.md は読まない）、
  // 結果・コンテキストテキスト・fileStates のいずれでも宣言順（first → second）が保たれることを確認する。
  // コンテキストはモデルに渡すテキストで、キー 'sdkMemory' に入る。
  it('reads only explicit files and preserves their declared order', async () => {
    const directory = await makeTemporaryDirectory();
    const first = path.join(directory, 'FIRST.md');
    const second = path.join(directory, 'SECOND.md');
    await Promise.all([
      fs.writeFile(first, 'first memory'),
      fs.writeFile(second, 'second memory'),
      fs.writeFile(path.join(directory, 'UNLISTED.md'), 'must not be loaded'),
    ]);

    const loaded = await loadSdkMemoryConsumption({
      enabled: true,
      files: [
        { id: 'first', path: first, required: true },
        { id: 'second', path: second, required: true },
      ],
      failureMode: 'fail_query',
    });

    expect(loaded.result.status).toBe('success');
    expect(loaded.result.files.map((file) => file.id)).toEqual([
      'first',
      'second',
    ]);
    const context = loaded.context?.['sdkMemory'] ?? '';
    expect(context.indexOf('first memory')).toBeLessThan(
      context.indexOf('second memory'),
    );
    expect(context).not.toContain('must not be loaded');
    expect(loaded.fileStates).toHaveLength(2);
    expect(loaded.fileStates.map((state) => state.filePath)).toEqual([
      first,
      second,
    ]);
    expect(loaded.fileStates.map((state) => state.content)).toEqual([
      'first memory',
      'second memory',
    ]);
  });

  // 【補足】必須（required: true）ファイルが無く、failureMode が fail_query の場合は、全体が failed になり、
  // fatalError（クエリを失敗させる理由。パスを含む）が設定される。
  // 欠落ファイルも retainIfMissing: true の状態として fileStates に残る（後でファイルが作られたことを検知するため【推測】）。
  it('fails a query when a required file is missing in fail_query mode', async () => {
    const directory = await makeTemporaryDirectory();
    const missing = path.join(directory, 'MISSING.md');
    const loaded = await loadSdkMemoryConsumption({
      enabled: true,
      files: [{ id: 'required', path: missing, required: true }],
      failureMode: 'fail_query',
    });

    expect(loaded.result.status).toBe('failed');
    expect(loaded.result.files[0]).toMatchObject({ status: 'missing' });
    expect(loaded.fatalError).toContain(missing);
    expect(loaded.fileStates).toEqual([
      {
        filePath: missing,
        content: '',
        timestamp: 0,
        retainIfMissing: true,
      },
    ]);
  });

  // 【補足】トークン予算（maxTokens: 10）は全ファイルで共有し、ファイル順に消費する。
  // 1 つ目（200 文字）で予算を超えるので予算いっぱいまで切り詰め、2 つ目は残り予算 0 で切り詰め扱いになる。
  // overflow: 'truncate' なので失敗ではなく partial。結果にトークン数（totalTokens / tokens）を含めないことも確認する
  // （推定値なので SDK へ公開しない方針【推測】）。
  it('applies the shared token budget in file order', async () => {
    const directory = await makeTemporaryDirectory();
    const first = path.join(directory, 'FIRST.md');
    const second = path.join(directory, 'SECOND.md');
    await Promise.all([
      fs.writeFile(first, 'A'.repeat(200)),
      fs.writeFile(second, 'B'.repeat(200)),
    ]);

    const loaded = await loadSdkMemoryConsumption({
      enabled: true,
      files: [
        { id: 'first', path: first, required: true },
        { id: 'second', path: second, required: true },
      ],
      maxTokens: 10,
      overflow: 'truncate',
      failureMode: 'fail_query',
    });

    expect(loaded.result.status).toBe('partial');
    expect(loaded.result.files.map((file) => file.status)).toEqual([
      'truncated',
      'truncated',
    ]);
    expect(loaded.result).not.toHaveProperty('totalTokens');
    expect(loaded.result.files.every((file) => !('tokens' in file))).toBe(true);
  });

  // 【補足】native モードの読み込み状態を SDK 向けの結果に変換する。scope 名が id になり、
  //   - 通常の状態 → loaded
  //   - retainIfMissing（ファイルが無かった）→ missing
  //   - loadError あり → failed（error にメッセージ）
  // 使えるファイルが 1 件以上あるので全体は partial になる。
  it('reports native MEMORY.md file states without token counts', () => {
    expect(
      buildNativeSdkMemoryConsumptionResult([
        {
          scope: 'project',
          indexPath: '/tmp/project-memory/MEMORY.md',
        },
        {
          scope: 'user',
          indexPath: '/tmp/user-memory/MEMORY.md',
          retainIfMissing: true,
        },
        {
          scope: 'shared',
          indexPath: '/tmp/shared-memory/MEMORY.md',
          retainIfMissing: true,
          loadError: 'permission denied',
        },
      ]),
    ).toEqual({
      status: 'partial',
      files: [
        {
          id: 'project',
          path: '/tmp/project-memory/MEMORY.md',
          status: 'loaded',
        },
        {
          id: 'user',
          path: '/tmp/user-memory/MEMORY.md',
          status: 'missing',
        },
        {
          id: 'shared',
          path: '/tmp/shared-memory/MEMORY.md',
          status: 'failed',
          error: 'permission denied',
        },
      ],
    });
  });
});
