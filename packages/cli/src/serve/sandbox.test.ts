/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import {
  FatalSandboxError,
  PRIVATE_ACP_CAPABILITY_ENV,
  QWEN_DIR,
} from '@qwen-code/qwen-code-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: packages/cli/src/serve/sandbox.ts の start_sandbox()（CLI を docker/podman コンテナや
// macOS Seatbelt（sandbox-exec）の中で再起動する処理）と、その周辺ユーティリティ
// （resolveSeatbeltProfileFile、getSandboxPassthroughEnvArgs、isContainerPathWithinWorkdir、
// parseSandboxImageName、parseSandboxMountSpec）を検証する。
// 実際にコンテナを起動しないよう node:child_process の spawn/execSync をモックし、
// spawn に渡された引数（docker run の引数列など）を検証する。

// 【補足】vi.hoisted() で vi.mock() ファクトリより先にモック関数を用意する（vi.mock は先頭に巻き上げられるため）。
// default と名前付きの両方を差し替え、どちらの import 形式でもモックが使われるようにしている。
const spawnMock = vi.hoisted(() => vi.fn());
const execSyncMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    default: {
      ...actual,
      execSync: execSyncMock,
      spawn: spawnMock,
    },
    execSync: execSyncMock,
    spawn: spawnMock,
  };
});

import { isContainerPathWithinWorkdir } from '../utils/sandbox-path.js';
import {
  BUILTIN_SEATBELT_PROFILES,
  getSandboxPassthroughEnvArgs,
  resolveSeatbeltProfileFile,
  start_sandbox,
} from './sandbox.js';
import { parseSandboxImageName } from '../utils/sandboxImageName.js';
import { parseSandboxMountSpec } from '../utils/sandboxMounts.js';

