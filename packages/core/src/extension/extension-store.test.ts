/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: extension-store.ts の ExtensionStore（拡張機能のインストール状態と
// 有効/無効設定を世代番号付きで永続化するストア）の単体テスト。主な検証対象:
//   1. ターンリーダー（turn reader）: 実行中のエージェントターンが拡張を読んでいる間の書き込み拒否と解放後の再開
//   2. V1 投影（extensions/extension-enablement.json の overrides ルール）と V2 状態（state.json）の相互変換・取り込み
//   3. ワークスペース単位/既定の有効化、スキル単位の上書き、宣言のみ（declarationOnly）エントリ
//   4. commitArtifact() による install/update/uninstall のジャーナル付きトランザクションと、
//      クラッシュ・Windows のディレクトリロック（EBUSY/EPERM）時のロールバック・再試行・自己修復
//   5. 破損した state.json / ジャーナルの検出と隔離（quarantine）
//   6. inspectEmptiness() による「ストアが空か」の読み取り専用判定
// テストは一時ディレクトリ（beforeEach の mkdtemp）上の実ファイルシステムで動かし、障害は下の
// renameFault / atomicWriteFault などの「継ぎ目（seam）」や vi.spyOn から注入する。
// 本番の主な利用者: extensionManager.ts（ExtensionManager）、packages/cli/src/serve/routes/workspace-extensions-controller.ts。
import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionConflictError,
  ExtensionDirectoryLockedError,
  ExtensionStore,
  ExtensionStoreCorruptError,
  withExtensionTurnDrainWait,
  type ExtensionIdentity,
  type ExtensionStoreSnapshot,
  type InitialExtensionActivation,
} from './extension-store.js';
import {
  EXTENSIONS_CONFIG_FILENAME,
  INSTALL_METADATA_FILENAME,
} from './variables.js';
import { AGENT_PLUGIN_MANIFEST } from './agent-plugins-v1/manifest.js';
import { mockCompromisedLock } from '../test-utils/mock-compromised-lock.js';

/**
 * Seam for tests that need `fs.rename` to fail the way a Windows directory
 * lock fails. Returning an error intercepts that call; returning undefined lets
 * the real rename run, so unrelated atomic writes stay untouched.
 *
 * 日本語
 * Windows のディレクトリロックで失敗するのと同じ形で `fs.rename` を失敗させたいテスト用の継ぎ目（seam）。
 * Error を返すとその呼び出しを横取りして失敗させ、undefined を返すと本物の rename が実行されるので、
 * 無関係なアトミック書き込みには影響しない。
 * 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み。
 * vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、普通の const はファクトリ内から参照できない。
 */
const renameFault = vi.hoisted(() => ({
  inspect: undefined as
    | ((src: string, dest: string) => Error | undefined)
    | undefined,
}));

/**
 * Seam for tests that need an atomic JSON write to fail - the journal marker
 * is the load-bearing one. Inspecting the target path intercepts that write
 * only; everything else keeps the real implementation.
 *
 * 日本語
 * アトミックな JSON 書き込みを失敗させたいテスト用の継ぎ目。最も重要なのはジャーナルのマーカー書き込み。
 * 対象パスを検査してその書き込みだけを横取りし、それ以外は本物の実装のまま動かす。
 */
const atomicWriteFault = vi.hoisted(() => ({
  inspect: undefined as ((target: string) => Error | undefined) | undefined,
}));

// 【補足】atomicFileWrite.js をモジュールごとモック化する。importOriginal で本物の実装を取得し、
// atomicWriteJSON と renameWithRetry だけを「障害注入フック付きのラッパー」に差し替える（部分モック）。
// ExtensionStore はこの 2 関数経由で state.json/ジャーナル書き込みとディレクトリの入れ替えを行う。
vi.mock('../utils/atomicFileWrite.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/atomicFileWrite.js')>();
  return {
    ...actual,
    atomicWriteJSON: async (
      target: string,
      data: unknown,
      options?: Parameters<typeof actual.atomicWriteJSON>[2],
    ) => {
      const injected = atomicWriteFault.inspect?.(String(target));
      if (injected) throw injected;
      await actual.atomicWriteJSON(target, data, options);
    },
    renameWithRetry: async (
      src: string,
      dest: string,
      retries: number,
      delayMs: number,
      impl?: (s: string, d: string) => Promise<void>,
    ) => {
      const injected = renameFault.inspect?.(src, dest);
      if (injected) throw injected;
      await actual.renameWithRetry(src, dest, retries, delayMs, impl);
    },
  };
});

