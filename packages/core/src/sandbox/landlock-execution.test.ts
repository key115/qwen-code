/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: landlock-execution.ts（Landlock をバックエンドにしたサンドボックス実行）の単体テスト。
// 検証内容は大きく 4 つ:
// 1. ネイティブ補助バイナリ qwen-landlock-run の配置パス解決（ソース実行／バンドル実行の違い、対応アーキテクチャ）
// 2. 実行ビットが落ちた同梱バイナリの修復（chmod）と、その失敗時の扱い
// 3. probeLandlock()（Landlock が使えるかの事前確認）が受け付ける報告形式と、Landlock で守れないポリシーの拒否
// 4. executeLandlock() がリレー（landlock-relay.js）を正しい引数・最小限の環境変数で起動すること
// 実際のサンドボックス起動は executeSandboxRelay と ShellExecutionService.executeLaunch をモック／スパイして避けている。
import * as fs from 'node:fs';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import * as runtimeInfo from '../utils/runtime-info.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import type { ProcessLaunch } from '../services/shellExecutionService.js';

// 【補足】node:fs を「本物の中身をそのまま持つモック」にしている。ESM のモジュール名前空間は通常読み取り専用で
// vi.spyOn(fs, 'realpathSync') のような差し替えができないため、vi.mock 経由で書き換え可能なオブジェクトにする意図。
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
}));

// 【補足】sandbox-execution.js は本物を読み込みつつ、共通のリレー起動処理 executeSandboxRelay をモックに、
// sandboxAsset（ビルド済みリレースクリプトのパス解決）を固定パスに差し替える。
// これで executeLandlock が「どんな起動内容を組み立てるか」だけを検査できる。
const executeSandboxRelay = vi.hoisted(() => vi.fn());
vi.mock('./sandbox-execution.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sandbox-execution.js')>()),
  executeSandboxRelay,
  sandboxAsset: () => '/installed/sandboxLandlockRelay.js',
}));

import {
  executeLandlock,
  landlockRunnerPath,
  probeLandlock,
} from './landlock-execution.js';