// 【補足】各テスト後に spyOn の差し替えと stubEnv の環境変数を元に戻し、テスト間の干渉を防ぐ。
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('start_sandbox', () => {
  // 【補足】コンテナ起動時の引数を検証する:
  // - --hostname がコンテナ名（--name）と同じになる
  // - childEnv の秘密値（PRIVATE_ACP_CAPABILITY_ENV）は `--env NAME` と名前だけ渡し、値は spawn の env 経由で継承させる
  //   （コマンドライン引数に秘密値を出すと ps 等で見えてしまうため）
  // - 警告ファイルのパス（QWEN_CODE_WARNINGS_FILE）は `--env NAME=値` で渡す
  // spawn 1 回目はイメージ存在確認、2 回目がサンドボックス本体。子の 'close' イベントで終了コード 0 を返させる。
  it('passes child environment variables into a container sandbox', async () => {
    vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
    vi.stubEnv('QWEN_CODE_WARNINGS_FILE', '/tmp/qwen-code-warnings-test.txt');
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'realpathSync').mockImplementation((filePath) =>
      String(filePath),
    );
    execSyncMock.mockReturnValue(Buffer.from(''));

    const imageCheck = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
    });
    const child = new EventEmitter();
    spawnMock
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          imageCheck.stdout.emit('data', Buffer.from('image-id'));
          imageCheck.emit('close', 0);
        });
        return imageCheck;
      })
      .mockReturnValueOnce(child);

    const capability = 'private-capability';
    const result = start_sandbox(
      { command: 'docker', image: 'example.com/qwen-code:latest' },
      [],
      undefined,
      [process.execPath, '/path/to/cli.js', '--acp'],
      { [PRIVATE_ACP_CAPABILITY_ENV]: capability },
    );

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    const args = spawnMock.mock.calls[1]?.[1] as string[];
    const options = spawnMock.mock.calls[1]?.[2];
    expect(args[args.indexOf('--hostname') + 1]).toBe(
      args[args.indexOf('--name') + 1],
    );
    const envFlagIndex = args.indexOf(PRIVATE_ACP_CAPABILITY_ENV);
    expect(args.slice(envFlagIndex - 1, envFlagIndex + 1)).toEqual([
      '--env',
      PRIVATE_ACP_CAPABILITY_ENV,
    ]);
    const warningsFlagIndex = args.indexOf(
      'QWEN_CODE_WARNINGS_FILE=/tmp/qwen-code-warnings-test.txt',
    );
    expect(args.slice(warningsFlagIndex - 1, warningsFlagIndex + 1)).toEqual([
      '--env',
      'QWEN_CODE_WARNINGS_FILE=/tmp/qwen-code-warnings-test.txt',
    ]);
    expect(options).toEqual(
      expect.objectContaining({
        env: expect.objectContaining({
          [PRIVATE_ACP_CAPABILITY_ENV]: capability,
        }),
      }),
    );

    child.emit('close', 0);
    await expect(result).resolves.toBe(0);
  });

  // Container cases below share one two-spawn dance: the first spawn is the
  // `docker image inspect` probe, the second is the sandbox itself. Stub the
  // ambient debug knobs too — inheriting a developer's DEBUG_PORT or
  // SANDBOX_PORTS would make these assertions environment-dependent.
  //
  // 日本語
  // 以下のコンテナのケースは、同じ「2 回の spawn」の段取りを共有する: 1 回目の spawn は `docker image inspect` による
  // 存在確認、2 回目がサンドボックス本体。周囲のデバッグ用設定もスタブしておく ―― 開発者の環境の DEBUG_PORT や
  // SANDBOX_PORTS を引き継ぐと、これらのアサーションが環境依存になってしまうため。
  // 【補足】戻り値は docker run に渡された引数列。
  async function runContainerSandbox(
    env: Record<string, string>,
  ): Promise<string[]> {
    vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
    vi.stubEnv('DEBUG_PORT', '');
    vi.stubEnv('SANDBOX_PORTS', '');
    for (const [key, value] of Object.entries(env)) {
      vi.stubEnv(key, value);
    }
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'realpathSync').mockImplementation((filePath) =>
      String(filePath),
    );
    execSyncMock.mockReturnValue(Buffer.from(''));

    const imageCheck = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
    });
    const child = new EventEmitter();
    spawnMock
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          imageCheck.stdout.emit('data', Buffer.from('image-id'));
          imageCheck.emit('close', 0);
        });
        return imageCheck;
      })
      .mockReturnValueOnce(child);

    const result = start_sandbox(
      { command: 'docker', image: 'example.com/qwen-code:latest' },
      [],
      undefined,
      [process.execPath, '/path/to/cli.js'],
    );

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    const args = spawnMock.mock.calls[1]?.[1] as string[];
    child.emit('close', 0);
    await expect(result).resolves.toBe(0);
    return args;
  }

  // 【補足】以下 4 件は DEBUG / DEBUG_MODE 環境変数の解釈を検証する。DEBUG が真のときだけ --inspect-brk
  // （起動直後にブレークして デバッガー接続を待つ）とポート 9229 の公開を付ける。DEBUG_MODE はログ用でブレークしない。
  it('does not enable the debugger when DEBUG is the string "false"', async () => {
    // Regression: `DEBUG=false` used to be truthy, so the sandbox started
    // `node --inspect-brk` and waited for a debugger that never attached.
    // 回帰テスト: 以前は文字列 `DEBUG=false` が真と判定され、サンドボックスが `node --inspect-brk` で起動し、
    // 永遠に接続されないデバッガーを待ち続けていた。
    const args = await runContainerSandbox({ DEBUG: 'false', DEBUG_MODE: '' });
    expect(args.some((arg) => arg.includes('--inspect-brk'))).toBe(false);
    expect(args).not.toContain('9229:9229');
  });

  it('enables the debugger and the 9229 publish when DEBUG=1', async () => {
    const args = await runContainerSandbox({ DEBUG: '1', DEBUG_MODE: '' });
    expect(args.some((arg) => arg.includes('--inspect-brk=0.0.0.0:9229'))).toBe(
      true,
    );
    expect(args).toContain('9229:9229');
  });

  it('keeps DEBUG_MODE from pausing the sandbox at a breakpoint', async () => {
    const args = await runContainerSandbox({ DEBUG: '', DEBUG_MODE: '1' });
    expect(args.some((arg) => arg.includes('--inspect-brk'))).toBe(false);
    expect(args).not.toContain('9229:9229');
  });

  it('parses DEBUG case-insensitively like the sibling sandbox flags', async () => {
    const args = await runContainerSandbox({ DEBUG: ' TRUE ', DEBUG_MODE: '' });
    expect(args.some((arg) => arg.includes('--inspect-brk=0.0.0.0:9229'))).toBe(
      true,
    );
  });

  // 【補足】NODE_ENV=development の開発用エントリポイントでも、DEBUG=false なら `npm run debug` ではなく
  // `npm run start` を使う（ブレークしない）ことを確認する。
  it('starts the development entrypoint without a breakpoint when DEBUG=false', async () => {
    const args = await runContainerSandbox({
      DEBUG: 'false',
      DEBUG_MODE: '',
      NODE_ENV: 'development',
    });
    const entrypoint = args.at(-1) ?? '';
    expect(entrypoint).toContain('npm rebuild && npm run start --');
    expect(entrypoint).not.toContain('npm run debug --');
  });

  // 【補足】モデル・API 形式の指定がコンテナ内の CLI にも `--env` で引き継がれることを確認する。
  it('forwards OPENAI_WIRE_API and QWEN_MODEL into a container sandbox', async () => {
    const args = await runContainerSandbox({
      OPENAI_WIRE_API: 'responses',
      QWEN_MODEL: 'qwen3.8-omni-flash',
    });
    const wireIndex = args.indexOf('OPENAI_WIRE_API=responses');
    expect(wireIndex).toBeGreaterThan(0);
    expect(args[wireIndex - 1]).toBe('--env');
    const modelIndex = args.indexOf('QWEN_MODEL=qwen3.8-omni-flash');
    expect(modelIndex).toBeGreaterThan(0);
    expect(args[modelIndex - 1]).toBe('--env');
  });

  // 【補足】イメージ ID（sha256:...）指定だとコンテナ名が 64 文字を超え、ホスト名の上限（64 文字）に収まらないため、
  // --hostname を付けずにコンテナランタイムに任せることを確認する。
  it('lets the runtime choose a hostname for image-ID containers', async () => {
    vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
    vi.stubEnv('QWEN_CODE_WARNINGS_FILE', '');
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'realpathSync').mockImplementation((filePath) =>
      String(filePath),
    );
    execSyncMock.mockReturnValue(Buffer.from(''));

    const imageCheck = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
    });
    const child = new EventEmitter();
    spawnMock
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          imageCheck.stdout.emit('data', Buffer.from('image-id'));
          imageCheck.emit('close', 0);
        });
        return imageCheck;
      })
      .mockReturnValueOnce(child);

    const result = start_sandbox(
      { command: 'docker', image: `sha256:${'a'.repeat(64)}` },
      [],
      undefined,
      [process.execPath, '/path/to/cli.js', '--acp'],
    );

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    const args = spawnMock.mock.calls[1]?.[1] as string[];
    const containerName = args[args.indexOf('--name') + 1];
    expect(containerName.length).toBeGreaterThan(64);
    expect(args).not.toContain('--hostname');

    child.emit('close', 0);
    await expect(result).resolves.toBe(0);
  });

  it('creates the container user home directory when matching host UID/GID', async () => {
    // Regression (#16861): HOME is passed through below, but `useradd`
    // without `-m` never creates it inside the container, so an in-container
    // CLI crashed resolving HOME. The entrypoint must create the home dir.
    // 回帰テスト（#16861）: HOME は下で引き継がれるが、`-m` なしの `useradd` はコンテナ内にそのディレクトリを
    // 作らないため、コンテナ内の CLI が HOME の解決でクラッシュしていた。エントリポイントがホームディレクトリを作る必要がある。
    // 【補足】SANDBOX_SET_UID_GID=true はホストと同じ UID/GID のユーザーをコンテナ内に作り、
    // マウントしたファイルの所有者がずれないようにする設定。`id -u`/`id -g` を 1001 と返すようモックしている。
    vi.stubEnv('SANDBOX_SET_UID_GID', 'true');
    vi.stubEnv('DEBUG_PORT', '');
    vi.stubEnv('SANDBOX_PORTS', '');
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'realpathSync').mockImplementation((filePath) =>
      String(filePath),
    );
    execSyncMock.mockImplementation((command: string) =>
      Buffer.from(command === 'id -u' || command === 'id -g' ? '1001' : ''),
    );

    const imageCheck = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
    });
    const child = new EventEmitter();
    spawnMock
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          imageCheck.stdout.emit('data', Buffer.from('image-id'));
          imageCheck.emit('close', 0);
        });
        return imageCheck;
      })
      .mockReturnValueOnce(child);

    const result = start_sandbox(
      { command: 'docker', image: 'example.com/qwen-code:latest' },
      [],
      undefined,
      [process.execPath, '/path/to/cli.js'],
    );

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    const args = spawnMock.mock.calls[1]?.[1] as string[];
    const home = os.homedir();
    const entrypoint = args.at(-1) ?? '';
    expect(entrypoint).toContain(
      `useradd -o -m -u 1001 -g 1001 -d ${home} -s /bin/bash qwen`,
    );
    // The HOME passthrough must stay: `su -p` would otherwise reset it to '/'.
    // HOME の引き継ぎは残す必要がある: そうしないと `su -p` が HOME を '/' にリセットしてしまう。
    const homeFlagIndex = args.indexOf(`HOME=${home}`);
    expect(homeFlagIndex).toBeGreaterThan(0);
    expect(args[homeFlagIndex - 1]).toBe('--env');

    child.emit('close', 0);
    await expect(result).resolves.toBe(0);
  });

  // 【補足】警告ファイル・MCP 承認・フック承認・信頼済みフォルダの各パス指定用環境変数が空なら、
  // `NAME=` のような空値をコンテナに渡さないことを確認する（【推測】空値がコンテナ内の既定パスを上書きしないようにするため）。
  it.each([
    'QWEN_CODE_WARNINGS_FILE',
    'QWEN_CODE_MCP_APPROVALS_PATH',
    'QWEN_CODE_HOOK_APPROVALS_PATH',
    'QWEN_CODE_TRUSTED_FOLDERS_PATH',
  ])(
    'omits %s from the container environment when it is unset',
    async (name) => {
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      vi.stubEnv(name, '');
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'realpathSync').mockImplementation((filePath) =>
        String(filePath),
      );
      execSyncMock.mockReturnValue(Buffer.from(''));

      const imageCheck = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
      });
      const child = new EventEmitter();
      spawnMock
        .mockImplementationOnce(() => {
          queueMicrotask(() => {
            imageCheck.stdout.emit('data', Buffer.from('image-id'));
            imageCheck.emit('close', 0);
          });
          return imageCheck;
        })
        .mockReturnValueOnce(child);

      const result = start_sandbox(
        { command: 'docker', image: 'example.com/qwen-code:latest' },
        [],
        undefined,
        [process.execPath, '/path/to/cli.js'],
      );

      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
      const args = spawnMock.mock.calls[1]?.[1] as string[];
      expect(args.filter((arg) => arg.startsWith(`${name}=`))).toEqual([]);

      child.emit('close', 0);
      await expect(result).resolves.toBe(0);
    },
  );

  it.each([
    'QWEN_CODE_WARNINGS_FILE',
    'QWEN_CODE_MCP_APPROVALS_PATH',
    'QWEN_CODE_HOOK_APPROVALS_PATH',
    'QWEN_CODE_TRUSTED_FOLDERS_PATH',
  ])('translates %s before forwarding it on Windows', async (name) => {
    // 【補足】Windows ホスト（os.platform を 'win32' にモック）では、C:\... 形式のパスを
    // コンテナ（Linux）側から見える /c/... 形式に変換してから渡すことを確認する。
    vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
    vi.stubEnv(name, 'C:\\Users\\test\\Temp\\qwen-code-test.txt');
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'realpathSync').mockImplementation((filePath) =>
      String(filePath),
    );
    execSyncMock.mockReturnValue(Buffer.from(''));

    const imageCheck = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
    });
    const child = new EventEmitter();
    spawnMock
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          imageCheck.stdout.emit('data', Buffer.from('image-id'));
          imageCheck.emit('close', 0);
        });
        return imageCheck;
      })
      .mockReturnValueOnce(child);

    const result = start_sandbox(
      { command: 'docker', image: 'example.com/qwen-code:latest' },
      [],
      undefined,
      [process.execPath, '/path/to/cli.js'],
    );

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    const args = spawnMock.mock.calls[1]?.[1] as string[];
    const flag = `${name}=/c/Users/test/Temp/qwen-code-test.txt`;
    const flagIndex = args.indexOf(flag);
    expect(args.slice(flagIndex - 1, flagIndex + 1)).toEqual(['--env', flag]);

    child.emit('close', 0);
    await expect(result).resolves.toBe(0);
  });

  it.each([
    {
      store: path.join(process.cwd(), '.qwen', 'trustedFolders.json'),
      exists: true,
    },
    { store: '/opt/qwen-external-trust/trustedFolders.json', exists: true },
    // A store the host has not created yet must still reach the container:
    // its fallback under QWEN_HOME cannot hold the decision (#16397).
    // ホストがまだ作っていないストアも、コンテナに届かなければならない:
    // QWEN_HOME 配下のフォールバック先ではその判断を保持できないため（#16397）。
    { store: '/opt/qwen-external-trust/trustedFolders.json', exists: false },
  ])(
    'forwards a custom trust store without mounting the store file ($store, exists: $exists)',
    // 【補足】信頼済みフォルダのストア（trustedFolders.json）の場所を QWEN_CODE_TRUSTED_FOLDERS_PATH で上書きしたとき、
    // その env 1 組（`--env NAME=パス`）だけが追加され、ストアファイル自体（やその親ディレクトリ）がマウントされないことを確認する。
    // 方法: 上書きなし／ありで 2 回起動（launch）し、env の組を除いた引数列が完全一致することを比べる。
    // コンテナ名はランダムなので '<container>' に置換してから比較する。
    async ({ store, exists }) => {
      const image = 'example.com/qwen-code:latest';
      vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
      vi.spyOn(os, 'platform').mockReturnValue('linux');
      vi.spyOn(fs, 'existsSync').mockImplementation(
        (filePath) => filePath !== store || exists,
      );
      vi.spyOn(fs, 'realpathSync').mockImplementation((filePath) =>
        String(filePath),
      );
      execSyncMock.mockReturnValue(Buffer.from(''));

      const launch = async () => {
        spawnMock.mockReset();
        const imageCheck = Object.assign(new EventEmitter(), {
          stdout: new EventEmitter(),
        });
        const child = new EventEmitter();
        spawnMock
          .mockImplementationOnce(() => {
            queueMicrotask(() => {
              imageCheck.stdout.emit('data', Buffer.from('image-id'));
              imageCheck.emit('close', 0);
            });
            return imageCheck;
          })
          .mockReturnValueOnce(child);

        const result = start_sandbox(
          { command: 'docker', image },
          [],
          undefined,
          [process.execPath, '/path/to/cli.js'],
        );

        await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
        const args = spawnMock.mock.calls[1]?.[1] as string[];
        child.emit('close', 0);
        await expect(result).resolves.toBe(0);

        // The container name is random per launch and also reaches --hostname
        // and the SANDBOX env var.
        // コンテナ名は起動ごとにランダムで、--hostname と環境変数 SANDBOX にも現れる。
        const containerName = args[args.indexOf('--name') + 1];
        return args.map((arg) => arg.split(containerName).join('<container>'));
      };

      vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', '');
      const withoutOverride = await launch();
      vi.stubEnv('QWEN_CODE_TRUSTED_FOLDERS_PATH', store);
      const args = await launch();

      expect(withoutOverride).toContain('--volume');
      const envFlag = `QWEN_CODE_TRUSTED_FOLDERS_PATH=${store}`;
      expect(
        args.filter((arg) => arg.startsWith('QWEN_CODE_TRUSTED_FOLDERS_PATH=')),
      ).toEqual([envFlag]);
      const envIndex = args.indexOf(envFlag);
      expect(args.slice(envIndex - 1, envIndex + 1)).toEqual([
        '--env',
        envFlag,
      ]);
      // Past the image the pair is a container command argument, not an env.
      // イメージ名より後ろにあると、その組は環境変数ではなくコンテナ内コマンドの引数になってしまう。
      expect(envIndex).toBeLessThan(args.indexOf(image));
      // The override may add that one pair and nothing else. Mounting the
      // store — as a file or as a directory above it, on either side of the
      // spec, under any flag spelling — makes it a mount point, and the
      // temp-sibling rename in atomicWriteFileSync then fails with EBUSY, so
      // a trust answer given inside the sandbox is discarded.
      //
      // 日本語
      // 上書きによって追加してよいのはその 1 組だけで、それ以外は何も足してはならない。ストアをマウントすると
      // ―― ファイルとしてでも、その上位ディレクトリとしてでも、指定のどちら側でも、どんなフラグの綴りでも ――
      // そこがマウントポイントになり、atomicWriteFileSync の「一時ファイルを隣に作ってリネーム」が EBUSY で失敗する。
      // その結果、サンドボックス内で行った信頼の回答が破棄されてしまう。
      expect([
        ...args.slice(0, envIndex - 1),
        ...args.slice(envIndex + 1),
      ]).toEqual(withoutOverride);
    },
  );

  // 【補足】イメージの存在確認が、ネットワーク不要の `docker image inspect` で行われ、
  // ダイジェスト参照（@sha256:...）でもローカルにあれば pull せず直接 `run` に進むことを確認する。
  it('checks image presence with an offline inspect that sees digest references', async () => {
    vi.stubEnv('SANDBOX_SET_UID_GID', 'false');
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'realpathSync').mockImplementation((filePath) =>
      String(filePath),
    );
    execSyncMock.mockReturnValue(Buffer.from(''));

    const digestImage =
      'ghcr.io/qwenlm/qwen-code@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

    const imageCheck = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
    });
    const child = new EventEmitter();
    spawnMock
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          imageCheck.stdout.emit('data', Buffer.from('sha256:local'));
          imageCheck.emit('close', 0);
        });
        return imageCheck;
      })
      .mockReturnValueOnce(child);

    const result = start_sandbox({ command: 'docker', image: digestImage }, []);

    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    // Digest references never appear in a `docker images -q <image>` listing
    // even when the content is local, which forced a needless network pull
    // (and a FatalSandboxError whenever the registry was unreachable) at
    // every consumer startup; the presence check must be the offline
    // `image inspect` (#9527 review).
    //
    // 日本語
    // ダイジェスト参照は、内容がローカルにあっても `docker images -q <image>` の一覧には決して現れない。
    // そのため利用側の起動のたびに不要なネットワーク pull が強制されていた（レジストリに到達できなければ
    // FatalSandboxError にもなった）。存在確認はオフラインの `image inspect` でなければならない（#9527 のレビュー）。
    expect(spawnMock.mock.calls[0]).toEqual([
      'docker',
      ['image', 'inspect', '--format', '{{.Id}}', digestImage],
    ]);
    // Content found locally: no pull is attempted — the next spawn is the
    // sandbox run itself.
    // 内容がローカルで見つかった: pull は試みない ―― 次の spawn はサンドボックス本体の run である。
    expect((spawnMock.mock.calls[1]?.[1] as string[])[0]).toBe('run');

    child.emit('close', 0);
    await expect(result).resolves.toBe(0);
  });
});

