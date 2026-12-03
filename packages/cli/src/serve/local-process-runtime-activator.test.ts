/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment node
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  LocalProcessRuntimeActivator,
  managedWorkerEnvironment,
} from './local-process-runtime-activator.js';
import { ProcessRegistry } from '@qwen-code/acp-bridge';
import type { WorkspaceRuntime } from './workspace-registry.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】このファイルの役割: local-process-runtime-activator.ts の LocalProcessRuntimeActivator
// （Hosted Runtime 用ワーカーをローカルの子プロセスとして起動・再利用・停止するクラス）の単体テスト。
// 現時点で本番の呼び出し元は無く、このテストが唯一の利用者（起動・ハンドシェイクの契約を固定する役割もある）。
// 用語:
// - activate(scope): ワークスペースの利用を開始し「利用ハンドル（use）」を返す。use.endpoint は起動完了で
//   解決される接続先、use.signal は世代停止時に中断される AbortSignal、use.release() で利用終了。
// - 世代（generation）: ワークスペースごとのワーカープロセス 1 つ。epoch は同じワークスペースで何世代目か。
// - maxWorkers: 同時に動かせるワーカー数の上限。満杯ならアイドルな世代を追い出し（evict）、無ければ
//   managed_runtime_capacity_exhausted で拒否する。
// 本物の CLI ではなく、`node -e <fixture>` で起動する小さな偽ワーカースクリプトを使って IPC の流れを再現する。

