/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 外部ストレージ型マネージドランタイムの 2 つの仕組みをテストする。
// 1. 起動時の受け入れ（boot admission）: boot.json と registration.json（ストレージ登録記録）を読み、
//    内容の一致・ファイル権限・シンボリックリンク等を厳しく検査してからワークスペースをマウントする
//    （managed-external-storage.ts / managed-runtime-attestation-worker.ts）。
// 2. 公開チャネル（publication, managed-external-publication.ts）: シェル実行の stdout/stderr を記録し、
//    Broker（管理側サーバー）が認証付き HTTP で 32 KiB ずつ読み出し、読み切ったことを stop-drained で証明する。
// 「fail closed（疑わしければ拒否）」が基本方針で、どの失敗も詳細を出さない固定メッセージで拒否されることを確認する。
// Windows ではファイル権限（0o600 等）の検査が成り立たないため describe.skipIf で除外している。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Server } from 'node:http';
import { ShellExecutionService } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import { ManagedExternalPublication } from './managed-external-publication.js';
import {
  readManagedExternalBoot,
  activateManagedExternalStorage,
  type ManagedExternalContextBoot,
} from './managed-external-storage.js';
import {
  readManagedRuntimeContainerBoot,
  startManagedRuntimeAttestationWorker,
} from './managed-runtime-attestation-worker.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import { ManagedRuntimeLedger } from './managed-runtime-ledger.js';
import {
  createManagedToolSet,
  ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';

// 【補足】テスト全体で共有する状態。root は一時ディレクトリ、boot はワーカーに渡される起動情報（信頼できる封筒）、
// closers は afterEach で閉じるべきサーバー等の後始末関数の一覧。
// request は「どのツール呼び出しの出力を記録するか」を表す識別情報（reference）と記録ポリシー（capture）。
let root: string;
let boot: ManagedExternalContextBoot;
let publication: ManagedExternalPublication | undefined;
const closers: Array<() => Promise<void>> = [];
const captureId = 'capture-a';
const request = {
  reference: {
    sessionId: 'runtime-session-a',
    promptId: 'prompt-a',
    callId: 'call-a',
    argsDigest: 'a'.repeat(64),
  },
  capture: {
    tenantId: 'tenant-a',
    sessionId: 'session-a',
    turnId: 'turn-a',
    executionCallId: 'execution-a',
    bindingGeneration: '1',
    capturePolicy: 'complete_required' as const,
  },
};

// 【補足】各テストの前に、外部ストレージ（kind: 'external'）を使う boot 情報を組み立て直す。
// storage の physicalKey / aliasPath / mountRoot / registrationRevision が registration.json と一致しないと受け入れられない。
beforeEach(async () => {
  root = await fs.realpath(
    await fs.mkdtemp(path.join(tmpdir(), 'external-worker-')),
  );
  boot = {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    token: 'private-boot-token',
    leaseId: 'lease-a',
    epoch: 1,
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    workspaceGeneration: '1',
    runtimeInstanceId: 'runtime-a',
    runtimeIncarnation: 'incarnation-a',
    provisionRequestId: 'provision-a',
    isolationClass: 'session',
    capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    storageId: 'external-storage-a',
    mountRoot: path.join(root, 'workspace'),
    storage: {
      kind: 'external',
      physicalKey: 'physical-a',
      aliasPath: '/external/workspace-a',
      mountRoot: path.join(root, 'workspace'),
      registrationRevision: 1,
    },
  };
});

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  await publication?.close();
  publication = undefined;
  vi.restoreAllMocks();
  // root is the canonical mkdtemp path allocated by this test.
  // 日本語
  // root はこのテストが mkdtemp で確保した正規化済み（canonical）パスなので、丸ごと削除してよい。
  await fs.rm(root, { recursive: true, force: true });
});

