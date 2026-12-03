/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../config/config.js';
import { findProjectRoot } from '../utils/projectRoot.js';
import { ContainerExecutionEnvironment } from './container-execution-environment.js';
import type { ExecutionWorkerRequest } from './execution-environment.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】このファイルの役割: container-execution-environment.ts の「ホスト ⇔ コンテナ内ワーカー」間の
// 通信（transport）と、コンテナ・一時ディレクトリ・.git マスクのライフサイクル（作成→利用→後始末）を検証するテスト。
// ホストは docker/podman を execFile（info / create / rm など）と spawn（ワーカー起動）で操作し、
// ワーカーとは標準入出力上の JSON Lines（1 行 1 JSON）で { id, request } を送り { id, result } を受け取る。
// 主な検証観点:
//   1. rootless 判定による --user 付与の有無
//   2. 起動失敗・削除失敗時の後始末の再試行（ランタイム復旧後やセッション終了時）と、ツールを二重実行しないこと
//   3. ワークスペースの .git を読み取り専用の空マスクで覆う仕組みと、既存 .git やユーザーのデータを壊さないこと
//   4. 複数の兄弟環境（sibling）がマウントポイントを共有する場合の参照管理（リース）
//   5. 中断（abort）・タイムアウト・パイプ破損時のリクエスト単位の扱い
// 実際の docker は使わず、node:child_process をモックして EventEmitter + PassThrough ストリームで
// 疑似ワーカープロセスを作る。ファイルシステムは一時ディレクトリで実物を使う。

// 【補足】spawn / execFile のモック。vi.hoisted で vi.mock ファクトリより先に作り、
// node:child_process の本物の実装の上にこの 2 つだけを上書きする。
const runtime = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  ...runtime,
}));