// 【補足】偽ワーカーのスクリプト（子プロセスで `node -e` 実行される）。親から IPC で 'boot' を受けると
// 50ms 後に 'ready' を返す（boot の内容をそのまま返し、token は消し、URL を付ける）。'shutdown' や
// 切断・SIGTERM で終了する。テストによっては replace() で SIGTERM の挙動を差し替えて「終了が遅い／しない」ワーカーを作る。
const fixture = `
process.on('message', b => {
  if (b.type === 'shutdown') process.exit(0);
  if (b.type === 'boot') setTimeout(() => process.send({ ...b, token: undefined, type: 'ready', url: 'http://127.0.0.1:12345' }), 50);
});
process.on('disconnect', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`;
// Arms a controllable rm for the close()-window test: while armed, every rm
// hangs until the test settles it; while disarmed, rm passes through.
// close() の待ち合わせ区間を検証するテスト用に、制御可能な rm を仕込む: 有効（armed）な間は
// すべての rm がテスト側で決着させるまで止まり、無効な間は本物の rm をそのまま呼ぶ。
// 【補足】世代停止時の「出力ディレクトリ削除（rm）」の途中で close() が呼ばれた場合の挙動を再現するため。
const rmControl = vi.hoisted(() => ({
  armed: false,
  calls: 0,
  settle: undefined as
    | undefined
    | { resolve: () => void; reject: (error: unknown) => void },
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: (...args: Parameters<typeof actual.rm>) => {
      if (!rmControl.armed) return actual.rm(...args);
      rmControl.calls++;
      return new Promise<void>((resolve, reject) => {
        rmControl.settle = { resolve, reject };
      });
    },
  };
});
// 【補足】テスト中に作った activator と一時ディレクトリを記録し、afterEach でまとめて close/削除する
// （子プロセスや一時ファイルのリーク防止）。close() 自体を検証するテストは自分で active から外す。
const active: LocalProcessRuntimeActivator[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(active.splice(0).map((a) => a.close()));
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
// 【補足】テスト用 activator を作るヘルパー。cliEntry に node 本体（process.execPath）、launcher に
// `-e <偽ワーカーのコード>` を渡すので、ワーカー起動 = `node -e <code>` になる。
// code を関数で渡すと stateDir を埋め込んだスクリプトを生成できる（ワーカー側で観測結果をファイルに書くため）。
async function setup(
  maxWorkers = 4,
  code: string | ((stateDir: string) => string) = fixture,
  startupMs = 3000,
  env: NodeJS.ProcessEnv = process.env,
) {
  const stateDir = await mkdtemp(
    path.join(os.tmpdir(), 'qwen-activator-test-'),
  );
  dirs.push(stateDir);
  const log = vi.fn();
  const activator = new LocalProcessRuntimeActivator({
    stateDir,
    cliEntry: process.execPath,
    launcher: ['-e', typeof code === 'function' ? code(stateDir) : code],
    env,
    maxWorkers,
    startupMs,
    log,
  });
  active.push(activator);
  return { activator, log, stateDir };
}
// 【補足】activate() に渡すスコープ（テナント + ワークスペース）を作るヘルパー。
// activator はワークスペースを runtime オブジェクトの同一性（参照）でも区別するので、
// 同じワークスペースを指すときは同じ scope() の戻り値を使い回している。
function scope(id = 'a') {
  return {
    tenantId: 'tenant',
    runtime: {
      workspaceId: id,
      workspaceCwd: os.tmpdir(),
      trusted: true,
    } as WorkspaceRuntime,
  };
}

// terminate() rejects without proving the exit; the registry's own tracked
// child is untouched, so it stays committed until shutdown — mirroring the
// surviving-groups teardown branch. The restore is registered with the test
// so a rejection before the test body's own teardown cannot leak the stub.
// terminate() が「終了を証明できないまま」reject するようにする。レジストリ自身が追跡している子プロセスには
// 手を付けないので、その子はシャットダウンまで登録されたまま残る — 「生き残ったプロセスグループがある」
// 後片付け分岐を再現している。元に戻す処理はテストに登録（onTestFinished）しているので、テスト本体の
// 後片付けより前に reject が起きてもスタブが他のテストへ漏れない。
// 【補足】ProcessRegistry（@qwen-code/acp-bridge）の reserve() をラップし、attach() が返す追跡オブジェクトの
// terminate だけを「必ず失敗する」実装に置き換える。後片付け失敗時のフェイルクローズ動作を検証するため。
function stubFailingTerminate(): void {
  const originalReserve = ProcessRegistry.prototype.reserve;
  const reserveSpy = vi
    .spyOn(ProcessRegistry.prototype, 'reserve')
    .mockImplementation(function (this: ProcessRegistry) {
      const reservation = originalReserve.call(this);
      return {
        ...reservation,
        attach: (
          child: Parameters<typeof reservation.attach>[0],
          options?: Parameters<typeof reservation.attach>[1],
        ) => {
          const tracked = reservation.attach(child, options);
          return {
            ...tracked,
            terminate: async () => {
              throw new Error(
                'ACP child did not exit with its owned process groups (surviving pgids=[stub])',
              );
            },
          };
        },
      };
    });
  onTestFinished(() => reserveSpy.mockRestore());
}

// 【補足】ワーカー世代のライフサイクル（起動・共有・解放・追い出し・リロード・ドレイン・停止）の検証。
describe('owned Runtime activation', () => {
  // 【補足】revokeWorkspace() を呼んだ瞬間に利用は中断（signal.aborted）されるが、「プロセスの終了確認」は
  // 別物で、ワーカーが実際に終了する（SIGTERM 後 250ms）まで exited は解決せず、活動数も 1 のまま残ることを確認。
  // 終了前に「もう空いた」と数えると、同時実行上限を実質的に超えてしまうため。
  it('separates admission closure from verified worker exit', async () => {
    const { activator } = await setup(
      1,
      fixture.replace(
        "process.on('SIGTERM', () => process.exit(0));",
        "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 250));",
      ),
    );
    const workspace = scope();
    const use = activator.activate(workspace);
    await use.endpoint;
    let exited = false;
    const exit = use.exited.then(() => {
      exited = true;
    });
    const shutdown = activator.revokeWorkspace(workspace.runtime);
    expect(use.signal.aborted).toBe(true);
    await Promise.resolve();
    expect(exited).toBe(false);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(1);
    await shutdown;
    await exit;
    expect(exited).toBe(true);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(0);
  });

  // 【補足】同じワークスペースへの同時 activate はプロセスを 1 回だけ起動して共有する（leaseId が同じ、
  // 'started' ログが 1 回）。release() は利用ごとに独立しており、2 回呼んでも二重に減算されない。
  it('starts once for concurrent uses, fences each lease and ignores duplicate release', async () => {
    const { activator, log } = await setup();
    const workspace = scope();
    const first = activator.activate(workspace);
    const second = activator.activate(workspace);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(2);
    const [one, two] = await Promise.all([first.endpoint, second.endpoint]);
    expect(one.boot.leaseId).toBe(two.boot.leaseId);
    expect(
      log.mock.calls.filter(([event]) => event === 'started'),
    ).toHaveLength(1);
    first.release('cancelled');
    first.release('cancelled');
    expect(second.signal.aborted).toBe(false);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(1);
    second.release('completed');
    expect(activator.workspaceActivity(workspace.runtime)).toBe(0);
    await activator.revokeWorkspace(workspace.runtime);
    expect(second.signal.aborted).toBe(true);
  });
  // 【補足】beginOperation() で操作を開始し、executed(false)（実行されたか不確か）のままキャンセルした場合、
  // ワーカー内で処理がまだ動いている可能性があるので、その世代は再利用不可（unavailable）かつ容量を占有し続ける。
  // 他の利用がすべて終わると世代が作り直され、次の activate は epoch=2 の新しいワーカーになる。
  it('keeps uncertain execution reserved after cancellation ACK until other uses finish', async () => {
    const { activator } = await setup(1);
    const workspace = scope();
    const first = activator.activate(workspace);
    const other = activator.activate(workspace);
    await first.endpoint;
    const executed = first.beginOperation();
    executed(false);
    first.release('cancelled');
    expect(other.signal.aborted).toBe(false);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(2);
    await expect(activator.activate(workspace).endpoint).rejects.toMatchObject({
      code: 'managed_runtime_unavailable',
    });
    await expect(activator.activate(scope('b')).endpoint).rejects.toMatchObject(
      { code: 'managed_runtime_capacity_exhausted' },
    );
    other.release('completed');
    await vi.waitFor(() =>
      expect(activator.workspaceActivity(workspace.runtime)).toBe(0),
    );
    const replacement = activator.activate(workspace);
    const endpoint = await replacement.endpoint;
    expect(endpoint.boot.epoch).toBe(2);
    replacement.release('completed');
  });
  // 【補足】maxWorkers=1 のとき、利用中の世代は追い出さず別ワークスペースを拒否する。release 後（アイドル）なら
  // 追い出して新しいワークスペースを起動し、追い出された側の signal は中断される。
  it('evicts idle generations before a new scope starts and never evicts busy uses', async () => {
    const { activator } = await setup(1);
    const workspace = scope();
    const first = activator.activate(workspace);
    await first.endpoint;
    await expect(activator.activate(scope('b')).endpoint).rejects.toMatchObject(
      { code: 'managed_runtime_capacity_exhausted' },
    );
    first.release('completed');
    const next = activator.activate(scope('b'));
    await next.endpoint;
    expect(first.signal.aborted).toBe(true);
    expect(activator.workspaceActivity(workspace.runtime)).toBe(0);
    next.release('completed');
  });
  // 【補足】設定のリロード中（reloadWorkspace〜completeReload）とドレイン中（beginDrain〜cancelDrain）は
  // 新規 activate を拒否する。また revoke（取り消し）済みのワークスペースは cancelDrain しても復活しない。
  it('blocks reload until the new snapshot publishes, and drain rollback cannot revive revoked use', async () => {
    const { activator } = await setup();
    const workspace = scope();
    const first = activator.activate(workspace);
    await first.endpoint;
    await activator.reloadWorkspace(workspace.runtime);
    await expect(activator.activate(workspace).endpoint).rejects.toThrow();
    activator.completeReload(workspace.runtime);
    const next = activator.activate(workspace);
    expect((await next.endpoint).boot.epoch).toBe(2);
    activator.beginDrain(workspace.runtime);
    await expect(activator.activate(workspace).endpoint).rejects.toThrow();
    activator.cancelDrain(workspace.runtime);
    next.release('completed');
    await activator.revokeWorkspace(workspace.runtime);
    activator.cancelDrain(workspace.runtime);
    await expect(activator.activate(workspace).endpoint).rejects.toThrow();
  });
  // 【補足】起動完了前に release('cancelled') すると endpoint は reject され、close() 後に遅れて
  // ワーカーが紐付いたり新規 activate が通ったりしないことを確認。
  it('contains startup cancellation and shutdown without late attachment', async () => {
    const { activator } = await setup();
    const workspace = scope();
    const first = activator.activate(workspace);
    first.release('cancelled');
    await expect(first.endpoint).rejects.toThrow();
    await activator.close();
    expect(activator.workspaceActivity(workspace.runtime)).toBe(0);
    await expect(activator.activate(workspace).endpoint).rejects.toThrow();
  });
  // 【補足】追い出したワーカーの終了待ち（300ms）の間に大量の activate が来ても、容量を超えて
  // ワーカーを起動せず capacity_exhausted で拒否し続けることを確認（同時起動数の上限が守られる）。
  it('bounds replacement requests while eviction is still awaiting exit', async () => {
    const { activator } = await setup(
      1,
      fixture.replace(
        "process.on('SIGTERM', () => process.exit(0));",
        "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 300));",
      ),
    );
    const first = activator.activate(scope('a'));
    await first.endpoint;
    first.release('completed');
    const replacement = activator.activate(scope('b'));
    replacement.release('completed');
    for (let i = 0; i < 20; i++)
      await expect(
        activator.activate(scope(`extra-${i}`)).endpoint,
      ).rejects.toMatchObject({ code: 'managed_runtime_capacity_exhausted' });
    await replacement.endpoint;
  });
  // 【補足】SIGTERM を無視するワーカーでも、強制終了（SIGKILL 等）で終了が確認できれば枠を回収して
  // 次のワークスペースを起動できる。強制終了までの待ちがあるのでタイムアウトを 20 秒に延ばしている。
  it('reclaims a proven dead worker after forced termination', async () => {
    const { activator } = await setup(
      1,
      fixture.replace(
        "process.on('SIGTERM', () => process.exit(0));",
        "process.on('SIGTERM', () => {});",
      ),
      15_000,
    );
    const first = activator.activate(scope('a'));
    await first.endpoint;
    first.release('completed');
    const next = activator.activate(scope('b'));
    await next.endpoint;
    expect(first.signal.aborted).toBe(true);
    next.release('completed');
  }, 20_000);

  // 【補足】managedWorkerEnvironment() は許可リスト方式で子プロセスに渡す環境変数を絞り込む。
  // API キー・サーバートークン・NODE_OPTIONS（任意コードを読み込ませられる）・IDE 連携用変数などは
  // ワーカー（他テナントのコードを扱う可能性がある）に漏らしてはいけない。
  it('never forwards ambient model, Gateway, IDE or loader secrets', () => {
    expect(
      managedWorkerEnvironment({
        HOME: '/home/test',
        PATH: '/bin',
        WSL_INTEROP: '/run/WSL/123_interop',
        QWEN_HOME: '/config',
        QWEN_CODE_TRUSTED_FOLDERS_PATH: '/trust',
        OPENAI_API_KEY: 'secret',
        QWEN_SERVER_TOKEN: 'secret',
        QWEN_MANAGED_RUNTIME_TOKEN: 'secret',
        NODE_OPTIONS: '--import evil',
        QWEN_CODE_IDE_WORKSPACE_PATH: '/other',
      }),
    ).toEqual({
      HOME: '/home/test',
      PATH: '/bin',
      WSL_INTEROP: '/run/WSL/123_interop',
      QWEN_HOME: '/config',
      QWEN_CODE_TRUSTED_FOLDERS_PATH: '/trust',
    });
  });

  // 【補足】Windows では環境変数名の大文字小文字を区別しないので、許可リストの照合も大文字小文字無視で行う。
  // QWEN_HOME 等のパスは子プロセスの cwd に依存しないよう絶対パス（path.resolve）に変換される。
  it('accepts allowlisted keys under any casing (Windows names are case-insensitive)', () => {
    expect(
      managedWorkerEnvironment({
        Path: '/bin',
        systemroot: 'C:\\Windows',
        lc_all: 'en_US.UTF-8',
        http_proxy: 'http://proxy:8080',
        Https_Proxy: 'http://proxy:8443',
        qwen_home: 'config',
        qwen_code_trusted_folders_path: 'trust',
        openai_api_key: 'secret',
        qwen_server_token: 'secret',
        node_options: '--import evil',
      }),
    ).toEqual({
      Path: '/bin',
      systemroot: 'C:\\Windows',
      lc_all: 'en_US.UTF-8',
      http_proxy: 'http://proxy:8080',
      Https_Proxy: 'http://proxy:8443',
      qwen_home: path.resolve('config'),
      qwen_code_trusted_folders_path: path.resolve('trust'),
    });
  });

  // 【補足】関数単体ではなく、実際に起動したワーカープロセスの中で process.env を観測し、ファイルに書き出して確認する
  // エンドツーエンドの検証。
  it('spawns the worker without ambient secrets end-to-end', async () => {
    const SECRETS = [
      'OPENAI_API_KEY',
      'QWEN_SERVER_TOKEN',
      'QWEN_MANAGED_RUNTIME_TOKEN',
      'NODE_OPTIONS',
      'QWEN_CODE_IDE_WORKSPACE_PATH',
    ];
    const { activator, stateDir } = await setup(
      4,
      (dir) => `
const fs = require('node:fs');
process.on('message', b => {
  if (b.type === 'shutdown') process.exit(0);
  if (b.type === 'boot') {
    fs.writeFileSync(${JSON.stringify(path.join(dir, 'observed.json'))}, JSON.stringify({
      leaked: ${JSON.stringify(SECRETS)}.filter(k => process.env[k]),
      path: process.env.PATH,
      qwenHome: process.env.QWEN_HOME,
    }));
    setTimeout(() => process.send({ ...b, token: undefined, type: 'ready', url: 'http://127.0.0.1:12345' }), 50);
  }
});
process.on('disconnect', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`,
      3000,
      {
        PATH: process.env['PATH'],
        HOME: process.env['HOME'],
        QWEN_HOME: 'config',
        OPENAI_API_KEY: 'leak-check',
        QWEN_SERVER_TOKEN: 'leak-check',
        QWEN_MANAGED_RUNTIME_TOKEN: 'leak-check',
        NODE_OPTIONS: '--import leak-check',
        QWEN_CODE_IDE_WORKSPACE_PATH: '/leak-check',
      },
    );
    const use = activator.activate(scope());
    await use.endpoint;
    // Both halves: no secrets leak *and* the allowlist is delivered — an
    // empty spawned environment would pass a leak-only check.
    // 両面を確認する: 秘密が漏れていないこと「かつ」許可リストの変数が届いていること — 環境変数が空のまま
    // 起動されても「漏れていない」だけの検査なら通ってしまうため。
    const observed = JSON.parse(
      await readFile(path.join(stateDir, 'observed.json'), 'utf8'),
    ) as { leaked: string[]; path?: string; qwenHome?: string };
    expect(observed.leaked).toEqual([]);
    expect(observed.path).toBe(process.env['PATH']);
    expect(observed.qwenHome).toBe(path.resolve('config'));
    use.release('completed');
  });

  // 【補足】後片付け（terminate）に失敗した世代は、プロセスがまだ生きているかもしれないので枠を占有し続ける
  // （フェイルクローズ）。別ワークスペースは容量不足、同じワークスペースは利用不可で拒否される。
  it('counts an unreclaimed child toward admission after a failed cleanup', async () => {
    const shutdownSpy = vi.spyOn(ProcessRegistry.prototype, 'shutdown');
    onTestFinished(() => shutdownSpy.mockRestore());
    stubFailingTerminate();
    const { activator } = await setup(1);
    const workspace = scope();
    const use = activator.activate(workspace);
    await use.endpoint;
    try {
      await expect(
        activator.revokeWorkspace(workspace.runtime),
      ).rejects.toThrow();
      use.release('completed');
      // The retained generation still occupies the admission slot.
      // 残された世代が受け入れ枠をまだ占有している。
      await expect(
        activator.activate(scope('b')).endpoint,
      ).rejects.toMatchObject({ code: 'managed_runtime_capacity_exhausted' });
      await expect(
        activator.activate(workspace).endpoint,
      ).rejects.toMatchObject({ code: 'managed_runtime_unavailable' });
    } finally {
      // close() now surfaces this recorded cleanup failure; the recorded
      // assertion above is the full teardown of this one.
      // close() は記録済みの後片付け失敗をここで表面化させる。上の検証がこのテストの後片付けのすべてなので、
      // afterEach の共通処理からは外す。
      active.splice(active.indexOf(activator), 1);
      await activator.close().catch(() => {});
      // The drain must reach the registry even though the generation's stop
      // already rejected: Promise.all would skip it, allSettled does not.
      // 世代の停止がすでに reject していても、レジストリのドレイン（shutdown）まで到達しなければならない:
      // Promise.all だと最初の reject で残りを待たずに終わるが、allSettled ならすべてを待つ。
      expect(shutdownSpy).toHaveBeenCalledOnce();
    }
  });

  // 【補足】リロード時の停止に失敗して「引退中（retiring）」の世代が残った場合、completeReload 後でも
  // そのワークスペースの activate は利用不可（フェイルクローズ）になることを確認。
  it('fails closed for a workspace whose failed teardown left a retiring generation', async () => {
    stubFailingTerminate();
    const { activator } = await setup(1);
    const workspace = scope();
    const use = activator.activate(workspace);
    await use.endpoint;
    try {
      // reloadWorkspace stops without revoking, so only the retained
      // retiring generation can refuse the next activation.
      // reloadWorkspace は取り消し（revoke）せずに停止するので、次の activate を拒否できるのは
      // 残された引退中の世代だけ（＝その世代による拒否であることを検証できる）。
      await expect(
        activator.reloadWorkspace(workspace.runtime),
      ).rejects.toThrow();
      activator.completeReload(workspace.runtime);
      await expect(
        activator.activate(workspace).endpoint,
      ).rejects.toMatchObject({ code: 'managed_runtime_unavailable' });
    } finally {
      active.splice(active.indexOf(activator), 1);
      await activator.close().catch(() => {});
    }
  });

  // 【補足】close() のエラーとして、レジストリが返す AggregateError（まとめエラー）ではなく、最初に記録された
  // 具体的な後片付け失敗（surviving pgids=...）の方を返すことを確認。原因が分かりやすいエラーを優先するため。
  it('surfaces the recorded cleanup failure over the registry drain aggregate', async () => {
    stubFailingTerminate();
    const { activator } = await setup(1);
    const workspace = scope();
    const use = activator.activate(workspace);
    await use.endpoint;
    await expect(activator.revokeWorkspace(workspace.runtime)).rejects.toThrow(
      'surviving pgids=[stub]',
    );
    use.release('completed');
    // The registry drains for real, then reports its own aggregate — the
    // same shape a genuinely unterminatable tracked child produces.
    // レジストリは実際にドレインしてから自前の AggregateError を報告する — 本当に終了させられない
    // 子プロセスがあるときと同じ形のエラーを再現している。
    const realShutdown = ProcessRegistry.prototype.shutdown;
    const shutdownSpy = vi
      .spyOn(ProcessRegistry.prototype, 'shutdown')
      .mockImplementation(async function (this: ProcessRegistry) {
        await realShutdown.call(this);
        throw new AggregateError(
          [new Error('surviving pgids=[stub]')],
          'ACP child process shutdown failed',
        );
      });
    onTestFinished(() => shutdownSpy.mockRestore());
    // close() is the assertion, so keep the activator out of afterEach.
    // close() そのものが検証対象なので、この activator は afterEach の対象から外す。
    active.splice(active.indexOf(activator), 1);
    const failure = await activator.close().catch((error) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(AggregateError);
    expect((failure as Error).message).toContain('surviving pgids=[stub]');
  });

  // 【補足】世代の停止処理は「マップから削除 → 出力ディレクトリの rm」の順。マップから消えた後でも
  // rm が進行中なら、close() はそれを待ち、rm の失敗も close() のエラーとして伝わることを確認する。
  // （マップだけ見て close() を即完了させると、後片付け失敗が見落とされる）
  it('awaits an in-flight stop past the map delete before closing', async () => {
    const { activator } = await setup(1);
    const workspace = scope();
    const use = activator.activate(workspace);
    await use.endpoint;
    // Reset where the stub is armed: vitest --retry re-invokes this same
    // registered function without re-evaluating the module, and only
    // beforeEach/afterEach re-run — neither touches rmControl.
    // スタブを有効化するこの場所でリセットする: vitest の --retry は、モジュールを再評価せずに同じ登録済み
    // 関数を再実行し、beforeEach/afterEach だけが再実行される — どちらも rmControl には触れないため。
    rmControl.armed = true;
    rmControl.calls = 0;
    rmControl.settle = undefined;
    try {
      const revoking = activator.revokeWorkspace(workspace.runtime);
      void revoking.catch(() => {});
      // The stop reaches its rm with the generation already off the map.
      // 停止処理は、世代がすでにマップから外れた状態で rm に到達する。
      await vi.waitFor(() => expect(rmControl.calls).toBe(1));
      let closed = 'pending';
      const closing = activator.close();
      void closing.then(
        () => {
          closed = 'resolved';
        },
        () => {
          closed = 'rejected';
        },
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(closed).toBe('pending');
      rmControl.settle!.reject(new Error('rm failed'));
      await expect(closing).rejects.toThrow('rm failed');
      await expect(revoking).rejects.toThrow('rm failed');
      expect(closed).toBe('rejected');
    } finally {
      rmControl.armed = false;
      active.splice(active.indexOf(activator), 1);
    }
  });

  // 【補足】ディレクトリの書き込み権限を外して rm を EACCES で失敗させる。root 実行や Windows など
  // パーミッションビットが効かない環境ではスキップする。
  it.skipIf(!arePermissionBitsEnforced())(
    'aggregates a settled rm-class cleanup failure into close()',
    async () => {
      const { activator, stateDir } = await setup(1);
      const workspace = scope();
      const use = activator.activate(workspace);
      await use.endpoint;
      const workersRoot = path.join(stateDir, 'workers');
      await chmod(workersRoot, 0o500);
      try {
        await expect(
          activator.revokeWorkspace(workspace.runtime),
        ).rejects.toThrow();
        // The failed rm still freed the capacity slot: with the map delete
        // ordered after the rm instead, the retained generation would hold
        // the single slot and the next admission would be refused with
        // managed_runtime_capacity_exhausted. (The same workspace object
        // cannot be re-activated — revocation is sticky — so a second
        // workspace contends for the freed slot.) Restore the permission
        // bits first so the spawn does not fail for the same EACCES.
        // rm が失敗しても容量枠は解放されている: もしマップからの削除が rm の後に並んでいたら、残った世代が
        // 唯一の枠を占有し、次の受け入れは managed_runtime_capacity_exhausted で拒否されるはず。（同じワークスペース
        // オブジェクトは再 activate できない — 取り消しは永続的 — ので、2 つ目のワークスペースで空いた枠を取り合う。）
        // spawn が同じ EACCES で失敗しないよう、先にパーミッションを戻しておく。
        await chmod(workersRoot, 0o700);
        const next = scope('b');
        const readmitted = activator.activate(next);
        await readmitted.endpoint;
        await activator.revokeWorkspace(next.runtime);
        // The failure settled before close() — the stop deletion already
        // dropped it from the map, so only instance state can surface it.
        // 失敗は close() より前に決着している — 停止時の削除でマップからは消えているので、
        // それを表面化できるのはインスタンスの状態（記録済みの失敗）だけ。
        await expect(activator.close()).rejects.toMatchObject({
          code: 'EACCES',
        });
      } finally {
        await chmod(workersRoot, 0o700);
        // close() intentionally aggregates the recorded failure; asserted
        // above, so the shared teardown must not re-await it.
        // close() は意図的に記録済みの失敗をまとめて返す。上で検証済みなので、共通の後片付けで再度 await してはいけない。
        active.splice(active.indexOf(activator), 1);
      }
    },
  );
});

// 【補足】ワーカーから返る ready ハンドシェイクの検証。ワーカーは信頼できない（偽装や設定ミスの可能性がある）前提で、
// boot で送った値（leaseId・epoch・テナント・ワークスペース等）と完全一致し、URL が「ループバック上の http、
// ポートあり、パス・クエリ・フラグメント・認証情報なし」でなければ接続先として受け入れない。
// handshakeFixture は ready メッセージを送る直前に mutations（改ざんコード）を差し込む偽ワーカー。
describe('worker handshake validation', () => {
  const handshakeFixture = (mutations: string) => `
process.on('message', b => {
  if (b.type === 'shutdown') process.exit(0);
  if (b.type === 'boot') setTimeout(() => {
    const ready = { ...b, token: undefined, type: 'ready', url: 'http://127.0.0.1:12345' };
    ${mutations}
    process.send(ready);
  }, 50);
});
process.on('disconnect', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`;
  it.each([
    ['wrong leaseId', "ready.leaseId = 'forged';"],
    ['wrong epoch', 'ready.epoch += 1;'],
    ['wrong gatewayIncarnation', "ready.gatewayIncarnation = 'forged';"],
    ['wrong message type', "ready.type = 'banner';"],
    ['wrong boot version', 'ready.version = 2;'],
    ['wrong tenantId', "ready.tenantId = 'forged';"],
    ['wrong workspaceId', "ready.workspaceId = 'forged';"],
    ['wrong workspaceCwd', "ready.workspaceCwd = '/forged';"],
    ['unparseable URL', "ready.url = 'not a url';"],
    ['non-http protocol', "ready.url = 'https://127.0.0.1:12345';"],
    ['non-loopback host', "ready.url = 'http://192.168.1.10:12345';"],
    ['portless URL', "ready.url = 'http://127.0.0.1';"],
    ['path prefix', "ready.url = 'http://127.0.0.1:12345/prefix';"],
    ['fragment', "ready.url = 'http://127.0.0.1:12345/#f';"],
    ['embedded credentials', "ready.url = 'http://user:pw@127.0.0.1:12345';"],
    ['password only', "ready.url = 'http://:pw@127.0.0.1:12345';"],
    ['username only', "ready.url = 'http://user@127.0.0.1:12345';"],
    ['query string', "ready.url = 'http://127.0.0.1:12345/?q=1';"],
  ])('rejects the endpoint on %s', async (_label, mutations) => {
    const { activator } = await setup(4, handshakeFixture(mutations));
    await expect(activator.activate(scope()).endpoint).rejects.toThrow(
      /invalid (handshake|URL|endpoint)/,
    );
  });

  // Non-string URL pins the `typeof ready.url` clause specifically: without
  // it the failure would surface one error later as an unparseable URL.
  // URL が文字列でない場合は `typeof ready.url` の条件そのものを狙い撃ちにする: その条件が無いと、
  // 失敗は 1 段後で「解析できない URL」として表面化してしまう（どの検査で弾いたかを固定するため）。
  it('rejects a non-string endpoint URL as an invalid handshake', async () => {
    const { activator } = await setup(
      4,
      handshakeFixture('ready.url = 12345;'),
    );
    await expect(activator.activate(scope()).endpoint).rejects.toThrow(
      /invalid handshake/,
    );
  });

  // 【補足】ready を返さないワーカーは起動期限（ここでは 500ms）で startup timed out として失敗する。
  it('rejects when no ready message arrives before the startup deadline', async () => {
    const { activator } = await setup(
      4,
      `process.on('message', b => { if (b.type === 'shutdown') process.exit(0); });
process.on('disconnect', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
`,
      500,
    );
    await expect(activator.activate(scope()).endpoint).rejects.toThrow(
      /startup timed out/,
    );
  });
});