// 【補足】registration.json と boot.json を権限 0o600（所有者のみ読み書き可）で書き出すヘルパー。
// overrides で registration.json の一部を書き換え、不一致ケースを作れる。
// `const { kind: _, ...storage }` は分割代入で kind だけを取り除いた残りを得る TypeScript/JS の書き方。
async function descriptor(overrides: Record<string, unknown> = {}) {
  const { kind: _, ...storage } = boot.storage;
  await fs.writeFile(
    path.join(root, 'registration.json'),
    JSON.stringify({ providerId: 'external-a', ...storage, ...overrides }),
    { mode: 0o600 },
  );
  await fs.writeFile(path.join(root, 'boot.json'), JSON.stringify(boot), {
    mode: 0o600,
  });
}

// 【補足】記述子を書いたうえで readManagedExternalBoot により受け入れ済みの boot を得るヘルパー。
async function admitted() {
  await descriptor();
  return readManagedExternalBoot(boot, path.join(root, 'boot.json'));
}

describe.skipIf(process.platform === 'win32')('external boot admission', () => {
  // 【補足】検証内容: 正しく登録されたコンテナ boot が受け入れられ、マウント先が 0o700（所有者のみ）で作られる。
  // 同じ boot での 2 回目の activate は（既にマウント済みのため）'admission failed' で拒否され、
  // storage を持たない素の v2 boot は 'boot payload is invalid' で拒否される。
  it('admits a registered container boot, creates a private mount and keeps bare v2 rejected', async () => {
    await descriptor();
    const parsed = await readManagedRuntimeContainerBoot(
      path.join(root, 'boot.json'),
    );
    expect(parsed).toEqual(boot);
    const mounted = await activateManagedExternalStorage(
      parsed as ManagedExternalContextBoot,
    );
    await mounted.verify();
    expect((await fs.stat(boot.mountRoot)).mode & 0o777).toBe(0o700);
    await expect(activateManagedExternalStorage(boot)).rejects.toThrow(
      'admission failed',
    );
    const { storage: _, ...bare } = boot;
    await fs.writeFile(path.join(root, 'boot.json'), JSON.stringify(bare));
    await expect(
      readManagedRuntimeContainerBoot(path.join(root, 'boot.json')),
    ).rejects.toThrow('boot payload is invalid');
  });

  // 【補足】検証内容: registration.json の各項目が boot と食い違うと受け入れを拒否し、マウント先も作らないこと。
  it.each(['physicalKey', 'aliasPath', 'mountRoot', 'registrationRevision'])(
    'rejects a mismatched registration %s without creating a mount',
    async (key) => {
      await descriptor({
        [key]: key === 'registrationRevision' ? 2 : 'different',
      });
      await expect(
        readManagedRuntimeContainerBoot(path.join(root, 'boot.json')),
      ).rejects.toThrow('boot payload is invalid');
      await expect(fs.stat(boot.mountRoot)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  // 【補足】検証内容: 一時的（ephemeral）ストレージは registration.json 無しで受け入れられるが、
  // workspaceId / provisionRequestId / runtimeIncarnation が信頼できる boot 封筒と異なれば拒否される（身元のすり替え防止）。
  it('admits an ephemeral boot without a registration journal and fences its identity', async () => {
    boot = {
      ...boot,
      storage: {
        kind: 'ephemeral',
        workspaceId: 'workspace-a',
        mountRoot: boot.mountRoot,
        registrationRevision: 1,
        provisionRequestId: 'provision-a',
        runtimeIncarnation: 'incarnation-a',
      },
    } as ManagedExternalContextBoot;
    await fs.writeFile(path.join(root, 'boot.json'), JSON.stringify(boot), {
      mode: 0o600,
    });
    const parsed = await readManagedRuntimeContainerBoot(
      path.join(root, 'boot.json'),
    );
    expect(parsed).toEqual(boot);
    const mounted = await activateManagedExternalStorage(
      parsed as ManagedExternalContextBoot,
    );
    await mounted.verify();
    // Identity substitution against the trusted boot envelope is refused.
    // 日本語
    // 信頼された boot 封筒（envelope）に対する身元（identity）のすり替えは拒否される。
    for (const drift of [
      { workspaceId: 'workspace-b' },
      { provisionRequestId: 'provision-b' },
      { runtimeIncarnation: 'incarnation-b' },
    ]) {
      const drifted = {
        ...boot,
        storage: { ...boot.storage, ...drift },
      };
      await fs.writeFile(
        path.join(root, 'boot.json'),
        JSON.stringify(drifted),
        { mode: 0o600 },
      );
      await expect(
        readManagedRuntimeContainerBoot(path.join(root, 'boot.json')),
      ).rejects.toThrow('boot payload is invalid');
    }
  });

  // 【補足】検証内容: 正規化されていないマウントパス（ルート、'..'・'//'・'.' を含む、末尾スラッシュ、相対パス）を拒否する。
  // パスの曖昧さを許すと、想定外のディレクトリをマウントしてしまう恐れがあるため。
  it.each(['/', '/a/../b', '/a//b', '/a/./b', '/a/', 'relative'])(
    'rejects noncanonical mount %s',
    async (mountRoot) => {
      boot = { ...boot, mountRoot, storage: { ...boot.storage, mountRoot } };
      await descriptor();
      await expect(
        readManagedExternalBoot(boot, path.join(root, 'boot.json')),
      ).rejects.toThrow('admission failed');
    },
  );

  // 【補足】検証内容: 登録記述子が「無い / 他人も読める（0o644）/ 項目不足 / シンボリックリンク」のいずれでも拒否（fail closed）。
  it('fails closed for missing, public, symlinked and incomplete descriptors', async () => {
    await expect(
      readManagedExternalBoot(boot, path.join(root, 'boot.json')),
    ).rejects.toThrow('admission failed');
    await descriptor();
    await fs.chmod(path.join(root, 'registration.json'), 0o644);
    await expect(
      readManagedExternalBoot(boot, path.join(root, 'boot.json')),
    ).rejects.toThrow('admission failed');
    await fs.chmod(path.join(root, 'registration.json'), 0o600);
    const externalStorage = boot.storage;
    if (externalStorage.kind !== 'external') {
      throw new Error('expected an external storage boot');
    }
    await fs.writeFile(
      path.join(root, 'registration.json'),
      JSON.stringify({
        providerId: 'external-a',
        physicalKey: 'physical-a',
        aliasPath: externalStorage.aliasPath,
        mountRoot: boot.mountRoot,
      }),
    );
    await expect(
      readManagedExternalBoot(boot, path.join(root, 'boot.json')),
    ).rejects.toThrow('admission failed');
    await fs.rename(
      path.join(root, 'registration.json'),
      path.join(root, 'other.json'),
    );
    await fs.symlink(
      path.join(root, 'other.json'),
      path.join(root, 'registration.json'),
    );
    await expect(
      readManagedExternalBoot(boot, path.join(root, 'boot.json')),
    ).rejects.toThrow('admission failed');
  });

  // 【補足】検証内容: マウント先が他人に書き込み可能（0o755 で既存）またはシンボリックリンクの場合は拒否する。
  it('rejects writable-by-others and symlinked mount roots', async () => {
    const parsed = await admitted();
    await fs.mkdir(boot.mountRoot, { mode: 0o755 });
    await expect(activateManagedExternalStorage(parsed)).rejects.toThrow(
      'admission failed',
    );
    await fs.rename(boot.mountRoot, path.join(root, 'elsewhere'));
    await fs.symlink(path.join(root, 'elsewhere'), boot.mountRoot);
    await expect(activateManagedExternalStorage(parsed)).rejects.toThrow(
      'admission failed',
    );
  });

  // 【補足】実際の認証ワーカー（attestation worker）を起動するヘルパー。
  // 本番ではポート 43190（メイン）と 43191（レガシー公開用）で 0.0.0.0 を listen するが、テストでは
  // Server.prototype.listen をスパイして、呼び出し引数は記録しつつ実際にはランダムポート（0）の 127.0.0.1 で待ち受ける。
  // 戻り値の headers は、リース ID・エポック・ストレージ版・ランタイム世代を含む正しい認証ヘッダー一式。
  async function startWorker() {
    const original = Server.prototype.listen;
    const listen = vi
      .spyOn(Server.prototype, 'listen')
      .mockImplementation(function (this: Server, ...args: unknown[]) {
        const callback = args.find((arg) => typeof arg === 'function') as
          | (() => void)
          | undefined;
        return Reflect.apply(original, this, [0, '127.0.0.1', callback]);
      } as typeof Server.prototype.listen);
    const parsed = await admitted();
    const worker = await startManagedRuntimeAttestationWorker(
      parsed,
      undefined,
      undefined,
      true,
    );
    closers.push(worker.close);
    expect(listen).toHaveBeenNthCalledWith(1, 43190, '0.0.0.0');
    expect(listen).toHaveBeenNthCalledWith(
      2,
      43191,
      '0.0.0.0',
      expect.any(Function),
    );
    expect(worker.ready.publication?.paths).toEqual([
      '/internal/managed-runtime/v2/publication:begin',
      '/internal/managed-runtime/v2/publication:read',
      '/internal/managed-runtime/v2/publication:renew',
      '/internal/managed-runtime/v2/publication:stop-drained',
    ]);
    expect(worker.ready.publication?.url).toBeDefined();
    expect(worker.ready.publication?.url).not.toBe(worker.ready.url);
    const headers = {
      authorization: `Bearer ${boot.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'X-Qwen-Managed-Lease-Id': boot.leaseId,
      'X-Qwen-Managed-Lease-Epoch': '1',
      'X-Qwen-Managed-Storage-Revision': '1',
      'X-Qwen-Managed-Runtime-Incarnation': boot.runtimeIncarnation,
    };
    return { worker, headers };
  }

  // 【補足】検証内容: メインとレガシーの両方のリスナーで同じ公開チャネルを共有し、
  // 1. トークン誤りは 401、リース ID/エポック/ストレージ版/ランタイム世代の不一致は 409 で拒否
  // 2. どの応答も cache-control: no-store で、本文にホストのパス（root）を漏らさない
  // 3. 正しいヘッダーなら begin が 200 で、2 つ目のリスナーでも同じ channelId を返す（冪等）
  // 4. まだ出力が無いので read は 'pending'
  it('shares publication channels across main and legacy listeners with closed identity checks', async () => {
    const { worker, headers } = await startWorker();
    const origins = [worker.ready.url, worker.ready.publication!.url];
    const body = JSON.stringify({
      protocolVersion: 2,
      ...request,
      expiresAt: Date.now() + 60_000,
      captureId,
    });
    let channelId: string | undefined;
    for (const origin of origins) {
      const endpoint = `${origin}/internal/managed-runtime/v2/publication:begin`;
      for (const [header, value, status] of [
        ['authorization', 'Bearer incorrect', 401],
        ['X-Qwen-Managed-Lease-Id', 'unknown', 409],
        ['X-Qwen-Managed-Lease-Epoch', '2', 409],
        ['X-Qwen-Managed-Storage-Revision', '2', 409],
        ['X-Qwen-Managed-Runtime-Incarnation', 'stale', 409],
      ] as const) {
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { ...headers, [header]: value },
          body,
        });
        expect(response.status).toBe(status);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.text()).not.toContain(root);
      }
      const response = await fetch(endpoint, { method: 'POST', headers, body });
      expect(response.status).toBe(200);
      const result = await response.json();
      expect(result).toEqual({
        protocolVersion: 2,
        channelId: channelId ?? expect.any(String),
      });
      channelId = result.channelId;
      const read = await fetch(
        `${origin}/internal/managed-runtime/v2/publication:read`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            protocolVersion: 2,
            channelId,
            streamId: 'stdout',
            sequence: 0,
            acknowledgedSequence: -1,
          }),
        },
      );
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({
        protocolVersion: 2,
        state: 'pending',
      });
    }
  });

  // 【補足】検証内容: チャネルが 1 つも無い状態での stop-drained は、両リスナーで同一の「排出済み証明（proof）」を返す（再送しても同じ）。
  // その後はワーカーが閉鎖中となり、メインの execute（write_file）は 409 で拒否され、ファイルも書かれない。
  // 「排出済みと証明した後に新しい書き込みが起きない」ことが安全性の核心。
  it('replays the same zero-channel drain proof on both listeners and closes main execution', async () => {
    const { worker, headers } = await startWorker();
    let proof: unknown;
    for (const origin of [worker.ready.url, worker.ready.publication!.url]) {
      const response = await fetch(
        `${origin}/internal/managed-runtime/v2/publication:stop-drained`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ protocolVersion: 2, channel: 'all' }),
        },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const result = await response.json();
      expect(result).toEqual({
        protocolVersion: 2,
        state: 'drained',
        proof:
          proof ??
          expect.objectContaining({
            kind: 'external-publication',
            digest: expect.any(String),
            byteLength: expect.any(Number),
          }),
        receipts: [],
      });
      proof = result.proof;
    }
    const input = { file_path: 'late.txt', content: 'must not be written' };
    const late = await fetch(
      `${worker.ready.url}/internal/managed-runtime/v2/execute`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          protocolVersion: 2,
          reference: {
            ...request.reference,
            argsDigest: managedToolDigest(input),
          },
          toolName: 'write_file',
          input,
        }),
      },
    );
    expect(late.status).toBe(409);
    expect(await late.json()).toEqual({
      code: 'managed_context_unavailable',
      error: 'Managed Runtime worker is closing.',
    });
    await expect(
      fs.stat(path.join(boot.mountRoot, 'late.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

// 【補足】ここからは ManagedExternalPublication を直接操作して、記録（capture）と読み出しの挙動を検証する。
describe.skipIf(process.platform === 'win32')(
  'external publication capture',
  () => {
    beforeEach(async () => {
      publication = new ManagedExternalPublication(root, boot);
    });

    // 【補足】検証内容:
    // - begin 前の prepare は拒否（事前に作られた生きたチャネルが必須）
    // - 同じ入力での begin 再送は同じ ID を返し、引数ダイジェストが異なる begin は拒否（記録対象の入力を固定）
    // - 存在しないチャネルの read は拒否
    // - Date.now をモックして有効期限（expiresAt）に達すると、prepare も read も拒否される
    it('requires a live preinstalled channel and fixes the captured input on retry', async () => {
      await expect(publication!.prepare(request)).rejects.toThrow(
        'publication is closed',
      );
      const expiresAt = Date.now() + 60_000;
      const id = await publication!.begin(request, expiresAt, captureId);
      expect(await publication!.begin(request, expiresAt, captureId)).toBe(id);
      await expect(
        publication!.begin(
          {
            ...request,
            reference: { ...request.reference, argsDigest: 'b'.repeat(64) },
          },
          expiresAt,
          captureId,
        ),
      ).rejects.toThrow('publication is closed');
      await expect(
        publication!.read('unknown', 'stdout', 0, -1),
      ).rejects.toThrow('publication is closed');
      vi.spyOn(Date, 'now').mockReturnValue(expiresAt);
      await expect(publication!.prepare(request)).rejects.toThrow(
        'publication is closed',
      );
      await expect(publication!.read(id, 'stdout', 0, -1)).rejects.toThrow(
        'publication is closed',
      );
    });

    // 【補足】検証内容: 期限切れ（lapsed）になったチャネルも、同じ入力での begin 再実行や renew で復活できる。
    // 一方、bindingGeneration など記録対象の入力が違う begin は拒否されたまま。
    it("revives a lapsed channel on the owning dispatch's re-begin and renewal", async () => {
      const expiresAt = Date.now() + 1_000;
      const id = await publication!.begin(request, expiresAt, captureId);
      // A lapsed horizon is the state a Broker outage leaves behind: the
      // channel's own drain paths now refuse.
      // 日本語
      // 期限切れの状態は、Broker が停止した後に残る状態そのもの。この時点ではチャネル自身の排出（drain）経路は拒否する。
      vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
      await expect(publication!.read(id, 'stdout', 0, -1)).rejects.toThrow(
        'publication is closed',
      );
      // The recovered dispatch re-runs begin on the same execution with the
      // identical captured input and its own fresh horizon, which revives the
      // channel instead of refusing it.
      // 日本語
      // 復旧した dispatch（実行の割り当て）は、同じ実行に対して同一の記録入力と新しい期限で begin をやり直す。
      // これは拒否されず、チャネルを復活させる。
      const fresh = expiresAt + 2;
      expect(await publication!.begin(request, fresh + 60_000, captureId)).toBe(
        id,
      );
      // Renewal revives a lapsed channel the same way.
      // 日本語
      // renew（期限更新）も同じように期限切れチャネルを復活させる。
      vi.spyOn(Date, 'now').mockReturnValue(fresh + 60_001);
      await expect(publication!.read(id, 'stdout', 0, -1)).rejects.toThrow(
        'publication is closed',
      );
      await publication!.renew(id, fresh + 120_000);
      // A different captured input on the same execution is still the
      // closed-lane refusal.
      // 日本語
      // 同じ実行でも記録入力が異なる場合は、従来どおり「閉じたレーン」として拒否される。
      await expect(
        publication!.begin(
          {
            ...request,
            capture: { ...request.capture, bindingGeneration: '2' },
          },
          fresh + 120_000,
          captureId,
        ),
      ).rejects.toThrow('publication is closed');
    });

    // 【補足】検証内容: 実際に Node プロセスを起動して、バイナリ（0xFF が 70000 バイト等）の stdout/stderr を記録する。
    // 1. ShellExecutionService.executeLaunch に rawCapture として sink を渡し、生のバイト列を記録させる
    // 2. finish で結果を確定しても、Broker がまだ読んでいないので stopDrained は 'undrained'
    // 3. read は 32 KiB 以下のブロックで返り、同じ sequence の再読み出しは同一の応答（再送可能＝bounded replay）
    // 4. eof のブロックを ACK（acknowledgedSequence = sequence）して読み切り、元のバイト列と一致することを確認
    // 5. 最後の stopDrained は 'unknown'、以降の新しい begin は拒否
    it('captures real binary stdout/stderr with bounded replay and refuses drain until acknowledged EOF', async () => {
      const channelId = await publication!.begin(
        request,
        Date.now() + 60_000,
        captureId,
      );
      const { sink, identity } = await publication!.prepare(request);
      const handle = await ShellExecutionService.executeLaunch(
        {
          executable: process.execPath,
          args: [
            '-e',
            'process.stdout.write(Buffer.alloc(70000, 255)); process.stderr.write(Buffer.from([0,192,255]));',
          ],
          cwd: root,
          env: {},
        },
        () => {},
        new AbortController().signal,
        false,
        { maxBufferedOutputBytes: 1024 },
        { rawCapture: sink },
      );
      sink.setStarted(handle.pid!);
      sink.setProcessResult(await handle.result);
      const envelope = await sink.finalize('success', []);
      expect(envelope.capture?.captureStatus).toBe('complete');
      await publication!.finish(identity, envelope);
      const executor = new ManagedToolExecutor(async () => undefined);
      closers.push(() => executor.close());
      expect(await publication!.stopDrained(executor)).toEqual({
        state: 'undrained',
        channels: [channelId],
      });
      for (const [streamId, expected] of [
        ['stdout', Buffer.alloc(70000, 255)],
        ['stderr', Buffer.from([0, 192, 255])],
      ] as const) {
        const chunks: Buffer[] = [];
        let sequence = 0;
        for (;;) {
          const response = await publication!.read(
            channelId,
            streamId,
            sequence,
            sequence - 1,
          );
          expect(response.state).toBe('ready');
          if (response.state !== 'ready')
            throw new Error('capture not settled');
          expect(response.receipt.byteLength).toBeLessThanOrEqual(32 * 1024);
          expect(
            await publication!.read(
              channelId,
              streamId,
              sequence,
              sequence - 1,
            ),
          ).toEqual(response);
          chunks.push(Buffer.from(response.bytes, 'base64'));
          if (response.receipt.eof) {
            await publication!.read(channelId, streamId, sequence, sequence);
            break;
          }
          sequence++;
        }
        expect(Buffer.concat(chunks)).toEqual(expected);
      }
      // Empty buffers alone cannot prove physical drain without the executor ledger.
      // 日本語
      // バッファが空というだけでは、実行器の台帳（ledger）が無い限り物理的な排出完了は証明できない。
      expect(await publication!.stopDrained(executor)).toEqual({
        state: 'unknown',
      });
      await expect(
        publication!.begin(
          {
            ...request,
            capture: { ...request.capture, executionCallId: 'later' },
          },
          Date.now() + 60_000,
          captureId,
        ),
      ).rejects.toThrow('publication is closed');
    });
  },
);

// 【補足】検証内容: 実際の ManagedToolExecutor（台帳 ledger 付き）でシェルを実行し、
// 出力を読み切った後の stopDrained が 'drained' と証明（proof）を返すこと。
// 2 回目の stopDrained は同じ結果を返し（永続化された証明の再送）、読み出しは引き続き可能、新しい prepare は拒否される。
// 'unknown' になる上のテストとの違いは、実行器が台帳を持ち、実行の終了を証明できる点。
it.skipIf(process.platform === 'win32')(
  'persists replayable drain proof after real executor capture without an acknowledgement',
  async () => {
    publication = new ManagedExternalPublication(root, boot);
    const ledger = ManagedRuntimeLedger.create({
      workFile: path.join(root, 'ledger.json'),
      worker: {
        pid: process.pid,
        pgid: process.pid,
        hostPid: process.ppid,
        incarnation: boot.runtimeIncarnation,
        startedAt: Date.now(),
      },
    });
    const executor = new ManagedToolExecutor(
      async () => createManagedToolSet(root, 'runtime-session-a'),
      publication,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { ledger, sshForegroundOnly: true },
    );
    closers.push(() => executor.close());
    const input = { command: 'printf publication-witness' };
    const reference = {
      ...request.reference,
      argsDigest: managedToolDigest(input),
    };
    const channelId = await publication.begin(
      { ...request, reference },
      Date.now() + 60_000,
      captureId,
    );
    await executor.executeV3({
      reference,
      input,
      toolName: 'run_shell_command',
      capture: request.capture,
    });
    await vi.waitFor(
      () => expect(executor.statusV3(reference).state).toBe('settled'),
      { timeout: 10_000 },
    );
    const result = executor.statusV3(reference).result!;
    expect(result.capture?.captureStatus).toBe('complete');
    for (const streamId of ['stdout', 'stderr'] as const) {
      let sequence = 0;
      for (;;) {
        const read = await publication.read(
          channelId,
          streamId,
          sequence,
          sequence - 1,
        );
        if (read.state !== 'ready') throw new Error('capture not ready');
        if (streamId === 'stdout' && sequence === 0)
          expect(Buffer.from(read.bytes, 'base64').toString()).toBe(
            'publication-witness',
          );
        if (read.receipt.eof) {
          await publication.read(channelId, streamId, sequence, sequence);
          break;
        }
        sequence++;
      }
    }
    // This lane retires on the drained stop itself. Its worker holds no
    // control-plane credential, so no ACK ever reaches its journal and waiting
    // for one would refuse every close; the acknowledged EOF sequences above
    // are the whole proof it needs.
    // 日本語
    // このレーンは drained の停止そのもので退役する。ワーカーはコントロールプレーンの資格情報を持たないので、
    // ACK（受領確認）がジャーナルに届くことは決してなく、それを待つとすべての close が拒否されてしまう。
    // 上で行った EOF シーケンスの受領確認だけで、必要な証明としては十分である。
    const drained = await publication.stopDrained(executor);
    expect(drained).toMatchObject({
      state: 'drained',
      proof: { digest: expect.any(String), byteLength: expect.any(Number) },
    });
    expect(await publication.stopDrained(executor)).toEqual(drained);
    expect((await publication.read(channelId, 'stdout', 0, 1)).state).toBe(
      'ready',
    );
    await expect(
      publication.prepare({ ...request, reference }),
    ).rejects.toThrow('publication is closed');
  },
);