// 【補足】macOS Seatbelt のプロファイル（.sb ファイル）のパス解決と、sandbox-exec 経路の start_sandbox を検証する。
// 組み込みプロファイルはモジュール（sandbox.ts / バンドル後の JS）の隣、カスタムはプロジェクトの .qwen 配下に置かれる。
describe('resolveSeatbeltProfileFile', () => {
  // 【補足】esbuild バンドル時はコードが chunks/ サブディレクトリに分割されるが、.sb ファイルはバンドルの
  // ルートに置かれるため、パスから chunks を取り除くことを確認する。
  it('strips the chunks segment from bundled seatbelt profile paths', () => {
    const bundleDir = path.resolve(path.sep, 'tmp', 'qwen', 'lib');
    const chunkUrl = pathToFileURL(
      path.join(bundleDir, 'chunks', 'sandbox-AAAA.js'),
    ).toString();

    expect(resolveSeatbeltProfileFile('permissive-open', chunkUrl)).toBe(
      path.join(bundleDir, 'sandbox-macos-permissive-open.sb'),
    );
  });

  // 【補足】ソース（tsx）実行時は sandbox.ts と同じディレクトリの .sb を指すこと。
  it('keeps source-mode seatbelt profile paths next to the module', () => {
    const serveDir = path.resolve(
      path.sep,
      'repo',
      'packages',
      'cli',
      'src',
      'serve',
    );
    const sourceUrl = pathToFileURL(
      path.join(serveDir, 'sandbox.ts'),
    ).toString();

    expect(resolveSeatbeltProfileFile('restrictive-closed', sourceUrl)).toBe(
      path.join(serveDir, 'sandbox-macos-restrictive-closed.sb'),
    );
  });

  it('keeps every builtin seatbelt profile colocated with the real module', () => {
    // Uses the default `import.meta.url` (the real module location), so this
    // fails loudly if sandbox.ts or the .sb profiles move without the other.
    // Iterate the module's own list rather than a hand-copied snapshot, so a
    // profile added to `BUILTIN_SEATBELT_PROFILES` without its `.sb` file
    // fails here instead of on a `sandbox-exec` ENOENT at launch. The length
    // guard keeps an emptied list from passing the loop vacuously.
    //
    // 日本語
    // 既定の `import.meta.url`（実際のモジュールの場所）を使うので、sandbox.ts と .sb プロファイルの一方だけが
    // 移動すると、ここで大きく失敗する。手でコピーした一覧ではなくモジュール自身の一覧を走査するので、
    // `.sb` ファイル無しで `BUILTIN_SEATBELT_PROFILES` にプロファイルが追加されると、起動時の `sandbox-exec` の
    // ENOENT ではなくここで失敗する。長さのチェックは、一覧が空になってループが空回りで通ってしまうのを防ぐ。
    expect(BUILTIN_SEATBELT_PROFILES.length).toBeGreaterThan(0);
    for (const profile of BUILTIN_SEATBELT_PROFILES) {
      const profileFile = resolveSeatbeltProfileFile(profile);
      expect(fs.existsSync(profileFile), `missing ${profileFile}`).toBe(true);
    }
  });

  // 【補足】組み込み以外のプロファイル名は、プロジェクト設定ディレクトリ（QWEN_DIR = .qwen）配下の
  // sandbox-macos-<名前>.sb として解決されることを確認する。
  it('keeps custom seatbelt profiles under project settings', () => {
    const bundleDir = path.resolve(path.sep, 'tmp', 'qwen', 'lib');
    const chunkUrl = pathToFileURL(
      path.join(bundleDir, 'chunks', 'sandbox-AAAA.js'),
    ).toString();

    expect(resolveSeatbeltProfileFile('project-profile', chunkUrl)).toBe(
      path.join(QWEN_DIR, 'sandbox-macos-project-profile.sb'),
    );
  });

  // 【補足】プロファイルファイルが無いとき、解決後の完全なパスを含む FatalSandboxError になること。
  it('throws missing file errors with the resolved seatbelt profile path', async () => {
    vi.stubEnv('SEATBELT_PROFILE', 'permissive-open');
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);

    const expectedPath = resolveSeatbeltProfileFile('permissive-open');

    await expect(
      start_sandbox({ command: 'sandbox-exec', image: '' }),
    ).rejects.toThrow(
      new FatalSandboxError(
        `Missing macos seatbelt profile file '${expectedPath}'`,
      ),
    );
  });

  it.each([
    ['managed ACP', '1', true],
    ['ordinary', undefined, false],
  ])(
    'handles Electron Node mode for a %s seatbelt re-exec',
    // 【補足】デスクトップアプリ（Electron）管理下の ACP 子プロセスでは QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE=1 が立つ。
    // その場合だけ、sandbox-exec 内で再実行するコマンドに ELECTRON_RUN_AS_NODE=1 を付け、
    // Electron バイナリを素の Node.js として動かすことを確認する。通常起動では付けない。
    async (_name, marker, expected) => {
      vi.stubEnv('QWEN_CODE_SCRUB_ELECTRON_RUN_AS_NODE', marker ?? '');
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
      vi.spyOn(fs, 'realpathSync').mockImplementation(
        (filePath) => String(filePath) || '/tmp',
      );
      execSyncMock.mockReturnValue(Buffer.from('/tmp/cache\n'));

      const child = new EventEmitter();
      spawnMock.mockReturnValue(child);
      const result = start_sandbox(
        { command: 'sandbox-exec', image: '' },
        [],
        undefined,
        [process.execPath, '/path/to/cli.js', '--acp'],
      );

      const args = spawnMock.mock.calls[0]?.[1] as string[];
      expect(args.at(-1)?.includes('ELECTRON_RUN_AS_NODE=1')).toBe(expected);

      child.emit('close', 0);
      await expect(result).resolves.toBe(0);
    },
  );

  it.each([
    ['false', false],
    ['1', true],
  ])(
    'sets NODE_OPTIONS --inspect-brk only for an enabled DEBUG=%s seatbelt run',
    async (debugValue, expected) => {
      // The seatbelt branch embeds the flag inside the final `sh -c` payload,
      // so a truthiness regression here would hang macOS sandboxes with no
      // docker `--publish` output to point at it.
      //
      // 日本語
      // Seatbelt 経路はこのフラグを最後の `sh -c` の中身に埋め込むので、ここで真偽判定の退行が起きると、
      // 原因を示す docker の `--publish` 出力もないまま macOS のサンドボックスがハングしてしまう。
      vi.stubEnv('DEBUG', debugValue);
      vi.stubEnv('DEBUG_MODE', '');
      vi.spyOn(fs, 'existsSync').mockReturnValue(true);
      vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
      vi.spyOn(fs, 'realpathSync').mockImplementation(
        (filePath) => String(filePath) || '/tmp',
      );
      execSyncMock.mockReturnValue(Buffer.from('/tmp/cache\n'));

      const child = new EventEmitter();
      spawnMock.mockReturnValue(child);
      const result = start_sandbox(
        { command: 'sandbox-exec', image: '' },
        [],
        undefined,
        [process.execPath, '/path/to/cli.js', '--acp'],
      );

      const args = spawnMock.mock.calls[0]?.[1] as string[];
      expect(args.at(-1)?.includes('NODE_OPTIONS="--inspect-brk"')).toBe(
        expected,
      );

      child.emit('close', 0);
      await expect(result).resolves.toBe(0);
    },
  );
});

