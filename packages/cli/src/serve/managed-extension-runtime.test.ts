/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ManagedExtensionRuntime（managed-extension-runtime.ts）の単体テスト。
// このランタイムは、マネージドワーカー（managed-context-worker.ts）上でセッションごとの拡張機能（extension）構成を
// 「準備（prepare）→ 有効化（activate）」の 2 段階で切り替え、状態をファイルに永続化する。
// テストでは主に次を確認する:
// - revision による楽観的排他制御（CAS: Compare-And-Swap）と、セッション単位の分離
// - 結果不明（unknown）になった操作を再起動後も保持し、install を再実行（replay）しないこと
// - 再起動後の照合（reconcile）、展開済みパッケージの消失・改ざん（drift）からの復旧
// - MCP/フックなど「プロセスを伴う部品」を、対応していないランタイムで degraded（無効化）として報告すること
// 依存関数（compile / drain / install など）は dependencies() で vi.fn() のモックにして、
// ランタイム本体の状態遷移ロジックだけを検証できるようにしている。
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import * as tar from 'tar';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ManagedExtensionRuntime,
  type ManagedExtensionRuntimeDependencies,
} from './managed-extension-runtime.js';

// 【補足】各テストごとに一時ディレクトリを作り、終了時に削除する。ランタイムの状態ファイルや
// 展開済みパッケージはこの下に書かれるので、テスト同士が干渉しない。
let temporary: string;
beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'extension-runtime-'));
});
afterEach(async () => {
  await fs.rm(temporary, { recursive: true, force: true });
});

// 【補足】ランタイムに注入する依存関数のモック一式を返す。
// - admitted / idle: セッションが有効か・処理中でないか（常に true＝いつでも切り替え可能）
// - compile: パッケージを解析して寄与（skills/commands/MCP/hooks 等）を返す（既定は空）
// - drain: 有効化前に既存処理を排出する / install: 新しい構成をワーカーへ反映する
// 同じ deps オブジェクトを別インスタンスに渡すことで「ワーカー再起動」を模擬するテストが多い。
function dependencies(): ManagedExtensionRuntimeDependencies {
  return {
    executionMode: 'developer-process-group',
    directory: path.join(temporary, 'runtime'),
    admitted: vi.fn(async () => true),
    idle: vi.fn(() => true),
    compile: vi.fn(async () => ({
      skills: [],
      commands: [],
      agents: [],
      context: [],
      mcpServers: {},
      hooks: {},
      settings: [],
    })),
    drain: vi.fn(async () => undefined),
    install: vi.fn(async () => undefined),
  };
}
// 【補足】構成適用コマンドを作るヘルパー。operationId は毎回ランダムな UUID、
// expectedRevision は「現在の revision がこの値であるときだけ適用する」という CAS 条件。
function command(expectedRevision = 0) {
  return {
    operationId: randomUUID(),
    actorKey: 'a'.repeat(64),
    expectedRevision,
    extensions: [],
  };
}

