/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createDaemonUpdateRestarter } from './daemon-update-restart.js';

// 【補足】このファイルの役割: daemon-update-restart.ts の createDaemonUpdateRestarter
// （`qwen serve` デーモンを自己更新した後、process.execve で同じ PID のまま新バージョンの
// ランチャーに置き換えて再起動するクロージャを作る関数）のテスト。
// 本番では run-qwen-serve.ts が生成し、routes/daemon-update.ts の更新適用処理から呼ばれる。
// 検証の柱:
// 1. 再起動後の argv/環境変数の組み立て（ポート・トークンの引き継ぎ、--open 系やバージョン固定用変数の除去）
// 2. 再起動できない環境（Windows 等、execve が無い）では関数自体を返さないこと
// 3. ランチャーが壊れている場合は、デーモンを閉じる「前に」失敗し、稼働中のサービスを止めないこと
// process.execve を本当に呼ぶとテストプロセスが置き換わってしまうので、vi.fn のモックに差し替えている。

// 【補足】process.execve の代わりに使うモック関数。NonNullable<typeof process.execve> で
// 本物と同じ関数型（undefined を除いたもの）を持たせ、呼び出し引数を検証できるようにしている。
const execve = vi.fn<NonNullable<typeof process.execve>>();

describe('daemon update restart', () => {
  let directory: string;
  // 【補足】各テストの準備:
  // - vi.stubGlobal で global の process を「execve だけモックに差し替えたコピー」に置き換える。
  // - ランチャーファイルを置く一時ディレクトリを作る。
  // - os.platform() を 'darwin' に固定し、実行 OS に関係なく「再起動可能な OS」として扱う。
  beforeEach(async () => {
    execve.mockReset();
    vi.stubGlobal('process', { ...process, execve });
    directory = await mkdtemp(join(os.tmpdir(), 'qwen-update-restart-'));
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  });

  // 【補足】npm 配布版（ランチャーが .js）の再起動で、次の点を検証する:
  // - ワークスペース・ホスト名・TLS などの CLI 設定は（空白入りパスも含め）そのまま引き継ぐ。
  // - --port=0 は除去し、実際に listen しているポート（getPort() の値 48123）を付け直す。
  //   ポート 0（OS に自動割り当てさせる）のまま再起動すると別ポートになり、クライアントが接続できなくなるため。
  // - --token や --open-with-auth は argv から除去し、トークンは argv ではなく環境変数で渡す
  //   （argv は ps コマンド等で他ユーザーから見えるため）。古い QWEN_SERVER_TOKEN は実効値で上書き。
  // - バージョン固定用の環境変数（QWEN_CODE_MANAGED_NPM_PIN 等）は新プロセスに渡さない。
  //   ただし元の env オブジェクト自体は書き換えない（最後の expect）。
  // - 処理順は close（サーバーを閉じる）→ exec（置き換え）であること（events 配列で確認）。
  // getPort は生成後に port を変えても最新値を読むことも、port = 48123 の後に restart を呼ぶ形で確認している。
  it('preserves the CLI configuration and effective port/token while clearing version pins', async () => {
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    const events: string[] = [];
    execve.mockImplementation(() => {
      events.push('exec');
      return undefined as never;
    });
    const close = vi.fn(async () => {
      events.push('close');
    });
    const env = {
      QWEN_SERVER_TOKEN: 'stale',
      QWEN_CODE_MANAGED_NPM_PIN: 'old',
      QWEN_CODE_STARTUP_VERSION: '1.0.0',
      QWEN_CODE_RELAUNCH_ARGS: '[]',
      CLI_VERSION: '1.0.0',
      QWEN_HOME: '/home/qwen',
    };
    let port = 0;
    const restart = createDaemonUpdateRestarter({
      argv: [
        'serve',
        '--workspace',
        '/project one',
        '--workspace=/project-two',
        '--port=0',
        '--hostname',
        '0.0.0.0',
        '--token',
        'argv-secret',
        '--open-with-auth',
        '--allow-origin',
        'https://host',
        '--require-auth',
        '--tls-cert=/cert.pem',
        '--tls-key=/key.pem',
      ],
      env,
      token: 'effective-secret',
      externalToolGuardToken: 'guard-secret',
      managedRuntimeBrokerUrl: 'http://127.0.0.1:4182',
      managedRuntimeBrokerToken: 'broker-secret',
      getPort: () => port,
      close,
    });
    port = 48123;
    expect(restart).toBeTypeOf('function');
    await restart!(launcher);
    expect(events).toEqual(['close', 'exec']);
    expect(execve).toHaveBeenCalledWith(
      process.execPath,
      [
        process.execPath,
        ...process.execArgv,
        launcher,
        'serve',
        '--workspace',
        '/project one',
        '--workspace=/project-two',
        '--hostname',
        '0.0.0.0',
        '--allow-origin',
        'https://host',
        '--require-auth',
        '--tls-cert=/cert.pem',
        '--tls-key=/key.pem',
        '--port',
        '48123',
      ],
      {
        QWEN_HOME: '/home/qwen',
        QWEN_SERVER_TOKEN: 'effective-secret',
        QWEN_CODE_EXTERNAL_TOOL_GUARD_TOKEN: 'guard-secret',
        QWEN_MANAGED_RUNTIME_BROKER_URL: 'http://127.0.0.1:4182',
        QWEN_MANAGED_RUNTIME_BROKER_TOKEN: 'broker-secret',
      },
    );
    expect(env.QWEN_CODE_MANAGED_NPM_PIN).toBe('old');
  });

  // 【補足】スタンドアロン版（シェルスクリプトのランチャー）の再起動を検証する。
  // - ランチャー自体を直接 execve する（node 経由ではない）。
  // - トークンが渡されていない「信頼済みトークンなしモード」では、環境に残っていた
  //   QWEN_SERVER_TOKEN を引き継がず、トークンなしのまま再起動する（env が {}）。
  // - --open / --open-with-auth / --no-open とその値（true/false）がすべて除去される。
  // 実際にシェルスクリプトを実行（--version 確認）するため、Windows ではスキップする。
  it.skipIf(process.platform === 'win32')(
    'executes the standalone shim and preserves trusted tokenless mode',
    async () => {
      const launcher = join(directory, 'qwen');
      await writeFile(launcher, '#!/usr/bin/env sh\nprintf "0.24.6\\n"\n');
      await chmod(launcher, 0o755);
      execve.mockReturnValue(undefined as never);
      const restart = createDaemonUpdateRestarter({
        argv: [
          'serve',
          '--port',
          '0',
          '--open',
          'true',
          '--open-with-auth=false',
          '--no-open',
        ],
        env: { QWEN_SERVER_TOKEN: 'unused' },
        getPort: () => 4170,
        close: async () => {},
      });
      await restart!(launcher);
      expect(execve).toHaveBeenCalledWith(
        launcher,
        [launcher, 'serve', '--port', '4170'],
        {},
      );
    },
  );

  // 【補足】execve が使えない OS（Windows、IBM i の os400）では、再起動用コールバックを
  // 返さない（undefined）ことを検証する。呼び出し側はこれを見て「その場再起動は非対応」と判断する。
  it.each(['win32', 'os400'] as const)(
    'does not provide a restart callback on %s',
    (platform) => {
      vi.spyOn(os, 'platform').mockReturnValue(platform as NodeJS.Platform);
      expect(
        createDaemonUpdateRestarter({
          argv: ['serve'],
          env: {},
          getPort: () => 4170,
          close: async () => {},
        }),
      ).toBeUndefined();
    },
  );

  // 【補足】ランチャーが不正な場合（shebang 行が無い、起動に失敗する、--version の出力が
  // semver 形式でない）は、デーモンを close せず、execve もせずに reject することを検証する。
  // 壊れたランチャーに置き換えてしまうと、デーモンが停止したまま復帰できなくなるため、
  // 「閉じる前に検証する」順序が重要。
  it.skipIf(process.platform === 'win32').each([
    ['missing shebang', 'printf "0.24.6\\n"\n'],
    ['failed startup', '#!/usr/bin/env sh\nexit 3\n'],
    ['invalid version', '#!/usr/bin/env sh\nprintf "invalid\\n"\n'],
  ])('does not close the daemon for %s', async (_reason, content) => {
    const launcher = join(directory, 'qwen');
    await writeFile(launcher, content);
    await chmod(launcher, 0o755);
    const close = vi.fn();
    const restart = createDaemonUpdateRestarter({
      argv: ['serve'],
      env: { PATH: '/usr/bin:/bin' },
      getPort: () => 4170,
      close,
    });
    await expect(restart!(launcher)).rejects.toThrow();
    expect(close).not.toHaveBeenCalled();
    expect(execve).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    // 【補足】ランチャーの検証（--version 実行）は、再起動後に使うのと同じ環境変数で行うことを検証する。
    // ここでは PATH を一時ディレクトリだけにしているので、shebang の `/usr/bin/env sh` が sh を
    // 見つけられず検証が失敗する。検証時と実行時で環境が違うと「検証は通ったのに再起動で失敗」が起きうるため。
    'checks the launcher with the environment used for restart',
    async () => {
      const launcher = join(directory, 'qwen');
      await writeFile(launcher, '#!/usr/bin/env sh\nprintf "0.24.6\\n"\n');
      await chmod(launcher, 0o755);
      const close = vi.fn();
      const restart = createDaemonUpdateRestarter({
        argv: ['serve'],
        env: { PATH: directory },
        getPort: () => 4170,
        close,
      });
      await expect(restart!(launcher)).rejects.toThrow();
      expect(close).not.toHaveBeenCalled();
      expect(execve).not.toHaveBeenCalled();
    },
  );

  // 【補足】次の場合は再起動用コールバックを返さない（undefined）ことを検証する:
  // - argv が serve コマンドではない
  // - `--` を含み、引数の解釈が曖昧になる
  // - process.execve が存在しない（古い Node など）
  // `{ ...options, argv }` はスプレッド構文で共通オプションに argv を足した新しいオブジェクトを作る。
  it('requires execve and an unambiguous serve entrypoint', () => {
    const options = { env: {}, getPort: () => 4170, close: async () => {} };
    expect(
      createDaemonUpdateRestarter({ ...options, argv: ['other-app'] }),
    ).toBeUndefined();
    expect(
      createDaemonUpdateRestarter({
        ...options,
        argv: ['serve', '--', '--port', '0'],
      }),
    ).toBeUndefined();
    vi.stubGlobal('process', { ...process, execve: undefined });
    expect(
      createDaemonUpdateRestarter({ ...options, argv: ['serve'] }),
    ).toBeUndefined();
  });

  // 【補足】2 つの失敗パターンを検証する:
  // 1. ランチャーファイルが存在しない → access() で失敗し、close は呼ばれない。
  // 2. close（処理中リクエストを捌き切る drain）が失敗 → その例外で reject し、execve はしない。
  //    drain に失敗した状態でプロセスを置き換えると、処理中の作業が中途半端に失われるため。
  it('does not close the daemon for a missing launcher or execute after failed drain', async () => {
    execve.mockReturnValue(undefined as never);
    const close = vi.fn().mockRejectedValue(new Error('Drain failed'));
    const restart = createDaemonUpdateRestarter({
      argv: ['serve'],
      env: {},
      getPort: () => 4170,
      close,
    });
    await expect(restart!(join(directory, 'missing'))).rejects.toThrow();
    expect(close).not.toHaveBeenCalled();
    const launcher = join(directory, 'cli-entry.js');
    await writeFile(launcher, '');
    await expect(restart!(launcher)).rejects.toThrow('Drain failed');
    expect(execve).not.toHaveBeenCalled();
  });
});

// 【補足】モックではなく本物の process.execve が使える環境での統合テスト。
// 存在しないインタプリタを shebang に指定した実行ファイルをランチャーとして渡し、
// 再起動が失敗しても HTTP サーバー（listener）が閉じられずに応答し続ける（closed: false、
// 200 'alive'）ことを確認する。
// 手順:
// 1. 子プロセス用の ESM ソースを文字列で組み立てる（HTTP サーバーを起動し、restart を呼んで
//    失敗を確認した後、サーバーへ fetch して結果を JSON で標準出力に出す）。
// 2. /bin/sh 経由で `ulimit -c 0`（コアダンプ無効化）してから、tsx を --import した node で
//    そのソースを実行する（TypeScript ソースを直接 import するため tsx が必要）。
// 3. 子プロセスの標準出力の JSON を検証する。
// 別プロセスで動かすのは、万一 execve が成功するとテストランナー自身が置き換わってしまうため。
it.skipIf(!process.execve || ['win32', 'os400'].includes(process.platform))(
  'keeps the listener alive when a real executable has a missing interpreter',
  async () => {
    const directory = await mkdtemp(join(os.tmpdir(), 'qwen-update-native-'));
    try {
      const launcher = join(directory, 'qwen');
      await writeFile(
        launcher,
        `#!${join(directory, 'missing-interpreter')}\n`,
      );
      await chmod(launcher, 0o755);
      const source = `
        import assert from 'node:assert/strict';
        import { createServer } from 'node:http';
        import { createDaemonUpdateRestarter } from ${JSON.stringify(new URL('./daemon-update-restart.ts', import.meta.url).href)};
        const server = createServer((_req, res) => res.end('alive'));
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        let closed = false;
        const restart = createDaemonUpdateRestarter({
          argv: ['serve'], env: process.env, getPort: () => port,
          close: async () => {
            closed = true;
            await new Promise(resolve => server.close(resolve));
          },
        });
        try {
          await assert.rejects(restart(${JSON.stringify(launcher)}));
          const response = await fetch('http://127.0.0.1:' + port);
          console.log(JSON.stringify({ closed, status: response.status, body: await response.text() }));
        } finally {
          server.closeAllConnections();
          await new Promise(resolve => server.close(resolve));
        }
      `;
      const { stdout } = await promisify(execFile)(
        '/bin/sh',
        [
          '-c',
          'ulimit -c 0; exec "$@"',
          'qwen-update-test',
          process.execPath,
          '--import',
          createRequire(import.meta.url).resolve('tsx'),
          '--input-type=module',
          '--eval',
          source,
        ],
        { timeout: 15_000 },
      );
      expect(JSON.parse(stdout)).toEqual({
        closed: false,
        status: 200,
        body: 'alive',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  20_000,
);
