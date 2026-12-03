/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ShellProvider } from './shell/shellProvider.js';

// 【補足】このファイルの役割: Shell.ts の prewarmShellProvider()（シェル初期化の先行実行 = prewarm）の単体テスト。
// bash プロバイダー（ShellProvider）の生成は、シェルの検出や環境スナップショット作成を伴い数百 ms かかる。
// そこで packages/harness/cli/src/core/startupLifecycle.ts が起動直後に
// prewarmShellProvider('bash', { signal }) を投げっぱなし（fire-and-forget）で呼び、
// 最初のシェルコマンド実行時の待ち時間を隠している。
// 検証する主な性質:
//   1. 同時に何度呼ばれても生成処理は 1 回だけ（実行中 Promise の共有 = メモ化）
//   2. prewarm に渡した AbortSignal がスナップショット生成まで届く
//   3. 個々のコマンドの中断は、他の呼び出し元と共有している初期化を巻き添えにしない
//   4. 生成が失敗したら失敗結果をキャッシュせず、次回呼び出しで再試行できる
// 【補足】`import type` は型情報だけを読み込む TS の構文で、実行時には消える（Java にはない区別）。

// 【補足】vi.hoisted() は vi.mock() より先に評価されるようファイル先頭へ巻き上げられる。
// vi.mock のファクトリはモジュール読み込み時に実行されるため、そこで参照するモックは
// hoisted で用意しないと「未初期化変数へのアクセス」になる。

const mocks = vi.hoisted(() => ({
  createBashShellProvider: vi.fn(),
}));

// 【補足】本物の bash プロバイダー生成（実シェル起動）を差し替え、呼び出し回数や
// 解決タイミングをテスト側から制御できるようにする。
vi.mock('./shell/bashProvider.js', () => ({
  createBashShellProvider: mocks.createBashShellProvider,
}));

// 【補足】Windows 分岐に入らないよう、プラットフォームを darwin（macOS）に固定する。
vi.mock('./platform.js', () => ({
  getPlatform: () => 'darwin',
}));

// 【補足】findSuitableShell() がシェルの実行可能チェックに使う access() を常に成功させ、
// テスト環境に /bin/bash が無くても bash が選ばれるようにする。他の関数は本物のまま（...actual）。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    access: vi.fn(async () => undefined),
  };
});

import {
  exec,
  prewarmShellProvider,
  resetForTest,
} from './Shell.js';

// 【補足】テスト用の最小 ShellProvider。メソッドは呼ばれたかどうかだけ確認できる空のモック。
function createProvider(): ShellProvider {
  return {
    type: 'bash',
    shellPath: '/bin/bash',
    detached: true,
    buildExecCommand: vi.fn(),
    getSpawnArgs: vi.fn(),
    getEnvironmentOverrides: vi.fn(),
  };
}