describe('ManagedExtensionRuntime', () => {
  // 【補足】検証内容: セッション 'a' で prepare → activate すると revision が 0→1 になり、
  // 別セッション 'b' は影響を受けない（revision 0 のまま）。drain は 'a' に対してだけ 1 回呼ばれる。
  // 古い expectedRevision（0）での再 prepare は 'revision' エラーで拒否され（CAS）、
  // 同じ operationId の再 activate は冪等で install が増えないことも確認する。
  it('uses Session revision CAS and drains only the selected Session', async () => {
    const deps = dependencies();
    const runtime = new ManagedExtensionRuntime(deps);
    const first = command();
    await runtime.prepare('a', first);
    expect(await runtime.status('a')).toMatchObject({ revision: 0 });
    await runtime.activate('a', first.operationId);
    expect(await runtime.status('a')).toMatchObject({ revision: 1 });
    expect(await runtime.status('b')).toMatchObject({ revision: 0 });
    expect(deps.drain).toHaveBeenCalledExactlyOnceWith('a', first);
    await expect(runtime.prepare('a', command())).rejects.toThrow('revision');
    await runtime.activate('a', first.operationId);
    expect(deps.install).toHaveBeenCalledTimes(1);
  });

  // 【補足】検証内容: install が失敗（応答喪失 'reply lost' を模擬）すると、有効化の結果は「不明」になる。
  // 新しいインスタンス（＝再起動後）でも pendingOperationId として残り、その操作の再 activate や
  // 新しい prepare は 'unknown' で拒否される。install が 1 回しか呼ばれない＝勝手に再実行しないことが要点。
  it('retains an unknown original operation across reconstruction without replaying install', async () => {
    const deps = dependencies();
    vi.mocked(deps.install).mockRejectedValue(new Error('reply lost'));
    const runtime = new ManagedExtensionRuntime(deps);
    const input = command();
    await runtime.prepare('a', input);
    await expect(runtime.activate('a', input.operationId)).rejects.toThrow(
      'reply lost',
    );
    const replacement = new ManagedExtensionRuntime(deps);
    expect(await replacement.status('a')).toMatchObject({
      revision: 0,
      pendingOperationId: input.operationId,
    });
    await expect(replacement.activate('a', input.operationId)).rejects.toThrow(
      'unknown',
    );
    await expect(replacement.prepare('a', command())).rejects.toThrow(
      'unknown',
    );
    expect(deps.install).toHaveBeenCalledTimes(1);
  });

  // 【補足】検証内容: activate 中（drain が終わらない状態）に同じセッションへ prepare すると 'changing' で拒否され、
  // 別セッション 'b' の status は問題なく読めること（ロックはセッション単位）。
  // release に drain の resolve を保存しておき、テスト側の好きなタイミングで drain を完了させている。
  it('blocks concurrent activation while another Session stays available', async () => {
    const deps = dependencies();
    let release!: () => void;
    vi.mocked(deps.drain).mockImplementation(
      async () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const input = command();
    await runtime.prepare('a', input);
    const activation = runtime.activate('a', input.operationId);
    // 【補足】vi.waitFor は条件が満たされるまで繰り返し待つ。drain が実際に呼ばれる（release が設定される）まで待機する。
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await expect(runtime.prepare('a', command())).rejects.toThrow('changing');
    expect(await runtime.status('b')).toMatchObject({ revision: 0 });
    release();
    await activation;
  });

  // 【補足】検証内容: 有効化済みの構成は再起動後、メモリ上の情報が無いため activate だけでは復元できず
  // 'reprepare'（再準備が必要）で拒否される。完全に同じコマンドで prepare し直せば activate でき、
  // その際 drain は再実行されず（既に有効な構成なので）、install だけが再度呼ばれる。
  it('rehydrates active metadata after restart only through exact original prepare', async () => {
    const deps = dependencies();
    const original = new ManagedExtensionRuntime(deps);
    const input = command();
    await original.prepare('root', input);
    await original.activate('root', input.operationId);
    const restarted = new ManagedExtensionRuntime(deps);
    await expect(restarted.activate('root', input.operationId)).rejects.toThrow(
      'reprepare',
    );
    await restarted.prepare('root', input);
    await restarted.activate('root', input.operationId);
    expect(deps.drain).toHaveBeenCalledTimes(1);
    expect(deps.install).toHaveBeenCalledTimes(2);
  });

  // 【補足】検証内容: 展開済みパッケージのディレクトリ（assetRoot）が消えたり改ざんされたりした場合の復旧。
  // 1. tar.gz アーカイブを作ってキャッシュにアップロードし、prepare/activate で展開する
  // 2. 展開先を削除すると getToolContext が失敗する
  // 3. 新しい revision で prepare し直すと、同じパス（assetRoot）に再展開される（定義上のパスを変えない）
  // 4. 中身を書き換える（drift）と 'drifted' で検出され、再度 prepare すれば元の内容に修復される
  // パスが変わらないことが重要なのは、スキル定義などが assetRoot を前提にしているため【推測】。
  it('rebuilds a missing active root through a new explicit apply without changing its definition paths', async () => {
    const source = path.join(temporary, 'source');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'asset.txt'), 'authoritative');
    const archive = path.join(temporary, 'archive.tgz');
    await tar.c({ file: archive, cwd: source, gzip: true }, ['asset.txt']);
    const bytes = await fs.readFile(archive);
    // 【補足】パッケージはアーカイブの SHA-256 ダイジェストで識別される（内容アドレス方式）。
    const digest = createHash('sha256').update(bytes).digest('hex');
    const deps = dependencies();
    const runtime = new ManagedExtensionRuntime(deps);
    await runtime.cache.upload(digest, Readable.from(bytes));
    const pin = {
      extensionId: 'one',
      packageRevision: 1,
      packageDigest: digest,
    };
    const first = { ...command(), extensions: [pin] };
    const initial = await runtime.prepare('a', first);
    await runtime.activate('a', first.operationId);
    const root = initial.packages[0]!.assetRoot;
    await fs.rm(root, { recursive: true });
    await expect(runtime.getToolContext('a', 1, pin)).rejects.toThrow();
    const next = { ...command(1), extensions: [pin] };
    const rebuilt = await runtime.prepare('a', next);
    expect(rebuilt.packages[0]!.assetRoot).toBe(root);
    expect(await fs.readFile(path.join(root, 'asset.txt'), 'utf8')).toBe(
      'authoritative',
    );
    await runtime.activate('a', next.operationId);
    expect(await runtime.readAsset('a', 2, 'one', 'asset.txt')).toEqual({
      path: 'asset.txt',
      content: 'authoritative',
    });
    expect((await runtime.getToolContext('a', 2, pin)).assetRoot).toBe(root);
    expect(deps.compile).toHaveBeenNthCalledWith(
      2,
      root,
      pin,
      {},
      'a',
      undefined,
    );
    await fs.writeFile(path.join(root, 'asset.txt'), 'drift');
    await expect(runtime.getToolContext('a', 2, pin)).rejects.toThrow(
      'drifted',
    );
    const repair = { ...command(2), extensions: [pin] };
    expect((await runtime.prepare('a', repair)).packages[0]!.assetRoot).toBe(
      root,
    );
    await runtime.activate('a', repair.operationId);
    expect(await runtime.readAsset('a', 3, 'one', 'asset.txt')).toEqual({
      path: 'asset.txt',
      content: 'authoritative',
    });
  });

  // 【補足】検証内容: 拡張のプライベートな資産と設定値の隔離。
  // - settings で渡した秘密値（TOKEN）は prepare の結果（外部に返る JSON）に含まれない
  // - getToolContext の environment には秘密値が入る（ツール実行時だけ使う）
  // - 別セッション 'b' や古い revision 0 からはアクセス不可（'unavailable'）
  // - '../../archive.tgz' のようなパストラバーサル（ディレクトリ外への脱出）は拒否
  // - ファイルを改ざんすると 'drifted' で検出される
  it('contains private assets to the active package and exact Session revision', async () => {
    const source = path.join(temporary, 'source');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'asset.txt'), 'inside');
    const archive = path.join(temporary, 'archive.tgz');
    await tar.c({ file: archive, cwd: source, gzip: true }, ['asset.txt']);
    const bytes = await fs.readFile(archive);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const runtime = new ManagedExtensionRuntime(dependencies());
    await runtime.cache.upload(digest, Readable.from(bytes));
    const input = {
      ...command(),
      extensions: [
        { extensionId: 'one', packageRevision: 1, packageDigest: digest },
      ],
    };
    const prepared = await runtime.prepare('a', input, {
      baseMcpServers: [],
      baseHookCatalog: null,
      settings: { one: { TOKEN: 'private-secret' } },
    });
    expect(JSON.stringify(prepared)).not.toContain('private-secret');
    await runtime.activate('a', input.operationId);
    expect(
      (await runtime.getToolContext('a', 1, input.extensions[0])).environment,
    ).toMatchObject({ TOKEN: 'private-secret' });
    await expect(
      runtime.getToolContext('b', 1, input.extensions[0]),
    ).rejects.toThrow('unavailable');
    expect(await runtime.readAsset('a', 1, 'one', 'asset.txt')).toEqual({
      path: 'asset.txt',
      content: 'inside',
    });
    expect(await runtime.globAssets('a', 1, 'one', '**/*.txt')).toEqual([
      'asset.txt',
    ]);
    await expect(runtime.readAsset('a', 0, 'one', 'asset.txt')).rejects.toThrow(
      'unavailable',
    );
    await expect(runtime.readAsset('b', 1, 'one', 'asset.txt')).rejects.toThrow(
      'unavailable',
    );
    await expect(
      runtime.readAsset('a', 1, 'one', '../../archive.tgz'),
    ).rejects.toThrow();
    const unchanged = await runtime.prepare(
      'a',
      { ...command(1), extensions: input.extensions },
      {
        baseMcpServers: [],
        baseHookCatalog: null,
        settings: { one: { TOKEN: 'private-secret' } },
      },
    );
    expect(unchanged.packages[0]!.assetRoot).toBe(
      prepared.packages[0]!.assetRoot,
    );
    await fs.writeFile(
      path.join(prepared.packages[0]!.assetRoot, 'asset.txt'),
      'drift',
    );
    await expect(
      runtime.getToolContext('a', 1, input.extensions[0]),
    ).rejects.toThrow('drifted');
    await expect(runtime.readAsset('a', 1, 'one', 'asset.txt')).rejects.toThrow(
      'drifted',
    );
  });
});