describe('Landlock execution adapter', () => {
  let root: string;
  let runner: string;
  let policy: {
    workspace: string;
    installation: string;
    state: string;
    filesystem: 'workspace-write';
    network: 'open';
    landlockPath?: string;
  };

  // 【補足】各テストの準備: process.platform を 'linux' に見せかけ（macOS 等でもテストできるように）、
  // 一時ディレクトリに workspace / installation / state を作り、偽の補助バイナリ（中身は 'fixture'）を置く。
  // policy.landlockPath でその偽バイナリを明示指定している。
  beforeEach(() => {
    vi.restoreAllMocks();
    executeSandboxRelay.mockReset();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'landlock-test-')));
    for (const name of ['workspace', 'installation', 'state'])
      mkdirSync(path.join(root, name));
    runner = path.join(root, 'installation', 'qwen-landlock-run');
    writeFileSync(runner, 'fixture');
    policy = {
      workspace: path.join(root, 'workspace'),
      installation: path.join(root, 'installation'),
      state: path.join(root, 'state'),
      filesystem: 'workspace-write',
      network: 'open',
      landlockPath: runner,
    };
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】ソース実行時、x64 / arm64 それぞれの補助バイナリのパスが packages/core/vendor/landlock-run/<arch>-linux/ を
  // 指し、実際にファイルが存在すること（リポジトリに同梱されていること）を確認する。
  // Linux 以外（darwin）は未対応としてエラーになる。
  it('resolves source and packaged helper locations by target architecture', () => {
    const coreRoot = fileURLToPath(new URL('../../', import.meta.url));
    for (const arch of ['x64', 'arm64'] as const) {
      const runnerPath = landlockRunnerPath('linux', arch);
      expect(runnerPath).toBe(
        path.join(
          coreRoot,
          'vendor',
          'landlock-run',
          `${arch}-linux`,
          'qwen-landlock-run',
        ),
      );
      expect(existsSync(runnerPath)).toBe(true);
    }
    expect(() => landlockRunnerPath('darwin', 'arm64')).toThrow(
      'does not support darwin/arm64',
    );
  });

  // 【補足】インストール先のパスにたまたま 'src/sandbox' に似た部分（src/sandbox-review）が含まれていても、
  // 「ソースから実行中」と誤判定せず、バンドルディレクトリ直下の vendor を指すこと。
  // vi.resetModules() + vi.doMock() で bundlePaths.js だけを差し替えたうえで landlock-execution.js を読み込み直している
  // （doMock は vi.mock と違い巻き上げられないので、テストの途中で動的にモックを切り替えられる）。
  it('does not treat an installation ancestor as the source sandbox directory', async () => {
    const bundleRoot = path.join(root, 'src', 'sandbox-review', 'dist');
    vi.resetModules();
    vi.doMock('../utils/bundlePaths.js', () => ({
      resolveBundleDir: () => bundleRoot,
    }));
    try {
      const bundled = await import('./landlock-execution.js');
      expect(bundled.landlockRunnerPath('linux', 'arm64')).toBe(
        path.join(
          bundleRoot,
          'vendor',
          'landlock-run',
          'arm64-linux',
          'qwen-landlock-run',
        ),
      );
    } finally {
      vi.doUnmock('../utils/bundlePaths.js');
      vi.resetModules();
    }
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】一部のリリースでは同梱バイナリの実行ビットが落ちていた（landlock-runner-path.ts のコメント参照）。
    // 1. ユーザーが明示指定したパス（landlockPath あり）の場合は権限を変更しない（0644 のまま）
    // 2. 同梱バイナリ（landlockPath なし）の場合だけ 0755 に修復する
    // realpathSync をスパイして既定パスも偽バイナリに解決させ、executeLaunch はプローブ到達を示すエラーで止めている。
    'restores missing executable bits only on the bundled helper',
    async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      vi.spyOn(fs, 'realpathSync').mockReturnValue(runner);
      chmodSync(runner, 0o644);
      const launch = vi
        .spyOn(ShellExecutionService, 'executeLaunch')
        .mockRejectedValue(new Error('probe reached'));
      await expect(
        probeLandlock(policy, new AbortController().signal),
      ).rejects.toThrow('probe reached');
      expect(statSync(runner).mode & 0o777).toBe(0o644);
      await expect(
        probeLandlock(
          { ...policy, landlockPath: undefined },
          new AbortController().signal,
        ),
      ).rejects.toThrow('probe reached');
      expect(statSync(runner).mode & 0o777).toBe(0o755);
      expect(launch).toHaveBeenCalledTimes(2);
    },
  );

  it.skipIf(process.platform === 'win32')(
    // 【補足】読み取り専用のインストール等で chmod 自体が失敗した場合は、そのエラーで止まり、
    // プローブ（executeLaunch）もリレー起動（executeSandboxRelay）も行わないこと。
    'fails before probing when the bundled helper cannot be made executable',
    async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      vi.spyOn(fs, 'realpathSync').mockReturnValue(runner);
      chmodSync(runner, 0o644);
      vi.spyOn(fs, 'chmodSync').mockImplementation(() => {
        throw new Error('EROFS');
      });
      const launch = vi.spyOn(ShellExecutionService, 'executeLaunch');
      await expect(
        probeLandlock(
          { ...policy, landlockPath: undefined },
          new AbortController().signal,
        ),
      ).rejects.toThrow('EROFS');
      expect(statSync(runner).mode & 0o777).toBe(0o644);
      expect(launch).not.toHaveBeenCalled();
      expect(executeSandboxRelay).not.toHaveBeenCalled();
    },
  );

  // 【補足】probeLandlock() の 2 段階の確認を検証する:
  // 1. 機能プローブ（executeLaunch のモック）が {"abi":6,"enforcement":"partial"} を返し、
  //    ポリシープローブ（executeSandboxRelay のモック）が confirmed・終了コード 0 なら成功し、ABI と enforcement を返す
  // 2. network: 'closed' は Landlock では守れないので、プローブの前に拒否する
  // 3. ポリシープローブが unconfirmed・終了コード 1 なら「policy probe failed」で失敗する
  it('accepts only the helper capability report and requires open networking', async () => {
    executeSandboxRelay.mockResolvedValue({
      result: Promise.resolve({
        output: '',
        exitCode: 0,
        error: null,
        aborted: false,
        sandboxStatus: { state: 'confirmed', exitCode: 0 },
      }),
    });
    vi.spyOn(ShellExecutionService, 'executeLaunch').mockResolvedValue({
      pid: 1,
      result: Promise.resolve({
        output: '{"abi":6,"enforcement":"partial"}\n',
        rawOutput: Buffer.alloc(0),
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 1,
        executionMethod: 'child_process',
      }),
    });
    await expect(
      probeLandlock(policy, new AbortController().signal),
    ).resolves.toEqual({ abi: 6, enforcement: 'partial' });
    expect(executeSandboxRelay).toHaveBeenCalledOnce();
    await expect(
      probeLandlock(
        { ...policy, network: 'closed' },
        new AbortController().signal,
      ),
    ).rejects.toThrow('cannot enforce network: closed');

    executeSandboxRelay.mockResolvedValueOnce({
      result: Promise.resolve({
        output: '',
        exitCode: 1,
        error: null,
        aborted: false,
        sandboxStatus: { state: 'unconfirmed' },
      }),
    });
    await expect(
      probeLandlock(policy, new AbortController().signal),
    ).rejects.toThrow('Landlock policy probe failed');
  });

  // 【補足】maskedPaths（サンドボックス内から隠すパス）は Landlock バックエンドでは実現できないため、
  // 中身が空文字や空白だけでも「指定がある」限り、プローブ・実行ともに起動前に拒否する。
  // 守れない制約を黙って無視すると、ユーザーは隠したつもりのファイルが見えてしまうため。
  it.each([['/workspace/secret'], [''], ['   ']])(
    'rejects a nonempty mask list before capability probing or launching: %j',
    async (mask) => {
      const launch = vi.spyOn(ShellExecutionService, 'executeLaunch');
      const masked = { ...policy, maskedPaths: [mask] };
      await expect(
        probeLandlock(masked, new AbortController().signal),
      ).rejects.toThrow('cannot enforce masked paths');
      await expect(
        executeLandlock(
          masked,
          {
            executable: '/bin/true',
            args: [],
            cwd: policy.workspace,
            env: {},
          },
          () => {},
          new AbortController().signal,
        ),
      ).rejects.toThrow('cannot enforce masked paths');
      expect(launch).not.toHaveBeenCalled();
      expect(executeSandboxRelay).not.toHaveBeenCalled();
    },
  );

  // 【補足】executeLandlock() が組み立てるリレー起動内容を検証する。executeSandboxRelay のモック内で、
  // 第 4 引数の createLaunch コールバックを本番と同じ形のコンテキストで呼び出し、返された起動内容を取り出す。
  // 確認していること:
  // - 実行ファイルは JS インタープリター（ここでは bun に見せかけたもの）の実パス
  // - インタープリターのディレクトリが「書き込み禁止にする保護ルート」（第 3 引数）に含まれる
  // - リレー自体の環境変数は最小限（PATH・LANG・PWD・TERM）。実行対象の env（NODE_OPTIONS など）は混ぜない
  //   （混ぜるとリレーの Node プロセスに任意のフックを読み込ませられてしまう。実行対象の env はファイル経由で渡る）
  // - 引数の順序: リレースクリプト、親 PID、状態ファイル、環境変数ファイル、入力ブリッジ、ランナー、
  //   続いてランナーへの引数（--status-fd 3、ルート全体を読み取り専用、/dev/null・scratch・ワークスペースを書き込み可、
  //   -- の後に実行するコマンド）
  // inheritStdin: true なので入力ブリッジとしてもランナーのパスが使われる（同じバイナリが 2 回並ぶ）。
  it('launches the helper through the relay with read and write grants', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const interpreter = path.join(policy.installation, 'bun', 'bin', 'bun');
    mkdirSync(path.dirname(interpreter), { recursive: true });
    writeFileSync(interpreter, 'fixture');
    vi.spyOn(runtimeInfo, 'getJsInterpreterCommand').mockReturnValue({
      command: interpreter,
      runtime: 'bun',
    });
    let relayLaunch!: ProcessLaunch;
    executeSandboxRelay.mockImplementation(
      async (_policy, _payload, _roots, createLaunch) => {
        relayLaunch = createLaunch({
          workspace: policy.workspace,
          cwd: policy.workspace,
          executable: '/bin/sh',
          args: ['-c', 'printf ok'],
          filesystem: 'workspace-write',
          network: 'open',
          scratch: '/tmp/qwen-landlock-test',
          statusPath: '/state/status.json',
          payloadEnvPath: '/state/payload-env.json',
          env: {
            PATH: '/payload/bin',
            NODE_OPTIONS: '--require /payload/hook.js',
          },
          stdin: undefined,
          inheritStdin: true,
        });
        // 【補足】戻り値はこのテストでは使わないので、型チェックを通すために `as never` で何にでも代入可能にしている。
        return {} as never;
      },
    );

    await executeLandlock(
      policy,
      {
        executable: '/bin/sh',
        args: ['-c', 'printf ok'],
        cwd: policy.workspace,
        env: { PATH: '/usr/bin:/bin' },
        inheritStdin: true,
      },
      () => {},
      new AbortController().signal,
    );

    expect(relayLaunch.executable).toBe(realpathSync(interpreter));
    expect(executeSandboxRelay.mock.calls[0][2]).toContain(
      path.dirname(realpathSync(interpreter)),
    );
    expect(relayLaunch.env).toEqual({
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      PWD: policy.workspace,
      TERM: 'xterm-256color',
    });
    expect(relayLaunch.inheritStdin).toBe(true);
    expect(relayLaunch.args).toEqual([
      '/installed/sandboxLandlockRelay.js',
      String(process.pid),
      '/state/status.json',
      '/state/payload-env.json',
      realpathSync(runner),
      realpathSync(runner),
      '--status-fd',
      '3',
      '--ro',
      '/',
      '--rw',
      '/dev/null',
      '--rw',
      '/tmp/qwen-landlock-test',
      '--rw',
      policy.workspace,
      '--',
      '/bin/sh',
      '-c',
      'printf ok',
    ]);
  });
});