// 【補足】ホストの運用設定用環境変数（モデル一覧の取得元、更新確認、serve/デスクトップ/管理ランタイムの印、
// ワークフローやエージェントループの機能フラグなど）を `--env NAME=値` の組としてコンテナに引き継ぐことを検証する。
describe('getSandboxPassthroughEnvArgs', () => {
  it('passes operator state into container sandboxes', () => {
    expect(
      getSandboxPassthroughEnvArgs({
        QWEN_CODE_MODELS_DEV: 'off',
        QWEN_CODE_MODELS_DEV_REFRESH: 'off',
        QWEN_CODE_MODELS_DEV_URL: 'https://mirror.example/api.json',
        QWEN_CODE_SKIP_UPDATE_CHECK_ONCE: 'true',
        QWEN_CODE_CUSTOM_SANDBOX_IMAGE: 'example.com/qwen:1.0.0',
        QWEN_CODE_HOST_UPDATE_RELAUNCH: 'false',
        QWEN_CODE_SERVE: '1',
        QWEN_CODE_DESKTOP: '1',
        QWEN_CODE_MANAGED_RUNTIME: '1',
        QWEN_CODE_ENABLE_WORKFLOWS: '1',
        QWEN_CODE_DISABLE_WORKFLOWS: '1',
        QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP: '0',
        QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP: '0',
      }),
    ).toEqual([
      '--env',
      'QWEN_CODE_MODELS_DEV=off',
      '--env',
      'QWEN_CODE_MODELS_DEV_REFRESH=off',
      '--env',
      'QWEN_CODE_MODELS_DEV_URL=https://mirror.example/api.json',
      '--env',
      'QWEN_CODE_SKIP_UPDATE_CHECK_ONCE=true',
      '--env',
      'QWEN_CODE_CUSTOM_SANDBOX_IMAGE=example.com/qwen:1.0.0',
      '--env',
      'QWEN_CODE_HOST_UPDATE_RELAUNCH=false',
      '--env',
      'QWEN_CODE_SERVE=1',
      '--env',
      'QWEN_CODE_DESKTOP=1',
      '--env',
      'QWEN_CODE_MANAGED_RUNTIME=1',
      '--env',
      'QWEN_CODE_ENABLE_WORKFLOWS=1',
      '--env',
      'QWEN_CODE_DISABLE_WORKFLOWS=1',
      '--env',
      'QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP=0',
      '--env',
      'QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP=0',
    ]);
  });
});