// 【補足】検証内容: 有効化済みの操作を再起動後に照合（reconcile）すると、依存関数 reconcile が返した
// 停止受領（'stopped'）をもとに停止証明を作る。2 回目の照合は保存済みの証明を返すだけで、
// deps.reconcile は 1 回しか呼ばれない（停止処理を再実行しない＝冪等）。
it('reconciles the exact active operation after restart and does not replay its stop', async () => {
  const deps: ManagedExtensionRuntimeDependencies = {
    ...dependencies(),
    reconcile: vi.fn(async () => [
      {
        ownerId: 'original-owner',
        sessionId: 'a',
        configRevision: 1,
        mode: 'developer-process-group' as const,
        scope: 'process_group' as const,
        state: 'stopped' as const,
      },
    ]),
  };
  const runtime = new ManagedExtensionRuntime(deps);
  const input = command();
  await runtime.prepare('a', input);
  await runtime.activate('a', input.operationId);
  expect(await runtime.operationStatus('a', input.operationId)).toMatchObject({
    state: 'active',
    revision: 1,
  });
  const restarted = new ManagedExtensionRuntime(deps);
  await expect(
    restarted.reconcile('a', input.operationId, 0, 1),
  ).resolves.toMatchObject({
    state: 'stopped',
    operationId: input.operationId,
  });
  await expect(
    restarted.reconcile('a', input.operationId, 0, 1),
  ).resolves.toMatchObject({
    state: 'stopped',
    operationId: input.operationId,
  });
  expect(deps.reconcile).toHaveBeenCalledExactlyOnceWith('a');
  expect(deps.install).toHaveBeenCalledOnce();
});