describe('ExtensionStore', () => {
  let root: string;
  let extensionsDir: string;
  let storeDir: string;
  let statePath: string;
  let enablementPath: string;
  const workspacePath = (...segments: string[]) =>
    path.resolve('/workspace', ...segments);
  const legacyWorkspaceRule = (workspace: string) =>
    `/${workspace.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/`;

  // 【補足】beforeEach ごとに新しい一時ディレクトリ root を作り、その下に extensions/（拡張本体と V1 投影）と
  // extension-store/（state.json・ジャーナル等）を置く。テスト間で状態が混ざらないようにするため。
  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-extension-store-'));
    extensionsDir = path.join(root, 'extensions');
    storeDir = path.join(root, 'extension-store');
    statePath = path.join(storeDir, 'state.json');
    enablementPath = path.join(extensionsDir, 'extension-enablement.json');
    await fsp.mkdir(extensionsDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  // 【補足】以下はテスト共通のヘルパー。makeStore は同じディレクトリを指す新しいストアクライアントを作る
  // （別プロセス相当の「別クライアント」を模擬するのにも使う）。initStore は ensureInitialized() で
  // 1 つの拡張機能を登録した初期状態（generation 0）を作る。
  const makeStore = () =>
    new ExtensionStore({ extensionsDir, storeDir, enablementPath });

  const newStore = (id: string, name = 'demo') => ({
    store: makeStore(),
    identity: { id, name },
  });

  const initStore = async (id: string, name = 'demo') => {
    const { store, identity } = newStore(id, name);
    const initial = await store.ensureInitialized([identity]);
    return { store, identity, initial };
  };

  // 【補足】書き込み途中の一時ファイル（*.tmp）や macOS の .DS_Store は無視するが、
  // 壊れたジャーナル本体は「復旧不能なトランザクション」として読み取りを拒否し、.corrupt- 付きで隔離することを確認する。
  // it.runIf は条件が真のときだけテストを実行する vitest の機能（ここでは Unix ソケットを使う macOS/Linux のみ）。
  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'ignores uncommitted journal temp files but still rejects an unrecoverable transaction',
    async () => {
      const { store, initial } = await initStore('4'.repeat(64));
      const transactions = path.join(storeDir, 'transactions');
      const journal = '00000000-0000-4000-8000-000000000001.json';
      await fsp.writeFile(
        path.join(transactions, journal + '.001122334455.tmp'),
        'partial',
      );
      await fsp.writeFile(path.join(transactions, '.DS_Store'), 'metadata');
      const release = await store.acquireTurnReader(initial.generation);
      await release();
      await fsp.writeFile(path.join(transactions, journal), 'broken');
      await expect(store.acquireTurnReader(initial.generation)).rejects.toThrow(
        'Extension store generation unavailable',
      );
      expect(await fsp.readdir(transactions)).toContainEqual(
        expect.stringContaining(journal + '.corrupt-'),
      );
    },
  );

  // 【補足】withExtensionTurnDrainWait の待機中に所有権が失われた（AbortSignal が abort された）場合、
  // 書き込み前にキャンセルされ、abort の理由がそのまま投げられ、世代番号が変わらないことを確認する。
  // queueMicrotask で checkOwnership 呼び出し直後に abort させている。
  it('cancels before writing if ownership expires while it checks native readers', async () => {
    const { store, identity, initial } = await initStore('6'.repeat(64));
    const controller = new AbortController();
    const expired = new Error('operation owner expired');
    await expect(
      withExtensionTurnDrainWait(
        1000,
        controller.signal,
        () => queueMicrotask(() => controller.abort(expired)),
        () => store.setDefaultActivation(identity, 'disabled'),
      ),
    ).rejects.toBe(expired);
    expect((await store.readSnapshot()).generation).toBe(initial.generation);
  });

  // 【補足】.turn-readers ディレクトリ内の無関係なファイル（.DS_Store）は無視しつつ、
  // 生きているリーダー（ソケット）がいる間は書き込みが extension_store_in_use で拒否され、
  // 解放後は成功することを確認する。
  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'ignores directory metadata without dropping an active socket reader',
    async () => {
      const { store, identity, initial } = await initStore('5'.repeat(64));
      const release = await store.acquireTurnReader(initial.generation);
      const metadata = path.join(storeDir, '.turn-readers', '.DS_Store');
      await fsp.writeFile(metadata, 'metadata');
      const change = () => store.setDefaultActivation(identity, 'disabled');
      await expect(change()).rejects.toMatchObject({
        code: 'extension_store_in_use',
      });
      await release();
      await expect(change()).resolves.toMatchObject({
        generation: initial.generation + 1,
      });
      expect(await fsp.readFile(metadata, 'utf-8')).toBe('metadata');
    },
  );

  // 【補足】複数のストアクライアント（store と writer）が同じ世代のリーダーを取得した場合、
  // 最後のリーダーが解放されるまで設定変更もアンインストールも拒否されることを確認する。
  // 同じ解放関数を 2 回呼んでも二重解放にならない（冪等）ことと、
  // 世代が進んだ後は古い世代のリーダーを取得できないことも検証している。
  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'holds the verified generation across store clients until the last turn drains',
    async () => {
      const { store, identity, initial } = await initStore('a'.repeat(64));
      const writer = makeStore();
      await expect(
        store.acquireTurnReader(initial.generation + 1),
      ).rejects.toThrow();
      const [one, two] = await Promise.all([
        store.acquireTurnReader(initial.generation),
        writer.acquireTurnReader(initial.generation),
      ]);
      const change = () => writer.setDefaultActivation(identity, 'disabled');
      const uninstall = () =>
        writer.commitArtifact({
          operation: 'uninstall',
          identity,
          destinationDirectory: path.join(extensionsDir, identity.name),
        });
      await expect(change()).rejects.toMatchObject({
        code: 'extension_store_in_use',
      });
      await expect(uninstall()).rejects.toMatchObject({
        code: 'extension_store_in_use',
      });
      await one();
      await one();
      await expect(change()).rejects.toMatchObject({
        code: 'extension_store_in_use',
      });
      expect((await writer.readSnapshot()).generation).toBe(initial.generation);
      await two();
      expect((await change()).generation).toBeGreaterThan(initial.generation);
      await expect(
        store.acquireTurnReader(initial.generation),
      ).rejects.toThrow();
    },
  );

  // 【補足】リーダーを保持していたプロセスが後始末せずに強制終了（SIGKILL）した場合でも、
  // 残ったソケットファイルは「接続できない＝死んだリーダー」として回収され、書き込みが成功することを確認する。
  // spawnSync で子プロセスにソケットを listen させ、自分自身を SIGKILL させている。
  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'reclaims a reader after its process exits without running cleanup',
    async () => {
      const { store, identity, initial } = await initStore('c'.repeat(64));
      const { spawnSync } = await import('node:child_process');
      const directory = path.join(storeDir, '.turn-readers');
      await fsp.mkdir(directory);
      // The process working directory keeps the AF_UNIX path short on macOS.
      // プロセスの作業ディレクトリを使うことで、macOS で AF_UNIX ソケットのパス長制限に収まるようにしている。
      const marker = '00000000-0000-4000-8000-000000000000';
      const owner = spawnSync(
        process.execPath,
        [
          '-e',
          `require('node:net').createServer().listen('${marker}', () => process.kill(process.pid, 'SIGKILL'))`,
        ],
        { cwd: directory, timeout: 3000 },
      );
      expect(owner.signal).toBe('SIGKILL');
      expect(await fsp.readdir(directory)).toEqual([marker]);
      expect(
        (await store.setDefaultActivation(identity, 'disabled')).generation,
      ).toBe(initial.generation + 1);
      expect(await fsp.readdir(directory)).toEqual([]);
    },
  );

  // 【補足】待機予算付きの変更（withExtensionTurnDrainWait）について:
  // 予算 5ms では間に合わず extension_store_in_use になる一方、予算 2000ms ではリーダー解放を待って
  // 1 回だけコミットされる（世代が +1 だけ進む）こと、待機中も読み取りはブロックされないことを確認する。
  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'commits a waiting mutation once without blocking readers or refreshing its budget',
    async () => {
      const { store, identity, initial } = await initStore('e'.repeat(64));
      const release = await store.acquireTurnReader(initial.generation);
      const signal = new AbortController().signal;
      const change = () => store.setDefaultActivation(identity, 'disabled');
      await expect(
        withExtensionTurnDrainWait(5, signal, undefined, change),
      ).rejects.toMatchObject({ code: 'extension_store_in_use' });
      const waiting = withExtensionTurnDrainWait(
        2000,
        signal,
        undefined,
        change,
      );
      expect((await store.readSnapshot()).generation).toBe(initial.generation);
      await release();
      await expect(waiting).resolves.toMatchObject({
        generation: initial.generation + 1,
      });
      await expect(store.readSnapshot()).resolves.toMatchObject({
        generation: initial.generation + 1,
      });
    },
  );

  // 【補足】2 つの拡張 ID を作るヘルパー。a/b を 32 回繰り返して 64 文字の ID（SHA-256 の16進表現相当）にする。
  const firstAndSecond = (
    a: string,
    b: string,
  ): [ExtensionIdentity, ExtensionIdentity] => [
    { id: a.repeat(32), name: 'first' },
    { id: b.repeat(32), name: 'second' },
  ];

  // 【補足】V1 投影（extension-enablement.json）のエントリ形式 { overrides: [...] } を作るヘルパー。
  // ルールはパス glob で、先頭 `!` は「そのパス配下で無効」、無しは「有効」を意味する。
  // unrelated / future は、ストアが知らない拡張（他バージョンや未インストール）のエントリの例。
  const rules = (...overrides: string[]) => ({ overrides });
  const unrelated = rules('!/unrelated/*');
  const future = rules('!/future/*');

  const readProjection = async (): Promise<
    Record<string, { overrides: string[] }>
  > => JSON.parse(await fsp.readFile(enablementPath, 'utf8'));

  const writeProjection = (projection: unknown) =>
    fsp.writeFile(enablementPath, JSON.stringify(projection));

  // Waits first so the rewritten projection is newer than state.json.
  // 先に少し待つことで、書き直した投影ファイルが state.json より新しい更新時刻になるようにする。
  const writeNewerProjection = async (projection: unknown) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeProjection(projection);
  };

  // Sets the projection's mtime to state.json's plus `offsetMs`.
  // 投影ファイルの mtime を state.json の mtime + `offsetMs` に設定する。
  // 【補足】ストアは mtime を比べて「外部（V1 側）で新しく編集されたか」を判定するため、その条件を作り分ける。
  const shiftProjectionMtime = async (offsetMs: number) => {
    const time = new Date((await fsp.stat(statePath)).mtimeMs + offsetMs);
    await fsp.utimes(enablementPath, time, time);
    return time;
  };

  // 【補足】state.json を壊す（不正 JSON）か削除するヘルパー。破損・欠損時の挙動テスト用。
  const breakState = (condition: 'corrupt' | 'missing') =>
    condition === 'corrupt'
      ? fsp.writeFile(statePath, '{broken')
      : fsp.rm(statePath);

  const readVersion = (...directory: string[]) =>
    fsp.readFile(path.join(...directory, 'version'), 'utf8');

  const mkdirWithVersion = async (directory: string, version?: string) => {
    await fsp.mkdir(directory);
    if (version !== undefined) {
      await fsp.writeFile(path.join(directory, 'version'), version);
    }
  };

  // A staging directory holding `version`, or else an empty manifest.
  // `version` を含むステージングディレクトリ、または（version 省略時は）空のマニフェストを持つステージングディレクトリを作る。
  // 【補足】ステージング＝インストール/更新前に新しい内容を準備しておく一時置き場。
  const stage = async (store: ExtensionStore, version?: string) => {
    const staging = await store.createStagingDirectory();
    const file = version === undefined ? 'qwen-extension.json' : 'version';
    await fsp.writeFile(path.join(staging, file), version ?? '{}');
    return staging;
  };

  // 【補足】install 操作の commitArtifact() を呼ぶヘルパー。既定ではユーザースコープで有効化してインストールする。
  const install = async (
    store: ExtensionStore,
    identity: ExtensionIdentity,
    {
      version,
      destinationDirectory = path.join(extensionsDir, identity.name),
      initialActivation = { scope: 'user' },
    }: {
      version?: string;
      destinationDirectory?: string;
      initialActivation?: InitialExtensionActivation;
    } = {},
  ) =>
    store.commitArtifact({
      operation: 'install',
      identity,
      stagingDirectory: await stage(store, version),
      destinationDirectory,
      initialActivation,
    });

  // Stages `version` now and returns the update commit to run later.
  // 今 `version` をステージングしておき、後で実行する update コミット関数を返す。
  // 【補足】expectedArtifactGeneration を渡すと、その世代から変わっていない場合だけ更新する楽観的排他になる。
  const prepareUpdate = async (
    store: ExtensionStore,
    identity: ExtensionIdentity,
    version: string,
  ) => {
    const stagingDirectory = await stage(store, version);
    return (expectedArtifactGeneration?: number) =>
      store.commitArtifact({
        operation: 'update',
        identity,
        stagingDirectory,
        destinationDirectory: path.join(extensionsDir, identity.name),
        ...(expectedArtifactGeneration === undefined
          ? {}
          : { expectedArtifactGeneration }),
      });
  };

  const update = async (
    store: ExtensionStore,
    identity: ExtensionIdentity,
    version: string,
    expectedGeneration?: number,
  ) => (await prepareUpdate(store, identity, version))(expectedGeneration);

  const uninstall = (store: ExtensionStore, identity: ExtensionIdentity) =>
    store.commitArtifact({
      operation: 'uninstall',
      identity,
      destinationDirectory: path.join(extensionsDir, identity.name),
    });

  // Makes the store's private pathExists report `hidden` as absent.
  // ストアの private メソッド pathExists が `hidden` を「存在しない」と報告するようにする。
  // 【補足】private メンバーは TS の型上は見えないので `as unknown as` で型を付け替えて vi.spyOn している
  // （TS の private はコンパイル時のみの制約で、実行時には普通のプロパティ）。
  const hidePath = (store: ExtensionStore, hidden: string) => {
    const internals = store as unknown as {
      pathExists(filePath: string): Promise<boolean>;
    };
    const pathExists = internals.pathExists.bind(store);
    vi.spyOn(internals, 'pathExists').mockImplementation(async (filePath) =>
      filePath === hidden ? false : await pathExists(filePath),
    );
  };

  // 【補足】ジャーナル（transactions/<id>.json）を直接書き込むヘルパー。
  // クラッシュ途中の状態を再現するため、テストがジャーナルを「植え付ける（plant）」のに使う。
  const journalPath = (transactionId: string) =>
    path.join(storeDir, 'transactions', `${transactionId}.json`);

  const writeJournal = (
    transactionId: string,
    fields: Record<string, unknown>,
  ) =>
    fsp.writeFile(
      journalPath(transactionId),
      JSON.stringify({
        version: 1,
        transactionId,
        operation: 'update',
        ...fields,
        previousGeneration: 0,
        targetGeneration: 1,
      }),
    );

  // Lays out an interrupted update of 'demo'; with `versions` the
  // destination holds `new` and the backup holds `old`.
  // `demo` の中断された update をディスク上に再現する。`versions` が真なら
  // 更新先（destination）は `new`、バックアップは `old` を持つ。
  // 【補足】phase は中断した段階: artifact_swapped（入れ替え済み・状態未コミット）か state_committed（状態コミット済み）。
  const fabricateUpdate = async (
    transactionId: string,
    phase: 'artifact_swapped' | 'state_committed',
    targetSnapshot: ExtensionStoreSnapshot,
    versions = true,
  ) => {
    const destination = path.join(extensionsDir, 'demo');
    const backup = path.join(storeDir, 'rollback', transactionId);
    await mkdirWithVersion(destination, versions ? 'new' : undefined);
    await mkdirWithVersion(backup, versions ? 'old' : undefined);
    await writeJournal(transactionId, {
      phase,
      destinationDirectory: destination,
      stagingDirectory: path.join(storeDir, 'staging', transactionId),
      backupDirectory: backup,
      targetSnapshot,
    });
    return { destination, backup, journal: journalPath(transactionId) };
  };

  // 【補足】.corrupt-<時刻> 付きで隔離されたジャーナルを探して中身を返すヘルパー。
  const readQuarantinedJournal = async (journal: string): Promise<string> => {
    const prefix = `${path.basename(journal)}.corrupt-`;
    const quarantined = (await fsp.readdir(path.dirname(journal))).find(
      (name) => name.startsWith(prefix),
    );
    expect(quarantined).toBeDefined();
    return await fsp.readFile(
      path.join(path.dirname(journal), quarantined!),
      'utf8',
    );
  };

  // 【補足】Agent Plugin 用データディレクトリのパスが storeDir 配下に固定で導出され、`../` などでの脱出を拒否することを確認する。
  it('derives a stable contained Agent Plugin data directory', () => {
    const store = makeStore();
    const extensionId = 'a'.repeat(64);

    expect(store.agentPluginDataRoot(extensionId)).toBe(
      path.join(storeDir, 'plugin-data', 'agent-plugins', extensionId),
    );
    expect(() => store.agentPluginDataRoot('../escape')).toThrow(
      'Invalid extension id',
    );
  });

  // 【補足】V1 のパスルールを取り込む際、ワークスペースごとの上書き（workspaceOverrides）には変換せず
  // legacyPathRules としてそのまま保持し、getActivation() が source: legacy_path_rule で判定することを確認する。
  it('imports V1 rules without materializing workspace overrides', async () => {
    await writeProjection({ demo: rules('!/work/*', '/work/enabled/*') });
    const { store, identity, initial } = await initStore('a'.repeat(64));

    expect(initial.generation).toBe(0);
    expect(initial.extensions[identity.id]).toEqual({
      name: 'demo',
      defaultActivation: 'enabled',
      workspaceOverrides: {},
      legacyPathRules: ['!/work/*', '/work/enabled/*'],
    });
    expect(
      store.getActivation(initial, identity.id, 'demo', '/work/disabled'),
    ).toMatchObject({ effective: 'disabled', source: 'legacy_path_rule' });
    expect(
      store.getActivation(initial, identity.id, 'demo', '/work/enabled'),
    ).toMatchObject({ effective: 'enabled', source: 'legacy_path_rule' });
  });

  // 【補足】大文字小文字だけが異なる名前の拡張（Demo と demo）は V1 投影のキーが衝突するため
  // ExtensionConflictError で拒否し、state.json を作らず投影も書き換えないことを確認する。
  it('rejects loaded extension names that differ only by case', async () => {
    const store = makeStore();
    const projection = JSON.stringify({ unrelated });
    await fsp.writeFile(enablementPath, projection);

    await expect(
      store.ensureInitialized([
        { id: 'a1'.repeat(32), name: 'Demo' },
        { id: 'a2'.repeat(32), name: 'demo' },
      ]),
    ).rejects.toBeInstanceOf(ExtensionConflictError);

    expect(fs.existsSync(statePath)).toBe(false);
    expect(await fsp.readFile(enablementPath, 'utf8')).toBe(projection);
  });

  // 【補足】既定（global default）の有効化を変更しても、ワークスペースごとの明示的な上書きは保持されることを確認する。
  it('preserves exact workspace overrides when the global default changes', async () => {
    const { store, identity } = await initStore('b'.repeat(64));
    await store.setWorkspaceActivation(identity, workspacePath('a'), 'enabled');

    const snapshot = await store.setDefaultActivation(identity, 'disabled');

    expect(snapshot.generation).toBe(2);
    expect(snapshot.extensions[identity.id]?.workspaceOverrides).toEqual({
      [workspacePath('a')]: 'enabled',
    });
    expect(
      store.getActivation(snapshot, identity.id, 'demo', workspacePath('a')),
    ).toMatchObject({ effective: 'enabled', source: 'workspace_override' });
  });

  // 【補足】別クライアントからの並行なスキル上書き書き込みがすべてマージされる（どれも失われない）こと、
  // シンボリックリンクの別名パスは realpath で同じワークスペースとして扱われること、
  // `__proto__` や `constructor` のようなプロトタイプ汚染につながる名前も安全に普通のキーとして扱われることを確認する。
  it('merges concurrent skill batches without splitting workspace aliases or losing other entries', async () => {
    const workspace = path.join(root, 'workspace');
    const alias = path.join(root, 'workspace-alias');
    await fsp.mkdir(workspace);
    await fsp.symlink(
      workspace,
      alias,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const identity = { id: 'a1'.repeat(32), name: 'suite' };
    const other = { id: 'b1'.repeat(32), name: 'other' };
    const store = makeStore();
    const initial = await store.ensureInitialized([identity, other]);
    const set = (
      target: ExtensionStore,
      owner: ExtensionIdentity,
      where: string,
      overrides: Record<string, boolean>,
    ) => target.setSkillWorkspaceOverrides(owner, where, overrides, 0);
    // Object.fromEntries makes `__proto__` an own key, not the prototype.
    // Object.fromEntries を使うと `__proto__` はプロトタイプではなく通常の自前のキー（own key）になる。
    const protoAndSkillA = Object.fromEntries([
      ['__proto__', false],
      ['skill-a', false],
    ]);
    const results = await Promise.all([
      set(store, identity, workspace, protoAndSkillA),
      set(makeStore(), identity, alias, { constructor: true }),
      set(makeStore(), identity, workspacePath('other'), { 'skill-a': true }),
      set(makeStore(), other, workspace, { 'skill-a': true }),
    ]);
    expect(results.map((result) => result.generation).sort()).toEqual([
      initial.generation + 1,
      initial.generation + 2,
      initial.generation + 3,
      initial.generation + 4,
    ]);
    const snapshot = await makeStore().readSnapshot();
    expect(snapshot.extensions[identity.id]?.skillWorkspaceOverrides).toEqual({
      [await fsp.realpath(workspace)]: { ...protoAndSkillA, constructor: true },
      [workspacePath('other')]: { 'skill-a': true },
    });
    const skill = (id: string, where: string, name: string) =>
      store.getSkillWorkspaceOverride(snapshot, id, where, name);
    expect(skill(identity.id, alias, '__proto__')).toBe(false);
    expect(skill(identity.id, alias, 'Constructor')).toBe(true);
    expect(skill(identity.id, alias, 'toString')).toBeNull();
    expect(skill(other.id, workspace, 'skill-a')).toBe(true);
  });

  // 【補足】update 後もスキル上書きが保持されること、古い artifactGeneration を指定した書き込みは
  // ExtensionConflictError で拒否されること、before コールバック（ワークスペースが閉じられた等）で中断された場合は
  // 何も書き込まれないことを確認する。
  it('preserves skill overrides on update and rejects stale or closed-workspace commits without writing', async () => {
    const identity = { id: 'd1'.repeat(32), name: 'suite' };
    const store = makeStore();
    const destinationDirectory = path.join(extensionsDir, identity.name);
    const ws = workspacePath('a');
    const setReview = (review: boolean, gen: number, before?: () => void) =>
      store.setSkillWorkspaceOverrides(identity, ws, { review }, gen, before);
    await fsp.mkdir(destinationDirectory);
    await store.ensureInitialized([identity]);
    await setReview(false, 0);
    const updated = await store.commitArtifact({
      operation: 'update',
      identity,
      destinationDirectory,
      stagingDirectory: await store.createStagingDirectory(),
      expectedArtifactGeneration: 0,
    });
    expect(
      store.getSkillWorkspaceOverride(updated, identity.id, ws, 'review'),
    ).toBe(false);
    await expect(setReview(true, 0)).rejects.toBeInstanceOf(
      ExtensionConflictError,
    );
    const generation = updated.extensions[identity.id]!.artifactGeneration!;
    await expect(
      setReview(true, generation, () => {
        throw new Error('workspace closed');
      }),
    ).rejects.toThrow('workspace closed');
    expect(await store.readSnapshot()).toEqual(updated);
    const uninstalled = await uninstall(store, identity);
    expect(uninstalled.extensions[identity.id]).toBeUndefined();
  });

  // 【補足】複数拡張のワークスペース有効化を 1 回の操作でまとめて変更すると、世代が 1 つだけ進むことを確認する。
  it('changes multiple workspace activations in one generation', async () => {
    const store = makeStore();
    const identities = firstAndSecond('b1', 'b2');
    const batch = workspacePath('batch');
    const initial = await store.ensureInitialized(identities);

    const snapshot = await store.setWorkspaceActivations(
      identities,
      batch,
      'disabled',
    );

    expect(snapshot.generation).toBe(initial.generation + 1);
    for (const { id, name } of identities) {
      expect(store.getActivation(snapshot, id, name, batch)).toMatchObject({
        effective: 'disabled',
        source: 'workspace_override',
      });
    }
  });

  // 【補足】複数拡張の既定有効化をまとめて変更しても、世代が 1 つだけ進むことを確認する。
  it('changes multiple default activations in one generation', async () => {
    const store = makeStore();
    const identities = firstAndSecond('b7', 'b8');
    const initial = await store.ensureInitialized(identities);

    const snapshot = await store.setDefaultActivations(identities, 'disabled');

    expect(snapshot.generation).toBe(initial.generation + 1);
    for (const identity of identities) {
      expect(snapshot.extensions[identity.id]?.defaultActivation).toBe(
        'disabled',
      );
    }
  });

  // 【補足】複数拡張のワークスペース上書きをまとめて解除すると、世代が 1 つ進み、
  // legacy ルールではなく既定値（source: default）に戻ることを確認する。
  it('clears multiple workspace activations in one generation', async () => {
    const store = makeStore();
    const identities = firstAndSecond('b9', 'ba');
    const batch = workspacePath('batch');
    await store.ensureInitialized(identities);
    for (const identity of identities) {
      await store.setLegacyPathActivation(identity, batch, 'disabled');
    }
    const before = await store.setWorkspaceActivations(
      identities,
      batch,
      'enabled',
    );

    const outcome = await store.clearWorkspaceActivations(identities, batch);
    const snapshot = outcome.snapshot;

    expect(outcome.updated).toBe(true);
    expect(snapshot.generation).toBe(before.generation + 1);
    for (const { id, name } of identities) {
      expect(store.getActivation(snapshot, id, name, batch)).toMatchObject({
        workspace: 'inherit',
        effective: 'enabled',
        source: 'default',
      });
    }
  });

  // 【補足】未知の拡張に対するワークスペース上書きの解除は何もしない（宣言エントリを作らない）こと、
  // その後のインストール時にワークスペーススコープの初期有効化が正しく適用されることを確認する。
  it('does not declare an unknown identity when clearing workspace activation', async () => {
    const { store, identity } = newStore('cb'.repeat(32), 'future');
    const initial = await store.ensureInitialized([]);

    const outcome = await store.clearWorkspaceActivations(
      [identity],
      workspacePath('batch'),
    );

    expect(outcome.updated).toBe(false);
    expect(outcome.snapshot.generation).toBe(initial.generation);
    expect(outcome.snapshot.extensions[identity.id]).toBeUndefined();

    const installed = await install(store, identity, {
      initialActivation: {
        scope: 'workspace',
        workspacePath: workspacePath('install'),
      },
    });

    expect(installed.extensions[identity.id]).toMatchObject({
      defaultActivation: 'disabled',
      workspaceOverrides: { [workspacePath('install')]: 'enabled' },
    });
  });

  // 【補足】まだインストールされていない拡張を一括操作に含めると、同じ世代内で
  // declarationOnly（宣言のみ）のエントリとして作られることを確認する。
  it('declares a missing identity in the same batch generation', async () => {
    const installed = { id: 'b3'.repeat(32), name: 'installed' };
    const store = makeStore();
    const initial = await store.ensureInitialized([installed]);
    const declared = { id: 'b4'.repeat(32), name: 'declared' };

    const snapshot = await store.setWorkspaceActivations(
      [installed, declared],
      workspacePath('batch'),
      'disabled',
    );

    expect(snapshot.generation).toBe(initial.generation + 1);
    expect(snapshot.extensions[installed.id]?.workspaceOverrides).toEqual({
      [workspacePath('batch')]: 'disabled',
    });
    expect(snapshot.extensions[declared.id]).toEqual({
      name: declared.name,
      declarationOnly: true,
      defaultActivation: 'enabled',
      workspaceOverrides: { [workspacePath('batch')]: 'disabled' },
    });
  });

  // 【補足】ID と名前の組が既存エントリと食い違う場合、一括操作全体がコミットされない（部分適用しない）ことを確認する。
  it('does not commit a batch when an identity name mismatches', async () => {
    const installed = { id: 'bb'.repeat(32), name: 'installed' };
    const store = makeStore();
    const initial = await store.ensureInitialized([installed]);

    await expect(
      store.setDefaultActivations(
        [{ id: installed.id, name: 'different' }],
        'disabled',
      ),
    ).rejects.toThrow(
      `Extension id ${installed.id} belongs to "installed", not "different".`,
    );

    const snapshot = await store.readSnapshot();
    expect(snapshot.generation).toBe(initial.generation);
    expect(snapshot.extensions[installed.id]?.defaultActivation).toBe(
      'enabled',
    );
  });

  // 【補足】ストア未初期化（state.json 無し）の状態で一括宣言すると、V1 投影の該当ルールを取り込み、
  // 無関係なエントリは legacyProjectionRemainder（残余）として保持すること、
  // その後同名の拡張をインストールすると宣言エントリが置き換えられることを確認する。
  it('declares a batch before the store is initialized', async () => {
    const { store, identity } = newStore('bc'.repeat(32), 'declared');
    const remainder = { unrelated };
    const projection = {
      ...remainder,
      [identity.name]: rules('!/*', '!/legacy/*'),
    };
    await writeProjection({
      [identity.name]: rules('!/legacy/*'),
      ...remainder,
    });

    const snapshot = await store.setDefaultActivations([identity], 'disabled');

    expect(snapshot.generation).toBe(1);
    expect(snapshot.extensions[identity.id]).toEqual({
      name: identity.name,
      declarationOnly: true,
      defaultActivation: 'disabled',
      workspaceOverrides: {},
      legacyPathRules: ['!/legacy/*'],
    });
    expect(snapshot.legacyProjectionRemainder).toEqual(remainder);
    expect(await readProjection()).toEqual(projection);

    const installedIdentity = { id: 'bd'.repeat(32), name: identity.name };
    const installed = await install(store, installedIdentity);

    expect(installed.extensions[identity.id]).toBeUndefined();
    expect(installed.extensions[installedIdentity.id]).toMatchObject({
      name: identity.name,
      defaultActivation: 'disabled',
    });
    expect(installed.legacyProjectionRemainder).toEqual(remainder);
    expect(await readProjection()).toEqual(projection);
  });

  // 【補足】V1 投影の名前（Declared）と宣言名（declared）の大文字小文字が違っても取り込まれることを確認する。
  it('imports legacy rules case-insensitively for a batch declaration', async () => {
    const { store, identity } = newStore('c0'.repeat(32), 'declared');
    await writeProjection({ Declared: rules('!/legacy/*') });

    const snapshot = await store.setDefaultActivations([identity], 'disabled');

    expect(snapshot.extensions[identity.id]).toMatchObject({
      name: identity.name,
      declarationOnly: true,
      defaultActivation: 'disabled',
      legacyPathRules: ['!/legacy/*'],
    });
    expect(snapshot.legacyProjectionRemainder).toBeUndefined();
    expect(await readProjection()).toEqual({
      [identity.name]: rules('!/*', '!/legacy/*'),
    });
  });

  // 【補足】形式が壊れた V1 投影（overrides 欠落、文字列、大文字小文字の重複、null）は
  // extension_store_corrupt で拒否し、state.json を作らず元の投影も変更しないことを確認する。
  // it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。%# はケース番号に置換される。
  it.each([
    { demo: {} },
    { demo: { overrides: '!/legacy/*' } },
    {
      Demo: { overrides: ['!/upper/*'] },
      demo: { overrides: ['!/lower/*'] },
    },
    null,
  ])('rejects a malformed live V1 projection %#', async (projection) => {
    const store = makeStore();
    const original = JSON.stringify(projection);
    await fsp.writeFile(enablementPath, original);

    await expect(
      store.setDefaultActivations(
        [{ id: 'cf'.repeat(32), name: 'demo' }],
        'disabled',
      ),
    ).rejects.toMatchObject({ code: 'extension_store_corrupt' });

    await expect(fsp.stat(statePath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fsp.readFile(enablementPath, 'utf8')).resolves.toBe(original);
  });

  // 【補足】V1 側で新しく行われたエントリ削除が、V2 に保存済みの残余（remainder）から復活させられないことを確認する。
  it('keeps a newer V1 removal from resurrecting a persisted remainder', async () => {
    const { store, identity } = newStore('ce'.repeat(32), 'declared');
    await writeProjection({ unrelated });
    const declared = await store.setDefaultActivations([identity], 'enabled');
    expect(declared.legacyProjectionRemainder).toEqual({ unrelated });
    await writeProjection({});
    await shiftProjectionMtime(10_000);

    const reconciled = await store.ensureInitialized([]);

    expect(reconciled.generation).toBe(declared.generation + 1);
    expect(reconciled.legacyProjectionRemainder).toBeUndefined();
    expect(await readProjection()).toEqual({});
  });

  // Expects `identity` to own the persisted `Future` rules while `unrelated`
  // stays in the remainder and the projection.
  // `identity` が永続化済みの `Future` ルールを所有し、`unrelated` は残余と投影に
  // そのまま残っていることを期待するアサーションヘルパー。
  const expectFutureAdopted = async (
    snapshot: ExtensionStoreSnapshot,
    identity: ExtensionIdentity,
  ) => {
    expect(snapshot.extensions[identity.id]).toMatchObject({
      name: identity.name,
      defaultActivation: 'enabled',
      workspaceOverrides: {},
      legacyPathRules: ['!/future/*'],
    });
    expect(snapshot.legacyProjectionRemainder).toEqual({ unrelated });
    expect(await readProjection()).toEqual({
      unrelated,
      [identity.name]: future,
    });
  };

  // 【補足】投影が state.json より古い（mtime 0）場合は V2 側の保存済み残余が正とされ、
  // 新しく発見された拡張（future）がその残余からルールを取り込むことを確認する。
  it('imports a persisted legacy remainder while repairing an older projection', async () => {
    const { store, identity: trigger } = newStore('c1'.repeat(32), 'trigger');
    const discovered = { id: 'c2'.repeat(32), name: 'future' };
    await writeProjection({ Future: future, unrelated });
    const declared = await store.setDefaultActivations([trigger], 'enabled');
    await writeProjection({});
    await fsp.utimes(enablementPath, new Date(0), new Date(0));

    const snapshot = await store.ensureInitialized([discovered]);

    expect(snapshot.generation).toBe(declared.generation + 1);
    await expectFutureAdopted(snapshot, discovered);
  });

  // 【補足】投影が state.json より古い場合、一括変更中も V2 の残余が権威（authoritative）として保持されることを確認する。
  it('preserves an authoritative V2 remainder during a batch mutation', async () => {
    const { store, identity: trigger } = newStore('c3'.repeat(32), 'trigger');
    const remainder = { future, unrelated };
    await writeProjection(remainder);
    const declared = await store.setDefaultActivations([trigger], 'enabled');
    await writeProjection({ unrelated });
    await shiftProjectionMtime(-10_000);

    const updated = await store.setDefaultActivations([trigger], 'disabled');

    expect(updated.generation).toBe(declared.generation + 1);
    expect(updated.legacyProjectionRemainder).toEqual(remainder);
    expect(await readProjection()).toEqual({
      ...remainder,
      [trigger.name]: rules('!/*'),
    });
  });

  // 【補足】投影が state.json より新しい場合、一括変更の際に V1 の新しいルールを取り込むことを確認する。
  it('imports a newer V1 rule during a batch mutation', async () => {
    const { store, identity, initial } = await initStore('c4'.repeat(32));
    await writeProjection({ demo: rules('!/legacy/*'), future });
    await shiftProjectionMtime(10_000);

    const updated = await store.setDefaultActivations([identity], 'disabled');

    expect(updated.generation).toBe(initial.generation + 1);
    expect(updated.extensions[identity.id]).toMatchObject({
      defaultActivation: 'disabled',
      legacyPathRules: ['!/legacy/*'],
    });
    expect(updated.legacyProjectionRemainder).toEqual({ future });
    expect(await readProjection()).toEqual({
      demo: rules('!/*', '!/legacy/*'),
      future,
    });
  });

  // 【補足】単数形の有効化変更（setDefaultActivation）はインストール済みの拡張にのみ許され、宣言のみのエントリには拒否されることを確認する。
  it('keeps singular activation mutations installed-only', async () => {
    const { store, identity } = newStore('bd'.repeat(32), 'declared');
    const declared = await store.setDefaultActivations([identity], 'disabled');

    await expect(
      store.setDefaultActivation(identity, 'enabled'),
    ).rejects.toMatchObject({ code: 'extension_conflict' });

    expect(await store.readSnapshot()).toEqual(declared);
  });

  // 【補足】空の一括操作は拒否され、state.json を作らない（V1 投影を V2 に実体化しない）ことを確認する。
  it('rejects an empty batch without materializing store state', async () => {
    const legacy = { demo: rules('!/work/*', '/work/enabled/*') };
    await writeProjection(legacy);
    const store = makeStore();

    await expect(store.setDefaultActivations([], 'disabled')).rejects.toThrow(
      'At least one extension identity is required.',
    );

    expect(fs.existsSync(statePath)).toBe(false);
    expect(await readProjection()).toEqual(legacy);
  });

  // 【補足】拡張 ID の算出式が変わって同名の拡張が新しい ID で現れた場合、孤立した旧 ID のポリシー
  // （既定の無効化・ワークスペース上書き）を新しい ID へ付け替える（re-key）ことを確認する。
  it('re-keys a policy to a new id for the same name after an id-formula change', async () => {
    const { store, identity } = await initStore('a'.repeat(64), 'dotnet');
    const newId = 'b'.repeat(64);
    await store.setDefaultActivation(identity, 'disabled');
    await store.setWorkspaceActivation(identity, workspacePath('a'), 'enabled');

    const snapshot = await store.ensureInitialized([
      { id: newId, name: 'dotnet' },
    ]);

    expect(snapshot.extensions[identity.id]).toBeUndefined();
    expect(snapshot.extensions[newId]).toMatchObject({
      name: 'dotnet',
      defaultActivation: 'disabled',
      workspaceOverrides: { [workspacePath('a')]: 'enabled' },
    });
  });

  // 【補足】大文字小文字だけ異なる名前（DotNet→dotnet）でも付け替えが行われ、保存名は新しい名前に正規化される一方、
  // 実ディレクトリ名は artifactDirectory（DotNet）として保持され、アンインストール時はそのディレクトリが削除されることを確認する。
  it('re-keys across a case mismatch and normalizes the stored name', async () => {
    const { store, identity: oldIdentity } = newStore('a'.repeat(64), 'DotNet');
    const newIdentity = { id: 'b'.repeat(64), name: 'dotnet' };
    await install(store, oldIdentity, { version: 'dotnet' });
    await store.setDefaultActivation(oldIdentity, 'disabled');

    const snapshot = await store.ensureInitialized([newIdentity]);

    expect(snapshot.extensions[oldIdentity.id]).toBeUndefined();
    expect(snapshot.extensions[newIdentity.id]).toMatchObject({
      name: 'dotnet',
      artifactDirectory: 'DotNet',
      defaultActivation: 'disabled',
    });

    hidePath(store, path.join(extensionsDir, 'dotnet'));
    const uninstalled = await uninstall(store, newIdentity);

    expect(uninstalled.extensions[newIdentity.id]).toBeUndefined();
    expect(fs.existsSync(path.join(extensionsDir, 'DotNet'))).toBe(false);
  });

  // 【補足】マニフェスト上の名前変更（before→after）を取り込む際、新名で宣言されていた有効化設定（disabled）を引き継ぎ、
  // 宣言エントリは削除され、ディレクトリ名は旧名のまま artifactDirectory に残ることを確認する。
  // アンインストールで旧名ディレクトリが消えることまで検証している。
  it('adopts a manifest rename and its declared activation', async () => {
    const { store, identity } = newStore('d1'.repeat(32), 'before');
    const declaration = { id: 'd2'.repeat(32), name: 'after' };
    const renamedIdentity = { id: identity.id, name: declaration.name };
    await install(store, identity, { version: 'before' });
    const declared = await store.setDefaultActivations(
      [declaration],
      'disabled',
    );

    const renamed = await store.ensureInitialized([renamedIdentity]);

    expect(renamed.generation).toBe(declared.generation + 1);
    expect(renamed.extensions[declaration.id]).toBeUndefined();
    expect(renamed.extensions[identity.id]).toMatchObject({
      name: 'after',
      artifactDirectory: 'before',
      defaultActivation: 'disabled',
    });
    expect(renamed.extensions[identity.id]?.declarationOnly).toBeUndefined();
    expect(renamed.extensions[identity.id]?.artifactGeneration).toBeDefined();
    expect(fs.existsSync(path.join(extensionsDir, 'before'))).toBe(true);
    expect(fs.existsSync(path.join(extensionsDir, 'after'))).toBe(false);
    expect(renamed.legacyProjectionRemainder).toBeUndefined();
    expect(await readProjection()).toEqual({ after: rules('!/*') });

    const activated = await store.setDefaultActivations(
      [renamedIdentity],
      'enabled',
    );
    expect(activated.extensions[identity.id]?.declarationOnly).toBeUndefined();

    const uninstalled = await uninstall(store, renamedIdentity);
    expect(uninstalled.extensions[identity.id]).toBeUndefined();
    expect(fs.existsSync(path.join(extensionsDir, 'before'))).toBe(false);
    expect(fs.existsSync(path.join(extensionsDir, 'after'))).toBe(false);
    expect((await store.ensureInitialized([])).extensions).toEqual({});
  });

  // 【補足】名前変更時、より新しい V1 投影に残っている旧名のエントリが削除され、無関係なエントリ（future）は残余として残ることを確認する。
  it('removes an obsolete old name from a newer V1 projection on rename', async () => {
    const { store, identity } = newStore('d3'.repeat(32), 'before');
    await install(store, identity, { version: 'before' });
    const disabled = await store.setDefaultActivation(identity, 'disabled');
    await writeProjection({ before: rules('!/*'), future });
    await shiftProjectionMtime(10_000);

    const renamed = await store.ensureInitialized([
      { id: identity.id, name: 'after' },
    ]);

    expect(renamed.generation).toBe(disabled.generation + 1);
    expect(renamed.extensions[identity.id]).toMatchObject({
      name: 'after',
      defaultActivation: 'disabled',
    });
    expect(renamed.legacyProjectionRemainder).toEqual({ future });
    expect(await readProjection()).toEqual({ after: rules('!/*'), future });
  });

  // 【補足】同名の兄弟プラグインが新規インストールされても、付け替えは孤立したポリシー 1 件だけに限られることを確認する。
  it('re-keys only the orphaned policy when a sibling plugin installs fresh', async () => {
    const store = makeStore();
    const repoOnlyId = 'a'.repeat(64);
    const dotnetId = 'b'.repeat(64);
    const dotnetTestId = 'c'.repeat(64);
    await store.ensureInitialized([{ id: repoOnlyId, name: 'dotnet' }]);

    const snapshot = await store.ensureInitialized([
      { id: dotnetId, name: 'dotnet' },
      { id: dotnetTestId, name: 'dotnet-test' },
    ]);

    expect(snapshot.extensions[repoOnlyId]).toBeUndefined();
    expect(snapshot.extensions[dotnetId]?.name).toBe('dotnet');
    expect(snapshot.extensions[dotnetTestId]?.name).toBe('dotnet-test');
  });

  // 【補足】別の読み込み済み拡張がまだ所有しているポリシーは付け替えの対象にならないことを確認する。
  it('does not re-key a policy still owned by another loaded extension', async () => {
    const { store, identity: demo } = await initStore('a'.repeat(64));
    const otherId = 'b'.repeat(64);

    const snapshot = await store.ensureInitialized([
      demo,
      { id: otherId, name: 'other' },
    ]);

    expect(snapshot.extensions[demo.id]?.name).toBe('demo');
    expect(snapshot.extensions[otherId]?.name).toBe('other');
  });

  // 【補足】legacy ルールに一致するワークスペースの上書きを解除する場合、単に削除すると legacy ルールの無効化が
  // 再び効いてしまうため、'inherit'（既定値を継承）というマスク値を書き込むことを確認する。
  it('uses an inherit mask when clearing an override matched by a legacy rule', async () => {
    await writeProjection({
      demo: rules(`!${legacyWorkspaceRule(workspacePath())}*`),
    });
    const { store, identity } = await initStore('c'.repeat(64));

    const snapshot = await store.clearWorkspaceActivation(
      identity,
      workspacePath('a'),
    );

    expect(snapshot.extensions[identity.id]?.workspaceOverrides).toEqual({
      [workspacePath('a')]: 'inherit',
    });
    expect(
      store.getActivation(snapshot, identity.id, 'demo', workspacePath('a')),
    ).toEqual({
      default: 'enabled',
      workspace: 'inherit',
      effective: 'enabled',
      source: 'default',
    });
  });

  // 【補足】独立した 2 つのストアインスタンスからの同時書き込みがロックで直列化され、どちらの更新も失われないことを確認する。
  it('serializes writes from independent store instances without losing updates', async () => {
    const { store: first, identity } = await initStore('d'.repeat(64));
    const second = makeStore();

    await Promise.all([
      first.setWorkspaceActivation(identity, workspacePath('a'), 'enabled'),
      second.setWorkspaceActivation(identity, workspacePath('b'), 'disabled'),
    ]);

    const snapshot = await first.readSnapshot();
    expect(snapshot.generation).toBe(2);
    expect(snapshot.extensions[identity.id]?.workspaceOverrides).toEqual({
      [workspacePath('a')]: 'enabled',
      [workspacePath('b')]: 'disabled',
    });
  });

  // 【補足】ロック解放（proper-lockfile の release）がエラーを報告しても、既にコミットされた結果は成功として返り、
  // ディスクにも反映されていることを確認する。lockfile.lock をスパイして release が例外を投げるようにしている。
  it('preserves a committed result when lock release reports an error', async () => {
    const { store, identity } = await initStore('d3'.repeat(32));
    const lock = lockfile.lock.bind(lockfile);
    const lockSpy = vi
      .spyOn(lockfile, 'lock')
      .mockImplementation(async (...args) => {
        const release = await lock(...args);
        return async () => {
          await release();
          throw new Error('release failed');
        };
      });

    try {
      await expect(
        store.setDefaultActivation(identity, 'disabled'),
      ).resolves.toMatchObject({ generation: 1 });
    } finally {
      lockSpy.mockRestore();
    }

    await expect(store.readSnapshot()).resolves.toMatchObject({
      generation: 1,
      extensions: {
        [identity.id]: { defaultActivation: 'disabled' },
      },
    });
  });

  // 【補足】ロックが「侵害（compromised）」された場合（ロックファイルの更新が途絶えた等）のハンドラが登録され、
  // 操作自体は完了することを確認する。mockCompromisedLock は test-utils の共通ヘルパー。
  it('registers a lock-compromised handler and completes when the store lock is compromised', async () => {
    const { store, identity } = newStore('d4'.repeat(32));
    const { lockSpy, getOnCompromised } = mockCompromisedLock();

    try {
      await expect(store.ensureInitialized([identity])).resolves.toMatchObject({
        generation: 0,
      });
      expect(getOnCompromised()).toBeTypeOf('function');
    } finally {
      lockSpy.mockRestore();
    }
  });

  // 【補足】同じ QWEN_HOME を共有する 2 つの Node プロセスからの同時変更が直列化されることを確認する。
  // 子プロセスは tsx ローダー経由で TypeScript ソース（extension-store.ts）を直接読み込み、ストアに書き込む。
  it('serializes mutations from two Node processes sharing QWEN_HOME', async () => {
    const { store, identity } = await initStore('d2'.repeat(32));
    const moduleUrl = new URL('./extension-store.ts', import.meta.url).href;
    const runChild = async (workspacePath: string, activation: string) => {
      const source = `
        import { ExtensionStore } from ${JSON.stringify(moduleUrl)};
        const store = new ExtensionStore(${JSON.stringify({ extensionsDir, storeDir, enablementPath })});
        await store.setWorkspaceActivation(
          ${JSON.stringify(identity)},
          ${JSON.stringify(workspacePath)},
          ${JSON.stringify(activation)},
        );
      `;
      await new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '--eval', source],
          { cwd: process.cwd(), stdio: ['ignore', 'ignore', 'pipe'] },
        );
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`child exited ${code}: ${stderr}`));
        });
      });
    };

    await Promise.all([
      runChild(workspacePath('process-a'), 'enabled'),
      runChild(workspacePath('process-b'), 'disabled'),
    ]);

    const snapshot = await store.readSnapshot();
    expect(snapshot.generation).toBe(2);
    expect(snapshot.extensions[identity.id]?.workspaceOverrides).toEqual({
      [workspacePath('process-a')]: 'enabled',
      [workspacePath('process-b')]: 'disabled',
    });
  });

  // 【補足】readConsistent() で一貫した成果物スナップショットを読んでいる間は、変更のコミットが待たされることを確認する。
  // readGate という手動で resolve する Promise を使い、読み取り処理を途中で止めた状態を作っている。
  it('holds mutation commits while a consistent artifact snapshot is read', async () => {
    const { store, identity } = await initStore('d3'.repeat(32));
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let readStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    const reading = store.readConsistent(async () => {
      readStarted();
      await readGate;
      return { value: 'complete-artifact-scan', extensions: [identity] };
    });
    await started;
    let mutationSettled = false;
    const mutation = store
      .setDefaultActivation(identity, 'disabled')
      .finally(() => {
        mutationSettled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mutationSettled).toBe(false);

    releaseRead();
    await expect(reading).resolves.toMatchObject({
      value: 'complete-artifact-scan',
      snapshot: { generation: 0 },
    });
    await expect(mutation).resolves.toMatchObject({ generation: 1 });
  });

  // 【補足】シンボリックリンク経由のワークスペースパスと実パスが、同じキー（realpath）で保存・判定されることを確認する。
  it.runIf(process.platform !== 'win32')(
    'uses one workspace key for symlink and real paths',
    async () => {
      const { store, identity } = await initStore('d1'.repeat(32));
      const realWorkspace = path.join(root, 'real-workspace');
      const linkedWorkspace = path.join(root, 'linked-workspace');
      await fsp.mkdir(realWorkspace);
      await fsp.symlink(realWorkspace, linkedWorkspace);

      const snapshot = await store.setWorkspaceActivation(
        identity,
        linkedWorkspace,
        'disabled',
      );

      expect(snapshot.extensions[identity.id]?.workspaceOverrides).toEqual({
        [fs.realpathSync.native(realWorkspace)]: 'disabled',
      });
      expect(
        store.getActivation(snapshot, identity.id, 'demo', realWorkspace),
      ).toMatchObject({
        effective: 'disabled',
        source: 'workspace_override',
      });
    },
  );

  // 【補足】legacy ルールがシンボリックリンクのパスで書かれていても、正規化パスと突き合わせて正しく判定されることを確認する。
  it.runIf(process.platform !== 'win32')(
    'matches legacy rules against symlink and canonical workspace paths',
    async () => {
      const real = path.join(root, 'legacy-real-workspace');
      const linked = path.join(root, 'legacy-linked-workspace');
      await fsp.mkdir(real);
      await fsp.symlink(real, linked);
      await writeProjection({ demo: rules(`!${linked}/*`) });
      const { store, identity, initial } = await initStore('d2'.repeat(32));
      const expectActivation = (
        snapshot: ExtensionStoreSnapshot,
        effective: string,
        source: string,
      ) =>
        expect(
          store.getActivation(snapshot, identity.id, identity.name, linked),
        ).toMatchObject({ effective, source });

      expectActivation(initial, 'disabled', 'legacy_path_rule');

      let snapshot = await store.setWorkspaceActivation(
        identity,
        linked,
        'enabled',
      );
      expectActivation(snapshot, 'enabled', 'workspace_override');

      snapshot = await store.clearWorkspaceActivation(identity, linked);
      expectActivation(snapshot, 'enabled', 'default');
    },
  );

  // Initializes 'demo', disables it with one enabled workspace, and returns
  // the rules the V1 projection then holds for it.
  // `demo` を初期化し、1 つのワークスペースだけ有効にした状態で無効化し、
  // その時点で V1 投影が保持しているルールを返すヘルパー。
  const projectedOverrides = async (id: string) => {
    const { store, identity } = await initStore(id);
    await store.setDefaultActivation(identity, 'disabled');
    await store.setWorkspaceActivation(identity, workspacePath('a'), 'enabled');
    return (await readProjection())['demo']?.overrides;
  };

  // 【補足】ポリシー変更のたびに V1 投影が書き出されることを確認する（`!/*` で既定無効、ワークスペース a のみ有効）。
  it('writes a V1 projection after every policy mutation', async () => {
    expect(await projectedOverrides('e'.repeat(64))).toEqual([
      '!/*',
      legacyWorkspaceRule(workspacePath('a')),
    ]);
  });

  it.runIf(process.platform !== 'win32')(
    'writes the V1 projection in the exact legacy literal format',
    async () => {
      // `legacyWorkspaceRule` builds both fixture and expectation in the
      // cross-platform tests, so a change to the real V1 format could move
      // both sides and still pass. Pin the literals on a stable POSIX path.
      // `legacyWorkspaceRule` はクロスプラットフォームのテストでフィクスチャと期待値の両方を組み立てるため、
      // 本物の V1 形式が変わっても両側が一緒に動いてテストが通ってしまう可能性がある。安定した POSIX パスでリテラル値を固定する。
      expect(await projectedOverrides('f'.repeat(64))).toEqual([
        '!/*',
        '/workspace/a/',
      ]);
    },
  );

  // 【補足】state.json より古い V1 投影は、世代番号を変えずに（新しいコミットを作らずに）書き直して修復されることを確認する。
  it('repairs an older V1 projection without changing generation', async () => {
    const { store, identity } = await initStore('e1'.repeat(32));
    const changed = await store.setDefaultActivation(identity, 'disabled');
    await writeProjection({});
    await shiftProjectionMtime(-1_000);

    const repaired = await store.ensureInitialized([identity]);

    expect(repaired.generation).toBe(changed.generation);
    expect(await readProjection()).toEqual({ demo: rules('!/*') });
  });

  // 【補足】state.json と内容の異なる V1 投影の mtime が等しい場合、どちらが新しいか判定できないため、
  // 推測で上書きせず ExtensionStoreCorruptError で失敗する（fail closed）ことを確認する。
  it('fails closed when state and a different V1 projection have equal mtimes', async () => {
    const { store, identity } = await initStore('e6'.repeat(32));
    await store.setDefaultActivation(identity, 'disabled');
    await writeProjection({});
    const sameTime = new Date(Math.floor(Date.now() / 1_000) * 1_000);
    await Promise.all([
      fsp.utimes(statePath, sameTime, sameTime),
      fsp.utimes(enablementPath, sameTime, sameTime),
    ]);

    await expect(store.ensureInitialized([identity])).rejects.toBeInstanceOf(
      ExtensionStoreCorruptError,
    );
    expect(await readProjection()).toEqual({});
  });

  // 【補足】古い V1 投影の修復に失敗しても（投影パスがディレクトリに置き換えられた等）、
  // V2 状態の読み取りは引き続きできることを確認する。
  it('keeps V2 reads available when an older V1 projection cannot be repaired', async () => {
    const { store, identity } = await initStore('e5'.repeat(32));
    const changed = await store.setDefaultActivation(identity, 'disabled');
    await writeProjection({});
    const older = await shiftProjectionMtime(-1_000);

    const projectionAgeSpy = vi
      .spyOn(
        store as unknown as {
          legacyProjectionIsNewerThanState(): Promise<boolean>;
        },
        'legacyProjectionIsNewerThanState',
      )
      .mockImplementationOnce(async () => {
        await fsp.rm(enablementPath);
        await fsp.mkdir(enablementPath);
        return false;
      });
    try {
      const readable = await store.ensureInitialized([identity]);
      expect(readable).toEqual(changed);
      expect((await fsp.stat(enablementPath)).isDirectory()).toBe(true);
    } finally {
      projectionAgeSpy.mockRestore();
    }

    await fsp.rm(enablementPath, { recursive: true });
    await writeProjection({});
    await fsp.utimes(enablementPath, older, older);
    await store.ensureInitialized([identity]);
    expect(await readProjection()).toEqual({ demo: rules('!/*') });
  });

  // 【補足】state.json より新しい V1 投影（古いバージョンの qwen が書いた＝ダウングレード後の書き込み）を
  // 新しい世代として取り込み、legacyPathRules に反映することを確認する。
  it('imports a newer V1 projection as a sequential downgrade write', async () => {
    const { store, identity } = await initStore('e2'.repeat(32));
    await writeNewerProjection({ demo: rules('!/workspace/*') });

    const imported = await store.ensureInitialized([identity]);

    expect(imported.generation).toBe(1);
    expect(imported.extensions[identity.id]?.legacyPathRules).toEqual([
      '!/workspace/*',
    ]);
  });

  // 【補足】新しい V1 書き手が追加した未知のエントリ（future）が残余として保持され、投影にも残ることを確認する。
  it('preserves an unknown entry added by a newer V1 writer', async () => {
    const { store, identity, initial } = await initStore('e4'.repeat(32));
    const projection = { future: rules('/workspace/future') };
    await writeNewerProjection(projection);

    const imported = await store.ensureInitialized([identity]);

    expect(imported.generation).toBe(initial.generation + 1);
    expect(imported.legacyProjectionRemainder).toEqual(projection);
    expect(await readProjection()).toEqual(projection);
  });

  // 【補足】古い V1 投影を修復する際に新しく発見された拡張もマージされ、
  // 古い投影の無関係なルール（stale）がその拡張へ取り込まれないことを確認する。
  it('merges newly discovered extensions while repairing an older V1 projection', async () => {
    const store = makeStore();
    const [first, second] = firstAndSecond('e8', 'e9');
    const initialized = await store.ensureInitialized([first]);
    await writeProjection({ stale: rules('!/workspace/*') });
    await fsp.utimes(enablementPath, new Date(0), new Date(0));

    const repaired = await store.ensureInitialized([first, second]);

    expect(repaired.generation).toBe(initialized.generation + 1);
    expect(repaired.extensions[second.id]).toMatchObject({
      name: second.name,
      defaultActivation: 'enabled',
      workspaceOverrides: {},
    });
    expect(repaired.extensions[second.id]?.legacyPathRules).toBeUndefined();
  });

  // 【補足】ダウングレード側の書き込みを取り込んでも、インストール済み成果物の artifactGeneration は保持されることを確認する。
  it('preserves artifact generation across a sequential downgrade write', async () => {
    const { store, identity } = newStore('e3'.repeat(32));
    const installed = await install(store, identity, { version: 'one' });
    await writeNewerProjection({ demo: rules('!/workspace/*') });

    const imported = await store.ensureInitialized([identity]);

    expect(imported.extensions[identity.id]?.artifactGeneration).toBe(
      installed.extensions[identity.id]?.artifactGeneration,
    );
    expect(imported.extensions[identity.id]).toMatchObject({
      defaultActivation: 'enabled',
      workspaceOverrides: {},
      legacyPathRules: ['!/workspace/*'],
    });
  });

  // Gives 'demo' a V2 policy, lets a newer V1 writer replace its rules with
  // `overrides`, and returns the re-initialized policy.
  // `demo` に V2 ポリシーを与え、新しい V1 書き手がそのルールを `overrides` で置き換えた後、
  // 再初期化したポリシーを返すヘルパー。
  const policyAfterDowngrade = async (id: string, overrides: string[]) => {
    const { store, identity } = await initStore(id);
    await store.setDefaultActivation(identity, 'disabled');
    await store.setWorkspaceActivation(
      identity,
      workspacePath('enabled'),
      'enabled',
    );
    await writeNewerProjection({ demo: { overrides } });
    return (await store.ensureInitialized([identity])).extensions[id];
  };

  // 【補足】ダウングレード側の書き込みを取り込んでも、V2 の既定無効化とワークスペース上書きは保持されることを確認する。
  it('preserves V2 activation policy across a sequential downgrade write', async () => {
    expect(
      await policyAfterDowngrade('e4'.repeat(32), ['!/workspace/legacy/*']),
    ).toMatchObject({
      defaultActivation: 'disabled',
      workspaceOverrides: { [workspacePath('enabled')]: 'enabled' },
      legacyPathRules: ['!/workspace/legacy/*'],
    });
  });

  // 【補足】V1 投影には V2 から生成したルール（`!/*` やワークスペースのルール）も書き出されているため、
  // それらを legacy ルールとして二重に取り込まず、本当に V1 側で追加されたルールだけを取り込むことを確認する。
  it('does not import generated V2 rules as legacy rules', async () => {
    const imported = await policyAfterDowngrade('e5'.repeat(32), [
      '!/*',
      legacyWorkspaceRule(workspacePath('enabled')),
      '!/workspace/legacy/*',
    ]);

    expect(imported?.legacyPathRules).toEqual(['!/workspace/legacy/*']);
  });

  // 【補足】V1 で V2 と逆向きのワークスペースルールが書かれた場合、legacy ルールではなく構造化されたワークスペース上書きとして取り込むことを確認する。
  it('imports an opposite V1 workspace rule into structured activation', async () => {
    const { store, identity } = await initStore('ea'.repeat(32));
    const projection = {
      demo: rules(`!${legacyWorkspaceRule(workspacePath())}`),
    };
    await store.setWorkspaceActivation(identity, workspacePath(), 'enabled');
    await writeNewerProjection(projection);

    const imported = await store.ensureInitialized([identity]);

    expect(imported.extensions[identity.id]).toMatchObject({
      workspaceOverrides: { [workspacePath()]: 'disabled' },
    });
    expect(imported.extensions[identity.id]?.legacyPathRules).toBeUndefined();
    expect(await readProjection()).toEqual(projection);
  });

  // 【補足】部分的な更新（一部の拡張だけを渡した ensureInitialized）でも、渡されなかった拡張の新しい V1 ルールも取り込まれることを確認する。
  it('imports newer V1 rules for policies omitted from a partial refresh', async () => {
    const store = makeStore();
    const [first, second] = firstAndSecond('e6', 'e7');
    await store.ensureInitialized([first, second]);
    await writeNewerProjection({
      first: rules('!/workspace/first/*'),
      second: rules('!/workspace/second/*'),
    });

    const imported = await store.ensureInitialized([first]);

    expect(imported.extensions[first.id]?.legacyPathRules).toEqual([
      '!/workspace/first/*',
    ]);
    expect(imported.extensions[second.id]?.legacyPathRules).toEqual([
      '!/workspace/second/*',
    ]);
  });

  // 【補足】V2 の state.json が壊れている場合は推測で作り直さず ExtensionStoreCorruptError で失敗し、ファイルも消さないことを確認する。
  it('fails closed when the V2 state is corrupt', async () => {
    await fsp.mkdir(storeDir, { recursive: true });
    await fsp.writeFile(statePath, '{not-json');
    const store = makeStore();

    await expect(store.readSnapshot()).rejects.toBeInstanceOf(
      ExtensionStoreCorruptError,
    );
    expect(fs.existsSync(statePath)).toBe(true);
  });

  // 【補足】state.json の artifactDirectory が '.'（extensions ルートそのもの）を指すような不正な状態では、
  // アンインストールで extensions ディレクトリ全体を消してしまわないよう、破損として拒否することを確認する（安全装置）。
  it('rejects an artifact directory that resolves to the extensions root', async () => {
    const identity = { id: 'ee'.repeat(32), name: 'demo' };
    const unrelatedDir = path.join(extensionsDir, 'unrelated');
    const sentinel = path.join(extensionsDir, 'sentinel');
    await fsp.mkdir(path.join(extensionsDir, identity.name), {
      recursive: true,
    });
    await fsp.mkdir(unrelatedDir);
    await fsp.writeFile(sentinel, 'keep');
    await fsp.mkdir(storeDir, { recursive: true });
    await fsp.writeFile(
      statePath,
      JSON.stringify({
        version: 2,
        generation: 1,
        legacyProjectionHash: '0'.repeat(64),
        extensions: {
          [identity.id]: {
            name: identity.name,
            artifactDirectory: '.',
            artifactGeneration: 1,
            defaultActivation: 'enabled',
            workspaceOverrides: {},
          },
        },
      }),
    );
    const store = makeStore();

    await expect(uninstall(store, identity)).rejects.toBeInstanceOf(
      ExtensionStoreCorruptError,
    );
    expect(fs.existsSync(path.join(extensionsDir, identity.name))).toBe(true);
    expect(fs.existsSync(unrelatedDir)).toBe(true);
    expect(fs.existsSync(sentinel)).toBe(true);
  });

  // 【補足】インストール操作で成果物（ステージング→インストール先への移動）と初期有効化（ワークスペーススコープ）が
  // 同じ世代で一緒にコミットされ、ステージングディレクトリが片付けられることを確認する。
  it('commits an installed artifact and its initial activation together', async () => {
    const { store, identity } = newStore('f'.repeat(64));
    const staging = await stage(store);

    const snapshot = await store.commitArtifact({
      operation: 'install',
      identity,
      stagingDirectory: staging,
      destinationDirectory: path.join(extensionsDir, 'demo'),
      initialActivation: {
        scope: 'workspace',
        workspacePath: workspacePath('a'),
      },
    });

    expect(snapshot.generation).toBe(1);
    expect(snapshot.extensions[identity.id]).toMatchObject({
      artifactGeneration: 1,
      defaultActivation: 'disabled',
      workspaceOverrides: { [workspacePath('a')]: 'enabled' },
    });
    await expect(
      fsp.readFile(
        path.join(extensionsDir, 'demo', 'qwen-extension.json'),
        'utf8',
      ),
    ).resolves.toBe('{}');
    expect(fs.existsSync(staging)).toBe(false);
  });

  // 【補足】宣言のみのエントリをインストールで昇格（promote）しても、宣言時の有効化ポリシーは置き換えられないことを確認する。
  it('promotes a declaration without replacing its activation policy', async () => {
    const { store, identity } = newStore('f1'.repeat(32));
    const declared = await store.setDefaultActivations([identity], 'disabled');
    await store.setWorkspaceActivations(
      [identity],
      workspacePath('enabled'),
      'enabled',
    );

    const installed = await install(store, identity);

    expect(installed.generation).toBe(declared.generation + 2);
    expect(installed.extensions[identity.id]).toEqual({
      name: identity.name,
      artifactGeneration: installed.generation,
      defaultActivation: 'disabled',
      workspaceOverrides: { [workspacePath('enabled')]: 'enabled' },
    });
  });

  // 【補足】通常のインストール時に、保存済み legacy 残余のうち名前が一致するルール（Future）が移行されることを確認する。
  it('migrates matching persisted legacy rules during a normal install', async () => {
    const { store, identity: trigger } = newStore('f8'.repeat(32), 'trigger');
    const installedIdentity = { id: 'f9'.repeat(32), name: 'future' };
    await writeProjection({ Future: future, unrelated });
    await store.setDefaultActivations([trigger], 'enabled');

    const installed = await install(store, installedIdentity);

    await expectFutureAdopted(installed, installedIdentity);
  });

  // 【補足】最初の初期化時に見つかった未知の legacy ルールは残余として保持され、その拡張がインストールされた時点で移されることを確認する。
  it('preserves unknown legacy rules from first initialization until install', async () => {
    const futureIdentity = { id: 'e9'.repeat(32), name: 'future' };
    await writeProjection({ installed: rules('!/installed/*'), future });

    const { store, initial } = await initStore('e8'.repeat(32), 'installed');

    expect(initial.legacyProjectionRemainder).toEqual({ future });
    expect(await readProjection()).toEqual({
      future,
      installed: rules('!/installed/*'),
    });

    const snapshot = await install(store, futureIdentity);

    expect(snapshot.extensions[futureIdentity.id]?.legacyPathRules).toEqual([
      '!/future/*',
    ]);
    expect(snapshot.legacyProjectionRemainder).toBeUndefined();
  });

  // Declares `declared` disabled, discovers `discovered`, and expects the
  // promoted policy to keep that activation. With `reinstall`, the artifact
  // directory exists during discovery, then disappears, and a reinstall must
  // keep the policy and drop the preserve marker.
  // `declared` を無効として宣言し、`discovered` を発見させ、昇格したポリシーがその有効化を保つことを期待する。
  // `reinstall` が真なら、発見時には成果物ディレクトリが存在し、その後消え、再インストールでポリシーを保ちつつ
  // 保持マーカー（preserveActivationOnNextInstall）が外れなければならない。
  const promote = async (
    declared: ExtensionIdentity,
    discovered: ExtensionIdentity,
    reinstall: boolean,
  ) => {
    const store = makeStore();
    const initial = await store.setDefaultActivations([declared], 'disabled');
    const destination = path.join(extensionsDir, discovered.name);
    if (reinstall) await fsp.mkdir(destination);

    const promoted = await store.ensureInitialized([discovered]);

    expect(promoted.generation).toBe(initial.generation + 1);
    expect(promoted.extensions[discovered.id]).toEqual({
      name: discovered.name,
      artifactGeneration: promoted.generation,
      preserveActivationOnNextInstall: true,
      defaultActivation: 'disabled',
      workspaceOverrides: {},
    });
    if (!reinstall) return promoted;

    await fsp.rm(destination, { recursive: true });
    const reinstalled = await install(store, discovered);

    expect(reinstalled.extensions[discovered.id]).toMatchObject({
      artifactGeneration: reinstalled.generation,
      defaultActivation: 'disabled',
    });
    expect(
      reinstalled.extensions[discovered.id]?.preserveActivationOnNextInstall,
    ).toBeUndefined();
    return promoted;
  };

  // 【補足】成果物トランザクションの外で（ディレクトリを直接置かれて）発見された宣言が昇格されることを確認する。
  it('promotes a declaration discovered outside the artifact transaction', async () => {
    const identity = { id: 'f7'.repeat(32), name: 'demo' };
    await promote(identity, identity, true);
  });

  // 【補足】渡された ID が暫定的なもの（未確定）の場合、同名（大文字小文字無視）の既存ポリシーが対象になることを確認する。
  it('targets an existing policy by name when the supplied id is provisional', async () => {
    const { store, identity, initial } = await initStore('f2'.repeat(32));

    const snapshot = await store.setDefaultActivations(
      [{ id: 'f4'.repeat(32), name: 'DEMO' }],
      'disabled',
    );

    expect(snapshot.generation).toBe(initial.generation + 1);
    expect(snapshot.extensions[identity.id]?.defaultActivation).toBe(
      'disabled',
    );
    expect(snapshot.extensions['f4'.repeat(32)]).toBeUndefined();
  });

  // 【補足】名前で明示された宣言が、発見された実際の ID に付け替えられることを確認する。
  it('re-keys an explicit name declaration to the discovered id', async () => {
    const declared = { id: 'f5'.repeat(32), name: 'demo' };
    const discovered = { id: 'f6'.repeat(32), name: 'demo' };

    const promoted = await promote(declared, discovered, true);

    expect(promoted.extensions[declared.id]).toBeUndefined();
  });

  // 【補足】発見された名前の大文字小文字だけが変わった場合も宣言が昇格されることを確認する。
  it('promotes a declaration when only the discovered name casing changes', async () => {
    const identity = { id: 'f7'.repeat(32), name: 'Demo' };
    await promote(identity, { id: identity.id, name: 'demo' }, false);
  });

  // 【補足】大文字小文字の名前変更後も、インストール済み拡張は元の成果物ディレクトリに紐づいたまま（宣言のみにならない）ことを確認する。
  it('keeps a case-renamed installed extension attached to its artifact', async () => {
    const { store, identity } = newStore('da'.repeat(32), 'Demo');
    await install(store, identity);

    const renamed = { ...identity, name: 'demo' };
    await store.ensureInitialized([renamed]);
    hidePath(store, path.join(extensionsDir, renamed.name));
    const toggled = await store.setDefaultActivations([renamed], 'disabled');

    expect(toggled.extensions[identity.id]).toMatchObject({
      name: renamed.name,
      defaultActivation: 'disabled',
      artifactGeneration: expect.any(Number),
    });
    expect(toggled.extensions[identity.id]?.declarationOnly).toBeUndefined();
  });

  // 【補足】state.json の書き込みが失敗し、さらにロールバックも失敗した場合、
  // 元のエラー（primaryError）が失われず呼び出し元に伝わることを確認する。private メソッドを spyOn で失敗させている。
  it('preserves the original error when rollback also fails', async () => {
    const { store, identity } = newStore('fa'.repeat(32));
    await store.ensureInitialized([]);
    const staging = await stage(store);
    const primaryError = new Error('state write failed');
    const rollbackError = new Error('rollback failed');
    const internals = store as unknown as {
      writeSnapshotUnlocked(snapshot: unknown): Promise<void>;
      rollbackJournal(journal: unknown): Promise<void>;
    };
    vi.spyOn(internals, 'writeSnapshotUnlocked').mockRejectedValueOnce(
      primaryError,
    );
    vi.spyOn(internals, 'rollbackJournal').mockRejectedValueOnce(rollbackError);

    const thrown = await store
      .commitArtifact({
        operation: 'install',
        identity,
        stagingDirectory: staging,
        destinationDirectory: path.join(extensionsDir, identity.name),
        initialActivation: { scope: 'user' },
      })
      .catch((error: unknown) => error);

    // 【補足】2 つのエラーは AggregateError にまとめられ、ジャーナルは残る（後で復旧できるようにする）。
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([
      primaryError,
      rollbackError,
    ]);
    const journals = await fsp.readdir(path.join(storeDir, 'transactions'));
    expect(journals.filter((name) => name.endsWith('.json'))).toHaveLength(1);
  });

  // 【補足】artifactGeneration（成果物の世代）は install/update のような成果物コミットでのみ変わり、
  // 有効化の変更では全体の generation だけが進むことを確認する。
  it('changes artifact generation only for artifact commits', async () => {
    const { store, identity } = newStore('91'.repeat(32));
    const installed = await install(store, identity, { version: 'one' });

    const activated = await store.setDefaultActivation(identity, 'disabled');
    expect(activated.generation).toBe(installed.generation + 1);
    expect(activated.extensions[identity.id]?.artifactGeneration).toBe(
      installed.generation,
    );

    const updated = await update(store, identity, 'two', installed.generation);
    expect(updated.extensions[identity.id]?.artifactGeneration).toBe(
      updated.generation,
    );
  });

  // 【補足】アンインストール後に有効化を変更しようとしても、ポリシーを再作成せず extension_conflict で拒否することを確認する。
  it('does not recreate activation policy after uninstall', async () => {
    const { store, identity } = newStore('97'.repeat(32));
    await install(store, identity, { version: 'one' });
    await uninstall(store, identity);

    await expect(
      store.setDefaultActivation(identity, 'disabled'),
    ).rejects.toMatchObject({ code: 'extension_conflict' });
    await expect(store.readSnapshot()).resolves.toMatchObject({
      extensions: {},
    });
  });

  // 【補足】既存の ID を別名でインストールしようとすると ExtensionConflictError で拒否し、既存成果物にも触れないことを確認する。
  it('rejects installing a renamed extension with an existing id', async () => {
    const store = makeStore();
    const id = '98'.repeat(32);
    const original = { id, name: 'original' };
    await install(store, original, { version: 'one' });

    await expect(
      install(store, { id, name: 'renamed' }, { version: 'two' }),
    ).rejects.toBeInstanceOf(ExtensionConflictError);
    await expect(readVersion(extensionsDir, original.name)).resolves.toBe(
      'one',
    );
    expect(fs.existsSync(path.join(extensionsDir, 'renamed'))).toBe(false);
  });

  // 【補足】準備済みの update が古い artifactGeneration を前提にしている（間に別の更新が入った）場合は
  // 楽観的排他制御により拒否され、成果物を置き換えないことを確認する。
  it('rejects a stale prepared update without replacing the artifact', async () => {
    const { store, identity } = newStore('92'.repeat(32));
    const installed = await install(store, identity, { version: 'one' });
    await update(store, identity, 'two', installed.generation);

    await expect(
      update(store, identity, 'stale', installed.generation),
    ).rejects.toBeInstanceOf(ExtensionConflictError);
    await expect(readVersion(extensionsDir, 'demo')).resolves.toBe('two');
  });

  // 【補足】別々の拡張に対する準備済み update は互いに干渉せず、どちらも適用（リベース）されることを確認する。
  it('rebases prepared updates for different artifacts', async () => {
    const store = makeStore();
    const [first, second] = firstAndSecond('95', '96');
    const firstInstalled = await install(store, first, { version: 'one' });
    const secondInstalled = await install(store, second, { version: 'one' });
    const firstUpdate = await prepareUpdate(store, first, 'first-updated');
    const secondUpdate = await prepareUpdate(store, second, 'second-updated');

    await firstUpdate(firstInstalled.extensions[first.id]!.artifactGeneration);
    await secondUpdate(
      secondInstalled.extensions[second.id]!.artifactGeneration,
    );

    await expect(readVersion(extensionsDir, first.name)).resolves.toBe(
      'first-updated',
    );
    await expect(readVersion(extensionsDir, second.name)).resolves.toBe(
      'second-updated',
    );
  });

  // 【補足】成果物ディレクトリが消えているのにポリシーだけ残っている場合、再インストールで古いポリシーを置き換える（既定に戻す）ことを確認する。
  it('replaces stale policy state when its artifact is absent', async () => {
    const { store, identity } = newStore('93'.repeat(32), 'existing-policy');
    const destination = path.join(extensionsDir, identity.name);
    await install(store, identity, {
      version: 'old artifact',
      initialActivation: {
        scope: 'workspace',
        workspacePath: workspacePath('a'),
      },
    });
    await fsp.rm(destination, { recursive: true });

    const snapshot = await install(store, identity, {
      version: 'new artifact',
    });

    expect(snapshot.extensions[identity.id]).toMatchObject({
      defaultActivation: 'enabled',
      workspaceOverrides: {},
    });
    await expect(readVersion(destination)).resolves.toBe('new artifact');
  });

  // 【補足】成果物が消えた後に一括操作で宣言された有効化は宣言のみのエントリとして保持され、
  // 再インストール時にその設定が引き継がれることを確認する。
  it('preserves batch activation declared after an artifact disappears', async () => {
    const { store, identity } = newStore('9b'.repeat(32), 'retained-policy');
    const disabled = workspacePath('disabled');
    await install(store, identity, { version: 'old artifact' });
    await fsp.rm(path.join(extensionsDir, identity.name), { recursive: true });
    const provisional = { id: '9c'.repeat(32), name: identity.name };

    await store.setDefaultActivations([provisional], 'disabled');
    const declared = await store.setWorkspaceActivations(
      [provisional],
      disabled,
      'disabled',
    );

    expect(declared.extensions[identity.id]).toMatchObject({
      name: identity.name,
      declarationOnly: true,
      defaultActivation: 'disabled',
      workspaceOverrides: { [disabled]: 'disabled' },
    });
    expect(
      declared.extensions[identity.id]?.artifactGeneration,
    ).toBeUndefined();

    const installed = await install(store, identity, {
      version: 'new artifact',
    });

    expect(installed.extensions[identity.id]).toEqual({
      name: identity.name,
      artifactGeneration: installed.generation,
      defaultActivation: 'disabled',
      workspaceOverrides: { [disabled]: 'disabled' },
    });
  });

  // 【補足】ディレクトリだけあって対応するポリシーが無い成果物の update は extension_conflict で拒否されることを確認する。
  it('rejects update when the artifact has no matching policy', async () => {
    const { store, identity } = newStore('94'.repeat(32), 'orphan-artifact');
    await fsp.mkdir(path.join(extensionsDir, identity.name), {
      recursive: true,
    });

    await expect(
      update(store, identity, 'new artifact', 0),
    ).rejects.toMatchObject({ code: 'extension_conflict' });
  });

  // 【補足】update で成果物がアトミックに置き換えられ、ワークスペースの有効化ポリシーは保持されることを確認する。
  it('atomically replaces an artifact while preserving activation policy', async () => {
    const { store, identity } = newStore('a1'.repeat(32));
    const destination = path.join(extensionsDir, 'demo');
    await mkdirWithVersion(destination, 'old');
    await store.ensureInitialized([identity]);
    await store.setWorkspaceActivation(
      identity,
      workspacePath('a'),
      'disabled',
    );

    const snapshot = await update(store, identity, 'new');

    expect(await readVersion(destination)).toBe('new');
    expect(snapshot.extensions[identity.id]?.workspaceOverrides).toEqual({
      [workspacePath('a')]: 'disabled',
    });
  });

  // 【補足】アンインストールで成果物ディレクトリが見えなくなり（移動・削除）、ポリシーも削除されることを確認する。
  it('moves an uninstalled artifact out of view before removing its policy', async () => {
    const { store, identity } = newStore('b1'.repeat(32));
    const destination = path.join(extensionsDir, 'demo');
    await mkdirWithVersion(destination, 'old');
    await store.ensureInitialized([identity]);

    const snapshot = await uninstall(store, identity);

    expect(fs.existsSync(destination)).toBe(false);
    expect(snapshot.extensions[identity.id]).toBeUndefined();
  });

  // 【補足】宣言のみ（未インストール）のエントリのアンインストールは拒否され、ポリシーは削除されないことを確認する。
  it('rejects uninstalling a declaration without deleting its policy', async () => {
    const { store, identity } = newStore('b5'.repeat(32), 'declared');
    const declared = await store.setDefaultActivations([identity], 'disabled');

    await expect(uninstall(store, identity)).rejects.toThrow(
      `Extension "${identity.name}" is not installed.`,
    );

    expect(await store.readSnapshot()).toEqual(declared);
  });

  // 【補足】成果物が既に無い状態での同時アンインストールが冪等に処理され、両方とも同じ結果を返すことを確認する。
  it('idempotently handles concurrent uninstalls when the artifact is absent', async () => {
    const { store, identity } = await initStore('b4'.repeat(32));

    const [uninstalled, repeated] = await Promise.all([
      uninstall(store, identity),
      uninstall(store, identity),
    ]);

    expect(uninstalled.extensions[identity.id]).toBeUndefined();
    expect(repeated).toEqual(uninstalled);
  });

  // 【補足】スナップショット内に名前が重複するエントリがあっても（手動で state.json を書き換えて作る）、ID 指定でアンインストールできることを確認する。
  it('allows uninstalling an extension from a snapshot with duplicate names', async () => {
    const { store, identity } = newStore('b2'.repeat(32));
    const duplicateId = 'b3'.repeat(32);
    await fsp.mkdir(path.join(extensionsDir, identity.name));
    const snapshot = await store.ensureInitialized([
      identity,
      { id: duplicateId, name: 'other' },
    ]);
    snapshot.extensions[duplicateId]!.name = identity.name;
    await fsp.writeFile(statePath, JSON.stringify(snapshot));

    const uninstalled = await uninstall(store, identity);

    expect(uninstalled.extensions[identity.id]).toBeUndefined();
    expect(uninstalled.extensions[duplicateId]?.name).toBe(identity.name);
  });

  // 【補足】コミット点（state.json の書き込み）より前の artifact_swapped 段階で中断したトランザクションは、
  // 次回の初期化時にロールバックされ（バックアップの old に戻る）、ジャーナルが削除されることを確認する。
  it('rolls back an artifact-swapped transaction before the commit point', async () => {
    const { store, identity, initial } = await initStore('c1'.repeat(32));
    const { destination, journal } = await fabricateUpdate(
      'recover-before-commit',
      'artifact_swapped',
      { ...initial, generation: 1 },
    );

    await store.ensureInitialized([identity]);

    expect(await readVersion(destination)).toBe('old');
    expect(fs.existsSync(journal)).toBe(false);
  });

  // 【補足】様々な段階で中断したジャーナル（prepared の install、artifact_swapped の install / uninstall）を植え付け、
  // 読み取り時にロールバックされて世代 0 のまま、ステージング・バックアップ・ジャーナルがすべて片付くことを確認する。
  // `as const` はリテラル型を保つための指定で、operation が string ではなく 'install' 型になる。$name はケース名に置換される。
  it.each([
    {
      name: 'prepared install',
      operation: 'install' as const,
      phase: 'prepared' as const,
      stagingExists: true,
    },
    {
      name: 'artifact-swapped install',
      operation: 'install' as const,
      phase: 'artifact_swapped' as const,
      destinationVersion: 'new',
    },
    {
      name: 'artifact-swapped uninstall',
      operation: 'uninstall' as const,
      phase: 'artifact_swapped' as const,
      backupVersion: 'old',
      expectedDestinationVersion: 'old',
    },
  ])('rolls back a fabricated $name journal', async (scenario) => {
    const { store, identity, initial } = await initStore('c4'.repeat(32));
    const transactionId = scenario.name.replaceAll(' ', '-');
    const destination = path.join(extensionsDir, identity.name);
    const staging = path.join(storeDir, 'staging', transactionId);
    const backup = path.join(storeDir, 'rollback', transactionId);
    if (scenario.stagingExists) await mkdirWithVersion(staging, 'staged');
    if (scenario.destinationVersion) {
      await mkdirWithVersion(destination, scenario.destinationVersion);
    }
    if (scenario.backupVersion) {
      await mkdirWithVersion(backup, scenario.backupVersion);
    }
    await writeJournal(transactionId, {
      operation: scenario.operation,
      phase: scenario.phase,
      destinationDirectory: destination,
      ...(scenario.operation === 'install'
        ? { stagingDirectory: staging }
        : {}),
      backupDirectory: backup,
      targetSnapshot: { ...initial, generation: 1 },
    });

    const recovered = await store.readSnapshot();

    expect(recovered.generation).toBe(0);
    if (scenario.expectedDestinationVersion) {
      await expect(readVersion(destination)).resolves.toBe(
        scenario.expectedDestinationVersion,
      );
    } else {
      expect(fs.existsSync(destination)).toBe(false);
    }
    expect(fs.existsSync(staging)).toBe(false);
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(journalPath(transactionId))).toBe(false);
  });

  // 【補足】スナップショットを読む前に artifact_swapped の中断トランザクションが復旧（ロールバック）されることを確認する。
  it('recovers an artifact-swapped transaction before reading a snapshot', async () => {
    const { store, initial } = await initStore('c2'.repeat(32));
    const { destination, journal } = await fabricateUpdate(
      'recover-before-read',
      'artifact_swapped',
      { ...initial, generation: 1 },
    );

    const snapshot = await store.readSnapshot();

    expect(snapshot.generation).toBe(0);
    expect(await readVersion(destination)).toBe('old');
    expect(fs.existsSync(journal)).toBe(false);
  });

  // 【補足】ジャーナルの段階は artifact_swapped のままでも、state.json が既に目標世代に達していれば
  // コミット済みとみなして新しい成果物を残し、後片付けだけ行うことを確認する（ジャーナル更新前にクラッシュしたケース）。
  it('keeps an artifact when state reached the target generation before the journal phase', async () => {
    const { store, initial } = await initStore('c3'.repeat(32));
    const targetSnapshot = { ...initial, generation: 1 };
    const { destination, backup, journal } = await fabricateUpdate(
      'recover-after-state-write',
      'artifact_swapped',
      targetSnapshot,
    );
    await fsp.writeFile(statePath, JSON.stringify(targetSnapshot));

    const recovered = await store.readSnapshot();

    expect(recovered.generation).toBe(1);
    expect(await readVersion(destination)).toBe('new');
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(journal)).toBe(false);
  });

  // 【補足】state_committed 段階で中断したトランザクションは、後片付け（バックアップとジャーナルの削除）だけが完了されることを確認する。
  it('finishes cleanup after a committed transaction', async () => {
    const { store, identity } = await initStore('d1'.repeat(32));
    const { destination, backup, journal } = await fabricateUpdate(
      'recover-after-commit',
      'state_committed',
      await store.setDefaultActivation(identity, 'disabled'),
    );

    await store.ensureInitialized([identity]);

    expect(await readVersion(destination)).toBe('new');
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(journal)).toBe(false);
  });

  // 【補足】コミット済みトランザクションの後片付け（バックアップ削除）が失敗しても、読み取りや変更はブロックされず、
  // ジャーナルが残って後で再試行され、障害が解消されれば片付くことを確認する。
  it('keeps committed cleanup failures from blocking store operations', async () => {
    const { store, identity } = await initStore('d2'.repeat(32));
    const { backup, journal } = await fabricateUpdate(
      'recover-cleanup-failure',
      'state_committed',
      await store.setDefaultActivation(identity, 'disabled'),
      false,
    );
    const rm = fsp.rm.bind(fsp);
    const rmSpy = vi
      .spyOn(fsp, 'rm')
      .mockImplementation(async (target, opts) => {
        // The fault covers both names the backup can be removed under: the
        // teardown demotes it to `.partial` before deleting.
        // 障害は、バックアップが削除されうる両方の名前を対象にする: 後片付けは削除前にバックアップを `.partial` に降格（リネーム）するため。
        if (target === backup || String(target) === `${backup}.partial`) {
          throw new Error('cleanup denied');
        }
        return await rm(target, opts);
      });

    try {
      await expect(store.readSnapshot()).resolves.toMatchObject({
        generation: 1,
      });
      await expect(
        store.setDefaultActivation(identity, 'enabled'),
      ).resolves.toMatchObject({ generation: 2 });
      expect(fs.existsSync(journal)).toBe(true);
    } finally {
      rmSpy.mockRestore();
    }

    await store.readSnapshot();
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(journal)).toBe(false);
  });

  // 【補足】壊れたジャーナルは .corrupt- 付きで隔離（quarantine）され、ストアの処理はそのまま続行できることを確認する。
  it('quarantines a corrupt transaction journal and continues', async () => {
    const { store, identity } = await initStore('d4'.repeat(32));
    const journal = journalPath('corrupt');
    await fsp.writeFile(journal, '{not-json');

    await expect(store.readSnapshot()).resolves.toMatchObject({
      generation: 0,
    });
    await expect(
      store.setDefaultActivation(identity, 'disabled'),
    ).resolves.toMatchObject({ generation: 1 });
    expect(fs.existsSync(journal)).toBe(false);
    expect(await readQuarantinedJournal(journal)).toBe('{not-json');
  });

  // 【補足】state.json の破損からの復旧（state.previous.json への巻き戻し）と同時に、
  // 壊れたジャーナルも隔離されることを確認する。
  it('quarantines a corrupt journal while recovering corrupt state', async () => {
    const { store, identity } = await initStore('d6'.repeat(32));
    await store.setDefaultActivation(identity, 'disabled');
    await fsp.writeFile(statePath, '{not-json');
    const journal = journalPath('corrupt');
    await fsp.writeFile(journal, '{also-not-json');

    await expect(store.readSnapshot()).resolves.toMatchObject({
      generation: 0,
      extensions: {
        [identity.id]: { defaultActivation: 'enabled' },
      },
    });
    expect(fs.existsSync(journal)).toBe(false);
    expect(await readQuarantinedJournal(journal)).toBe('{also-not-json');
  });

  // 【補足】ジャーナルに記録された destination / backup / staging のパスがストア外を指す、
  // あるいはファイル名とジャーナル内の transactionId が食い違う「悪意ある（hostile）」ジャーナルは、
  // 復旧処理で信用して触らず（外部の sentinel ファイルは無傷）、隔離されることを確認する。パストラバーサル対策の検証。
  it.each(['destination', 'backup', 'staging', 'transaction-id'] as const)(
    'quarantines a journal with a hostile %s path',
    async (kind) => {
      const { store, identity, initial } = await initStore('d5'.repeat(32));
      const transactionId = `hostile-${kind}`;
      const recordedId =
        kind === 'transaction-id' ? 'different-id' : transactionId;
      const outside = path.join(root, 'outside');
      const sentinel = path.join(outside, 'sentinel');
      await fsp.mkdir(outside);
      await fsp.writeFile(sentinel, 'preserve');
      const journal = journalPath(transactionId);
      const safe = {
        destination: path.join(extensionsDir, identity.name),
        staging: path.join(storeDir, 'staging', transactionId),
        backup: path.join(storeDir, 'rollback', transactionId),
      };
      const pick = (key: keyof typeof safe) =>
        kind === key ? outside : safe[key];
      await writeJournal(transactionId, {
        transactionId: recordedId,
        phase: 'artifact_swapped',
        destinationDirectory: pick('destination'),
        stagingDirectory: pick('staging'),
        backupDirectory: pick('backup'),
        targetSnapshot: { ...initial, generation: 1 },
      });

      await expect(store.readSnapshot()).resolves.toMatchObject({
        generation: 0,
      });
      await expect(
        store.setDefaultActivation(identity, 'disabled'),
      ).resolves.toMatchObject({ generation: 1 });
      expect(await fsp.readFile(sentinel, 'utf8')).toBe('preserve');
      expect(fs.existsSync(journal)).toBe(false);
      expect(JSON.parse(await readQuarantinedJournal(journal))).toMatchObject({
        transactionId: recordedId,
      });
    },
  );

  // 【補足】state_committed 段階のジャーナルには目標スナップショットが記録されているため、state.json が壊れていても/無くても、そこから状態を復旧できることを確認する。
  it.each(['corrupt', 'missing'] as const)(
    'recovers committed state from a journal when state.json is %s',
    async (stateCondition) => {
      const { store, identity } = await initStore('f1'.repeat(32));
      const { journal } = await fabricateUpdate(
        'recover-corrupt-commit',
        'state_committed',
        await store.setDefaultActivation(identity, 'disabled'),
        false,
      );
      await breakState(stateCondition);

      const recovered = await store.ensureInitialized([identity]);

      expect(recovered.generation).toBe(1);
      expect(recovered.extensions[identity.id]?.defaultActivation).toBe(
        'disabled',
      );
      expect(fs.existsSync(journal)).toBe(false);
    },
  );

  // 【補足】state.json が壊れていても、artifact_swapped 段階のトランザクションはロールバックされ、成果物が old に戻ることを確認する。
  it('rolls back an artifact-swapped transaction when current state is corrupt', async () => {
    const { store, identity } = await initStore('f4'.repeat(32));
    const { destination, journal } = await fabricateUpdate(
      'recover-corrupt-artifact-swap',
      'artifact_swapped',
      await store.setDefaultActivation(identity, 'disabled'),
    );
    await breakState('corrupt');

    const recovered = await store.readSnapshot();

    expect(recovered.generation).toBe(0);
    expect(recovered.extensions[identity.id]?.defaultActivation).toBe(
      'enabled',
    );
    await expect(readVersion(destination)).resolves.toBe('old');
    expect(fs.existsSync(journal)).toBe(false);
  });

  // 【補足】state.json が壊れている/無い場合、1 つ前の state.previous.json から状態を復旧し、
  // V1 投影もその状態に合わせて書き直されることを確認する。
  it.each(['corrupt', 'missing'] as const)(
    'recovers state and projection from state.previous.json when state.json is %s',
    async (stateCondition) => {
      const { store, identity } = await initStore('f2'.repeat(32));
      await store.setDefaultActivation(identity, 'disabled');
      await breakState(stateCondition);
      await writeProjection({ demo: rules('!/*') });

      const recovered = await store.ensureInitialized([identity]);

      expect(recovered.generation).toBe(0);
      expect(recovered.extensions[identity.id]?.defaultActivation).toBe(
        'enabled',
      );
      expect(await readProjection()).toEqual({});
    },
  );

  // 【補足】現在と 1 つ前の状態ファイルの両方が壊れている場合は、推測で初期化せず ExtensionStoreCorruptError で失敗することを確認する。
  it('fails closed when current and previous state are corrupt', async () => {
    const { store, identity } = await initStore('f3'.repeat(32));
    await store.setDefaultActivation(identity, 'disabled');
    await breakState('corrupt');
    await fsp.writeFile(
      path.join(storeDir, 'state.previous.json'),
      '{also-broken',
    );

    await expect(store.ensureInitialized([identity])).rejects.toBeInstanceOf(
      ExtensionStoreCorruptError,
    );
  });

  // 【補足】ここからは Windows のディレクトリロック（ウイルス対策ソフトやインデクサー、別プロセスが拡張内のファイルを
  // 開いているため rename が EPERM/EBUSY で失敗する状況）への対応を検証するテスト群。
  // process.platform を Object.defineProperty で 'win32' に偽装し、renameFault で rename を失敗させて
  // 「rename の代わりにコピーで入れ替える（copy swap）」経路や、そのロールバック・再試行・自己修復を確かめる。
  describe('locked extension directory', () => {
    const originalPlatform = process.platform;

    // 【補足】Windows のロックエラーを模した EPERM エラーを作るヘルパー。
    const lockError = (src: string) =>
      Object.assign(new Error('EPERM: operation not permitted, rename'), {
        code: 'EPERM',
        path: src,
      });

    // 【補足】各テスト後に障害注入とプラットフォーム偽装を必ず元に戻す（他のテストへの漏れ防止）。
    afterEach(() => {
      renameFault.inspect = undefined;
      atomicWriteFault.inspect = undefined;
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    });

    // 【補足】version=one、マニフェスト、skills/keep.md を持つ demo をインストールするヘルパー。
    const installDemo = async (
      store: ExtensionStore,
      identity: { id: string; name: string },
      destination: string,
    ) => {
      const staging = await store.createStagingDirectory();
      await fsp.writeFile(path.join(staging, 'version'), 'one');
      await fsp.writeFile(
        path.join(staging, EXTENSIONS_CONFIG_FILENAME),
        '{"name":"demo"}',
      );
      await fsp.mkdir(path.join(staging, 'skills'));
      await fsp.writeFile(path.join(staging, 'skills', 'keep.md'), 'one');
      await store.commitArtifact({
        operation: 'install',
        identity,
        stagingDirectory: staging,
        destinationDirectory: destination,
        initialActivation: { scope: 'user' },
      });
      // Present only in the installed copy, so a successful swap must prune it.
      // インストール済みのコピーにだけ存在するファイル。入れ替えが成功したなら削除（prune）されていなければならない。
      await fsp.writeFile(path.join(destination, 'stale.md'), 'one');
    };

    // 【補足】version=two で、skills/keep.md を更新し added.md を追加した更新版をステージングするヘルパー。
    const stageUpdate = async (store: ExtensionStore) => {
      const staging = await store.createStagingDirectory();
      await fsp.writeFile(path.join(staging, 'version'), 'two');
      await fsp.writeFile(
        path.join(staging, EXTENSIONS_CONFIG_FILENAME),
        '{"name":"demo"}',
      );
      await fsp.mkdir(path.join(staging, 'skills'));
      await fsp.writeFile(path.join(staging, 'skills', 'keep.md'), 'two');
      await fsp.writeFile(path.join(staging, 'added.md'), 'two');
      return staging;
    };

    // 【補足】transactions ディレクトリに残っているジャーナル（*.json）の一覧を返すヘルパー。
    const leftoverJournals = async () =>
      (await fsp.readdir(path.join(storeDir, 'transactions'))).filter((name) =>
        name.endsWith('.json'),
      );

    /** The snapshot a planted journal claims the store is moving to. （植え付けたジャーナルが「ストアの移行先」として主張するスナップショット。） */
    const targetSnapshotFor = async (
      store: ExtensionStore,
      identity: { id: string; name: string },
    ) => {
      const initial = await store.ensureInitialized([identity]);
      const target = structuredClone(initial);
      target.generation = 1;
      return target;
    };

    /** Forces the persisted retry window due on named journals: rewrites the
     *  marker to expire now. Pass them in oldest-first order when the rewrite
     *  order sets the mtimes a case depends on. */
    // 日本語
    // 指定したジャーナルの永続化された再試行ウィンドウ（rollbackRetryAt）を強制的に期限切れにする: マーカーを
    // 「今すぐ期限」に書き換える。書き換え順で mtime が決まり、それにテストが依存する場合は古い順に渡すこと。
    const expireJournalWindow = async (...journalPaths: string[]) => {
      for (const journalPath of journalPaths) {
        const due = JSON.parse(
          await fsp.readFile(journalPath, 'utf8'),
        ) as Record<string, unknown>;
        await fsp.writeFile(
          journalPath,
          JSON.stringify({ ...due, rollbackRetryAt: 1 }),
        );
      }
    };

    /** Writes a planted journal, plus the backup tree it names when given. （植え付けるジャーナルを書き込む。指定があれば、それが指すバックアップツリーも作る。） */
    const plantJournal = async (
      journal: Record<string, unknown> & { transactionId: string },
      backupFiles: Record<string, string> = {},
      journalDirectory = path.join(storeDir, 'transactions'),
    ) => {
      if (Object.keys(backupFiles).length > 0) {
        const backup = String(journal['backupDirectory']);
        await fsp.mkdir(backup, { recursive: true });
        for (const [name, content] of Object.entries(backupFiles)) {
          await fsp.writeFile(path.join(backup, name), content);
        }
      }
      await fsp.writeFile(
        path.join(journalDirectory, `${journal.transactionId}.json`),
        JSON.stringify({ version: 1, ...journal }),
      );
    };

    // 【補足】Windows でインストール先の rename（バックアップへの退避）がロックされた場合、
    // コピーによる入れ替えに切り替わり、更新内容が反映され、古いファイル（stale.md）が削除され、
    // ステージング・ロールバック・ジャーナルがすべて片付くことを確認する。
    it('swaps by copy when the backup rename is locked on Windows', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'b1'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);

      const blocked: string[] = [];
      renameFault.inspect = (src) => {
        if (src !== destination) return undefined;
        blocked.push(src);
        return lockError(src);
      };

      await store.commitArtifact({
        operation: 'update',
        identity,
        stagingDirectory: staging,
        destinationDirectory: destination,
      });

      expect(blocked).toEqual([destination]);
      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('two');
      expect(
        await fsp.readFile(path.join(destination, 'skills', 'keep.md'), 'utf8'),
      ).toBe('two');
      expect(
        await fsp.readFile(path.join(destination, 'added.md'), 'utf8'),
      ).toBe('two');
      expect(fs.existsSync(path.join(destination, 'stale.md'))).toBe(false);
      expect(await fsp.readdir(path.join(storeDir, 'staging'))).toEqual([]);
      expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
      expect(await leftoverJournals()).toEqual([]);
    });

    // 【補足】Windows 以外ではコピーへのフォールバックはせず、EPERM をそのまま返し、成果物は元のまま・ジャーナルも残らないことを確認する。
    it('does not fall back to a copy outside Windows', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      const store = makeStore();
      const identity = { id: 'b2'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;

      await expect(
        store.commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        }),
      ).rejects.toMatchObject({ code: 'EPERM' });

      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('one');
      expect(fs.existsSync(path.join(destination, 'stale.md'))).toBe(true);
      expect(fs.existsSync(path.join(destination, 'added.md'))).toBe(false);
      expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
      expect(await leftoverJournals()).toEqual([]);
    });

    // 【補足】Windows でアンインストール時の rename がロックされた場合、ディレクトリの中身を空にする方式で削除することを確認する。
    it('uninstalls by emptying the directory when the rename is locked', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'b3'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;

      const snapshot = await store.commitArtifact({
        operation: 'uninstall',
        identity,
        destinationDirectory: destination,
      });

      expect(snapshot.extensions[identity.id]).toBeUndefined();
      expect(fs.existsSync(destination)).toBe(false);
      expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
      expect(await leftoverJournals()).toEqual([]);
    });

    // 【補足】コピー入れ替えの途中（古いファイルの削除＝prune）がロックで失敗した場合、
    // ExtensionDirectoryLockedError がユーザーが対処できるディレクトリ名を含み、成果物は元の状態に復元されることを確認する。
    it('names the directory when a copy-swap step is blocked', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'e2'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        emptyDirectory: (directory: string) => Promise<void>;
        pruneStalePaths: (
          stagingDirectory: string,
          destinationDirectory: string,
        ) => Promise<void>;
      };
      const emptied = vi.spyOn(internals, 'emptyDirectory');
      vi.spyOn(internals, 'pruneStalePaths').mockRejectedValueOnce(
        lockError(destination),
      );
      const installed = (await fsp.readdir(destination)).sort();

      const failure: unknown = await store
        .commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        })
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ExtensionDirectoryLockedError);
      expect((failure as Error).message).toContain(destination);
      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('one');
      expect(
        await fsp.readFile(path.join(destination, 'stale.md'), 'utf8'),
      ).toBe('one');
      expect(fs.existsSync(path.join(destination, 'added.md'))).toBe(false);
      // Restored, not emptied: an undeletable entry cannot leave a hole.
      // 空にするのではなく復元する: 削除できないエントリがあっても穴の空いたツリーを残さないため。
      expect(emptied).not.toHaveBeenCalled();
      expect((await fsp.readdir(destination)).sort()).toEqual(installed);
      expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
      expect(await leftoverJournals()).toEqual([]);
    });

    // 【補足】インストール先がジャンクション（Windows のディレクトリリンク）でストア外を指している場合、
    // コピー入れ替えで外部のユーザーデータを壊さないよう拒否することを確認する。
    it('refuses a destination that resolves outside the extensions directory', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'f1'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      // A junction relocates the installed extension out of the store.
      // ジャンクションでインストール済み拡張をストアの外へ移動させる。
      const relocated = path.join(root, 'relocated-demo');
      await fsp.rename(destination, relocated);
      await fsp.writeFile(path.join(relocated, 'canary.txt'), 'user data');
      await fsp.symlink(relocated, destination, 'junction');
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;

      await expect(
        store.commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        }),
      ).rejects.toThrow(/resolves outside the extensions directory/);
      await expect(
        store.commitArtifact({
          operation: 'uninstall',
          identity,
          destinationDirectory: destination,
        }),
      ).rejects.toThrow(/resolves outside the extensions directory/);

      expect(
        await fsp.readFile(path.join(relocated, 'canary.txt'), 'utf8'),
      ).toBe('user data');
      expect(await fsp.readFile(path.join(relocated, 'version'), 'utf8')).toBe(
        'one',
      );
    });

    // 【補足】ジャンクションがストア内を指していて包含チェックだけでは通ってしまう場合でも、
    // リンクのルートは走査対象にしないため「置き換えられないディレクトリ」として拒否することを確認する。
    it('refuses a linked destination root the walks cannot enter', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'f3'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      // A junction that stays inside the root, so containment alone admits it.
      // ルート内に留まるジャンクション。包含チェックだけなら受け入れてしまう。
      const relocated = path.join(extensionsDir, 'demo-data');
      await fsp.rename(destination, relocated);
      await fsp.writeFile(path.join(relocated, 'canary.txt'), 'user data');
      await fsp.symlink(relocated, destination, 'junction');
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;

      await expect(
        store.commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        }),
      ).rejects.toThrow(/is not a directory this store can replace/);
      await expect(
        store.commitArtifact({
          operation: 'uninstall',
          identity,
          destinationDirectory: destination,
        }),
      ).rejects.toThrow(/is not a directory this store can replace/);

      expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);
      expect(
        await fsp.readFile(path.join(relocated, 'canary.txt'), 'utf8'),
      ).toBe('user data');
      expect(await fsp.readFile(path.join(relocated, 'version'), 'utf8')).toBe(
        'one',
      );
    });

    // 【補足】コピー入れ替えで相対シンボリックリンクのリンク先が書き換えられず（絶対パス化されず）、そのまま保たれることを確認する。
    it.runIf(process.platform !== 'win32')(
      'keeps a relative symlink target across a copy swap',
      async () => {
        // The copy path is win32-gated; the real filesystem stays POSIX here, so
        // a relative symlink needs no Windows privilege.
        // コピー経路は win32 でのみ有効だが、実際のファイルシステムはここでは POSIX のままなので、相対シンボリックリンクの作成に Windows の特権は不要。
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const store = makeStore();
        const identity = { id: 'f4'.repeat(32), name: 'demo' };
        const destination = path.join(extensionsDir, 'demo');
        await store.ensureInitialized([identity]);
        await installDemo(store, identity, destination);
        const staging = await stageUpdate(store);
        // Present in both trees, so the prune keeps it and the copy replaces it.
        // 両方のツリーに存在するので、prune では残され、コピーで置き換えられる。
        await fsp.symlink(
          'keep.md',
          path.join(destination, 'skills', 'link.md'),
        );
        await fsp.symlink('keep.md', path.join(staging, 'skills', 'link.md'));
        renameFault.inspect = (src) =>
          src === destination ? lockError(src) : undefined;

        await store.commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        });

        // A rewritten target would be an absolute path into the staging
        // directory, which the commit removes.
        // リンク先が書き換えられていたら、ステージングディレクトリへの絶対パスになっているはずで、そのディレクトリはコミットで削除される。
        expect(
          await fsp.readlink(path.join(destination, 'skills', 'link.md')),
        ).toBe('keep.md');
        expect(
          await fsp.readFile(
            path.join(destination, 'skills', 'link.md'),
            'utf8',
          ),
        ).toBe('two');
      },
    );

    // 【補足】コピーモードのロールバックが完了できない（ロック継続）場合でも、ストアは使用可能なままであり、
    // ジャーナルは残って後で再試行されることを確認する。
    it('keeps the store usable when a copy-mode rollback cannot complete', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'f5'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        copyTree: (source: string, target: string) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string) => {
          // Only the backup copy reads; the apply copy and the rollback that
          // repeats it both write over the file the holder keeps.
          // バックアップのコピーだけが読み取りで済む。適用のコピーと、それを繰り返すロールバックは、どちらも保持者（holder）が掴んでいるファイルを上書きする。
          if (source === destination) return await copyTree(source, target);
          throw lockError(source);
        },
      );

      const failure: unknown = await store
        .commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        })
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(AggregateError);
      // The journal survives, so a later operation retries it instead of every
      // operation failing until the holder releases.
      // ジャーナルは残るので、保持者が解放するまで全操作が失敗し続けるのではなく、後の操作がそれを再試行する。
      const [journalName] = await leftoverJournals();
      expect(journalName).toBeDefined();
      // A mutation that touches no artifact is not blocked by the holder, so it
      // advances the generation; the marked journal must still be rolled back
      // rather than cleaned up as a commit.
      // 成果物に触れない変更は保持者にブロックされないので世代は進む。それでも、マーク済みのジャーナルは
      // コミットとして片付けるのではなく、ロールバックされなければならない。
      await store.setWorkspaceActivations([identity], root, 'disabled');
      await expect(store.readSnapshot()).resolves.toBeDefined();
      expect(
        fs.existsSync(
          path.join(storeDir, 'rollback', journalName.replace(/\.json$/, '')),
        ),
      ).toBe(true);
      expect(await leftoverJournals()).toHaveLength(1);
    });

    // 【補足】ロック以外（EIO など）のロールバック失敗は吸収されず、呼び出し元に表面化することを確認する。
    it('surfaces a rollback failure that is not a lock', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'f9'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        copyTree: (source: string, target: string) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string) => {
          if (source === destination) return await copyTree(source, target);
          throw Object.assign(new Error('EIO: i/o error, copyfile'), {
            code: 'EIO',
          });
        },
      );

      const failure: unknown = await store
        .commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        })
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(AggregateError);
      // Only a lock is absorbed; anything else still stops the caller.
      // 吸収されるのはロックだけ。それ以外のエラーは引き続き呼び出し元を止める。
      await expect(store.readSnapshot()).rejects.toMatchObject({ code: 'EIO' });
      // Inside the fault's window nothing was restored, so a read is refused
      // with the unresolved-transaction text instead of being served.
      // 障害の再試行ウィンドウ内では何も復元されていないので、読み取りはサービスされず、未解決トランザクションの文言で拒否される。
      await expect(store.readSnapshot()).rejects.toBeInstanceOf(
        ExtensionConflictError,
      );
    });

    // 【補足】未解決のトランザクションが残っている間は、同じ拡張への 2 つ目のトランザクションを拒否することを確認する。
    it('refuses a second transaction while one is still unresolved', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'f7'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        copyTree: (source: string, target: string) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string) => {
          if (source === destination) return await copyTree(source, target);
          throw lockError(source);
        },
      );
      await store
        .commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: await stageUpdate(store),
          destinationDirectory: destination,
        })
        .catch(() => undefined);
      expect(await leftoverJournals()).toHaveLength(1);

      const refusal: unknown = await store
        .commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: await stageUpdate(store),
          destinationDirectory: destination,
        })
        .catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(ExtensionDirectoryLockedError);
      // The retry names the directory the user can act on.
      // 再試行（の拒否）メッセージは、ユーザーが対処できるディレクトリ名を示す。
      expect((refusal as Error).message).toContain(destination);
      expect(await leftoverJournals()).toHaveLength(1);
    });

    // 【補足】コピーモードのアンインストールでディレクトリを空にできなかった（途中まで削除された）場合、インストール済みツリーが復元されることを確認する。
    it('restores the installed tree when a copy-mode uninstall cannot empty it', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'f8'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        emptyDirectory: (directory: string) => Promise<void>;
      };
      // The holder lets one child go and refuses the next, so the wipe cannot
      // pass for "nothing was deleted" when the restore is skipped.
      // 保持者は子要素を 1 つだけ削除させ、次を拒否する。これにより、復元が飛ばされた場合に「何も削除されなかった」ように見えてしまうことを防ぐ。
      vi.spyOn(internals, 'emptyDirectory').mockImplementation(
        async (directory: string) => {
          const [first] = await fsp.readdir(directory);
          await fsp.rm(path.join(directory, first!), {
            recursive: true,
            force: true,
          });
          throw lockError(directory);
        },
      );
      const installed = (await fsp.readdir(destination)).sort();

      const failure: unknown = await store
        .commitArtifact({
          operation: 'uninstall',
          identity,
          destinationDirectory: destination,
        })
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ExtensionDirectoryLockedError);
      // The husk must not survive: the rollback restores the installed tree.
      // 抜け殻（husk）を残してはならない: ロールバックがインストール済みツリーを復元する。
      expect((await fsp.readdir(destination)).sort()).toEqual(installed);
      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('one');
      expect(
        await fsp.readFile(path.join(destination, 'stale.md'), 'utf8'),
      ).toBe('one');
      expect(
        await fsp.readFile(path.join(destination, 'skills', 'keep.md'), 'utf8'),
      ).toBe('one');
      expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
      expect(await leftoverJournals()).toEqual([]);
    });

    // 【補足】同じ宛先に対して複数のジャーナルが積み重なり（stack）、どれも同じ世代を主張している場合、
    // 新しい順（mtime の降順）にロールバックして最も古いバックアップ（one）に戻ることを確認する。
    // 後半では、ロールバックがブロックされたジャーナルに順序キー（orderMs）が刻まれ、
    // 後から mtime が入れ替わっても順序が保たれることを検証している。
    it('falls back to mtime order when a stack claims one generation', async () => {
      const store = makeStore();
      const identity = { id: 'f6'.repeat(32), name: 'demo' };
      const initial = await store.ensureInitialized([identity]);
      const targetSnapshot = structuredClone(initial);
      targetSnapshot.generation = 1;
      const destination = path.join(extensionsDir, 'demo');
      const transactionsDir = path.join(storeDir, 'transactions');
      const rollbackDir = path.join(storeDir, 'rollback');
      await fsp.mkdir(path.join(destination, 'skills'), { recursive: true });
      await fsp.writeFile(path.join(destination, 'version'), 'torn');
      const plant = async (
        transactionId: string,
        backupVersion: string,
        mtimeSeconds: number,
        blocked = false,
      ) => {
        const backup = path.join(rollbackDir, transactionId);
        await fsp.mkdir(path.join(backup, 'skills'), { recursive: true });
        await fsp.writeFile(path.join(backup, 'version'), backupVersion);
        const journalPath = path.join(transactionsDir, `${transactionId}.json`);
        await fsp.writeFile(
          journalPath,
          JSON.stringify({
            version: 1,
            transactionId,
            operation: 'update',
            phase: 'prepared',
            destinationDirectory: destination,
            stagingDirectory: path.join(storeDir, 'staging', transactionId),
            backupDirectory: backup,
            swapStrategy: 'copy',
            previousGeneration: 0,
            targetGeneration: 1,
            ...(blocked
              ? { rollbackBlocked: true, rollbackRetryAt: Date.now() + 3_000 }
              : {}),
            targetSnapshot,
          }),
        );
        await fsp.utimes(journalPath, mtimeSeconds, mtimeSeconds);
      };
      // Directory order lists the intact one first; mtime order lists it last.
      // ディレクトリ順（名前順）では無傷の方が先、mtime 順では最後に並ぶ。
      await plant('aa-intact-old', 'one', 1_000);
      await plant('zz-torn-new', 'torn', 2_000);

      await store.ensureInitialized([identity]);

      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('one');
      expect(await fsp.readdir(rollbackDir)).toEqual([]);
      expect(await leftoverJournals()).toEqual([]);

      // The pass that establishes this order also rewrites the journals it
      // ordered: with both already blocked, it can only mark the older one,
      // which moves that journal's mtime to the front.
      // この順序を確定させるパスは、順序付けたジャーナルも書き換える: 両方とも既にブロック済みなので
      // 古い方にしかマークを付けられず、そのジャーナルの mtime が先頭に移動する。
      await plant('aa-intact-old', 'one', 1_000, true);
      await plant('zz-torn-new', 'torn', 2_000, true);
      await store.readSnapshot();
      // Every journal the store orders must carry its own key: otherwise the
      // order survives only on the files some other write happened to touch.
      // ストアが順序付けるすべてのジャーナルは自分自身のキーを持たなければならない: さもないと順序は、たまたま別の書き込みが触れたファイルにしか残らない。
      const journalFields = async (name: string) =>
        JSON.parse(
          await fsp.readFile(path.join(transactionsDir, name), 'utf8'),
        ) as Record<string, unknown>;
      expect(await journalFields('aa-intact-old.json')).toMatchObject({
        orderMs: 1_000_000,
      });
      expect(await journalFields('zz-torn-new.json')).toMatchObject({
        orderMs: 2_000_000,
      });
      await expireJournalWindow(
        path.join(transactionsDir, 'zz-torn-new.json'),
        path.join(transactionsDir, 'aa-intact-old.json'),
      );
      // The same pass stamps both journals, so only a clock tick separates
      // their mtimes; pin the inversion instead of racing the timestamp
      // granularity of the filesystem under test.
      // 同じパスで両方のジャーナルに刻印するので、mtime の差はクロックの 1 刻みしかない。
      // テスト対象ファイルシステムのタイムスタンプ粒度と競争するのではなく、逆転を固定値で作る。
      const nowSeconds = Date.now() / 1000;
      await fsp.utimes(
        path.join(transactionsDir, 'zz-torn-new.json'),
        nowSeconds,
        nowSeconds,
      );
      await fsp.utimes(
        path.join(transactionsDir, 'aa-intact-old.json'),
        nowSeconds + 10,
        nowSeconds + 10,
      );
      await store.readSnapshot();
      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('one');
    });

    // 【補足】コピー入れ替えで、エントリの種類が変わる（ファイル↔ディレクトリ）場合も正しく更新されることを確認する。
    it('updates by copy when an entry changes kind', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'f2'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      // `docs` is a file here and a directory in the staged version.
      // `docs` はここではファイルで、ステージング版ではディレクトリ。
      await fsp.writeFile(path.join(destination, 'docs'), 'one');
      await fsp.mkdir(path.join(staging, 'docs'));
      await fsp.writeFile(path.join(staging, 'docs', 'a.md'), 'two');
      // And `skills/keep.md` is a directory here, a file in the staged version.
      // また `skills/keep.md` はここではディレクトリで、ステージング版ではファイル。
      await fsp.rm(path.join(destination, 'skills', 'keep.md'));
      await fsp.mkdir(path.join(destination, 'skills', 'keep.md'));
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;

      await store.commitArtifact({
        operation: 'update',
        identity,
        stagingDirectory: staging,
        destinationDirectory: destination,
      });

      expect(
        await fsp.readFile(path.join(destination, 'docs', 'a.md'), 'utf8'),
      ).toBe('two');
      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('two');
      expect(
        await fsp.readFile(path.join(destination, 'skills', 'keep.md'), 'utf8'),
      ).toBe('two');
      expect(fs.existsSync(path.join(destination, 'stale.md'))).toBe(false);
    });

    // 【補足】コピー入れ替えがバックアップの作成途中（.partial のみ存在）で中断した場合、
    // 半端なバックアップで宛先を上書きせずに削除し、宛先は元のまま残ることを確認する。
    it('removes a backup the interrupted swap left half-copied', async () => {
      const store = makeStore();
      const identity = { id: 'e4'.repeat(32), name: 'demo' };
      const initial = await store.ensureInitialized([identity]);
      const targetSnapshot = structuredClone(initial);
      targetSnapshot.generation = 1;
      const transactionId = 'interrupted-copy-swap';
      const destination = path.join(extensionsDir, 'demo');
      const backup = path.join(storeDir, 'rollback', transactionId);
      const partialBackup = `${backup}.partial`;
      await fsp.mkdir(path.join(destination, 'skills'), { recursive: true });
      await fsp.writeFile(path.join(destination, 'version'), 'old');
      // The copy died before the backup was published; only `.partial` exists,
      // and its content differs from the intact destination so restoring it
      // over the destination cannot pass for leaving it alone.
      // バックアップが公開（.partial から正式名へリネーム）される前にコピーが中断した: `.partial` しか存在せず、
      // その内容は無傷の宛先と異なるので、それで宛先を上書きしたら「触らなかった」ようには見えない。
      await fsp.mkdir(path.join(partialBackup, 'skills'), { recursive: true });
      await fsp.writeFile(path.join(partialBackup, 'version'), 'half');
      await fsp.writeFile(
        path.join(storeDir, 'transactions', `${transactionId}.json`),
        JSON.stringify({
          version: 1,
          transactionId,
          operation: 'update',
          phase: 'prepared',
          destinationDirectory: destination,
          stagingDirectory: path.join(storeDir, 'staging', transactionId),
          backupDirectory: backup,
          swapStrategy: 'copy',
          previousGeneration: 0,
          targetGeneration: 1,
          targetSnapshot,
        }),
      );

      await store.ensureInitialized([identity]);

      expect(fs.existsSync(partialBackup)).toBe(false);
      expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
      expect(await leftoverJournals()).toEqual([]);
      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('old');
    });

    // 【補足】コピー方式（swapStrategy: copy）のトランザクションの復旧では、バックアップを宛先へコピーし直し、更新で追加されたファイルも消えることを確認する。
    it('restores a copy-swap transaction by copying the backup back', async () => {
      const store = makeStore();
      const identity = { id: 'b4'.repeat(32), name: 'demo' };
      const initial = await store.ensureInitialized([identity]);
      const targetSnapshot = structuredClone(initial);
      targetSnapshot.generation = 1;
      const transactionId = 'recover-copy-swap';
      const destination = path.join(extensionsDir, 'demo');
      const backup = path.join(storeDir, 'rollback', transactionId);
      await fsp.mkdir(path.join(destination, 'skills'), { recursive: true });
      await fsp.writeFile(path.join(destination, 'version'), 'half');
      await fsp.writeFile(path.join(destination, 'skills', 'new.md'), 'new');
      await fsp.mkdir(path.join(backup, 'skills'), { recursive: true });
      await fsp.writeFile(path.join(backup, 'version'), 'old');
      await fsp.writeFile(path.join(backup, 'skills', 'old.md'), 'old');
      await fsp.writeFile(
        path.join(storeDir, 'transactions', `${transactionId}.json`),
        JSON.stringify({
          version: 1,
          transactionId,
          operation: 'update',
          phase: 'artifact_swapped',
          destinationDirectory: destination,
          stagingDirectory: path.join(storeDir, 'staging', transactionId),
          backupDirectory: backup,
          swapStrategy: 'copy',
          previousGeneration: 0,
          targetGeneration: 1,
          targetSnapshot,
        }),
      );

      await store.ensureInitialized([identity]);

      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('old');
      expect(
        await fsp.readFile(path.join(destination, 'skills', 'old.md'), 'utf8'),
      ).toBe('old');
      expect(fs.existsSync(path.join(destination, 'skills', 'new.md'))).toBe(
        false,
      );
    });

    // 【補足】未知の swapStrategy や不正な rollbackRetryAt を持つジャーナルは、信用せず隔離されることを確認する。
    it('quarantines a journal with an unrecognised swap strategy', async () => {
      const store = makeStore();
      const identity = { id: 'b5'.repeat(32), name: 'demo' };
      const targetSnapshot = await targetSnapshotFor(store, identity);
      const transactionId = 'bad-swap-strategy';
      const journal = path.join(
        storeDir,
        'transactions',
        `${transactionId}.json`,
      );
      await plantJournal({
        transactionId,
        operation: 'update',
        phase: 'prepared',
        destinationDirectory: path.join(extensionsDir, 'demo'),
        stagingDirectory: path.join(storeDir, 'staging', transactionId),
        backupDirectory: path.join(storeDir, 'rollback', transactionId),
        swapStrategy: 'sideways',
        previousGeneration: 0,
        targetGeneration: 1,
        targetSnapshot,
      });
      // The retry window is validated too: a journal that cannot say when it
      // may be retried again must not be replayed on the self-healing path.
      // 再試行ウィンドウも検証される: いつ再試行してよいか示せないジャーナルは、自己修復経路で再実行してはならない。
      const badRetries = 'bad-retry-count';
      const retryJournal = path.join(
        storeDir,
        'transactions',
        `${badRetries}.json`,
      );
      await plantJournal({
        transactionId: badRetries,
        operation: 'update',
        phase: 'prepared',
        destinationDirectory: path.join(extensionsDir, 'demo'),
        stagingDirectory: path.join(storeDir, 'staging', badRetries),
        backupDirectory: path.join(storeDir, 'rollback', badRetries),
        rollbackRetryAt: 'soon',
        previousGeneration: 0,
        targetGeneration: 1,
        targetSnapshot,
      });

      await store.ensureInitialized([identity]);

      expect(fs.existsSync(journal)).toBe(false);
      expect(JSON.parse(await readQuarantinedJournal(journal))).toMatchObject({
        transactionId,
        swapStrategy: 'sideways',
      });
      expect(fs.existsSync(retryJournal)).toBe(false);
      expect(
        JSON.parse(await readQuarantinedJournal(retryJournal)),
      ).toMatchObject({ transactionId: badRetries, rollbackRetryAt: 'soon' });
    });

    // 【補足】コミット済みジャーナルが後片付け待ち（ロールバック領域の削除がロックで失敗し続ける）でも、次のコミットはブロックされないことを確認する。
    it('commits while a committed journal awaits cleanup', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'ab'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const rollbackRoot = path.join(storeDir, 'rollback');
      // Post-commit teardown of rollback/<id> never completes, so its journal
      // survives the commit that owns it.
      // rollback/<id> のコミット後の後片付けが完了しないので、そのジャーナルは自分を所有するコミットの後も残る。
      const rm = fsp.rm.bind(fsp);
      const rmSpy = vi
        .spyOn(fsp, 'rm')
        .mockImplementation(async (target, opts) => {
          if (String(target).startsWith(rollbackRoot)) {
            throw lockError(String(target));
          }
          return await rm(target, opts);
        });

      try {
        await store.commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: await stageUpdate(store),
          destinationDirectory: destination,
        });
        const staging = await store.createStagingDirectory();
        await fsp.writeFile(path.join(staging, 'version'), 'three');
        // A transaction that committed is not a pending one.
        // コミット済みのトランザクションは保留中（pending）ではない。
        await store.commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        });
      } finally {
        rmSpy.mockRestore();
      }

      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('three');
    });

    // 【補足】rename 方式の入れ替え後に state.json の書き込みを失敗させ（ENOSPC）、さらに復元方向の rename もロックさせて、
    // ロールバックが完了できない状況を作る共通ヘルパー。platform を切り替えて Windows/非 Windows の挙動差を比べる。
    const defeatRenameRestore = async (platform: string) => {
      Object.defineProperty(process, 'platform', { value: platform });
      const store = makeStore();
      const identity = { id: 'ac'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      const internals = store as unknown as {
        writeSnapshotUnlocked: (snapshot: unknown) => Promise<void>;
      };
      vi.spyOn(internals, 'writeSnapshotUnlocked').mockRejectedValueOnce(
        new Error('ENOSPC: no space left on device, write'),
      );
      // Only the restore direction is held; the swap itself stays on rename.
      // 復元方向だけを保持（ロック）する。入れ替え自体は rename のまま。
      const rollbackRoot = path.join(storeDir, 'rollback');
      renameFault.inspect = (src, dest) =>
        dest === destination && src.startsWith(rollbackRoot)
          ? lockError(src)
          : undefined;

      const failure: unknown = await store
        .commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        })
        .catch((error: unknown) => error);
      return { store, destination, failure };
    };

    // 【補足】Windows で rename 方式の復元が保持者に阻まれた場合、そのエラーを吸収せず、
    // 宛先が空（穴）の状態でインストール済みと報告しない（読み取りが ExtensionDirectoryLockedError で拒否される）ことを確認する。
    it('does not absorb a rename-mode restore the holder defeated', async () => {
      const { store, destination, failure } =
        await defeatRenameRestore('win32');

      expect(failure).toBeInstanceOf(AggregateError);
      // The rollback empties the destination first, so this holder leaves a
      // hole: the store must not report the extension as installed.
      // ロールバックはまず宛先を空にするので、この保持者は穴を残す: ストアはその拡張をインストール済みと報告してはならない。
      expect(fs.existsSync(destination)).toBe(false);
      const readFailure: unknown = await store
        .readSnapshot()
        .catch((error: unknown) => error);
      expect(readFailure).toBeInstanceOf(ExtensionDirectoryLockedError);
      expect(
        (readFailure as { cause?: NodeJS.ErrnoException }).cause?.code,
      ).toBe('EPERM');
      expect(await leftoverJournals()).toHaveLength(1);
    });

    // 【補足】Windows 以外ではロックが原因である可能性は低いため、分かりやすいロックメッセージに包まず生の errno（EPERM）をそのまま返すことを確認する。
    it('leaves the raw errno off Windows, where a lock is not the likely cause', async () => {
      const { store, destination } = await defeatRenameRestore('linux');

      expect(fs.existsSync(destination)).toBe(false);
      await expect(store.readSnapshot()).rejects.toMatchObject({
        code: 'EPERM',
      });
    });

    // 【補足】保持者によって後片付け（バックアップ削除）が阻まれた場合、次の更新をブロックせず後で再試行することを確認する。
    // 具体的には:
    //   1. 適用コピーをロックで失敗させ、復元は成功させる → ジャーナルは cleanupPending（後片付けのみ未完了）になる
    //   2. 再試行ウィンドウ内の読み取りでは再コピーも再走査もしない（読み取りのコストがかからない）
    //   3. ウィンドウ期限切れで 1 回だけ再試行し、まだ保持されていれば再マークする
    //   4. 保持者が解放した後は後片付けが完了し、次の更新も通る
    it('retries a cleanup the holder defeated instead of blocking the next update', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'ad'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      const rollbackRoot = path.join(storeDir, 'rollback');
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      const restored: string[] = [];
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          if (source.startsWith(rollbackRoot)) restored.push(source);
          // Only the apply copy is held; the backup copy and the restore are not.
          // 適用（apply）のコピーだけを保持（ロック）する。バックアップのコピーと復元はロックしない。
          if (source === staging) throw lockError(source);
          return await copyTree(source, target, budget);
        },
      );
      // The backup the restore left behind is held for the rest of the
      // commit: every removal under the rollback root after the swap's own
      // pre-clean passes through - the demoted `.partial` name included.
      // 復元が残したバックアップは、コミットの残りの間ずっと保持される: 入れ替え自身の事前クリーンアップを除き、
      // ロールバックルート配下のすべての削除が対象 — 降格後の `.partial` 名も含む。
      const rm = fsp.rm.bind(fsp);
      let holdBackup = true;
      let rollbackRemovals = 0;
      let rollbackRmCalls = 0;
      const rmSpy = vi
        .spyOn(fsp, 'rm')
        .mockImplementation(async (target, opts) => {
          const targetPath = String(target);
          if (targetPath.startsWith(rollbackRoot)) {
            rollbackRemovals += 1;
            rollbackRmCalls += 1;
            if (holdBackup && rollbackRmCalls > 1) {
              throw lockError(targetPath);
            }
          }
          return await rm(target, opts);
        });

      try {
        const failure: unknown = await store
          .commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: staging,
            destinationDirectory: destination,
          })
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(ExtensionDirectoryLockedError);
        // The restore landed before the cleanup was held.
        // 後片付けが保持される前に復元は完了していた。
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('one');
        const [journalName] = await leftoverJournals();
        const journal = JSON.parse(
          await fsp.readFile(
            path.join(storeDir, 'transactions', journalName!),
            'utf8',
          ),
        ) as { cleanupPending?: boolean; rollbackBlocked?: boolean };
        // A rollback that already restored owes the cleanup, not the rollback.
        // 既に復元したロールバックが負っているのは後片付けであって、ロールバックではない。
        expect(journal.cleanupPending).toBe(true);
        expect(journal.rollbackBlocked).toBeUndefined();
        expect(
          fs.existsSync(
            path.join(rollbackRoot, journalName!.replace(/\.json$/, '')),
          ),
        ).toBe(true);

        const restoresBefore = restored.length;
        const removalsBefore = rollbackRemovals;
        await store.readSnapshot();
        await store.readSnapshot();
        // The settled rollback is neither copied again nor re-walked: the
        // cleanup mark wrote the same window, so a held teardown costs reads
        // nothing inside it.
        // 確定済みのロールバックは再コピーも再走査もされない: 後片付けのマークが同じウィンドウを書き込んだので、
        // 保持された後始末はウィンドウ内の読み取りに何のコストも課さない。
        expect(restored).toHaveLength(restoresBefore);
        expect(rollbackRemovals).toBe(removalsBefore);

        const expireWindow = async () => {
          const [journalName] = await leftoverJournals();
          await expireJournalWindow(
            path.join(storeDir, 'transactions', journalName!),
          );
        };
        // An expired window admits one retry; still held, it re-marks, so
        // later reads pay nothing again until the next expiry.
        // 期限切れのウィンドウは 1 回の再試行を許す。まだ保持されていれば再マークするので、次の期限切れまで読み取りは再びコストを払わない。
        await expireWindow();
        await store.readSnapshot();
        expect(rollbackRemovals).toBeGreaterThan(removalsBefore);
        const reMarked = JSON.parse(
          await fsp.readFile(
            path.join(storeDir, 'transactions', (await leftoverJournals())[0]!),
            'utf8',
          ),
        ) as { rollbackRetryAt?: number };
        expect(reMarked.rollbackRetryAt!).toBeGreaterThan(Date.now());

        // Once the holder lets go, the backup is removed and the next update is
        // not refused for a transaction that is already settled.
        // 保持者が解放すると、バックアップは削除され、既に確定したトランザクションのせいで次の更新が拒否されることはない。
        holdBackup = false;
        await expireWindow();
        await store.readSnapshot();
        expect(await leftoverJournals()).toEqual([]);
        expect(await fsp.readdir(rollbackRoot)).toEqual([]);
        const staging2 = await store.createStagingDirectory();
        await fsp.writeFile(path.join(staging2, 'version'), 'two');
        await store.commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging2,
          destinationDirectory: destination,
        });
        expect(await fsp.readdir(rollbackRoot)).toEqual([]);
        expect(await leftoverJournals()).toEqual([]);
      } finally {
        rmSpy.mockRestore();
        vi.restoreAllMocks();
      }
    });

    // 【補足】コピー手順（fsp.cp）が一時的にロックされても、保持者が解放すれば再試行で成功することを確認する。
    it('retries a copy step the holder released', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'ae'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const cpSpy = vi
        .spyOn(fsp, 'cp')
        .mockRejectedValueOnce(lockError(destination));

      try {
        await store.commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        });
        // The fault fired: the swap really ran through the copied tree.
        // 障害は発火した: 入れ替えは実際にコピーされたツリーを経由して実行された。
        expect(cpSpy).toHaveBeenCalled();
      } finally {
        cpSpy.mockRestore();
      }

      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('two');
      expect(fs.existsSync(path.join(destination, 'stale.md'))).toBe(false);
      expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
      expect(await leftoverJournals()).toEqual([]);
    });

    // 【補足】アンインストール時の宛先削除が一時的にロックされても、再試行で成功することを確認する。
    it('retries a destination removal the holder released', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'af'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const rm = fsp.rm.bind(fsp);
      let heldRoot = false;
      const rmSpy = vi
        .spyOn(fsp, 'rm')
        .mockImplementation(async (target, opts) => {
          if (!heldRoot && String(target) === destination) {
            heldRoot = true;
            throw lockError(destination);
          }
          return await rm(target, opts);
        });

      try {
        const snapshot = await store.commitArtifact({
          operation: 'uninstall',
          identity,
          destinationDirectory: destination,
        });
        expect(snapshot.extensions[identity.id]).toBeUndefined();
      } finally {
        rmSpy.mockRestore();
      }

      expect(heldRoot).toBe(true);
      expect(fs.existsSync(destination)).toBe(false);
      expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
      expect(await leftoverJournals()).toEqual([]);
    });

    // 【補足】transactions ディレクトリ自体がリンク（ジャンクション）でも、復旧処理はその先のジャーナルを読んでロールバックできることを確認する。
    it('recovers a transactions root that is a link', async () => {
      const store = makeStore();
      const identity = { id: 'ba'.repeat(32), name: 'demo' };
      const targetSnapshot = await targetSnapshotFor(store, identity);
      const transactionId = 'linked-transactions';
      const destination = path.join(extensionsDir, 'demo');
      await fsp.mkdir(destination, { recursive: true });
      await fsp.writeFile(path.join(destination, 'version'), 'torn');
      // A relocated store: the transactions root is a junction to a real
      // directory. Recovery reads journals through it, as the merge base did;
      // refusing to enumerate a link belongs to the walks that delete.
      // 移設されたストア: transactions ルートは実ディレクトリへのジャンクション。復旧はマージベースと同様にその経由でジャーナルを読む。
      // リンクの列挙を拒否するのは、削除を伴う走査の役割である。
      const transactionsDir = path.join(storeDir, 'transactions');
      const movedTransactions = path.join(storeDir, 'moved-transactions');
      await fsp.mkdir(movedTransactions, { recursive: true });
      await fsp.rm(transactionsDir, { recursive: true, force: true });
      await fsp.symlink(movedTransactions, transactionsDir, 'junction');
      await plantJournal(
        {
          transactionId,
          operation: 'update',
          phase: 'prepared',
          destinationDirectory: destination,
          stagingDirectory: path.join(storeDir, 'staging', transactionId),
          backupDirectory: path.join(storeDir, 'rollback', transactionId),
          previousGeneration: 0,
          targetGeneration: 1,
          targetSnapshot,
        },
        { version: 'old', [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}' },
        movedTransactions,
      );

      await store.readSnapshot();

      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('old');
      expect(
        fs.existsSync(path.join(movedTransactions, `${transactionId}.json`)),
      ).toBe(false);
    });

    // 【補足】多数のエントリが保持（ロック）されている場合でも、1 回の入れ替えが再試行に費やす時間（予算 budget）は
    // ストア操作ごとに 1 つに制限され、エントリごとにバックオフしてストアロックを長時間握り続けないことを確認する。
    it('bounds the retries one swap spends on held entries', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'bb'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staleNames = Array.from(
        { length: 16 },
        (_, index) => `stale-${index}.md`,
      );
      const stalePaths = new Set(
        staleNames.map((name) => path.join(destination, name)),
      );
      for (const name of staleNames) {
        await fsp.writeFile(path.join(destination, name), 'one');
      }
      const staging = await stageUpdate(store);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      // Every stale entry is held for its first two attempts.
      // 古い（stale）エントリはすべて、最初の 2 回の試行で保持される。
      const held = new Map<string, number>();
      const attempts: string[] = [];
      const rm = fsp.rm.bind(fsp);
      const rmSpy = vi
        .spyOn(fsp, 'rm')
        .mockImplementation(async (target, opts) => {
          const targetPath = String(target);
          if (stalePaths.has(targetPath)) {
            attempts.push(targetPath);
            const seen = (held.get(targetPath) ?? 0) + 1;
            held.set(targetPath, seen);
            if (seen <= 2) throw lockError(targetPath);
          }
          return await rm(target, opts);
        });
      const internals = store as unknown as {
        retryLock: (
          step: () => Promise<unknown>,
          budget: { remainingMs: number },
        ) => Promise<unknown>;
      };
      const budgets = new Set<{ remainingMs: number }>();
      const retryLock = internals.retryLock.bind(store);
      const retrySpy = vi
        .spyOn(internals, 'retryLock')
        .mockImplementation(async (step, budget) => {
          budgets.add(budget);
          return await retryLock(step, budget);
        });

      try {
        const failure: unknown = await store
          .commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: staging,
            destinationDirectory: destination,
          })
          .catch((error: unknown) => error);

        // The allowance is spent instead of holding the store lock for a
        // backoff per entry, so the swap ends in the actionable error.
        // エントリごとにバックオフしてストアロックを握り続けるのではなく予算を使い切るので、入れ替えはユーザーが対処可能なエラーで終わる。
        expect(failure).toBeInstanceOf(ExtensionDirectoryLockedError);
        expect(attempts.length).toBeLessThan(2 * staleNames.length);
        // One allowance per store operation, not one per entry it walks.
        // 予算はストア操作ごとに 1 つであり、走査するエントリごとではない。
        expect(budgets.size).toBe(1);
      } finally {
        retrySpy.mockRestore();
        rmSpy.mockRestore();
      }
    });

    // Nothing to restore from is the one refusal both platforms must report,
    // each with its own honest text: the held-handle diagnosis only where a
    // lock error means a holder, never invented from inside the window.
    // 復元元が無いことは、両プラットフォームで報告しなければならない唯一の拒否であり、それぞれ正直な文言で報告する:
    // 「ハンドルが保持されている」という診断は、ロックエラーが保持者を意味する場合（Windows）だけに出し、ウィンドウ内からでっち上げない。
    // 【補足】for...of で同じテスト本体をプラットフォームごとに生成している（it.each の代わり）。
    for (const { platform, id, firstRead, secondRead } of [
      {
        platform: 'linux',
        id: 'c1',
        firstRead: (failure: unknown) =>
          expect(failure).toMatchObject({ code: 'EPERM' }),
        secondRead: (failure: unknown) =>
          expect(failure).toBeInstanceOf(ExtensionConflictError),
      },
      {
        platform: 'win32',
        id: 'ca',
        firstRead: (failure: unknown) => {
          expect(failure).toBeInstanceOf(ExtensionDirectoryLockedError);
          expect(
            (failure as { cause?: NodeJS.ErrnoException }).cause?.code,
          ).toBe('EPERM');
        },
        secondRead: (failure: unknown) =>
          expect(failure).toBeInstanceOf(ExtensionDirectoryLockedError),
      },
    ]) {
      // 【補足】クラッシュした install（バックアップもステージングも無い）のロールバックで宛先の削除がロックされると、
      // 復元元が無いため呼び出し元を止める（中途半端なツリーをインストール済みとして採用しない）ことを確認する。
      // 1 回目の失敗でジャーナルに rollbackBlocked と再試行時刻（rollbackRetryAt）が記録され、
      // 2 回目の読み取りは削除を再試行せずにウィンドウチェックで拒否されることも検証している。
      it(`stops the caller on an install rollback with no backup to retry from on ${platform}`, async () => {
        Object.defineProperty(process, 'platform', { value: platform });
        const store = makeStore();
        const identity = { id: id.repeat(32), name: 'demo' };
        const targetSnapshot = await targetSnapshotFor(store, identity);
        const transactionId = `install-blocked-${platform}`;
        const destination = path.join(extensionsDir, 'demo');
        // A crashed install leaves the half-written tree and its journal
        // behind, with no backup and no staging directory left. The manifest
        // makes the destination look loadable, so refusal can only come from
        // the missing backup.
        // クラッシュした install は、書きかけのツリーとそのジャーナルを残し、バックアップもステージングディレクトリも残らない。
        // マニフェストがあるので宛先は読み込めるように見える。したがって拒否の理由はバックアップが無いことだけでありうる。
        await fsp.mkdir(destination, { recursive: true });
        await fsp.writeFile(path.join(destination, 'version'), 'two');
        await fsp.writeFile(
          path.join(destination, EXTENSIONS_CONFIG_FILENAME),
          '{"name":"demo"}',
        );
        await plantJournal({
          transactionId,
          operation: 'install',
          phase: 'prepared',
          destinationDirectory: destination,
          stagingDirectory: path.join(storeDir, 'staging', transactionId),
          backupDirectory: path.join(storeDir, 'rollback', transactionId),
          previousGeneration: 0,
          targetGeneration: 1,
          targetSnapshot,
        });
        const rm = fsp.rm.bind(fsp);
        let destinationRemovals = 0;
        const rmSpy = vi
          .spyOn(fsp, 'rm')
          .mockImplementation(async (target, opts) => {
            if (String(target) === destination) {
              destinationRemovals += 1;
              throw lockError(destination);
            }
            return await rm(target, opts);
          });

        try {
          // Nothing can restore this destination, so the store must not adopt
          // the leftover tree as an installed extension and carry on.
          // この宛先は何からも復元できないので、ストアは残ったツリーをインストール済み拡張として採用して処理を続けてはならない。
          const first: unknown = await store
            .readSnapshot()
            .catch((error: unknown) => error);
          firstRead(first);
          expect(await leftoverJournals()).toHaveLength(1);
          // The refusal still got its mark and window: the next read rejects
          // from the window check without re-attempting the doomed restore.
          // 拒否の際もマークと再試行ウィンドウは記録される: 次の読み取りは、失敗が確定している復元を再試行せず、ウィンドウチェックで拒否する。
          const attempted = destinationRemovals;
          expect(attempted).toBeGreaterThan(0);
          const second: unknown = await store
            .readSnapshot()
            .catch((error: unknown) => error);
          secondRead(second);
          expect(destinationRemovals).toBe(attempted);
          const [name] = await leftoverJournals();
          const journal = JSON.parse(
            await fsp.readFile(
              path.join(storeDir, 'transactions', name!),
              'utf8',
            ),
          ) as { rollbackBlocked?: boolean; rollbackRetryAt?: number };
          expect(journal).toMatchObject({
            rollbackBlocked: true,
            rollbackRetryAt: expect.any(Number),
          });
        } finally {
          rmSpy.mockRestore();
        }
      });
    }

    // 【補足】コピーモードのアンインストールで中身（マニフェスト含む）が消えた後、ルート削除と復元の両方が保持された場合、
    // マニフェストの無い抜け殻をインストール済みとして扱わず、呼び出し元を止めることを確認する。
    it('stops the caller when a copy-mode uninstall leaves no manifest behind', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'c2'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        emptyDirectory: (directory: string, budget: unknown) => Promise<void>;
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      // The wipe deletes everything, the manifest included, then the holder
      // refuses the root - and the restore that could put it back is held too.
      // 全消去はマニフェストも含めすべてを削除し、その後保持者がルートの削除を拒否する — さらに、それを元に戻せたはずの復元も保持される。
      vi.spyOn(internals, 'emptyDirectory').mockImplementation(
        async (directory: string) => {
          for (const name of await fsp.readdir(directory)) {
            await fsp.rm(path.join(directory, name), {
              recursive: true,
              force: true,
            });
          }
          throw lockError(directory);
        },
      );
      const copyTree = internals.copyTree.bind(store);
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          // The backup copy lands; the restore that would put the manifest
          // back is held.
          // バックアップのコピーは成功する。マニフェストを戻すはずの復元は保持される。
          if (source === destination) {
            return await copyTree(source, target, budget);
          }
          throw lockError(source);
        },
      );

      try {
        await expect(
          store.commitArtifact({
            operation: 'uninstall',
            identity,
            destinationDirectory: destination,
          }),
        ).rejects.toBeInstanceOf(AggregateError);
        // Absorbing this would keep the manifest-less husk the design forbids.
        // これを吸収してしまうと、設計上禁止している「マニフェストの無い抜け殻」が残ってしまう。
        await expect(store.readSnapshot()).rejects.toBeInstanceOf(
          ExtensionDirectoryLockedError,
        );
        expect(
          fs.existsSync(path.join(destination, EXTENSIONS_CONFIG_FILENAME)),
        ).toBe(false);
        expect(await leftoverJournals()).toHaveLength(1);
      } finally {
        vi.restoreAllMocks();
      }
    });

    // 【補足】後片付け（バックアップ削除）がロック以外の理由（EIO）で失敗した場合も、再スローする前にジャーナルに
    // cleanupPending をマークし、後のパスで半分消えたバックアップから再び復元しない（後片付けだけをやり直す）ことを確認する。
    it('marks a cleanup that failed for another reason before rethrowing it', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'c3'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      const rollbackRoot = path.join(storeDir, 'rollback');
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      const restored: string[] = [];
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          if (source.startsWith(rollbackRoot)) restored.push(source);
          if (source === staging) throw lockError(source);
          return await copyTree(source, target, budget);
        },
      );
      // The backup removal dies mid-way on a non-lock error once the demote
      // has renamed the backup, leaving a half-deleted one behind.
      // バックアップを降格（.partial へリネーム）した後、その削除がロック以外のエラーで途中で失敗し、半分削除されたバックアップが残る。
      const rm = fsp.rm.bind(fsp);
      let faulted = false;
      const rmSpy = vi
        .spyOn(fsp, 'rm')
        .mockImplementation(async (target, opts) => {
          const targetPath = String(target);
          if (
            !faulted &&
            targetPath.endsWith('.partial') &&
            fs.existsSync(targetPath)
          ) {
            faulted = true;
            const [first] = await fsp.readdir(targetPath);
            await rm(path.join(targetPath, first!), {
              recursive: true,
              force: true,
            });
            throw Object.assign(new Error('EIO: i/o error, rm'), {
              code: 'EIO',
            });
          }
          return await rm(target, opts);
        });

      try {
        const failure: unknown = await store
          .commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: staging,
            destinationDirectory: destination,
          })
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(AggregateError);
        expect(
          (failure as { errors: Array<{ code?: string }> }).errors[1].code,
        ).toBe('EIO');
        const [journalName] = await leftoverJournals();
        const journal = JSON.parse(
          await fsp.readFile(
            path.join(storeDir, 'transactions', journalName!),
            'utf8',
          ),
        ) as { cleanupPending?: boolean; rollbackBlocked?: boolean };
        // The restore is done, so the step owed is the cleanup: a later pass
        // must not restore again from the half-deleted backup.
        // 復元は完了しているので、負っている手順は後片付けである: 後のパスが半分削除されたバックアップから再び復元してはならない。
        expect(journal.cleanupPending).toBe(true);
        expect(journal.rollbackBlocked).toBeUndefined();
        const restoresBefore = restored.length;
        await store.readSnapshot();
        expect(restored).toHaveLength(restoresBefore);
        expect(await leftoverJournals()).toEqual([]);
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('one');
      } finally {
        rmSpy.mockRestore();
        vi.restoreAllMocks();
      }
    });

    // 【補足】ジャーナルファイル自体の削除がインデクサー等に一時的に保持されても、再試行で削除できることを確認する。
    it('retries the journal unlink a holder released', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'c4'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          if (source === staging) throw lockError(source);
          return await copyTree(source, target, budget);
        },
      );
      // An indexer holds the journal file itself for one attempt.
      // インデクサーがジャーナルファイル自体を 1 回の試行の間だけ保持する。
      const rm = fsp.rm.bind(fsp);
      const transactionsRoot = path.join(storeDir, 'transactions');
      let heldJournal = false;
      const rmSpy = vi
        .spyOn(fsp, 'rm')
        .mockImplementation(async (target, opts) => {
          const targetPath = String(target);
          if (!heldJournal && targetPath.startsWith(transactionsRoot)) {
            heldJournal = true;
            throw lockError(targetPath);
          }
          return await rm(target, opts);
        });

      try {
        const failure: unknown = await store
          .commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: staging,
            destinationDirectory: destination,
          })
          .catch((error: unknown) => error);

        // The rollback completed, so this is the swap failure and not a
        // "rollback recovery did not complete" aggregate.
        // ロールバックは完了したので、これは入れ替えの失敗であって、「ロールバック復旧が完了しなかった」という集約エラーではない。
        expect(failure).toBeInstanceOf(ExtensionDirectoryLockedError);
        expect(heldJournal).toBe(true);
        expect(await leftoverJournals()).toEqual([]);
        expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('one');
      } finally {
        rmSpy.mockRestore();
        vi.restoreAllMocks();
      }
    });

    // Every step of a swap that a descendant handle can defeat has to report the
    // extension directory, not a raw errno and not an internal rollback path.
    // 子孫（配下のファイル）のハンドルによって阻まれうる入れ替えの各手順は、生の errno や内部のロールバックパスではなく、
    // 拡張機能のディレクトリを報告しなければならない。
    // 【補足】以下の heldSwapSteps は「どの手順を保持（ロック）するか」を表すテーブルで、後続の for ループでケースごとにテストを生成する。
    const heldSwapSteps: Array<{
      name: string;
      id: string;
      /** Whether the failed swap leaves nothing of its own behind. （失敗した入れ替えが自分の残骸を何も残さないかどうか。） */
      residue: boolean;
      hold: (
        store: ExtensionStore,
        staging: string,
        destination: string,
      ) => void;
    }> = [
      {
        name: 'staged rename',
        id: 'c5',
        residue: true,
        // Rename mode: only the staging -> destination hop is held.
        // rename モード: ステージング → 宛先 の移動だけを保持する。
        hold: (_store, staging, destination) => {
          renameFault.inspect = (src, dest) =>
            src === staging && dest === destination
              ? lockError(src)
              : undefined;
        },
      },
      {
        name: 'half-copied backup cleanup',
        id: 'c6',
        residue: false,
        // The removal of the half-copied backup's `.partial` is held for good.
        // 半分コピーされたバックアップの `.partial` の削除は、ずっと保持される。
        hold: (_store, _staging, destination) => {
          renameFault.inspect = (src) =>
            src === destination ? lockError(src) : undefined;
          const rm = fsp.rm.bind(fsp);
          vi.spyOn(fsp, 'rm').mockImplementation(async (target, opts) => {
            if (String(target).endsWith('.partial'))
              throw lockError(String(target));
            return await rm(target, opts);
          });
        },
      },
      {
        name: 'backup copy',
        id: 'c7',
        residue: true,
        // A scanner holding one installed file makes the backup copy EBUSY, the
        // row the design measured for a handle that withholds delete sharing.
        // インストール済みファイルを 1 つ掴んでいるスキャナーが、バックアップのコピーを EBUSY にする。
        // 削除共有（delete sharing）を許さないハンドルについて、設計時に計測された挙動の行。
        hold: (store, _staging, destination) => {
          renameFault.inspect = (src) =>
            src === destination ? lockError(src) : undefined;
          const internals = store as unknown as {
            copyTree: (source: string) => Promise<void>;
          };
          vi.spyOn(internals, 'copyTree').mockImplementation(
            async (source: string) => {
              if (source === destination) {
                throw Object.assign(
                  new Error('EBUSY: resource busy or locked, copyfile'),
                  { code: 'EBUSY', path: source },
                );
              }
            },
          );
        },
      },
      {
        name: 'backup publish rename',
        id: 'c8',
        residue: true,
        // The copy is complete but the one rename that publishes it is held.
        // コピーは完了しているが、それを公開する唯一の rename が保持される。
        hold: (_store, _staging, destination) => {
          renameFault.inspect = (src) =>
            src === destination || src.endsWith('.partial')
              ? lockError(src)
              : undefined;
        },
      },
    ];

    // 【補足】heldSwapSteps の各ケースについて、手順が保持されたときに ExtensionDirectoryLockedError が
    // 拡張ディレクトリ名を含み（内部の rollback パスは含まない）、成果物が元のまま（one）で、
    // residue に応じて残骸が無い／後片付けのみ未完了のジャーナルが残ることを確認する。
    for (const step of heldSwapSteps) {
      it(`reports the locked directory when the ${step.name} is held`, async () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const store = makeStore();
        const identity = { id: step.id.repeat(32), name: 'demo' };
        const destination = path.join(extensionsDir, 'demo');
        await store.ensureInitialized([identity]);
        await installDemo(store, identity, destination);
        const staging = await stageUpdate(store);
        step.hold(store, staging, destination);

        const failure: unknown = await store
          .commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: staging,
            destinationDirectory: destination,
          })
          .catch((error: unknown) => error);

        try {
          expect(failure).toBeInstanceOf(ExtensionDirectoryLockedError);
          expect((failure as Error).message).toContain(destination);
          expect((failure as Error).message).not.toContain(
            path.join('extension-store', 'rollback'),
          );
          expect(
            await fsp.readFile(path.join(destination, 'version'), 'utf8'),
          ).toBe('one');
          if (step.residue) {
            // A swap that never landed leaves nothing behind.
            // 一度も適用されなかった入れ替えは何も残さない。
            expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual(
              [],
            );
            expect(await leftoverJournals()).toEqual([]);
          } else {
            // Nothing was copied yet, but the `.partial` removal keeps failing,
            // so the journal stays and owes only the cleanup a later operation
            // repeats.
            // まだ何もコピーされていないが、`.partial` の削除が失敗し続けるので、ジャーナルは残り、後の操作が繰り返す後片付けだけを負う。
            const [name] = await leftoverJournals();
            expect(name).toBeDefined();
            const journal = JSON.parse(
              await fsp.readFile(
                path.join(storeDir, 'transactions', name!),
                'utf8',
              ),
            ) as Record<string, unknown>;
            expect(journal).toMatchObject({ cleanupPending: true });
            expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual(
              [],
            );
          }
        } finally {
          vi.restoreAllMocks();
        }
      });
    }

    // 【補足】Windows 以外では、ステージング→宛先の rename 失敗は生の errno（EPERM）のまま返り、rename モードのロールバックで元に戻ることを確認する。
    it('leaves the staged rename errno raw off Windows', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      const store = makeStore();
      const identity = { id: 'c9'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      // The hop the win32 rows report as locked keeps its raw errno off
      // Windows, where the hint would blame sessions that cannot fix a denial.
      // win32 のケースでロックとして報告される移動は、Windows 以外では生の errno のまま返す。そこでヒントを出すと、拒否を解消できないセッションのせいにしてしまうため。
      renameFault.inspect = (src, dest) =>
        src === staging && dest === destination ? lockError(src) : undefined;

      const failure: unknown = await store
        .commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: staging,
          destinationDirectory: destination,
        })
        .catch((error: unknown) => error);

      expect(failure).not.toBeInstanceOf(ExtensionDirectoryLockedError);
      expect(failure).toMatchObject({ code: 'EPERM' });
      // The rename-mode rollback still put the installed tree back.
      // rename モードのロールバックは、それでもインストール済みツリーを元に戻した。
      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('one');
    });

    // 【補足】ロールバック領域の削除が一時的に保持されても、後始末の中で吸収（再試行）され、コミットがきれいに完了することを確認する。
    it('retries a backup removal the holder released', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'd8'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const rollbackRoot = path.join(storeDir, 'rollback');
      // An indexer holds one removal under the rollback area for one attempt
      // - whichever runs first, the teardown absorbs it inside the commit.
      // インデクサーがロールバック領域配下の削除を 1 回の試行の間だけ保持する — どの削除が先に走っても、後始末がコミット内でそれを吸収する。
      const rm = fsp.rm.bind(fsp);
      let held = false;
      const rmSpy = vi
        .spyOn(fsp, 'rm')
        .mockImplementation(async (target, opts) => {
          const targetPath = String(target);
          if (!held && targetPath.startsWith(rollbackRoot)) {
            held = true;
            throw lockError(targetPath);
          }
          return await rm(target, opts);
        });

      try {
        await store.commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: await stageUpdate(store),
          destinationDirectory: destination,
        });
        expect(held).toBe(true);
      } finally {
        rmSpy.mockRestore();
      }

      // Absorbed inside the teardown: the commit is clean instead of leaving a
      // journal that owes a removal.
      // 後始末の中で吸収される: コミットは、削除を負ったジャーナルを残すことなく、きれいに完了する。
      expect(await leftoverJournals()).toEqual([]);
      expect(await fsp.readdir(rollbackRoot)).toEqual([]);
    });

    // Without the restore's own kind-conflict pass, `fsp.cp` refuses to put
    // a file back where the defeated apply left a directory, and the journal
    // re-fails on every later read with an errno nobody can act on.
    // 復元処理自身に「種類の衝突（ファイル↔ディレクトリ）」を解消するパスが無いと、阻まれた適用がディレクトリを残した場所に
    // `fsp.cp` はファイルを戻すことを拒否し、ジャーナルは以後の読み取りのたびに誰も対処できない errno で失敗し続ける。
    // 【補足】適用コピーがエントリの種類を変えた途中で失敗しても、ロールバックが元のファイルを正しく復元することを確認する。
    it('restores an entry whose kind the defeated apply copy changed', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'e7'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      // v1 ships docs as a file; the update would make it a directory.
      // v1 は docs をファイルとして配布しており、更新はそれをディレクトリにする。
      await fsp.writeFile(path.join(destination, 'docs'), 'one');
      const staging = await store.createStagingDirectory();
      await fsp.writeFile(path.join(staging, 'version'), 'two');
      await fsp.writeFile(
        path.join(staging, EXTENSIONS_CONFIG_FILENAME),
        '{"name":"demo"}',
      );
      await fsp.mkdir(path.join(staging, 'docs'), { recursive: true });
      await fsp.writeFile(path.join(staging, 'docs', 'page.md'), 'two');
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          if (source === staging) {
            // The apply dies right where the kind conflict now stands: the
            // file is gone and its directory replacement is half there.
            // 適用は、種類の衝突がまさに起きている場所で失敗する: ファイルは消え、置き換えのディレクトリは半分だけできている。
            await fsp.rm(path.join(target, 'docs'), { force: true });
            await fsp.mkdir(path.join(target, 'docs'), { recursive: true });
            throw lockError(source);
          }
          return await copyTree(source, target, budget);
        },
      );

      try {
        await expect(
          store.commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: staging,
            destinationDirectory: destination,
          }),
        ).rejects.toBeInstanceOf(ExtensionDirectoryLockedError);
      } finally {
        vi.restoreAllMocks();
      }
      // The rollback put the file back over the half-made directory.
      // ロールバックは、作りかけのディレクトリの上にファイルを戻した。
      expect((await fsp.stat(path.join(destination, 'docs'))).isFile()).toBe(
        true,
      );
      expect(await fsp.readFile(path.join(destination, 'docs'), 'utf8')).toBe(
        'one',
      );
      expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
      expect(await leftoverJournals()).toEqual([]);
    });

    // 【補足】ブロックされたロールバックは、再試行ウィンドウ（rollbackRetryAt）を待ってから再試行することを確認する。主な検証点:
    //   1. 最初の復旧試行でジャーナルにマークとウィンドウが記録される
    //   2. ウィンドウ内の読み取りはツリーに触れない（保持され続けるディレクトリを毎回再コピーしない）
    //   3. ウィンドウが過ぎれば再試行される。ウィンドウ無し（古いビルドの形式）や遠すぎる期限も「期限到来」とみなす
    //   4. 未解決の宛先は新しいトランザクションを拒否するが、他の拡張には影響しない
    //   5. 保持者が解放されれば、その宛先への変更が自ら再試行を強制し、自己修復する
    it('waits a window before retrying a blocked rollback', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'd1'.repeat(32), name: 'demo' };
      const other = { id: 'd2'.repeat(32), name: 'other' };
      const destination = path.join(extensionsDir, 'demo');
      const otherDir = path.join(extensionsDir, 'other');
      await store.ensureInitialized([identity, other]);
      await installDemo(store, identity, destination);
      const otherStaging = await store.createStagingDirectory();
      await fsp.writeFile(path.join(otherStaging, 'version'), 'one');
      await fsp.writeFile(
        path.join(otherStaging, EXTENSIONS_CONFIG_FILENAME),
        '{"name":"other"}',
      );
      await store.commitArtifact({
        operation: 'install',
        identity: other,
        stagingDirectory: otherStaging,
        destinationDirectory: otherDir,
        initialActivation: { scope: 'user' },
      });
      const staging = await stageUpdate(store);
      const rollbackRoot = path.join(storeDir, 'rollback');
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      const restored: string[] = [];
      // The restore is held while the flag says so, so the case can also
      // watch the journal heal once the holder lets go.
      // 復元はフラグが立っている間だけ保持されるので、保持者が解放した後にジャーナルが回復する様子もこのケースで観察できる。
      let holdRestore = true;
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          if (source.startsWith(rollbackRoot)) restored.push(source);
          if (
            holdRestore &&
            (source.startsWith(rollbackRoot) || source === staging)
          ) {
            throw lockError(source);
          }
          return await copyTree(source, target, budget);
        },
      );

      try {
        const failure: unknown = await store
          .commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: staging,
            destinationDirectory: destination,
          })
          .catch((error: unknown) => error);

        // The rollback itself was defeated too, so the caller gets both.
        // ロールバック自体も阻まれたので、呼び出し元は両方（入れ替えの失敗とロールバックの失敗）を受け取る。
        expect(failure).toBeInstanceOf(AggregateError);
        const attempted = restored.length;
        expect(attempted).toBeGreaterThan(0);

        const readJournal = async () => {
          const [name] = await leftoverJournals();
          return {
            journalPath: path.join(storeDir, 'transactions', name!),
            journal: JSON.parse(
              await fsp.readFile(
                path.join(storeDir, 'transactions', name!),
                'utf8',
              ),
            ) as { rollbackRetryAt?: number; rollbackBlocked?: boolean },
          };
        };
        // The first recovery attempt is what marks the journal, with a window...
        // 最初の復旧試行がジャーナルにマークを付け、ウィンドウを設定する…
        await store.readSnapshot();
        const marked = await readJournal();
        expect(marked.journal.rollbackBlocked).toBe(true);
        expect(marked.journal.rollbackRetryAt!).toBeGreaterThan(Date.now());
        // ...and reads inside the window leave the tree alone, so a permanently
        // held directory cannot make every read re-copy it under the store lock.
        // …そしてウィンドウ内の読み取りはツリーに触れないので、ずっと保持されたディレクトリのせいで、すべての読み取りがストアロック下で再コピーすることはない。
        const settled = restored.length;
        await store.readSnapshot();
        await store.readSnapshot();
        expect(restored).toHaveLength(settled);
        // Once the window passes recovery tries again, so the destination is not
        // wedged after the holder lets go.
        // ウィンドウが過ぎれば復旧は再試行されるので、保持者が解放した後に宛先が詰まったままにはならない。
        await expireJournalWindow(marked.journalPath);
        await store.readSnapshot();
        expect(restored.length).toBeGreaterThan(settled);

        // A marked journal with no window at all - the shape left by a build
        // that predates rollbackRetryAt - is treated as due, never as skipped
        // forever: absent means now.
        // ウィンドウを全く持たないマーク済みジャーナル — rollbackRetryAt 導入前のビルドが残す形 — は、
        // 永遠にスキップされるのではなく期限到来として扱われる: 無いことは「今」を意味する。
        const reMarked = await readJournal();
        const legacy = { ...reMarked.journal } as Record<string, unknown>;
        delete legacy['rollbackRetryAt'];
        await fsp.writeFile(reMarked.journalPath, JSON.stringify(legacy));
        const beforeLegacy = restored.length;
        await store.readSnapshot();
        expect(restored.length).toBeGreaterThan(beforeLegacy);
        expect((await readJournal()).journal.rollbackRetryAt!).toBeGreaterThan(
          Date.now(),
        );

        // A deadline further out than any window this code writes is a moved
        // clock, not a live window: the retry must come due, not wedge.
        // このコードが書くどのウィンドウよりも遠い期限は、生きたウィンドウではなく時計がずれた結果である:
        // 再試行は詰まるのではなく期限到来にならなければならない。
        // 【補足】再マーク後の期限は上限（約 6 秒）に切り詰められていることも確認している。
        const skewed = await readJournal();
        await fsp.writeFile(
          skewed.journalPath,
          JSON.stringify({
            ...skewed.journal,
            rollbackRetryAt: Date.now() + 10 * 60 * 1000,
          }),
        );
        const beforeSkew = restored.length;
        await store.readSnapshot();
        expect(restored.length).toBeGreaterThan(beforeSkew);
        const reMarkedAfterClamp = await readJournal();
        expect(
          reMarkedAfterClamp.journal.rollbackRetryAt! - Date.now(),
        ).toBeLessThanOrEqual(6000);

        // The destination still refuses a new transaction with the actionable
        // text, and only that destination: another extension is unaffected.
        // 宛先は引き続きユーザーが対処可能な文言で新しいトランザクションを拒否する。対象はその宛先だけで、他の拡張は影響を受けない。
        await expect(
          store.commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: await stageUpdate(store),
            destinationDirectory: destination,
          }),
        ).rejects.toBeInstanceOf(ExtensionDirectoryLockedError);
        const otherUpdate = await store.createStagingDirectory();
        await fsp.writeFile(path.join(otherUpdate, 'version'), 'two');
        await fsp.writeFile(
          path.join(otherUpdate, EXTENSIONS_CONFIG_FILENAME),
          '{"name":"other"}',
        );
        await store.commitArtifact({
          operation: 'update',
          identity: other,
          stagingDirectory: otherUpdate,
          destinationDirectory: otherDir,
        });
        expect(await fsp.readFile(path.join(otherDir, 'version'), 'utf8')).toBe(
          'two',
        );

        // With the holder gone, a plain read still defers inside the window,
        // but a mutation of this destination forces its own retry: the
        // restore lands, the journal and backup clear, and commits resume -
        // self-heal, not a wedge until expiry.
        // 保持者がいなくなっても、単なる読み取りはウィンドウ内では先送りする。しかしこの宛先への変更は自分で再試行を強制する:
        // 復元が完了し、ジャーナルとバックアップが片付き、コミットが再開する — 期限切れまで詰まるのではなく自己修復する。
        holdRestore = false;
        await store.readSnapshot();
        expect(await leftoverJournals()).toHaveLength(1);
        await store.commitArtifact({
          operation: 'update',
          identity,
          stagingDirectory: await stageUpdate(store),
          destinationDirectory: destination,
        });
        expect(await leftoverJournals()).toEqual([]);
        expect(await fsp.readdir(rollbackRoot)).toEqual([]);
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('two');
      } finally {
        vi.restoreAllMocks();
      }
    });

    // Stacked journals for one destination: replay order decides which
    // backup the tree ends on, and the key must be one a pass cannot move -
    // marking a journal rewrites its mtime.
    // 1 つの宛先に積み重なったジャーナル: 再実行の順序が、ツリーが最終的にどのバックアップの状態になるかを決める。
    // その順序キーは、パスによって動かせないものでなければならない — ジャーナルをマークすると mtime が書き換わるため。
    // 【補足】T1（世代 1→2、バックアップ one）の上に T2（世代 2→3、バックアップ two）が積まれた状態を作る。
    // 正しい巻き戻しは T2→T1 の順（新しい順）で、最終的に one に戻る。
    const plantStackedPair = async (store: ExtensionStore) => {
      const identity = { id: 'da'.repeat(32), name: 'demo' };
      const snapshot = await targetSnapshotFor(store, identity);
      const destination = path.join(extensionsDir, 'demo');
      await fsp.mkdir(destination, { recursive: true });
      await fsp.writeFile(
        path.join(destination, EXTENSIONS_CONFIG_FILENAME),
        '{"name":"demo"}',
      );
      await fsp.writeFile(path.join(destination, 'version'), 'three');
      // T2 stacks on T1, so its backup holds the post-T1 tree. T1 is planted
      // last and ends up the newest by mtime.
      // The on-disk snapshot sits at generation 1 after initialization, so
      // the stacked pair spans generations 1->2 and 2->3.
      // T2 は T1 の上に積まれているので、そのバックアップは T1 適用後のツリーを持つ。T1 は最後に植え付けられ、mtime では最新になる。
      // ディスク上のスナップショットは初期化後に世代 1 なので、積まれた 2 件は世代 1→2 と 2→3 にまたがる。
      await plantJournal(
        {
          transactionId: 'stack-t2',
          operation: 'update',
          phase: 'prepared',
          destinationDirectory: destination,
          stagingDirectory: path.join(storeDir, 'staging', 'stack-t2'),
          backupDirectory: path.join(storeDir, 'rollback', 'stack-t2'),
          swapStrategy: 'copy',
          previousGeneration: 2,
          targetGeneration: 3,
          targetSnapshot: { ...snapshot, generation: 3 },
        },
        { [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}', version: 'two' },
      );
      await plantJournal(
        {
          transactionId: 'stack-t1',
          operation: 'update',
          phase: 'prepared',
          destinationDirectory: destination,
          stagingDirectory: path.join(storeDir, 'staging', 'stack-t1'),
          backupDirectory: path.join(storeDir, 'rollback', 'stack-t1'),
          swapStrategy: 'copy',
          previousGeneration: 1,
          targetGeneration: 2,
          targetSnapshot: { ...snapshot, generation: 2 },
        },
        { [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}', version: 'one' },
      );
      return { identity, destination, snapshot };
    };

    // 【補足】積み重なったジャーナルの復元（rollback 配下からのコピー）と適用（ステージングからのコピー）を、
    // 返す state オブジェクトのフラグで個別に保持（ロック）できるようにするヘルパー。
    const holdStackedRestores = (
      store: ExtensionStore,
      rollbackRoot: string,
      staging: () => string | undefined,
    ) => {
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      const state = { holdRestore: true, holdApply: false };
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          if (state.holdRestore && source.startsWith(rollbackRoot)) {
            throw lockError(source);
          }
          if (state.holdApply && source === staging()) {
            throw lockError(source);
          }
          return await copyTree(source, target, budget);
        },
      );
      return state;
    };

    // 【補足】積み重なったジャーナルが、復旧経路（読み取り時）でもガード経路（新しいコミット時の強制再試行）でも、
    // mtime やディレクトリの並び順に左右されず「新しい順（T2→T1）」で再実行されることを確認する。
    // 最後に、先送りされた宛先の古いジャーナル（T1）は、新しい方（T2）が保持されている間は適用されないことも検証する。
    it('replays stacked journals newest-first through recovery and the guard', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const { identity, destination } = await plantStackedPair(store);
      const rollbackRoot = path.join(storeDir, 'rollback');
      let stagingDir: string | undefined;
      const state = holdStackedRestores(store, rollbackRoot, () => stagingDir);
      try {
        // Pass 1 defeats both rollbacks and marks both journals - the last
        // mark moves its journal to the front of any mtime-ordered replay.
        // パス 1 は両方のロールバックを阻まれ、両方のジャーナルをマークする — 最後のマークは、そのジャーナルを mtime 順の再実行の先頭へ移動させる。
        await store.readSnapshot();
        expect((await leftoverJournals()).sort()).toEqual([
          'stack-t1.json',
          'stack-t2.json',
        ]);

        // Guard path: the forced retry follows recovery's newest-first
        // order, not bare readdir. With the holder gone the commit unwinds
        // T2 then T1, and only its own defeated apply fails.
        // ガード経路: 強制再試行は単なる readdir の順ではなく、復旧と同じ新しい順に従う。保持者がいなくなれば、
        // コミットは T2、次に T1 の順で巻き戻し、失敗するのは自分自身の阻まれた適用だけになる。
        state.holdRestore = false;
        stagingDir = await stageUpdate(store);
        state.holdApply = true;
        renameFault.inspect = (src) =>
          src === destination ? lockError(src) : undefined;
        await expect(
          store.commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: stagingDir,
            destinationDirectory: destination,
          }),
        ).rejects.toBeInstanceOf(ExtensionDirectoryLockedError);
        expect(await leftoverJournals()).toEqual([]);
        expect(await fsp.readdir(rollbackRoot)).toEqual([]);
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('one');

        // Recovery path: a fresh stack, marked by a pass that left T1 the
        // newest mtime, must still unwind T2 before T1 once due - even with
        // a pending journal for a second destination interleaved between
        // them. A comparator that switches keys on destination equality is
        // not a valid ordering, and V8 then emits the pair oldest-first for
        // some readdir orders, so pin one such order for the witness.
        // 復旧経路: T1 の mtime が最新になるようにマークされた新しいスタックも、期限が来れば T2 を T1 より先に巻き戻さなければならない
        // — 2 つ目の宛先の保留中ジャーナルが間に挟まっていても。宛先が等しいかどうかでキーを切り替える比較関数は有効な順序関係にならず、
        // V8 はある readdir の順序でこのペアを古い順に出力してしまうので、その順序の 1 つを固定して証拠とする。
        // 【補足】Array.prototype.sort の比較関数が推移律を満たさないと、結果は入力順に依存する（V8 の TimSort の実装次第）。
        state.holdApply = false;
        state.holdRestore = true;
        const { snapshot } = await plantStackedPair(store);
        const otherDir = path.join(extensionsDir, 'other');
        await fsp.mkdir(otherDir, { recursive: true });
        await fsp.writeFile(
          path.join(otherDir, EXTENSIONS_CONFIG_FILENAME),
          '{"name":"other"}',
        );
        await fsp.writeFile(path.join(otherDir, 'version'), 'b-old');
        await plantJournal(
          {
            transactionId: 'stack-o',
            operation: 'update',
            phase: 'prepared',
            destinationDirectory: otherDir,
            stagingDirectory: path.join(storeDir, 'staging', 'stack-o'),
            backupDirectory: path.join(storeDir, 'rollback', 'stack-o'),
            swapStrategy: 'copy',
            previousGeneration: 3,
            targetGeneration: 4,
            targetSnapshot: { ...snapshot, generation: 4 },
          },
          {
            [EXTENSIONS_CONFIG_FILENAME]: '{"name":"other"}',
            version: 'b-old',
          },
        );
        await store.readSnapshot();
        // Expire oldest-first so the rewrites leave T1 the newest mtime.
        // 古い順に期限切れにして、書き換えの結果 T1 が最新の mtime になるようにする。
        await expireJournalWindow(
          path.join(storeDir, 'transactions', 'stack-t2.json'),
          path.join(storeDir, 'transactions', 'stack-o.json'),
          path.join(storeDir, 'transactions', 'stack-t1.json'),
        );
        state.holdRestore = false;
        const readdir = fsp.readdir.bind(fsp);
        const transactionsRoot = path.join(storeDir, 'transactions');
        const readdirSpy = vi
          .spyOn(fsp, 'readdir')
          .mockImplementation(async (dir, opts) =>
            String(dir) === transactionsRoot
              ? (['stack-t1.json', 'stack-o.json', 'stack-t2.json'] as never)
              : (readdir(
                  dir as Parameters<typeof readdir>[0],
                  opts as Parameters<typeof readdir>[1],
                ) as unknown as never),
          );
        try {
          await store.readSnapshot();
        } finally {
          readdirSpy.mockRestore();
        }
        expect(await leftoverJournals()).toEqual([]);
        expect(await fsp.readdir(rollbackRoot)).toEqual([]);
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('one');
        expect(await fsp.readFile(path.join(otherDir, 'version'), 'utf8')).toBe(
          'b-old',
        );

        // Older journal of a deferred destination must not apply: hold only T2's
        // restore, T1 stays marked but untouched and its backup survives.
        // 先送りされた宛先の古いジャーナルは適用してはならない: T2 の復元だけを保持すると、T1 はマークされたまま手付かずで、そのバックアップも残る。
        await plantStackedPair(store);
        const internals2 = store as unknown as {
          copyTree: (
            source: string,
            target: string,
            budget: unknown,
          ) => Promise<void>;
        };
        const copyTree2 = internals2.copyTree.bind(store);
        const rollbackRoot2 = path.join(storeDir, 'rollback');
        vi.spyOn(internals2, 'copyTree').mockImplementation(
          async (source: string, target: string, budget: unknown) => {
            if (source === path.join(rollbackRoot2, 'stack-t2')) {
              throw lockError(source);
            }
            return await copyTree2(source, target, budget);
          },
        );
        await store.readSnapshot();
        expect((await leftoverJournals()).sort()).toEqual([
          'stack-t1.json',
          'stack-t2.json',
        ]);
        expect(
          await fsp.stat(path.join(rollbackRoot2, 'stack-t1')),
        ).toBeDefined();
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('three');
      } finally {
        vi.restoreAllMocks();
      }
    });

    // 【補足】ロック以外の理由（ENOENT）で復元に失敗したジャーナルは、名前を変えず（隔離せず）負債として残し、
    // ウィンドウ内は再試行せず読み取りを拒否し、障害が解消された後のパスで巻き戻しを完了して残骸も回収することを確認する。
    it('keeps an owed journal whose restore fails for a non-lock reason and heals it once the fault clears', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const { destination } = await plantStackedPair(store);
      const rollbackRoot = path.join(storeDir, 'rollback');
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      let restoreAttempts = 0;
      const fault = vi
        .spyOn(internals, 'copyTree')
        .mockImplementation(
          async (source: string, target: string, budget: unknown) => {
            if (source === path.join(rollbackRoot, 'stack-t2')) {
              restoreAttempts += 1;
              const error = new Error('ENOENT') as NodeJS.ErrnoException;
              error.code = 'ENOENT';
              error.path = source;
              throw error;
            }
            return await copyTree(source, target, budget);
          },
        );
      // The caller sees the raw errno, and the journal keeps its name: a failed
      // attempt says nothing about the file, so the owed journal and the
      // residue only it can reach stay where they are.
      // 呼び出し元には生の errno が見え、ジャーナルは名前を保つ: 失敗した試行はファイルについて何も語らないので、
      // 負っているジャーナルと、それだけが到達できる残骸はその場に残る。
      const first: unknown = await store
        .readSnapshot()
        .catch((error: unknown) => error);
      expect((first as NodeJS.ErrnoException).code).toBe('ENOENT');
      expect((await leftoverJournals()).sort()).toEqual([
        'stack-t1.json',
        'stack-t2.json',
      ]);
      expect(await fsp.stat(path.join(rollbackRoot, 'stack-t2'))).toBeDefined();

      // A later caller does not repeat the failing restore - the owed step
      // waits out one window - and is refused meanwhile: nothing was restored,
      // so the destination is not the artifact the snapshot names.
      // 後の呼び出し元は失敗する復元を繰り返さず — 負っている手順はウィンドウ 1 つ分待つ — その間は拒否される:
      // 何も復元されていないので、宛先はスナップショットが示す成果物ではないから。
      await expect(store.readSnapshot()).rejects.toBeInstanceOf(
        ExtensionConflictError,
      );
      expect(restoreAttempts).toBe(1);

      // Clearing the fault is all a later pass needs to finish the unwind and
      // reclaim the residue.
      // 障害を取り除くだけで、後のパスが巻き戻しを完了し、残骸を回収できる。
      fault.mockRestore();
      await expireJournalWindow(
        path.join(storeDir, 'transactions', 'stack-t1.json'),
        path.join(storeDir, 'transactions', 'stack-t2.json'),
      );
      await store.readSnapshot();
      expect(await leftoverJournals()).toEqual([]);
      expect(await fsp.readdir(rollbackRoot)).toEqual([]);
      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('one');
    });

    // 【補足】先送りされたジャーナル（T2）の古い兄弟（T1）にマークを書けなかった場合、黙って続行せず例外を投げ、
    // T1 は未マークのまま・バックアップも残る（安全側に倒す）ことを確認する。atomicWriteFault で T1 への書き込みだけ失敗させている。
    it('throws when the marker write fails for an older sibling of a deferred journal', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const { destination } = await plantStackedPair(store);
      const rollbackRoot = path.join(storeDir, 'rollback');
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          if (source === path.join(rollbackRoot, 'stack-t2')) {
            throw lockError(source);
          }
          return await copyTree(source, target, budget);
        },
      );
      atomicWriteFault.inspect = (target) =>
        target.endsWith('stack-t1.json') ? lockError(target) : undefined;
      try {
        const thrown = await store
          .readSnapshot()
          .catch((error: unknown) => error);
        expect((thrown as NodeJS.ErrnoException).code).toBe('EPERM');
        const t2 = JSON.parse(
          await fsp.readFile(
            path.join(storeDir, 'transactions', 'stack-t2.json'),
            'utf8',
          ),
        );
        expect(t2.rollbackBlocked).toBe(true);
        const t1 = JSON.parse(
          await fsp.readFile(
            path.join(storeDir, 'transactions', 'stack-t1.json'),
            'utf8',
          ),
        );
        expect(t1.rollbackBlocked).toBeUndefined();
        expect(
          await fsp.stat(path.join(rollbackRoot, 'stack-t1')),
        ).toBeDefined();
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('three');
      } finally {
        atomicWriteFault.inspect = undefined;
        vi.restoreAllMocks();
      }
    });

    // 【補足】新しい方のジャーナル（T2）が再試行不能（宛先からマニフェストが消えている）な場合、
    // 古い兄弟（T1）を先に適用（昇格）せず、両方のジャーナルとバックアップを残すことを確認する。
    it('does not promote an older sibling when the newer journal cannot retry', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const { destination } = await plantStackedPair(store);
      // Drop a backup entry so canRetryRollback answers false for T2.
      // バックアップ側にあるエントリを宛先から消して、T2 に対して canRetryRollback が false を返すようにする。
      await fsp.unlink(path.join(destination, EXTENSIONS_CONFIG_FILENAME));
      const rollbackRoot = path.join(storeDir, 'rollback');
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          if (source === path.join(rollbackRoot, 'stack-t2')) {
            throw lockError(source);
          }
          return await copyTree(source, target, budget);
        },
      );
      try {
        const thrown = await store
          .readSnapshot()
          .catch((error: unknown) => error);
        expect(thrown).toBeInstanceOf(ExtensionDirectoryLockedError);
        expect(await leftoverJournals()).toEqual([
          'stack-t1.json',
          'stack-t2.json',
        ]);
        expect(
          await fsp.stat(path.join(rollbackRoot, 'stack-t1')),
        ).toBeDefined();
        expect(
          await fsp.stat(path.join(rollbackRoot, 'stack-t2')),
        ).toBeDefined();
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('three');
      } finally {
        vi.restoreAllMocks();
      }
    });

    // 【補足】ロールバックは完了し後始末（removeTransactionTeardown）だけ失敗した場合、ジャーナルに cleanupPending を付けて残し、
    // 障害が消えた後の読み取りで残りの巻き戻し（T1）と後始末が完了することを確認する。
    it('keeps a rollback-completed journal when only teardown fails', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const { destination } = await plantStackedPair(store);
      const rollbackRoot = path.join(storeDir, 'rollback');
      const internals = store as unknown as {
        removeTransactionTeardown: (
          journal: unknown,
          journalPath: string,
          budget: unknown,
        ) => Promise<void>;
      };
      vi.spyOn(internals, 'removeTransactionTeardown').mockImplementation(
        async () => {
          const error = new Error('EIO') as NodeJS.ErrnoException;
          error.code = 'EIO';
          throw error;
        },
      );
      try {
        const thrown = await store
          .readSnapshot()
          .catch((error: unknown) => error);
        expect((thrown as NodeJS.ErrnoException).code).toBe('EIO');
        const t2 = JSON.parse(
          await fsp.readFile(
            path.join(storeDir, 'transactions', 'stack-t2.json'),
            'utf8',
          ),
        );
        expect(t2.cleanupPending).toBe(true);
        expect(t2.phase).toBe('prepared');
        const t1 = JSON.parse(
          await fsp.readFile(
            path.join(storeDir, 'transactions', 'stack-t1.json'),
            'utf8',
          ),
        );
        expect(t1.cleanupPending).toBeUndefined();
        expect(await leftoverJournals()).toEqual([
          'stack-t1.json',
          'stack-t2.json',
        ]);
        expect(
          await fsp.stat(path.join(rollbackRoot, 'stack-t2')),
        ).toBeDefined();
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('two');
        vi.restoreAllMocks();
        await store.readSnapshot();
        expect(await leftoverJournals()).toEqual([]);
        expect(await fsp.readdir(rollbackRoot)).toEqual([]);
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('one');
      } finally {
        vi.restoreAllMocks();
      }
    });

    // The gate's question is the backup comparison, not the manifest name:
    // a half-wiped uninstall keeps a manifest standing beside a deleted
    // payload, and a plugin or link root loads fine carrying neither name.
    // ゲート（吸収してよいかの判定）が問うのはバックアップとの比較であって、マニフェスト名ではない:
    // 半分消去されたアンインストールは削除されたペイロードの横にマニフェストを残しうるし、プラグインやリンクのルートは
    // どちらの名前も持たずに問題なく読み込める。
    // 【補足】gateStates は「保持された復元の後、宛先がどういう状態なら吸収（absorbs: true＝インストール済みとして続行）してよいか」の
    // テーブル。後続の for ループでケースごとにテストを生成する。
    const gateStates: Array<{
      label: string;
      id: string;
      operation: 'update' | 'uninstall';
      destinationFiles: Record<string, string>;
      destinationDirs?: string[];
      backupFiles: Record<string, string>;
      absorbs: boolean;
      /** A journal already marked inside its window is judged without
       *  touching the tree - the only route that sees the state as it is. */
      // ウィンドウ内で既にマーク済みのジャーナルは、ツリーに触れずに判定される — 状態をありのままに見る唯一の経路。
      premarkedWithinWindow?: boolean;
    }> = [
      {
        label: 'a tree the held restore already made identical',
        id: 'e1',
        operation: 'update',
        destinationFiles: {
          [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}',
          version: 'one',
        },
        backupFiles: {
          [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}',
          version: 'one',
        },
        absorbs: true,
      },
      {
        label: 'an unconverted plugin.json root',
        id: 'e2',
        operation: 'update',
        destinationFiles: { [AGENT_PLUGIN_MANIFEST]: '{"name":"demo"}' },
        backupFiles: { [AGENT_PLUGIN_MANIFEST]: '{"name":"demo"}' },
        absorbs: true,
      },
      {
        label: "a link install's metadata-only root",
        id: 'e3',
        operation: 'uninstall',
        destinationFiles: {
          [INSTALL_METADATA_FILENAME]: '{"type":"link","source":"../src"}',
        },
        backupFiles: {
          [INSTALL_METADATA_FILENAME]: '{"type":"link","source":"../src"}',
        },
        absorbs: true,
      },
      {
        label: 'a half-wiped uninstall whose manifest survived',
        id: 'e4',
        operation: 'uninstall',
        destinationFiles: { [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}' },
        backupFiles: {
          [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}',
          'readme.md': 'one',
        },
        absorbs: false,
      },
      {
        label: 'an entry whose kind the restore did not finish',
        id: 'e5',
        operation: 'update',
        destinationFiles: {
          [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}',
        },
        destinationDirs: ['docs'],
        backupFiles: {
          [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}',
          docs: 'file, not directory',
        },
        absorbs: false,
      },
      {
        label: 'a restore the prune could not finish taking away',
        id: 'e7',
        operation: 'update',
        // The update added a file; the restore put every old entry back and
        // only the prune of this extra one is held. The tree is loadable.
        // 更新でファイルが追加された。復元は古いエントリをすべて戻し、この余分な 1 つの削除（prune）だけが保持されている。ツリーは読み込み可能。
        destinationFiles: {
          [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}',
          version: 'one',
          'added.md': 'two, still standing',
        },
        backupFiles: {
          [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}',
          version: 'one',
        },
        absorbs: true,
      },
      {
        label: 'a marked journal whose entry changed kind inside the window',
        id: 'e6',
        operation: 'update',
        destinationFiles: {
          [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}',
        },
        destinationDirs: ['docs'],
        backupFiles: {
          [EXTENSIONS_CONFIG_FILENAME]: '{"name":"demo"}',
          docs: 'file, not directory',
        },
        absorbs: false,
        premarkedWithinWindow: true,
      },
    ];

    // 【補足】gateStates の各状態について、復元が保持された後の読み取りが吸収（スナップショットを返す）されるか
    // ExtensionDirectoryLockedError で拒否されるかを確認する。どちらの場合もジャーナルにはマークとウィンドウが付き、
    // バックアップを所有し続けることも検証する。
    for (const state of gateStates) {
      it(`decides the blocked-rollback retry on ${state.label}`, async () => {
        Object.defineProperty(process, 'platform', { value: 'win32' });
        const store = makeStore();
        const identity = { id: state.id.repeat(32), name: 'demo' };
        const targetSnapshot = await targetSnapshotFor(store, identity);
        const destination = path.join(extensionsDir, 'demo');
        const transactionId = `gate-${state.id}`;
        const backupDirectory = path.join(storeDir, 'rollback', transactionId);
        await fsp.mkdir(destination, { recursive: true });
        for (const [name, content] of Object.entries(state.destinationFiles)) {
          await fsp.writeFile(path.join(destination, name), content);
        }
        for (const name of state.destinationDirs ?? []) {
          await fsp.mkdir(path.join(destination, name), { recursive: true });
        }
        await plantJournal(
          {
            transactionId,
            operation: state.operation,
            phase: 'prepared',
            destinationDirectory: destination,
            ...(state.operation === 'uninstall'
              ? {}
              : {
                  stagingDirectory: path.join(
                    storeDir,
                    'staging',
                    transactionId,
                  ),
                }),
            backupDirectory,
            swapStrategy: 'copy',
            ...(state.premarkedWithinWindow
              ? {
                  rollbackBlocked: true,
                  rollbackRetryAt: Date.now() + 3000,
                }
              : {}),
            previousGeneration: 0,
            targetGeneration: 1,
            targetSnapshot,
          },
          state.backupFiles,
        );
        const rollbackRoot = path.join(storeDir, 'rollback');
        const internals = store as unknown as {
          copyTree: (
            source: string,
            target: string,
            budget: unknown,
          ) => Promise<void>;
        };
        const copyTree = internals.copyTree.bind(store);
        // The restore is held either way, so only the gate can tell an
        // artifact that is already whole from one still missing content.
        // 復元はどちらの場合も保持されるので、既に完全な成果物と、まだ内容が欠けている成果物を見分けられるのはゲートだけである。
        vi.spyOn(internals, 'copyTree').mockImplementation(
          async (source: string, target: string, budget: unknown) => {
            if (source.startsWith(rollbackRoot)) throw lockError(source);
            return await copyTree(source, target, budget);
          },
        );

        const read: unknown = await store
          .readSnapshot()
          .catch((error: unknown) => error);
        vi.restoreAllMocks();
        if (state.absorbs) {
          // A thrown error is defined too - assert the resolved snapshot.
          // 投げられたエラーも「定義済み（defined）」なので、解決されたスナップショットであることを明示的に確認する。
          expect(read).toMatchObject({ generation: expect.any(Number) });
        } else {
          expect(read).toBeInstanceOf(ExtensionDirectoryLockedError);
        }
        // Either way the attempt got its mark and window, and the journal
        // keeps owning the backup until a retry can finish the restore.
        // どちらの場合も試行にはマークとウィンドウが付き、再試行で復元を完了できるまでジャーナルはバックアップを所有し続ける。
        expect(await leftoverJournals()).toEqual([`${transactionId}.json`]);
        const journal = JSON.parse(
          await fsp.readFile(
            path.join(storeDir, 'transactions', `${transactionId}.json`),
            'utf8',
          ),
        ) as { rollbackBlocked?: boolean; rollbackRetryAt?: number };
        expect(journal.rollbackBlocked).toBe(true);
        expect(journal.rollbackRetryAt!).toBeGreaterThan(Date.now());
      });
    }

    // 【補足】1 回の復旧パスで再試行に使える予算（allowance）はパス全体で 1 つであり、ジャーナルごとではないこと、
    // 予算を使い切っても全ジャーナルには到達してマーク（rollbackBlocked）されることを確認する。
    it('spends one retry allowance per recovery pass', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'd3'.repeat(32), name: 'demo' };
      const targetSnapshot = await targetSnapshotFor(store, identity);
      const destination = path.join(extensionsDir, 'demo');
      await fsp.mkdir(destination, { recursive: true });
      await fsp.writeFile(path.join(destination, 'version'), 'torn');
      await fsp.writeFile(
        path.join(destination, EXTENSIONS_CONFIG_FILENAME),
        '{"name":"demo"}',
      );
      // Stacked transactions for one destination, more of them than one
      // allowance can cover, so a per-journal allowance would show up as
      // attempts the pass should not have spent.
      // 1 つの宛先に積まれたトランザクション。1 つの予算でカバーできるより多いので、ジャーナルごとの予算になっていれば、パスが使うべきでない試行回数として現れる。
      const transactionIds = ['pass-1', 'pass-2', 'pass-3', 'pass-4', 'pass-5'];
      for (const transactionId of transactionIds) {
        await plantJournal(
          {
            transactionId,
            operation: 'update',
            phase: 'prepared',
            destinationDirectory: destination,
            stagingDirectory: path.join(storeDir, 'staging', transactionId),
            backupDirectory: path.join(storeDir, 'rollback', transactionId),
            swapStrategy: 'copy',
            previousGeneration: 0,
            targetGeneration: 1,
            targetSnapshot,
          },
          { version: 'old', [EXTENSIONS_CONFIG_FILENAME]: '{}' },
        );
      }
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
        retryLock: (
          step: () => Promise<unknown>,
          budget: { remainingMs: number },
        ) => Promise<unknown>;
      };
      const budgets = new Set<{ remainingMs: number }>();
      const retryLock = internals.retryLock.bind(store);
      vi.spyOn(internals, 'retryLock').mockImplementation(
        async (step, budget) => {
          budgets.add(budget);
          return await retryLock(step, budget);
        },
      );
      const rollbackRoot = path.join(storeDir, 'rollback');
      // The fault is on the primitive, not on the method wrapping it, so the
      // retries really run and draw on the pass's allowance.
      // 障害はそれを包むメソッドではなくプリミティブ（fsp.cp）に注入するので、再試行が実際に走り、パスの予算を消費する。
      let copies = 0;
      vi.spyOn(fsp, 'cp').mockImplementation(async () => {
        copies += 1;
        throw lockError(rollbackRoot);
      });

      try {
        await store.readSnapshot();
      } finally {
        vi.restoreAllMocks();
      }

      // One allowance for the pass, not one per journal it replays: the retries
      // stop when it is spent, while every journal is still reached and marked.
      // 予算はパスに 1 つで、再実行するジャーナルごとではない: 予算を使い切ると再試行は止まるが、すべてのジャーナルには到達しマークされる。
      expect(budgets.size).toBe(1);
      expect(copies).toBeLessThan(4 * transactionIds.length);
      const marked = await Promise.all(
        transactionIds.map(async (transactionId) =>
          JSON.parse(
            await fsp.readFile(
              path.join(storeDir, 'transactions', `${transactionId}.json`),
              'utf8',
            ),
          ),
        ),
      );
      expect(marked).toHaveLength(transactionIds.length);
      for (const journal of marked) {
        expect(journal).toMatchObject({ rollbackBlocked: true });
      }
    });

    // 【補足】ジャーナルにマークを書けなかった（recordPendingStep が false）場合、そのジャーナルを吸収済みとして扱わず、
    // 以後の変更・読み取りをすべて EPERM で止め続け（騒がしく失敗し続け）、バックアップを保持することを確認する。
    it('refuses a second transaction for a journal it could not mark', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'd4'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
        recordPendingStep: (
          journal: unknown,
          journalPath: string,
          step: string,
          error: unknown,
        ) => Promise<boolean>;
      };
      // A marker that cannot land must never read as absorbed: a later pass
      // would treat the unmarked journal as settled once generation advanced.
      // 書けなかったマーカーを吸収済みと読んではならない: 世代が進んだ後、後のパスがマークされていないジャーナルを確定済みと扱ってしまうため。
      vi.spyOn(internals, 'recordPendingStep').mockResolvedValue(false);
      const copyTree = internals.copyTree.bind(store);
      const staging = await stageUpdate(store);
      const rollbackRoot = path.join(storeDir, 'rollback');
      // The swap fails and so does the rollback that would undo it.
      // 入れ替えが失敗し、それを元に戻すロールバックも失敗する。
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          if (source.startsWith(rollbackRoot) || source === staging) {
            throw lockError(source);
          }
          return await copyTree(source, target, budget);
        },
      );

      try {
        await store
          .commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: staging,
            destinationDirectory: destination,
          })
          .catch(() => undefined);
        expect(await leftoverJournals()).toHaveLength(1);
        // Recovery runs first and refuses to give up on the unmarkable
        // journal: staying loud is what keeps the backup alive.
        // 復旧が最初に走り、マークできないジャーナルを諦めない: 騒がしく失敗し続けることがバックアップを生かし続ける。
        await expect(
          store.commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: await stageUpdate(store),
            destinationDirectory: destination,
          }),
        ).rejects.toMatchObject({ code: 'EPERM' });
        await expect(
          store.setWorkspaceActivations(
            [{ id: 'd4'.repeat(32), name: 'demo' }],
            root,
            'disabled',
          ),
        ).rejects.toMatchObject({ code: 'EPERM' });
        await expect(store.readSnapshot()).rejects.toMatchObject({
          code: 'EPERM',
        });
        // The backup survives precisely because no pass may absorb what it
        // cannot mark.
        // バックアップが残るのはまさに、どのパスもマークできないものを吸収してはならないからである。
        expect((await fsp.readdir(rollbackRoot)).length).toBeGreaterThan(0);
        const [name] = await leftoverJournals();
        const journal = JSON.parse(
          await fsp.readFile(
            path.join(storeDir, 'transactions', name!),
            'utf8',
          ),
        ) as Record<string, unknown>;
        expect(journal['rollbackBlocked']).toBeUndefined();
        expect(journal['cleanupPending']).toBeUndefined();
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('one');
      } finally {
        vi.restoreAllMocks();
      }
    });

    // Demote-before-delete is what makes an unmarkable cleanup safe to
    // replay: a later pass finds no backup under its own name and leaves the
    // live tree alone instead of pruning it against the gutted one.
    // 削除前に降格する（demote-before-delete）ことが、マークできない後片付けの再実行を安全にしている:
    // 後のパスは自分の名前でバックアップを見つけられず、中身の抜けたバックアップに合わせて生きたツリーを削減（prune）するのではなく、そのまま残す。
    // 【補足】後片付けが途中まで削除したバックアップから、後のパスが復元してしまわない（生きたツリーを壊さない）ことを確認する。
    it('never restores from a backup its cleanup already half-deleted', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'cb'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      const staging = await stageUpdate(store);
      const rollbackRoot = path.join(storeDir, 'rollback');
      const transactionsRoot = path.join(storeDir, 'transactions');
      // Once the rollback is underway the marker write fails too: nothing can
      // record the journal as deferred, so every pass must stay loud.
      // ロールバックが始まると、マーカーの書き込みも失敗する: ジャーナルを先送りとして記録できないので、どのパスも騒がしく失敗し続けなければならない。
      let markerFault = false;
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      atomicWriteFault.inspect = (target) =>
        markerFault && target.startsWith(transactionsRoot)
          ? lockError(target)
          : undefined;
      const internals = store as unknown as {
        copyTree: (
          source: string,
          target: string,
          budget: unknown,
        ) => Promise<void>;
      };
      const copyTree = internals.copyTree.bind(store);
      vi.spyOn(internals, 'copyTree').mockImplementation(
        async (source: string, target: string, budget: unknown) => {
          if (source === staging) {
            markerFault = true;
            throw lockError(source);
          }
          return await copyTree(source, target, budget);
        },
      );
      // The backup's removal - under whichever name the teardown reaches it
      // - dies after taking one child with it, and every later removal of a
      // rollback or journal path is held for good.
      // バックアップの削除は — 後始末がどちらの名前（正式名か .partial）で到達しても — 子要素を 1 つ道連れにした後で失敗し、
      // 以後のロールバックやジャーナルのパスの削除はすべて永久に保持される。
      const rm = fsp.rm.bind(fsp);
      let maimed = false;
      const rmSpy = vi
        .spyOn(fsp, 'rm')
        .mockImplementation(async (target, opts) => {
          const targetPath = String(target);
          if (
            !maimed &&
            targetPath.startsWith(rollbackRoot) &&
            fs.existsSync(targetPath)
          ) {
            maimed = true;
            await rm(path.join(targetPath, 'skills'), {
              recursive: true,
              force: true,
            });
            throw lockError(targetPath);
          }
          if (
            maimed &&
            (targetPath.startsWith(rollbackRoot) ||
              targetPath.startsWith(transactionsRoot))
          ) {
            throw lockError(targetPath);
          }
          return await rm(target, opts);
        });

      try {
        const failure: unknown = await store
          .commitArtifact({
            operation: 'update',
            identity,
            stagingDirectory: staging,
            destinationDirectory: destination,
          })
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(AggregateError);
        const replay: unknown = await store
          .readSnapshot()
          .catch((error: unknown) => error);
        expect(replay).toMatchObject({ code: 'EPERM' });
        // The replayed pass found no backup to restore from, so it never
        // pruned the live tree against the gutted one.
        // 再実行されたパスは復元元のバックアップを見つけられなかったので、中身の抜けたバックアップに合わせて生きたツリーを削減することはなかった。
        expect(
          await fsp.readFile(
            path.join(destination, 'skills', 'keep.md'),
            'utf8',
          ),
        ).toBe('one');
      } finally {
        rmSpy.mockRestore();
        vi.restoreAllMocks();
      }
      await expect(store.readSnapshot()).resolves.toBeDefined();
      expect(await leftoverJournals()).toEqual([]);
      expect(await fsp.readdir(rollbackRoot)).toEqual([]);
    });

    // 【補足】更新後のバージョンに含まれない入れ子のジャンクションは、リンク先を辿って中身を消すのではなく
    // リンクだけを外す（unlink）ことを確認する。リンク先のユーザーデータ（canary.txt）が無傷であることを検証している。
    it('unlinks a nested junction the new version does not carry', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'd5'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      // A heavy subtree relocated off the extensions root, as an installer or
      // a user would do; the prune must unlink the junction, not walk it.
      // 重いサブツリーを、インストーラーやユーザーがするように extensions ルートの外へ移設したもの。prune はジャンクションを辿らずに外さなければならない。
      const relocated = path.join(root, 'relocated-subtree');
      await fsp.mkdir(relocated, { recursive: true });
      await fsp.writeFile(path.join(relocated, 'canary.txt'), 'user data');
      await fsp.symlink(
        relocated,
        path.join(destination, 'nested'),
        'junction',
      );
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;

      await store.commitArtifact({
        operation: 'update',
        identity,
        stagingDirectory: await stageUpdate(store),
        destinationDirectory: destination,
      });

      expect(fs.existsSync(path.join(destination, 'nested'))).toBe(false);
      expect(
        await fsp.readFile(path.join(relocated, 'canary.txt'), 'utf8'),
      ).toBe('user data');
    });

    // 【補足】ジャーナル記録後に宛先がジャンクションに変わっていた場合、復元はリンク越しに書き込まず、リンクを実ディレクトリで置き換えることを確認する。
    it('restores a junctioned destination without writing through it', async () => {
      const store = makeStore();
      const identity = { id: 'd6'.repeat(32), name: 'demo' };
      const targetSnapshot = await targetSnapshotFor(store, identity);
      const transactionId = 'junctioned-restore';
      const destination = path.join(extensionsDir, 'demo');
      // The destination became a junction after the journal was written: the
      // restore has to replace the link, not copy through it.
      // ジャーナルが書かれた後で宛先がジャンクションになった: 復元はリンクを経由してコピーするのではなく、リンクを置き換えなければならない。
      const relocated = path.join(root, 'relocated-live');
      await fsp.mkdir(relocated, { recursive: true });
      await fsp.writeFile(path.join(relocated, 'canary.txt'), 'user data');
      await fsp.symlink(relocated, destination, 'junction');
      await plantJournal(
        {
          transactionId,
          operation: 'update',
          phase: 'prepared',
          destinationDirectory: destination,
          stagingDirectory: path.join(storeDir, 'staging', transactionId),
          backupDirectory: path.join(storeDir, 'rollback', transactionId),
          swapStrategy: 'copy',
          previousGeneration: 0,
          targetGeneration: 1,
          targetSnapshot,
        },
        { version: 'old', [EXTENSIONS_CONFIG_FILENAME]: '{}' },
      );

      await store.readSnapshot();

      const restoredRoot = await fsp.lstat(destination);
      expect(restoredRoot.isDirectory()).toBe(true);
      expect(
        await fsp.readFile(path.join(destination, 'version'), 'utf8'),
      ).toBe('old');
      expect(
        await fsp.readFile(path.join(relocated, 'canary.txt'), 'utf8'),
      ).toBe('user data');
      expect(await leftoverJournals()).toEqual([]);
    });

    // 【補足】アンインストール時に宛先ルート自体が削除できない（EBUSY が続く）場合、空にされたツリーをバックアップから
    // 復元したうえで ExtensionDirectoryLockedError を返すことを確認する。
    it('raises the locked directory error when the destination root cannot be removed', async () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const store = makeStore();
      const identity = { id: 'd7'.repeat(32), name: 'demo' };
      const destination = path.join(extensionsDir, 'demo');
      await store.ensureInitialized([identity]);
      await installDemo(store, identity, destination);
      renameFault.inspect = (src) =>
        src === destination ? lockError(src) : undefined;
      // A child process with its working directory on the extension reports
      // EBUSY for good, so this is the case the actionable text exists for.
      // 拡張機能のディレクトリを作業ディレクトリにしている子プロセスは EBUSY を出し続ける。対処可能なメッセージはまさにこのケースのためにある。
      const rm = fsp.rm.bind(fsp);
      const rmSpy = vi
        .spyOn(fsp, 'rm')
        .mockImplementation(async (target, opts) => {
          if (String(target) === destination) {
            throw Object.assign(
              new Error('EBUSY: resource busy or locked, rmdir'),
              { code: 'EBUSY', path: destination },
            );
          }
          return await rm(target, opts);
        });

      try {
        const failure: unknown = await store
          .commitArtifact({
            operation: 'uninstall',
            identity,
            destinationDirectory: destination,
          })
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(ExtensionDirectoryLockedError);
        // The emptied tree is restored from the backup before the report.
        // 報告する前に、空にされたツリーはバックアップから復元される。
        expect(
          await fsp.readFile(path.join(destination, 'version'), 'utf8'),
        ).toBe('one');
        expect(
          fs.existsSync(path.join(destination, EXTENSIONS_CONFIG_FILENAME)),
        ).toBe(true);
        expect(await fsp.readdir(path.join(storeDir, 'rollback'))).toEqual([]);
        expect(await leftoverJournals()).toEqual([]);
      } finally {
        rmSpy.mockRestore();
      }
    });
  });
});