// 【補足】コンテナ内のパスが作業ディレクトリ配下にあるかの判定（packages/cli/src/utils/sandbox-path.ts）。
// 単純な前方一致だと /repo/app と /repo/app-tools を誤判定するため、区切り文字単位で比較することを確認する。
// Windows ドライブから変換した /c 形式や、大文字小文字・末尾スラッシュの正規化も扱う。
describe('isContainerPathWithinWorkdir', () => {
  it('allows the workdir itself', () => {
    expect(isContainerPathWithinWorkdir('/repo/app', '/repo/app')).toBe(true);
  });

  it('allows paths under the workdir', () => {
    expect(isContainerPathWithinWorkdir('/repo/app', '/repo/app/bin')).toBe(
      true,
    );
  });

  it('rejects sibling paths with the same prefix', () => {
    expect(
      isContainerPathWithinWorkdir('/repo/app', '/repo/app-tools/bin'),
    ).toBe(false);
  });

  it('allows absolute paths under the filesystem root workdir', () => {
    expect(isContainerPathWithinWorkdir('/', '/bin')).toBe(true);
  });

  it('normalizes trailing slashes and case for container paths', () => {
    expect(
      isContainerPathWithinWorkdir('/C/Repo/App/', '/c/repo/app/bin'),
    ).toBe(true);
  });

  it('handles converted Windows drive roots without matching sibling drives', () => {
    expect(isContainerPathWithinWorkdir('/c', '/c/tools')).toBe(true);
    expect(isContainerPathWithinWorkdir('/c', '/c2/tools')).toBe(false);
  });
});