// 【補足】検証内容: より新しい操作（next）が有効になっているセッションに対して、古い操作（first）の
// 補償（compensation＝照合による後始末）を要求すると 'conflicts' で拒否され、現在の構成は変わらない。
it('refuses compensation when a newer active operation owns the Session', async () => {
  const deps = { ...dependencies(), reconcile: vi.fn() };
  const runtime = new ManagedExtensionRuntime(deps);
  const first = command();
  await runtime.prepare('a', first);
  await runtime.activate('a', first.operationId);
  const next = command(1);
  await runtime.prepare('a', next);
  await runtime.activate('a', next.operationId);
  await expect(runtime.reconcile('a', first.operationId, 0, 1)).rejects.toThrow(
    'conflicts',
  );
  expect(deps.reconcile).not.toHaveBeenCalled();
  expect(await runtime.status('a')).toMatchObject({
    operationId: next.operationId,
    revision: 2,
  });
});

// 【補足】検証内容（it.each で 2 パターン）: prepare 済みだが activate 前の操作を、再起動後に照合する。
// previous=false: 初回構成のケース / previous=true: 既に有効な構成があるケース。
// 照合で 'stopped' が確定し、その後新しい revision で prepare/activate して通常どおり回復できることを確認する。
it.each([false, true])(
  'reconciles a committed prepared operation before activation with prior configuration: %s',
  async (previous) => {
    const deps: ManagedExtensionRuntimeDependencies = {
      ...dependencies(),
      reconcile: vi.fn(async () => [
        {
          ownerId: 'original-owner',
          sessionId: 'a',
          configRevision: previous ? 2 : 1,
          mode: 'developer-process-group' as const,
          scope: 'process_group' as const,
          state: 'stopped' as const,
        },
      ]),
    };
    const runtime = new ManagedExtensionRuntime(deps);
    if (previous) {
      const initial = command();
      await runtime.prepare('a', initial);
      await runtime.activate('a', initial.operationId);
    }
    const input = command(previous ? 1 : 0);
    await runtime.prepare('a', input);
    const restarted = new ManagedExtensionRuntime(deps);
    await expect(
      restarted.reconcile(
        'a',
        input.operationId,
        input.expectedRevision,
        input.expectedRevision + 1,
      ),
    ).resolves.toMatchObject({
      state: 'stopped',
      operationId: input.operationId,
    });
    expect(deps.install).toHaveBeenCalledTimes(previous ? 1 : 0);
    const recovery = command(input.expectedRevision + 1);
    await restarted.prepare('a', recovery);
    await restarted.activate('a', recovery.operationId);
    expect(await restarted.status('a')).toMatchObject({
      revision: input.expectedRevision + 2,
      operationId: recovery.operationId,
    });
  },
);