// 【補足】inspectEmptiness() のテスト群。このメソッドは「拡張ストアが空（何もインストール・設定されていない）か」を、
// ファイルを一切変更せずに判定する（結果の status は empty / installed / unknown）。
// 呼び出し元: packages/cli/src/config/managed-compatibility.ts（管理設定との互換性判定）。
// 各テストは inspectReadOnly() を通して、判定前後でツリー（内容・inode・mtime・ctime）が完全に同一であることも検証する。
describe('ExtensionStore.inspectEmptiness', () => {
  let root: string;
  let extensionsDir: string;
  let storeDir: string;
  const identity = { id: 'a'.repeat(64), name: 'demo' };

  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-extension-empty-'));
    extensionsDir = path.join(root, 'extensions');
    storeDir = path.join(root, 'extension-store');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const makeStore = () =>
    new ExtensionStore({
      extensionsDir,
      storeDir,
      enablementPath: path.join(extensionsDir, 'extension-enablement.json'),
    });

  // Every entry under the root with its bytes and identity, to prove a read
  // leaves the tree exactly as it found it.
  // ルート配下のすべてのエントリを、その内容とアイデンティティ（inode・mtime・ctime）付きで列挙する。
  // 読み取りがツリーを見つけたときのまま残すことを証明するため。
  const describeTree = async (): Promise<string[]> => {
    const lines: string[] = [];
    const walk = async (directory: string) => {
      for (const entry of (await fsp.readdir(directory)).sort()) {
        const entryPath = path.join(directory, entry);
        const stats = await fsp.lstat(entryPath, { bigint: true });
        const identityText = `${stats.ino}:${stats.mtimeNs}:${stats.ctimeNs}`;
        if (stats.isDirectory()) {
          lines.push(`${path.relative(root, entryPath)}/ ${identityText}`);
          await walk(entryPath);
        } else if (stats.isFile()) {
          lines.push(
            `${path.relative(root, entryPath)} ${identityText} ${await fsp.readFile(entryPath, 'utf8')}`,
          );
        } else {
          lines.push(`${path.relative(root, entryPath)} link ${identityText}`);
        }
      }
    };
    await walk(root);
    return lines;
  };

  const inspectReadOnly = async () => {
    const before = await describeTree();
    const result = await makeStore().inspectEmptiness();
    expect(await describeTree()).toEqual(before);
    return result;
  };

  // 【補足】ストアが存在しない場合は empty と判定されることを確認する。
  it('proves an absent store empty', async () => {
    await expect(inspectReadOnly()).resolves.toEqual({ status: 'empty' });
  });

  // 【補足】初期化済みだが拡張が 1 つも無いストアは empty と判定されることを確認する。
  it('proves an initialized empty store empty', async () => {
    await makeStore().ensureInitialized([]);

    await expect(inspectReadOnly()).resolves.toEqual({ status: 'empty' });
  });

  // 【補足】アイドルな読み取りが作るロックファイル・トランザクション用ディレクトリや、拡張の制御ファイル（preferences, marketplaces）、空の plugin-data は「空」の妨げにならないことを確認する。
  it('accepts the files an idle reader and extension control files leave', async () => {
    // A locked read of an absent state prepares the lock file and the
    // transaction directories without writing a state.
    // 存在しない状態をロック付きで読むと、状態を書かずにロックファイルとトランザクション用ディレクトリを準備する。
    await makeStore().readSnapshot();
    await fsp.writeFile(
      path.join(extensionsDir, 'extension-preferences.json'),
      '{}',
    );
    await fsp.writeFile(path.join(extensionsDir, 'marketplaces.json'), '{}');
    await fsp.mkdir(path.join(storeDir, 'plugin-data'));
    expect(await fsp.readdir(storeDir)).not.toContain('state.json');

    await expect(inspectReadOnly()).resolves.toEqual({ status: 'empty' });
  });

  // 【補足】隔離済みのジャーナル（.corrupt-）や、中断した状態書き込みの一時ファイル（*.tmp）は「空」の妨げにならないことを確認する。
  it('accepts journals recovery quarantined and leftovers of interrupted state writes', async () => {
    await makeStore().ensureInitialized([]);
    await fsp.writeFile(path.join(storeDir, 'transactions', 'torn.json'), '{');
    // The next store operation quarantines the torn journal for good.
    // 次のストア操作が、破れたジャーナルを恒久的に隔離する。
    await makeStore().ensureInitialized([]);
    expect(await fsp.readdir(path.join(storeDir, 'transactions'))).toEqual([
      expect.stringMatching(/^torn\.json\.corrupt-/),
    ]);
    await fsp.writeFile(
      path.join(storeDir, 'state.json.0123456789ab.tmp'),
      '{',
    );
    await fsp.writeFile(
      path.join(storeDir, 'transactions', 'journal.json.0123456789ab.tmp'),
      '{',
    );

    await expect(inspectReadOnly()).resolves.toEqual({ status: 'empty' });
  });

  // 【補足】有効化ファイル（enablement）が通常ファイルでない（ここではディレクトリ）場合は、
  // 読み取りでブロックしたり誤判定したりしないよう unknown と報告することを確認する。
  it('reports an enablement file that is not a regular file as unknown', async () => {
    // A FIFO would block the read, and a device's times change whenever any
    // process writes to it. A directory shows the same check, placed outside
    // the extensions directory, where it would count as an extension.
    // FIFO は読み取りをブロックしてしまい、デバイスファイルはどのプロセスが書いても時刻が変わる。
    // ディレクトリでも同じチェックを示せる。extensions ディレクトリ内に置くと拡張としてカウントされてしまうので、その外に置く。
    const enablementPath = path.join(root, 'enablement.json');
    const store = new ExtensionStore({
      extensionsDir,
      storeDir,
      enablementPath,
    });
    await store.ensureInitialized([]);
    await fsp.rm(enablementPath, { force: true });
    await fsp.mkdir(enablementPath);
    const before = await describeTree();

    await expect(store.inspectEmptiness()).resolves.toEqual({
      status: 'unknown',
      reason: 'the extension enablement file is not a regular file',
    });
    expect(await describeTree()).toEqual(before);
  });

  // 【補足】ファイルシステムが勝手に追加するエントリ（macOS の .DS_Store）は無視されることを確認する。
  it('ignores entries the file system adds, such as .DS_Store', async () => {
    await makeStore().ensureInitialized([]);
    for (const directory of [
      storeDir,
      path.join(storeDir, 'staging'),
      path.join(storeDir, 'rollback'),
    ]) {
      await fsp.writeFile(path.join(directory, '.DS_Store'), '');
    }

    await expect(inspectReadOnly()).resolves.toEqual({ status: 'empty' });
  });

  // 【補足】存在しない拡張の legacy ルールを残余として保持しているだけのストアは、empty と判定されることを確認する。
  it('proves a store that keeps legacy rules for absent extensions empty', async () => {
    await fsp.mkdir(extensionsDir, { recursive: true });
    await fsp.writeFile(
      path.join(extensionsDir, 'extension-enablement.json'),
      JSON.stringify({ demo: { overrides: ['/w/'] } }),
    );
    // Every later initialization keeps the rules until "demo" is installed.
    // 以後の初期化は、"demo" がインストールされるまでそのルールを保持し続ける。
    await makeStore().ensureInitialized([]);
    await makeStore().ensureInitialized([]);
    const state = JSON.parse(
      await fsp.readFile(path.join(storeDir, 'state.json'), 'utf8'),
    );
    expect(state.extensions).toEqual({});
    expect(Object.keys(state.legacyProjectionRemainder)).toEqual(['demo']);

    await expect(inspectReadOnly()).resolves.toEqual({ status: 'empty' });
  });

  // 【補足】拡張ディレクトリ（またはそれへのリンク）が存在する、あるいはストアが拡張を記録している場合は、
  // installed と報告されることを確認する。it.each の配列の各要素は [ケース名, 準備関数, 期待する理由文] のタプル。
  it.each([
    [
      'an extension directory',
      async () => {
        await fsp.mkdir(path.join(extensionsDir, 'demo'), { recursive: true });
      },
      'an extension directory is present',
    ],
    [
      'a link to an extension directory',
      async () => {
        await fsp.mkdir(path.join(root, 'elsewhere'));
        await fsp.mkdir(extensionsDir, { recursive: true });
        await fsp.symlink(
          path.join(root, 'elsewhere'),
          path.join(extensionsDir, 'demo'),
          'dir',
        );
      },
      'an extension directory is present',
    ],
    [
      'an extension recorded by the store',
      async () => {
        await makeStore().ensureInitialized([identity]);
      },
      'the extension store records extensions',
    ],
  ])('reports %s as installed', async (_name, arrange, reason) => {
    await arrange();

    await expect(inspectReadOnly()).resolves.toEqual({
      status: 'installed',
      reason,
    });
  });

  // 【補足】判定に確信が持てない各種状態（ロック保持中、トランザクション進行中、中断したインストール、破損、
  // 投影と状態の不一致、想定外のエントリ、リンクへの置き換え、壊れたリンク、ディレクトリであるべき場所のファイル等）では、
  // 安全側に倒して unknown と、その理由を報告することを確認する。
  it.each([
    [
      'a held lock',
      async () => {
        await makeStore().ensureInitialized([]);
        await fsp.mkdir(path.join(storeDir, 'lock.lock'));
      },
      'the extension store is locked',
    ],
    [
      'a transaction in progress',
      async () => {
        await makeStore().ensureInitialized([]);
        await fsp.writeFile(
          path.join(storeDir, 'transactions', 'journal.json'),
          '{}',
        );
      },
      'an extension store transaction is in progress or awaits recovery',
    ],
    [
      'an interrupted install',
      async () => {
        const staging = await makeStore().createStagingDirectory();
        await fsp.writeFile(path.join(staging, 'qwen-extension.json'), '{}');
      },
      'an extension install or removal is in progress or was interrupted',
    ],
    [
      'a corrupt enablement file',
      async () => {
        await makeStore().ensureInitialized([]);
        await fsp.writeFile(
          path.join(extensionsDir, 'extension-enablement.json'),
          '{',
        );
      },
      'the extension enablement file is corrupt',
    ],
    [
      'a previous state without a current one',
      async () => {
        await makeStore().ensureInitialized([]);
        await fsp.rename(
          path.join(storeDir, 'state.json'),
          path.join(storeDir, 'state.previous.json'),
        );
      },
      'the extension store state was replaced incompletely',
    ],
    [
      'a corrupt state',
      async () => {
        await makeStore().ensureInitialized([]);
        await fsp.writeFile(path.join(storeDir, 'state.json'), '{');
      },
      'the extension store state is corrupt',
    ],
    [
      'a projection that disagrees with the state',
      async () => {
        await makeStore().ensureInitialized([]);
        await fsp.writeFile(
          path.join(extensionsDir, 'extension-enablement.json'),
          JSON.stringify({ demo: { overrides: [] } }),
        );
      },
      'the extension enablement projection needs reconciliation',
    ],
    [
      'enablement records without a state',
      async () => {
        await fsp.mkdir(extensionsDir, { recursive: true });
        await fsp.writeFile(
          path.join(extensionsDir, 'extension-enablement.json'),
          JSON.stringify({ demo: { overrides: [] } }),
        );
      },
      'extension enablement exists without a store state',
    ],
    [
      'an unexpected store entry',
      async () => {
        await makeStore().ensureInitialized([]);
        await fsp.writeFile(path.join(storeDir, 'staging-note'), '');
      },
      'the extension store holds an unexpected entry',
    ],
    [
      'a file named like the state that the store never writes',
      async () => {
        await makeStore().ensureInitialized([]);
        await fsp.writeFile(path.join(storeDir, 'state.json.bak'), '{}');
      },
      'the extension store holds an unexpected entry',
    ],
    [
      'a link in place of a transaction directory',
      async () => {
        await makeStore().ensureInitialized([]);
        await fsp.mkdir(path.join(root, 'elsewhere'));
        await fsp.rm(path.join(storeDir, 'rollback'), { recursive: true });
        await fsp.symlink(
          path.join(root, 'elsewhere'),
          path.join(storeDir, 'rollback'),
          'dir',
        );
      },
      'the extension store holds an unexpected entry',
    ],
    [
      'a dangling link in the extensions directory',
      async () => {
        await fsp.mkdir(extensionsDir, { recursive: true });
        await fsp.symlink(
          path.join(root, 'gone'),
          path.join(extensionsDir, 'demo'),
          'dir',
        );
      },
      'the extension store could not be read (ENOENT)',
    ],
    [
      'a transaction name that is not a directory',
      async () => {
        await makeStore().ensureInitialized([]);
        await fsp.rm(path.join(storeDir, 'rollback'), { recursive: true });
        await fsp.writeFile(path.join(storeDir, 'rollback'), '');
      },
      'the extension store could not be read (ENOTDIR)',
    ],
    [
      'an extensions path that is not a directory',
      async () => {
        await fsp.writeFile(extensionsDir, '');
      },
      'the extension store could not be read (ENOTDIR)',
    ],
  ])('reports %s as unknown', async (_name, arrange, reason) => {
    await arrange();

    await expect(inspectReadOnly()).resolves.toEqual({
      status: 'unknown',
      reason,
    });
  });

  // 【補足】読み取り中にストアが変化した場合（読み取り前後のフィンガープリントが異なる）は unknown と報告することを確認する。
  // readFile の初回呼び出し時にジャーナルを書き込むことで、読み取り途中の変化を再現している。
  it('reports a store that changes while it is read as unknown', async () => {
    const store = makeStore();
    await store.ensureInitialized([]);
    const readFile = fsp.readFile.bind(fsp);
    vi.spyOn(fsp, 'readFile').mockImplementationOnce(async (...args) => {
      await fsp.writeFile(
        path.join(storeDir, 'transactions', 'journal.json'),
        '{}',
      );
      return await readFile(...(args as Parameters<typeof readFile>));
    });

    await expect(store.inspectEmptiness()).resolves.toEqual({
      status: 'unknown',
      reason: 'the extension store changed while it was read',
    });
  });
});