// 【補足】イメージ参照からコンテナ名の元になる名前（ベース名-タグ）を作る処理（packages/cli/src/utils/sandboxImageName.ts）。
// レジストリのポート番号（localhost:5000）をタグと誤認しないこと、ダイジェスト（@sha256:...）を落とすことを確認する。
describe('parseSandboxImageName', () => {
  it('uses the image basename and tag for container names', () => {
    expect(parseSandboxImageName('ghcr.io/qwenlm/qwen-code:0.18.3')).toBe(
      'qwen-code-0.18.3',
    );
  });

  it('handles registry ports without treating them as tags', () => {
    expect(
      parseSandboxImageName('localhost:5000/team/qwen-code-sandbox:dev'),
    ).toBe('qwen-code-sandbox-dev');
  });

  it('handles registry ports when the image is untagged', () => {
    expect(parseSandboxImageName('localhost:5000/team/qwen-code-sandbox')).toBe(
      'qwen-code-sandbox',
    );
  });

  it('drops digests from generated container names', () => {
    expect(
      parseSandboxImageName(
        'registry.example.com/team/qwen-code-sandbox@sha256:abcdef',
      ),
    ).toBe('qwen-code-sandbox');
  });

  it('keeps tags when dropping digests from generated container names', () => {
    expect(
      parseSandboxImageName(
        'registry.example.com/team/qwen-code-sandbox:dev@sha256:abcdef',
      ),
    ).toBe('qwen-code-sandbox-dev');
  });
});