describe('Shell provider prewarming', () => {
  // 【補足】Shell.ts はプロバイダーをモジュール内変数にキャッシュするため、
  // resetForTest() で各テストの前後にキャッシュを空にし、テスト間の干渉を防ぐ。
  beforeEach(() => {
    vi.stubEnv('SHELL', '/bin/bash');
    mocks.createBashShellProvider.mockReset();
    resetForTest();
  });

  afterEach(() => {
    resetForTest();
    vi.unstubAllEnvs();
  });

  // 【補足】解決を保留した Promise を返させ、生成中に 3 回呼んでも createBashShellProvider が
  // 1 回しか呼ばれないこと（実行中 Promise の共有）、解決後の 4 回目も生成し直さないこと
  // （解決済みプロバイダーのキャッシュ）を確認する。
  // `resolveProvider!` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
  it('shares one in-flight provider across concurrent callers', async () => {
    let resolveProvider!: (provider: ShellProvider) => void;
    const providerPromise = new Promise<ShellProvider>((resolve) => {
      resolveProvider = resolve;
    });
    mocks.createBashShellProvider.mockReturnValue(providerPromise);

    const first = prewarmShellProvider();
    const second = prewarmShellProvider();
    const third = prewarmShellProvider();

    await vi.waitFor(() => {
      expect(mocks.createBashShellProvider).toHaveBeenCalledOnce();
    });

    resolveProvider(createProvider());
    await Promise.all([first, second, third]);
    await prewarmShellProvider();

    expect(mocks.createBashShellProvider).toHaveBeenCalledOnce();
  });

  // 【補足】起動処理側のライフサイクル用 AbortSignal が createBashShellProvider に渡ること。
  // これが無いと CLI 終了時に重いスナップショット作成を止められない。
  it('forwards the prewarm abort signal to snapshot creation', async () => {
    const abortController = new AbortController();
    mocks.createBashShellProvider.mockResolvedValue(createProvider());

    await prewarmShellProvider('bash', {
      signal: abortController.signal,
    });

    expect(mocks.createBashShellProvider).toHaveBeenCalledWith(
      '/bin/bash',
      expect.objectContaining({
        signal: abortController.signal,
      }),
    );
  });

  // 【補足】初期化を最初に始めたのが prewarm でも exec でも、次が成り立つことを確認する:
  //   1. exec 側の AbortSignal を中断すると、そのコマンドだけが interrupted として即座に終わる
  //   2. 共有中の初期化（shared）は終わらずに継続し、ライフサイクル signal も中断されない
  //   3. 中断されたコマンドは実行されない（buildExecCommand が呼ばれない）
  //   4. 初期化完了後に再度 prewarm しても生成は 1 回のまま
  // Shell.ts の exec() は raceWithAbortSignal() で「自分の待ち」だけを打ち切る設計のため。
  // `as const` は配列をリテラル型 ('prewarm' | 'command') の読み取り専用タプルとして扱わせる。
  it.each(['prewarm', 'command'] as const)(
    'cancels one command wait while preserving initialization started by %s',
    async (firstCaller) => {
      let finish!: (provider: ShellProvider) => void;
      const provider = createProvider();
      vi.mocked(provider.buildExecCommand).mockResolvedValue({
        commandString: '',
        cwdFilePath: '',
      });
      mocks.createBashShellProvider.mockReturnValue(
        new Promise<ShellProvider>((resolve) => {
          finish = resolve;
        }),
      );
      const lifecycle = new AbortController();
      const commandAbort = new AbortController();
      const prewarm =
        firstCaller === 'prewarm'
          ? prewarmShellProvider('bash', { signal: lifecycle.signal })
          : undefined;
      const pending = exec('must not execute', commandAbort.signal);
      const shared = prewarm ?? prewarmShellProvider();
      // 【補足】Promise が決着したかをフラグで観測する（await すると決着するまで止まってしまうため）。
      let commandSettled = false;
      void pending.then(
        () => {
          commandSettled = true;
        },
        () => {},
      );
      let sharedSettled = false;
      void shared.then(() => {
        sharedSettled = true;
      });
      try {
        await vi.waitFor(() =>
          expect(mocks.createBashShellProvider).toHaveBeenCalledOnce(),
        );
        commandAbort.abort();
        await vi.waitFor(() => expect(commandSettled).toBe(true), {
          timeout: 500,
        });
        expect(await (await pending).result).toMatchObject({ interrupted: true });
        expect(sharedSettled).toBe(false);
        expect(lifecycle.signal.aborted).toBe(false);
        expect(provider.buildExecCommand).not.toHaveBeenCalled();
        finish(provider);
        await shared;
        await prewarmShellProvider();
        expect(mocks.createBashShellProvider).toHaveBeenCalledOnce();
      } finally {
        // 【補足】途中で失敗しても保留中の Promise を解決して後片付けし、次のテストへ持ち越さない。
        finish(provider);
        await shared;
        await pending.catch(() => {});
      }
    },
  );

  // 【補足】1 回目の生成が失敗（reject）しても失敗結果はキャッシュされず、
  // 2 回目の呼び出しで再生成されて成功すること。Shell.ts の resolveProvider() が
  // finally で実行中 Promise を削除しているのはこのため。
  it('allows a later retry when provider creation rejects', async () => {
    mocks.createBashShellProvider
      .mockRejectedValueOnce(new Error('provider failed'))
      .mockResolvedValueOnce(createProvider());

    await expect(prewarmShellProvider()).rejects.toThrow('provider failed');
    await expect(prewarmShellProvider()).resolves.toBeUndefined();

    expect(mocks.createBashShellProvider).toHaveBeenCalledTimes(2);
  });
});