// 【補足】シンボリックリンクや POSIX パーミッションを前提とするため Windows では丸ごと skip する。
describe.skipIf(process.platform === 'win32')(
  'container execution transport',
  () => {
    let root: string;
    let workspace: string;
    let entry: string;
    let environment: ContainerExecutionEnvironment;
    // 【補足】疑似ワーカープロセスの型。EventEmitter（'close' などのイベント）に標準入出力ストリームと
    // kill()、受信したリクエストの記録 requests を足した交差型（intersection type: A & B）。
    type WorkerProcess = EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => void;
      requests: ExecutionWorkerRequest[];
    };
    let child: WorkerProcess;
    let children: WorkerProcess[];
    // 【補足】hold に method 名を入れると、そのメソッドのリクエストには自動応答しない（応答保留）。
    // 中断やタイムアウトのテストで「処理中」の状態を作るために使う。messages / cancellations は
    // ワーカーが受け取ったリクエストとキャンセル通知の記録。
    let hold: string | undefined;
    let messages: Array<{ id: string; request: ExecutionWorkerRequest }>;
    let cancellations: string[];
    const signal = new AbortController().signal;
    const result = {
      llmContent: 'read completed',
      returnDisplay: 'read completed',
    };
    // 【補足】ワーカーからの応答を 1 行の JSON として stdout に書き込み、ホスト側へ返すヘルパー。
    const reply = (id: string, value: unknown, target = child) =>
      target.stdout.write(`${JSON.stringify({ id, result: value })}\n`);

    // 【補足】実際の Config をワークスペースを対象に生成する（環境の登録・シャットダウン処理を本物で検証するため）。
    // createEnvironment はテスト用の最小オプションで ContainerExecutionEnvironment.create() を呼ぶ。
    const newOwner = () =>
      new Config({
        targetDir: workspace,
        cwd: workspace,
        debugMode: false,
        deferTelemetryInitialization: true,
      });
    const createEnvironment = (owner?: Config) =>
      ContainerExecutionEnvironment.create(
        owner ?? newOwner(),
        {
          runtime: 'docker',
          image: 'fixture',
          bundleDirectory: join(root, 'bundle'),
          trustedDirectories: [],
          runtimeEnv: {},
          environment: [],
          containerHome: '/executor-home',
        },
        signal,
      );
    // 【補足】execFile のコールバック型と、docker コマンド（args）ごとの応答を差し替えるヘルパー onExec。
    type ExecCallback = (
      error: Error | null,
      stdout: string,
      stderr: string,
    ) => void;
    const onExec = (
      handler: (args: string[], callback: ExecCallback) => void,
    ) =>
      runtime.execFile.mockImplementation(
        (_runtime, args, _options, callback) => handler(args, callback),
      );

    // 【補足】各テストの準備:
    //   1. 一時ディレクトリに workspace と bundle（空の execution-worker.js 入り）を作る
    //      （realpath で /var → /private/var のようなシンボリックリンクを解決しておく）
    //   2. spawn を「疑似ワーカーを返す」実装にする。stdin に届いた JSON を解析し、
    //      cancel なら記録、それ以外は method に応じた結果（prepare/execute/その他）を自動応答する
    //   3. execFile は create のときだけ .git のマウント先ディレクトリを作ってから成功を返す
    //   4. 環境を作成し、最初に起動したワーカーを child とする
    beforeEach(async () => {
      root = await realpath(
        await mkdtemp(join(tmpdir(), 'execution-transport-')),
      );
      workspace = join(root, 'workspace');
      entry = join(workspace, '.git');
      const bundle = join(root, 'bundle');
      await mkdir(workspace);
      await mkdir(bundle);
      await writeFile(join(bundle, 'execution-worker.js'), '');
      hold = undefined;
      messages = [];
      cancellations = [];
      children = [];
      runtime.spawn.mockImplementation(() => {
        const next: WorkerProcess = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill: () => next.emit('close'),
          requests: [],
        });
        next.stdin.on('data', (data: Buffer) => {
          const message = JSON.parse(data.toString());
          if ('cancel' in message) {
            cancellations.push(message.cancel);
            return;
          }
          messages.push(message);
          next.requests.push(message.request);
          if (message.request.method === hold) return;
          reply(
            message.id,
            message.request.method === 'prepare'
              ? {
                  params: message.request.request.params,
                  description: 'read',
                  locations: [],
                }
              : message.request.method === 'execute'
                ? result
                : null,
            next,
          );
        });
        children.push(next);
        return next;
      });
      onExec((args, callback) => {
        if (args[0] === 'create') {
          // Model the mount target a runtime creates in the writable bind.
          // （コンテナランタイムが書き込み可能なバインドマウント内にマウント先を作る挙動を再現する）
          void mkdir(join(workspace, '.git'), { recursive: true }).then(
            () => callback(null, '{}', ''),
            (error: NodeJS.ErrnoException) =>
              callback(error.code === 'EEXIST' ? null : error, '{}', ''),
          );
        } else callback(null, '{}', '');
      });
      environment = await createEnvironment();
      child = children[0];
    });

    // 【補足】後始末: 環境を dispose し、成否にかかわらず疑似ストリームを破棄して一時ディレクトリを削除する。
    afterEach(async () => {
      vi.useRealTimers();
      try {
        await environment?.dispose();
      } finally {
        for (const process of children) {
          process.stdin.destroy();
          process.stdout.destroy();
          process.stderr.destroy();
        }
        await rm(root, { recursive: true, force: true });
        vi.clearAllMocks();
      }
    });

    // 【補足】以下はテストを短く書くためのヘルパー群:
    //   prepare / prepareInstall: 通常ツール / npm install（インストール用コンテナが別途起動される）の準備
    //   gitMask: create 引数から「<マスク>:<workspace>/.git:ro」のボリューム指定を探しマスク側パスを返す
    //   execArgs / createCalls / nameOf: execFile に渡された docker 引数の取得、create 呼び出しの抽出、コンテナ名の取得
    //   settle: Promise の失敗をエラー値として受け取る（未処理の reject を避けつつ後で検査する）
    //   expectGone: パスが存在しない（ENOENT）ことを確認する
    const prepare = (id: string) =>
      environment.prepare({ id, toolName: 'read_file', params: {} }, signal);

    const prepareInstall = (target = environment) =>
      target.prepare(
        {
          id: 'install',
          toolName: 'run_shell_command',
          params: { command: 'npm install' },
        },
        signal,
      );

    const gitMask = (args: string[]): string => {
      const suffix = `:${join(root, 'workspace', '.git')}:ro`;
      const volume = args.find((arg) => arg.endsWith(suffix));
      expect(volume).toBeDefined();
      return volume!.slice(0, -suffix.length);
    };

    const expectExecuted = (id: string, target = environment) =>
      expect(target.execute(id, signal)).resolves.toEqual(result);
    const execArgs = () =>
      runtime.execFile.mock.calls.map((call) => call[1] as string[]);
    const createCalls = () => execArgs().filter((args) => args[0] === 'create');
    const nameOf = (args: string[]) => args[args.indexOf('--name') + 1];
    const executes = () =>
      messages.filter((message) => message.request.method === 'execute');
    const settle = (promise: Promise<unknown>) =>
      promise.catch((error: unknown) => error);
    const expectGone = (target: string) =>
      expect(lstat(target)).rejects.toMatchObject({ code: 'ENOENT' });
    const clearRuntime = () => {
      runtime.execFile.mockClear();
      runtime.spawn.mockClear();
    };
    const expectNoWorkerStarted = () => {
      expect(execArgs().some((args) => args[0] === 'create')).toBe(false);
      expect(runtime.spawn).not.toHaveBeenCalled();
    };
    // Replaces the workspace .git with nothing, a gitdir file or an empty dir.
    // （ワークスペースの .git を「無し」「gitdir ファイル」「空ディレクトリ」のいずれかに置き換える）
    async function replaceGit(kind?: 'file' | 'directory') {
      await rm(entry, { recursive: true, force: true });
      if (kind === 'file') await writeFile(entry, 'gitdir: ../metadata');
      else if (kind === 'directory') await mkdir(entry);
    }

    // 【補足】docker info の出力から rootless かどうかを判定する。SecurityOptions や Host.Security.Rootless の
    // ようなセキュリティ情報だけを信用し、Labels など無関係な欄の 'rootless' には反応しないこと。
    // rootless でなければ、通常・インストールの両コンテナに --user <uid>:<gid> を付けて
    // 作成ファイルの所有者をホストユーザーに合わせる。
    it.each([
      [{ Labels: ['name=rootless'] }, false],
      [{ Plugins: { Rootless: true } }, false],
      [{ Registries: { rootless: true } }, false],
      [{ SecurityOptions: ['name=rootless'] }, true],
      [{ Host: { Security: { Rootless: true } } }, true],
      [{ host: { security: { rootless: true } } }, true],
    ])(
      'uses security metadata for both worker UID mappings: %j',
      async (info, rootless) => {
        await environment.dispose();
        runtime.execFile.mockClear();
        onExec((args, callback) => {
          callback(null, args[0] === 'info' ? JSON.stringify(info) : '{}', '');
        });
        environment = await createEnvironment();
        await prepareInstall();
        const creates = createCalls();
        expect(creates).toHaveLength(2);
        for (const args of creates) {
          expect(args.includes('--user')).toBe(!rootless);
          if (!rootless)
            expect(args[args.indexOf('--user') + 1]).toBe(
              `${process.getuid!()}:${process.getgid!()}`,
            );
        }
      },
    );

    // 【補足】コンテナ作成が失敗し、さらにその削除（rm）もランタイム不調で失敗した場合のシナリオ。
    //   1. create 失敗 → rm 失敗 → エラーに両方の原因が含まれ、マウントポイント等は空のまま残る
    //   2. （failShutdown=true のとき）ランタイム不調のままシャットダウン → 再び失敗。同時の呼び出しは同じ Promise を共有
    //   3. ランタイム復旧後のセッション終了（strictResourceCleanup）で rm が成功し、.git と一時ディレクトリが消える
    //   4. 以降のシャットダウンでは rm を重ねて呼ばない
    it.each([false, true])(
      'reclaims failed startup after runtime recovery (shutdown also fails=%s)',
      async (failShutdown) => {
        await environment.dispose();
        const owner = newOwner();
        const originalRuntime = runtime.execFile.getMockImplementation()!;
        let unavailable = true;
        let failedName = '';
        let temporary = '';
        let removals = 0;
        runtime.execFile.mockImplementation(
          (program, args, options, callback) => {
            if (args[0] === 'create') {
              failedName = nameOf(args);
              temporary = dirname(gitMask(args));
              callback(new Error('startup failed'), '', 'startup failed');
            } else if (args[0] === 'rm' && args[2] === failedName) {
              removals++;
              callback(
                unavailable ? new Error('runtime unavailable') : null,
                '',
                '',
              );
            } else originalRuntime(program, args, options, callback);
          },
        );
        try {
          const pending = createEnvironment(owner);
          owner.registerExecutionEnvironment(pending);
          await expect(pending).rejects.toThrow(
            /startup failed.*runtime unavailable/,
          );
          expect(removals).toBe(1);
          expect(await readdir(entry)).toEqual([]);
          expect(await readdir(join(temporary, 'git-mask'))).toEqual([]);
          if (failShutdown) {
            const attempt = owner.shutdownExecutionEnvironments();
            expect(owner.shutdownExecutionEnvironments()).toBe(attempt);
            await expect(attempt).rejects.toThrow('runtime unavailable');
            expect(removals).toBe(2);
            expect(await readdir(entry)).toEqual([]);
            expect(await readdir(join(temporary, 'git-mask'))).toEqual([]);
          }
          unavailable = false;
          await expect(
            owner.shutdown({
              shutdownTelemetry: false,
              skipSessionWriter: true,
              strictResourceCleanup: true,
            }),
          ).resolves.toBeUndefined();
          expect(removals).toBe(failShutdown ? 3 : 2);
          await expectGone(entry);
          await expectGone(temporary);
          await owner.shutdownExecutionEnvironments();
          expect(removals).toBe(failShutdown ? 3 : 2);
          expect(runtime.spawn).toHaveBeenCalledOnce();
          expect(createCalls()).toHaveLength(2);
        } finally {
          runtime.execFile.mockImplementation(originalRuntime);
          await owner.shutdownExecutionEnvironments().catch(() => undefined);
          if (temporary) await rm(temporary, { recursive: true, force: true });
        }
      },
    );

    // 【補足】通常（primary）またはインストール用コンテナの削除が一度失敗した場合:
    //   - dispose() は失敗を返し、同時呼び出しは同じ Promise。出力ファイルは消さずに保持
    //   - 閉じた環境では新しいツール実行（インストールコンテナ作成）を受け付けない
    //   - セッション終了時の shutdownExecutionEnvironments() で削除を再試行して成功する
    //   - 成功後の dispose() は rm を再度呼ばない（冪等）
    it.each(['primary', 'installation'])(
      'retries failed %s removal at session shutdown without reopening execution',
      async (kind) => {
        if (kind === 'installation') await prepareInstall();
        const creates = createCalls();
        const failedName = nameOf(creates.at(-1)!);
        const temporary = dirname(environment.outputDirectory);
        const output = join(environment.outputDirectory, 'keep.txt');
        await writeFile(output, 'retained output');
        let failurePending = true;
        const originalRuntime = runtime.execFile.getMockImplementation()!;
        runtime.execFile.mockImplementation(
          (program, command, options, callback) => {
            if (
              command[0] === 'rm' &&
              command[2] === failedName &&
              failurePending
            ) {
              failurePending = false;
              callback(
                new Error('runtime unavailable'),
                '',
                'runtime unavailable',
              );
            } else originalRuntime(program, command, options, callback);
          },
        );
        const owner = newOwner();
        owner.registerExecutionEnvironment(Promise.resolve(environment));
        try {
          const first = environment.dispose();
          expect(environment.dispose()).toBe(first);
          await expect(first).rejects.toThrow('runtime unavailable');
          expect(await readdir(entry)).toEqual([]);
          expect(await readFile(output, 'utf8')).toBe('retained output');
          expect(await readdir(gitMask(creates[0]))).toEqual([]);
          const createCount = creates.length;
          await expect(prepareInstall()).rejects.toThrow('closed');
          expect(createCalls()).toHaveLength(createCount);
          await expect(
            owner.shutdownExecutionEnvironments(),
          ).resolves.toBeUndefined();
          await expectGone(entry);
          await expectGone(temporary);
          expect(
            execArgs().filter(
              (args) => args[0] === 'rm' && args[2] === failedName,
            ),
          ).toHaveLength(2);
          const removals = execArgs().filter((args) => args[0] === 'rm').length;
          await environment.dispose();
          expect(execArgs().filter((args) => args[0] === 'rm')).toHaveLength(
            removals,
          );
        } finally {
          runtime.execFile.mockImplementation(originalRuntime);
          await environment.dispose().catch(() => undefined);
          await rm(temporary, { recursive: true, force: true });
        }
      },
    );

    // 【補足】パーミッション（chmod 0o500 で書き込み禁止）を使ってディレクトリ削除を失敗させ、
    // 再試行で成功すること、また兄弟環境が持つ共有マウントポイントのリース（参照）を誤って解放しないことを確認する。
    // root ユーザー等でパーミッションが効かない環境では skip する。
    it.skipIf(!arePermissionBitsEnforced()).each(['mount point', 'output'])(
      'retries failed %s deletion without releasing another sibling lease',
      async (target) => {
        const temporary = dirname(environment.outputDirectory);
        const protectedDirectory =
          target === 'mount point' ? workspace : environment.outputDirectory;
        await writeFile(
          join(environment.outputDirectory, 'keep.txt'),
          'output',
        );
        let sibling: ContainerExecutionEnvironment | undefined;
        try {
          if (target === 'output') sibling = await createEnvironment();
          await chmod(protectedDirectory, 0o500);
          await expect(environment.dispose()).rejects.toMatchObject({
            code: expect.stringMatching(/EACCES|EPERM/),
          });
          await chmod(protectedDirectory, 0o700);
          sibling ??= await createEnvironment();
          await environment.dispose();
          expect(await readdir(entry)).toEqual([]);
          await expectGone(temporary);
          await sibling.dispose();
          await expectGone(entry);
        } finally {
          await chmod(protectedDirectory, 0o700).catch(() => undefined);
          await environment.dispose().catch(() => undefined);
          await sibling?.dispose().catch(() => undefined);
          await rm(temporary, { recursive: true, force: true });
        }
      },
    );

    // 【補足】環境が作った空の .git マウントポイントを残すと、findProjectRoot() がワークスペースを
    // リポジトリのルートと誤認してしまう。dispose 後に削除され、本来の親（root）が見つかることを確認する。
    it('removes its empty mount point after disposal so project-root discovery recovers', async () => {
      await mkdir(join(root, '.git'));
      expect(await readdir(entry)).toEqual([]);
      await expect(environment.dispose()).resolves.toBeUndefined();
      await expectGone(entry);
      expect(await findProjectRoot(workspace)).toBe(root);
    });

    // 【補足】元から存在した .git（ファイル・中身のあるディレクトリ・空ディレクトリ）は、後始末で消さずに残すこと。
    it.each(['file', 'directory', 'empty directory'])(
      'preserves a pre-existing .git %s during successful cleanup',
      async (kind) => {
        await environment.dispose();
        await replaceGit(kind === 'file' ? 'file' : 'directory');
        if (kind === 'directory')
          await writeFile(join(entry, 'config'), 'repository metadata');
        environment = await createEnvironment();
        await expect(environment.dispose()).resolves.toBeUndefined();
        if (kind === 'empty directory')
          expect(await readdir(entry)).toEqual([]);
        else
          expect(
            await readFile(
              kind === 'file' ? entry : join(entry, 'config'),
              'utf8',
            ),
          ).toBe(
            kind === 'file' ? 'gitdir: ../metadata' : 'repository metadata',
          );
      },
    );

    // 【補足】環境が作ったマウントポイントでも、利用中にユーザーがファイルを追加したなら削除しない（データ保護）。
    it('preserves metadata added to its mount point before cleanup', async () => {
      const config = join(entry, 'config');
      await writeFile(config, 'new repository metadata');
      await expect(environment.dispose()).resolves.toBeUndefined();
      expect(await readFile(config, 'utf8')).toBe('new repository metadata');
    });

    // 【補足】マウントポイントが別のディレクトリにすり替えられていたら、自分の所有物ではないので削除しない。
    it('preserves a replacement empty directory instead of deleting an unowned entry', async () => {
      await rename(entry, join(root, 'original-mount-point'));
      await mkdir(entry);
      await expect(environment.dispose()).resolves.toBeUndefined();
      expect(await readdir(entry)).toEqual([]);
    });

    // 【補足】2 つの兄弟環境が同じマウントポイントを共有する場合、最後の 1 つが停止するまで残し続ける（参照カウント）。
    it('retains a shared mount point until the last sibling environment stops', async () => {
      await environment.dispose();
      await replaceGit();
      const siblings = await Promise.all([
        createEnvironment(),
        createEnvironment(),
      ]);
      try {
        await siblings[0].dispose();
        expect((await lstat(entry)).isDirectory()).toBe(true);
        await prepareInstall(siblings[1]);
        await expectExecuted('install', siblings[1]);
        await siblings[1].dispose();
        await expectGone(entry);
      } finally {
        await Promise.all(siblings.map((sibling) => sibling.dispose()));
      }
    });

    // 【補足】.git が最初は無かった場合も、通常ワーカーと後から起動するインストールワーカーの両方で
    // 同じ空マスクを読み取り専用で被せる。インストールワーカーだけネットワーク有効、通常は --network none。
    // ツールの実行はインストールワーカー（children[1]）で行われ、終了後にそのコンテナが rm -f されることも確認する。
    it('keeps an initially absent root .git masked on the primary and later install workers', async () => {
      const primaryArgs = createCalls()[0];
      const mask = gitMask(primaryArgs);
      expect((await lstat(mask)).isDirectory()).toBe(true);
      expect((await lstat(entry)).isDirectory()).toBe(true);
      await writeFile(join(entry, 'config'), 'workspace metadata');
      await prepareInstall();
      const creates = createCalls();
      expect(creates).toHaveLength(2);
      expect(gitMask(creates[1])).toBe(mask);
      expect(creates[1]).not.toContain('--network');
      expect(
        primaryArgs.slice(
          primaryArgs.indexOf('--network'),
          primaryArgs.indexOf('--network') + 2,
        ),
      ).toEqual(['--network', 'none']);
      expect(await readdir(mask)).toEqual([]);
      expect(await readFile(join(entry, 'config'), 'utf8')).toBe(
        'workspace metadata',
      );
      await expectExecuted('install');
      expect(children[1].requests.map((request) => request.method)).toContain(
        'execute',
      );
      expect(
        children[0].requests.map((request) => request.method),
      ).not.toContain('execute');
      expect(execArgs()).toContainEqual(['rm', '-f', nameOf(creates[1])]);
    });

    // 【補足】既存の .git がファイルなら空ファイル、ディレクトリなら空ディレクトリをマスクとして使う
    // （マウントする種類を一致させないとバインドマウントが失敗するため）。
    it.each(['file', 'directory'] as const)(
      'uses an empty read-only mask matching an existing .git %s',
      async (kind) => {
        await environment.dispose();
        await replaceGit(kind);
        runtime.execFile.mockClear();
        environment = await createEnvironment();
        const mask = gitMask(createCalls()[0]);
        expect((await lstat(mask)).isDirectory()).toBe(kind === 'directory');
        if (kind === 'file') expect(await readFile(mask, 'utf8')).toBe('');
        else expect(await readdir(mask)).toEqual([]);
      },
    );

    // 【補足】環境作成後に .git の種類が変わったりシンボリックリンクにすり替えられたりした場合は、
    // インストールワーカーの起動を拒否する（リンク経由で信頼済みバンドル等を書き換えられる攻撃を防ぐ）。
    it.each(['file', 'symlink'])(
      'refuses an install worker when an absent .git becomes a %s',
      async (kind) => {
        if (kind === 'file') await replaceGit('file');
        else {
          await replaceGit();
          await symlink(join(root, 'bundle'), entry, 'dir');
        }
        clearRuntime();
        await expect(prepareInstall()).rejects.toThrow(
          kind === 'file' ? 'changed type' : 'symlinked .git',
        );
        expectNoWorkerStarted();
      },
    );

    it('refuses an install worker when a .git file becomes a directory', async () => {
      await environment.dispose();
      await replaceGit('file');
      environment = await createEnvironment();
      await rm(entry);
      await mkdir(entry);
      clearRuntime();
      await expect(prepareInstall()).rejects.toThrow('changed type');
      expectNoWorkerStarted();
    });

    // 【補足】インストール準備中のファイルシステム検査の最中に dispose された場合、コンテナを作らない（競合状態の防止）。
    it('does not create an install container after disposal during its filesystem check', async () => {
      clearRuntime();
      const installation = settle(prepareInstall());
      const disposal = environment.dispose();
      expect(await installation).toMatchObject({
        message: expect.stringContaining('disposed during startup'),
      });
      await disposal;
      expectNoWorkerStarted();
    });

    // 【補足】コンテナ作成（create）の完了を手動で遅らせ、その間に .git の種類変更または dispose を起こす。
    // どちらの場合もワーカーを起動（spawn）せず、作ってしまったコンテナは rm -f で削除すること。
    it.each(['type change', 'disposal'])(
      'does not attach an install worker after %s during container creation',
      async (change) => {
        let finishCreate: (() => void) | undefined;
        clearRuntime();
        onExec((args, callback) => {
          if (args[0] === 'create') {
            finishCreate = () => callback(null, '', '');
          } else callback(null, '{}', '');
        });
        const installation = settle(prepareInstall());
        await vi.waitFor(() => expect(finishCreate).toBeDefined());
        let disposal: Promise<void> | undefined;
        if (change === 'type change') await replaceGit('file');
        else disposal = environment.dispose();
        finishCreate!();
        expect(await installation).toMatchObject({
          message: expect.stringContaining(
            change === 'type change'
              ? 'changed type'
              : 'disposed during startup',
          ),
        });
        await disposal;
        expect(runtime.spawn).not.toHaveBeenCalled();
        expect(execArgs()).toContainEqual([
          'rm',
          '-f',
          nameOf(createCalls()[0]),
        ]);
      },
    );

    // 【補足】docker info 自体は成功（終了コード 0）でも、出力 JSON の ServerErrors にデーモンのエラーがあれば
    // 失敗として扱い、コンテナを作成しない。
    it('rejects server errors from a successful info command before creating a container', async () => {
      await environment.dispose();
      clearRuntime();
      onExec((args, callback) => {
        if (args[0] === 'info') {
          callback(
            null,
            JSON.stringify({
              ServerErrors: ['daemon unavailable', 'connection refused'],
            }),
            '',
          );
        } else {
          callback(
            args[0] === 'create' ? new Error('unexpected create') : null,
            '',
            '',
          );
        }
      });
      await expect(createEnvironment()).rejects.toThrow(
        'docker info failed: daemon unavailable; connection refused',
      );
      expect(execArgs().map((args) => args[0])).toEqual(['info']);
      expect(runtime.spawn).not.toHaveBeenCalled();
    });

    // 【補足】ServerErrors が無い／空なのに create がエラーになった場合は、応答が失われただけで
    // コンテナは実は作られている可能性がある（曖昧な失敗）。念のため rm で後始末を試みること。
    it.each([undefined, null, []])(
      'still attempts cleanup after an ambiguous create failure when ServerErrors is %j',
      async (serverErrors) => {
        await environment.dispose();
        clearRuntime();
        onExec((args, callback) => {
          callback(
            args[0] === 'create' ? new Error('create response lost') : null,
            args[0] === 'info'
              ? JSON.stringify({ ServerErrors: serverErrors })
              : '',
            '',
          );
        });
        await expect(createEnvironment()).rejects.toThrow(
          'create response lost',
        );
        expect(execArgs().map((args) => args[0])).toEqual([
          'info',
          'create',
          'rm',
        ]);
        expect(runtime.spawn).not.toHaveBeenCalled();
      },
    );

    // 【補足】2 つの execute を同時に処理中にし、片方（a）だけを中断する。
    //   - a は「キャンセルされた。書き込みは完了している可能性がある。操作は再実行していない」というエラーになる
    //   - キャンセル通知は a の分だけワーカーへ送られる
    //   - a への遅れた応答は無視され、b は正常に完了する
    //   - その後のリクエストも正常に動き、ツールは再実行（replay）されない（execute は計 3 回）
    it('cancels only the interrupted request and ignores its late reply without replay', async () => {
      await prepare('a');
      await prepare('b');
      hold = 'execute';
      const controller = new AbortController();
      const a = settle(environment.execute('a', controller.signal));
      const b = settle(environment.execute('b', signal));
      const [requestA, requestB] = executes();
      controller.abort();
      expect(await a).toMatchObject({
        message: expect.stringMatching(
          /cancelled.*write may have completed.*[Nn]o operation was replayed/,
        ),
      });
      expect(cancellations).toEqual([requestA.id]);
      reply(requestA.id, { llmContent: 'late abandoned result' });
      reply(requestB.id, result);
      expect(await b).toEqual(result);
      hold = undefined;
      await prepare('c');
      await expectExecuted('c');
      expect(executes()).toHaveLength(3);
    });

    it('recovers after a housekeeping timeout and retries synchronization without replaying tools', async () => {
      // AbortSignal.timeout uses native timers, so replace only that clock.
      //
      // 日本語
      // AbortSignal.timeout はネイティブのタイマーを使う（vi.useFakeTimers では制御できない）ので、
      // その時計だけを、手動で abort できる AbortController のシグナルに差し替える。
      // 【補足】読み取りキャッシュ無効化のような内部処理（housekeeping）がタイムアウトしても、
      // そのリクエストだけをキャンセルし、次回の同期は再試行でき、ツールは再実行されないことを確認する。
      const controller = new AbortController();
      const timeout = vi
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(controller.signal);
      hold = 'invalidateReadCache';
      const invalidation = settle(environment.invalidateReadCache());
      controller.abort();
      timeout.mockRestore();
      expect(await invalidation).toMatchObject({
        message: expect.stringMatching(/cancel/i),
      });
      expect(cancellations).toHaveLength(1);
      hold = undefined;
      await expect(environment.invalidateReadCache()).resolves.toBeUndefined();
      await prepare('next');
      await expectExecuted('next');
      expect(executes()).toHaveLength(1);
    });

    // 【補足】ワーカーへのパイプが壊れた（stdin の error）場合は、処理中のすべてのリクエストと
    // 以降のリクエストを失敗させる。個別のキャンセル通知は送らない（送る経路がもう無いため）。
    it('still fails every pending and future request on a broken transport', async () => {
      await prepare('a');
      await prepare('b');
      hold = 'execute';
      const a = settle(environment.execute('a', signal));
      const b = settle(environment.execute('b', signal));
      child.stdin.emit('error', new Error('broken pipe'));
      for (const execution of [a, b]) {
        expect(await execution).toMatchObject({
          message: expect.stringContaining('broken pipe'),
        });
      }
      await expect(prepare('c')).rejects.toThrow('broken pipe');
      expect(cancellations).toEqual([]);
      expect(executes()).toHaveLength(2);
    });

    // 【補足】コンテナ削除が遅い場合、500ms 経過時点でコンテナ名と一時ディレクトリのパスを console.warn で知らせる
    // （プロセスが強制終了されてもユーザーが手動で片付けられるように）。vi.useFakeTimers で時間を進めて確認する。
    it('reports the exact container and temporary directory before slow disposal completes', async () => {
      vi.useFakeTimers();
      const warning = vi
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      let finishRemoval!: () => void;
      onExec((_args, callback) => {
        finishRemoval = () => callback(null, '', '');
      });
      const temporaryDirectory = environment.outputDirectory.replace(
        /\/output$/,
        '',
      );
      const name = nameOf(createCalls()[0]);
      let completed = false;
      const disposal = environment.dispose().then(() => {
        completed = true;
      });
      try {
        await vi.advanceTimersByTimeAsync(500);
        expect(completed).toBe(false);
        expect(warning).toHaveBeenCalledWith(expect.stringContaining(name));
        expect(warning).toHaveBeenCalledWith(
          expect.stringContaining(temporaryDirectory),
        );
        finishRemoval();
        await disposal;
        expect(completed).toBe(true);
        await expect(
          import('node:fs/promises').then(({ access }) =>
            access(temporaryDirectory),
          ),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        finishRemoval?.();
        warning.mockRestore();
        vi.useRealTimers();
      }
    });
  },
);