// 【補足】マウント指定 `ホスト側[:コンテナ側[:オプション]]` の解析（packages/cli/src/utils/sandboxMounts.ts）。
// コンテナ側省略時はホスト側と同じパス、オプション省略時は読み取り専用 'ro'。
// Windows では `C:` のドライブレターのコロンを区切りと誤認しないことを確認する。
describe('parseSandboxMountSpec', () => {
  it('defaults container path and options', () => {
    expect(parseSandboxMountSpec('/host/path')).toEqual({
      from: '/host/path',
      to: '/host/path',
      opts: 'ro',
    });
  });

  it('parses explicit container path and options', () => {
    expect(parseSandboxMountSpec('/host/path:/container/path:rw')).toEqual({
      from: '/host/path',
      to: '/container/path',
      opts: 'rw',
    });
  });

  it('defaults an empty container path to the host path', () => {
    expect(parseSandboxMountSpec('/host/path::rw')).toEqual({
      from: '/host/path',
      to: '/host/path',
      opts: 'rw',
    });
  });

  it('keeps the drive-letter colon in Windows host paths', () => {
    expect(
      parseSandboxMountSpec('C:\\Users\\me:/workspace:rw', 'win32'),
    ).toEqual({
      from: 'C:\\Users\\me',
      to: '/workspace',
      opts: 'rw',
    });
  });

  it('keeps the drive-letter colon in Windows host paths with forward slashes', () => {
    expect(parseSandboxMountSpec('C:/Users/me:/workspace:rw', 'win32')).toEqual(
      {
        from: 'C:/Users/me',
        to: '/workspace',
        opts: 'rw',
      },
    );
  });

  it('keeps a bare Windows host path intact', () => {
    expect(parseSandboxMountSpec('C:\\Users\\me', 'win32')).toEqual({
      from: 'C:\\Users\\me',
      to: 'C:\\Users\\me',
      opts: 'ro',
    });
  });
});