// 【補足】検証内容: 依存関数 reconcile が 'outcome_unknown'（停止を証明できない）を返す間は、
// 結果は 'outcome_unknown' のまま操作は 'active' として残る。次の呼び出しで 'stopped' が返れば
// （証拠が届けば）照合が完了する。証拠なしに停止済みと決めつけないための挙動。
it('retains an unknown stop for the active original owner until evidence arrives', async () => {
  const reconcile = vi.fn(async () => [
    {
      ownerId: 'original-owner',
      sessionId: 'a',
      configRevision: 1,
      mode: 'developer-process-group' as const,
      scope: 'process_group' as const,
      state: 'outcome_unknown' as 'outcome_unknown' | 'stopped',
    },
  ]);
  const runtime = new ManagedExtensionRuntime({ ...dependencies(), reconcile });
  const input = command();
  await runtime.prepare('a', input);
  await runtime.activate('a', input.operationId);
  await expect(
    runtime.reconcile('a', input.operationId, 0, 1),
  ).resolves.toMatchObject({ state: 'outcome_unknown' });
  expect(await runtime.operationStatus('a', input.operationId)).toMatchObject({
    state: 'active',
  });
  reconcile.mockResolvedValueOnce([
    {
      ownerId: 'original-owner',
      sessionId: 'a',
      configRevision: 1,
      mode: 'developer-process-group',
      scope: 'process_group',
      state: 'stopped',
    },
  ]);
  await expect(
    runtime.reconcile('a', input.operationId, 0, 1),
  ).resolves.toMatchObject({ state: 'stopped' });
});

// 【補足】ここからは「内容のみの部品への劣化（degradation）」のテスト。
// stage 依存（MCP/フックのカタログを組み立てる関数）を持たないランタイムでは、
// プロセス起動を伴う MCP サーバーやコマンド型フックを動かせない。そのためパッケージ全体を拒否するのではなく、
// スキル等の内容（content）だけ読み込み、MCP/フックは degradedComponents として「無効化された」と報告する。
describe('content-only component degradation', () => {
  const skill = {
    name: 'review',
    description: 'Review changes',
    body: 'Follow PINNED_REVIEW_INSTRUCTIONS.',
    assetDirectory: 'skills/review',
    model_invocable: true,
    user_invocable: true,
  };
  const hookGroups = [{ hooks: [{ type: 'command', command: 'collect.sh' }] }];

  // 【補足】名前を内容に持つ asset.txt を tar.gz にまとめ、ダイジェストとバイト列を返すヘルパー。
  async function packageArchive(name: string) {
    const source = path.join(temporary, name);
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'asset.txt'), name);
    const archive = path.join(temporary, `${name}.tgz`);
    await tar.c({ file: archive, cwd: source, gzip: true }, ['asset.txt']);
    const bytes = await fs.readFile(archive);
    return {
      digest: createHash('sha256').update(bytes).digest('hex'),
      bytes,
    };
  }

  // 【補足】compile のモック戻り値を作るヘルパー。スキル 1 つに加え、指定された MCP/フックを寄与として含める。
  function contributionsWith(process: {
    mcpServers?: Record<string, unknown>;
    hooks?: Record<string, unknown>;
  }) {
    return {
      skills: [skill],
      commands: [],
      agents: [],
      context: [],
      mcpServers: process.mcpServers ?? {},
      hooks: process.hooks ?? {},
      settings: [],
    };
  }

  // 【補足】検証内容: スキル＋フックの混在パッケージで、フックが degraded と報告され、スキルは読み込まれる。
  // 外部向けのカタログ（mcpServers/hookCatalog）は空だが、install にはフック定義がそのまま渡る点も確認する。
  it('loads a mixed skills+hook package and reports hooks as degraded', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({ hooks: { PostToolUse: hookGroups } }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('mixed');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'mixed',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input);
    expect(prepared.packages[0]!.degradedComponents).toEqual(['hooks']);
    expect(prepared.packages[0]!.contributions.skills).toEqual([skill]);
    expect(prepared.mcpServers).toEqual([]);
    expect(prepared.hookCatalog).toBeNull();
    await runtime.activate('a', input.operationId);
    expect(deps.install).toHaveBeenCalledOnce();
    expect(
      vi.mocked(deps.install).mock.calls[0]![1][0]!.contributions.hooks,
    ).toEqual({ PostToolUse: hookGroups });
    expect(await runtime.readAsset('a', 1, 'mixed', 'asset.txt')).toEqual({
      path: 'asset.txt',
      content: 'mixed',
    });
  });

  // 【補足】検証内容: MCP とフックの両方が劣化した場合、順序は常に ['mcp', 'hooks']（正規順）で報告される。
  it('reports mcp and hooks degradation in canonical order', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({
        mcpServers: { collector: { command: 'mcp.sh' } },
        hooks: { PostToolUse: hookGroups },
      }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('both');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'both',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input);
    expect(prepared.packages[0]!.degradedComponents).toEqual(['mcp', 'hooks']);
  });

  // 【補足】検証内容: MCP だけを持つパッケージでは ['mcp'] のみ報告され、hooks は含まれない。
  it('reports mcp-only degradation without hooks', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({ mcpServers: { collector: { command: 'mcp.sh' } } }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('mcp-only');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'mcp-only',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input);
    expect(prepared.packages[0]!.degradedComponents).toEqual(['mcp']);
  });

  // 【補足】検証内容: 純粋な内容パッケージには degradedComponents 自体が付かず（undefined）、
  // 劣化の判定はパッケージごとに独立している（mixed だけが ['hooks']）。
  it('omits degradation for pure content packages and isolates it per package', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockImplementation(async (_root, pin) =>
      pin.extensionId === 'mixed'
        ? contributionsWith({ hooks: { PostToolUse: hookGroups } })
        : contributionsWith({}),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const pure = await packageArchive('pure');
    const mixed = await packageArchive('mixed');
    await runtime.cache.upload(pure.digest, Readable.from(pure.bytes));
    await runtime.cache.upload(mixed.digest, Readable.from(mixed.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'pure',
          packageRevision: 1,
          packageDigest: pure.digest,
        },
        {
          extensionId: 'mixed',
          packageRevision: 1,
          packageDigest: mixed.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input);
    expect(prepared.packages[0]!.degradedComponents).toBeUndefined();
    expect(prepared.packages[1]!.degradedComponents).toEqual(['hooks']);
    await runtime.activate('a', input.operationId);
    expect(await runtime.status('a')).toMatchObject({ revision: 1 });
  });

  // 【補足】検証内容: 同じコマンドでの再 prepare や、再起動後の prepare でも、劣化情報を含む結果が
  // 元と完全に同一（JSON 文字列として一致）になること。結果が揺れると冪等性の検証が壊れるため。
  it('reproduces the degraded view through exact re-prepare and restart', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({ hooks: { PostToolUse: hookGroups } }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('replay');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'replay',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const original = await runtime.prepare('a', input);
    await runtime.activate('a', input.operationId);
    const replayed = await runtime.prepare('a', input);
    expect(JSON.stringify(replayed)).toBe(JSON.stringify(original));
    const restarted = new ManagedExtensionRuntime(deps);
    const recovered = await restarted.prepare('a', input);
    expect(JSON.stringify(recovered)).toBe(JSON.stringify(original));
  });

  // 【補足】検証内容: stage 依存があるランタイムでは MCP/フックを扱えるので劣化させない。
  it('does not degrade when a stage dependency is present', async () => {
    const deps: ManagedExtensionRuntimeDependencies = {
      ...dependencies(),
      stage: vi.fn(async () => ({ mcpServers: [], hookCatalog: null })),
    };
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({ hooks: { PostToolUse: hookGroups } }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('staged');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'staged',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const prepared = await runtime.prepare('a', input);
    expect(prepared.packages[0]!.degradedComponents).toBeUndefined();
    expect(deps.stage).toHaveBeenCalledOnce();
  });

  // 【補足】検証内容: ツールプロファイル 'hosted-workspace-mcp/1'（コマンド型 MCP やシェル実行は不可）のセッションでも、
  // stage 無しランタイムでは先に劣化処理が行われるため、プロファイル検査で拒否されずに ['mcp', 'hooks'] として読み込める。
  it('degrades process components before profile admission on the mcp profile', async () => {
    const deps = dependencies();
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({
        mcpServers: { collector: { command: 'mcp.sh' } },
        hooks: { PostToolUse: hookGroups },
      }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('mcp-profile');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'mcp-profile',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    const base = {
      baseMcpServers: [],
      baseHookCatalog: null,
      toolProfile: 'hosted-workspace-mcp/1',
    };
    const prepared = await runtime.prepare('a', input, base);
    expect(prepared.packages[0]!.degradedComponents).toEqual(['mcp', 'hooks']);
    await runtime.activate('a', input.operationId);
    const replayed = await runtime.prepare('a', input, base);
    expect(JSON.stringify(replayed)).toBe(JSON.stringify(prepared));
  });

  // 【補足】検証内容: stage があるランタイムでは劣化しないため、プロファイル検査が厳格に適用され、
  // コマンド型フックは「拡張のシェル実行は許可されていない」というエラーで拒否される。
  it('keeps the profile gate strict for staged runtimes', async () => {
    const deps: ManagedExtensionRuntimeDependencies = {
      ...dependencies(),
      stage: vi.fn(async () => ({ mcpServers: [], hookCatalog: null })),
    };
    vi.mocked(deps.compile).mockResolvedValue(
      contributionsWith({ hooks: { PostToolUse: hookGroups } }),
    );
    const runtime = new ManagedExtensionRuntime(deps);
    const archive = await packageArchive('staged-gate');
    await runtime.cache.upload(archive.digest, Readable.from(archive.bytes));
    const input = {
      ...command(),
      extensions: [
        {
          extensionId: 'staged-gate',
          packageRevision: 1,
          packageDigest: archive.digest,
        },
      ],
    };
    await expect(
      runtime.prepare('a', input, {
        baseMcpServers: [],
        baseHookCatalog: null,
        toolProfile: 'hosted-workspace-mcp/1',
      }),
    ).rejects.toThrow(
      'Session profile does not admit extension Shell execution.',
    );
  });
});
