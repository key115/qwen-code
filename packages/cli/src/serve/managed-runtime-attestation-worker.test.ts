/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-attestation-worker.ts（Managed Runtime ワーカープロセスの
// エントリーポイント）のテスト。ワーカーは boot ペイロード（身元・トークン等の JSON）を stdin から読み、
// 127.0.0.1 上に HTTP サーバーを立て、ready JSON を stdout に 1 行出してホストに URL を知らせる。
// テストは 3 つの describe に分かれる:
// 1. 'Managed Runtime attestation worker': boot の読み取り（形式・サイズ・期限）、待ち受けアドレスの制限、
//    ルート登録、台帳（ledger）、さらに実際に `qwen managed-runtime-worker` を子プロセスとして
//    起動しての ready/シグナル終了/親切断時の終了などのエンドツーエンド検証
// 2. 'CSI root descriptor ownership in worker startup': CSI ディスクをマウントする boot v3 で、
//    起動失敗や終了時にマウント所有物（ManagedCsiMount）を必ず閉じ、複数の失敗を握りつぶさないこと
// 3. 'boot-v3 original-worker ACK ownership': CSI の ACK ルートが boot v3 でだけ登録されること
// 子プロセスを起動するテストは時間がかかるため個別に 30 秒のタイムアウトを指定している。

import { spawn } from 'node:child_process';
import { Server } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { ManagedCsiMount } from './managed-csi-mount.js';
import { parseManagedCsiFileBoot } from './managed-csi-file-envelope.js';
import type { ManagedSshRuntime } from './managed-runtime-ssh-worker.js';
import * as csiFileWorker from './managed-csi-file-worker.js';
import {
  MANAGED_CSI_ACK_PATH,
  parseManagedCsiBoot,
  type ManagedCsiPodIdentity,
  type ManagedCsiAckRequest,
} from './managed-csi-envelope.js';
import type { ManagedShellCapturePublisher } from './managed-runtime-tool-executor.js';
import {
  isManagedContextReady,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import {
  readManagedRuntimeWorkerBoot,
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeWorkerBoot,
  type ManagedRuntimeWorkerReady,
} from './managed-runtime-attestation-worker.js';
import {
  MANAGED_RUNTIME_LEDGER_ENV,
  ManagedRuntimeLedger,
  testInternals,
} from './managed-runtime-ledger.js';
import { ManagedToolExecutor } from './managed-runtime-tool-executor.js';
import {
  MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST,
  MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST,
} from './managed-extension-profile.js';
import { MANAGED_SHELL_PUBLISHER_ROUTE } from './managed-shell-publisher.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';
import { EXTERNAL_PUBLICATION_ROUTES } from './managed-external-publication.js';
import { MANAGED_TOOL_RESULT_PROTOCOL } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';

// 【補足】boot v1 の正準ペイロード。ホストがワーカー起動時に stdin へ渡す内容で、
// token は HTTP 認証用の秘密、leaseId/epoch はワーカーの貸与（リース）世代、
// capabilityDigest はワーカーが提供する機能セットのハッシュ。
// `satisfies ManagedRuntimeWorkerBoot` は「型に適合するか検査するが、推論される型はリテラルのまま保つ」
// TS 4.9 以降の構文（`as` と違い、型チェックを緩めない）。
const boot = Object.freeze({
  type: 'boot',
  version: 1,
  token: 'worker-secret',
  runtimeInstanceId: 'runtime-instance-1',
  runtimeIncarnation: 'runtime-incarnation-1',
  leaseId: 'lease-1',
  epoch: 7,
  provisionRequestId: 'provision-request-1',
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  workspaceGeneration: 'workspace-generation-1',
  workspaceCwd: '/workspace/project',
  capabilityDigest: `sha256:${'a'.repeat(64)}`,
  isolationClass: 'workspace',
} satisfies ManagedRuntimeWorkerBoot);

// 【補足】boot v2（managed-context/1。コンテキストワーカー）用の共有フィクスチャ。
// boot 本体と、v3 attest ルートに送るリクエスト本文のケース集を含む。
const contextFixtures = JSON.parse(
  readFileSync(
    new URL('./contracts/managed-context-v1.fixtures.json', import.meta.url),
    'utf8',
  ),
) as {
  boot: ManagedContextBoot;
  attestationCases: Array<{ id: string; body: unknown }>;
};

// 【補足】プロセス内で起動したワーカーを記録し、各テスト後にすべて close する（ポート解放・後片付け）。
const openWorkers = new Set<ManagedRuntimeAttestationWorkerHandle>();

afterEach(async () => {
  await Promise.all([...openWorkers].map((worker) => worker.close()));
  openWorkers.clear();
});

// 【補足】boot v1 の身元で v2 attest ルートに送る正しいリクエスト（ホストが「本当に自分が起動した
// ワーカーか」を確かめるために送るもの）。Bearer トークンとリース ID/エポックをヘッダーに載せる。
function attestationRequest(origin: string): Promise<Response> {
  return fetch(`${origin}/internal/managed-runtime/v2/attest`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${boot.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'x-qwen-managed-lease-id': boot.leaseId,
      'x-qwen-managed-lease-epoch': String(boot.epoch),
    },
    body: JSON.stringify({
      protocolVersion: 2,
      provisionRequestId: boot.provisionRequestId,
      tenantId: boot.tenantId,
      workspaceId: boot.workspaceId,
      workspaceGeneration: boot.workspaceGeneration,
      workspaceCwd: boot.workspaceCwd,
      capabilityDigest: boot.capabilityDigest,
      isolationClass: boot.isolationClass,
    }),
  });
}

// 【補足】指定ホスト:ポートに TCP 接続できるかを調べる（1 秒でタイムアウト）。
// 接続成功 → true、タイムアウト/エラー → false。待ち受けアドレスの制限確認に使う。
function connects(host: string, port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host, port, timeout: 1_000 });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(false));
  });
}

// 【補足】子プロセスとして起動したワーカーの stdout から、最初の 1 行（ready JSON）を待って解析する。
// - 改行が来るまで stdout を貯め、1 行目を JSON.parse して resolve
// - 15 秒以内に ready が来なければ失敗
// - 0 以外の終了コードで先に終了したら、stderr の内容を付けて失敗（原因調査をしやすくする）
async function waitForReady(
  child: ReturnType<typeof spawn>,
): Promise<ManagedRuntimeWorkerReady> {
  return await new Promise<ManagedRuntimeWorkerReady>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Managed Runtime worker did not become ready.')),
      15_000,
    );
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const newline = stdout.indexOf('\n');
      if (newline === -1) return;
      clearTimeout(timeout);
      try {
        resolve(
          JSON.parse(stdout.slice(0, newline)) as ManagedRuntimeWorkerReady,
        );
      } catch (error) {
        reject(error);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      if (code !== null && code !== 0) {
        clearTimeout(timeout);
        reject(
          new Error(`Managed Runtime worker exited ${code}: ${stderr.trim()}`),
        );
      }
    });
  });
}

describe('Managed Runtime attestation worker', () => {
  // 【補足】CSI ファイルワーカー用の boot（v4〜v6）に SSH ランタイムを組み合わせて起動しようとした場合、
  // CSI ファイルワーカー（startManagedCsiFileWorker）へ処理を委譲する前に拒否することを検証する。
  // vi.spyOn で委譲先を「呼ばれたら失敗する」モックに差し替え、一度も呼ばれないことを確認している。
  // SSH ノードと Kubernetes CSI ストレージは別の実行形態なので、混在を許さないため。
  it('refuses an SSH runtime for every CSI boot before worker delegation', async () => {
    const fixtures = JSON.parse(
      readFileSync(
        new URL(
          './contracts/managed-csi-files-v2.fixtures.json',
          import.meta.url,
        ),
        'utf8',
      ),
    ) as { boot: unknown; executionBoot5: unknown; finalizationBoot6: unknown };
    const start = vi
      .spyOn(csiFileWorker, 'startManagedCsiFileWorker')
      .mockRejectedValue(new Error('private worker delegation must not run'));
    onTestFinished(() => start.mockRestore());
    const sshRuntime = {} as ManagedSshRuntime;
    for (const document of [
      fixtures.boot,
      fixtures.executionBoot5,
      fixtures.finalizationBoot6,
    ]) {
      const csi = parseManagedCsiFileBoot(document);
      await expect(
        startManagedRuntimeAttestationWorker(
          csi,
          undefined,
          undefined,
          true,
          sshRuntime,
        ),
      ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');
    }
    expect(start).not.toHaveBeenCalled();
  });

  // 【補足】stdin から複数チャンクに分かれて届いた boot JSON を連結して正しく解析できることを検証する。
  // Readable.from([...]) で配列の各要素を 1 チャンクとして流すストリームを作り、stdin の代わりにしている。
  it('reads one bounded closed boot payload from stdin', async () => {
    const serialized = JSON.stringify(boot);
    const parsed = await readManagedRuntimeWorkerBoot(
      Readable.from([serialized.slice(0, 17), serialized.slice(17)]),
    );

    expect(parsed).toEqual(boot);
  });

  // 【補足】不正な boot（壊れた JSON、未知のフィールド、32 KiB 超過、バージョンや type の誤り、
  // キーの欠落・改名、null）はすべて同じ汎用メッセージで拒否されることを検証する。
  // 詳細な理由を返さないのは、攻撃者にヒントを与えないため【推測】。
  it.each([
    ['malformed JSON', '{'],
    ['unknown field', JSON.stringify({ ...boot, unexpected: true })],
    ['oversized payload', `${JSON.stringify(boot)}${' '.repeat(32 * 1024)}`],
    ['wrong version', JSON.stringify({ ...boot, version: 2 })],
    ['string version', JSON.stringify({ ...boot, version: '1' })],
    ['wrong type', JSON.stringify({ ...boot, type: 'ready' })],
    [
      'missing key',
      JSON.stringify(
        Object.fromEntries(
          Object.entries(boot).filter(([key]) => key !== 'workspaceId'),
        ),
      ),
    ],
    [
      'renamed key',
      JSON.stringify(
        Object.fromEntries(
          Object.entries(boot).map(([key, value]) => [
            key === 'tenantId' ? 'tenant' : key,
            value,
          ]),
        ),
      ),
    ],
    ['null payload', 'null'],
  ])('rejects an invalid boot payload: %s', async (_label, payload) => {
    await expect(
      readManagedRuntimeWorkerBoot(Readable.from([payload])),
    ).rejects.toThrow('Managed Runtime worker boot payload is invalid.');
  });

  // 【補足】boot v1 に UTF-8 として不正なバイト（0xff）が混ざっていても拒否せず、
  // 置換文字（U+FFFD）に変換して読み込むこと（従来互換の挙動）を検証する。
  it('still reads a boot v1 document whose bytes are not all UTF-8', async () => {
    const [before, after] = JSON.stringify({
      ...boot,
      workspaceCwd: '/workspace/X',
    }).split('X');
    const document = Buffer.concat([
      Buffer.from(before!),
      Buffer.from([0xff]),
      Buffer.from(after!),
    ]);

    await expect(
      readManagedRuntimeWorkerBoot(Readable.from([document])),
    ).resolves.toMatchObject({ workspaceCwd: '/workspace/\ufffd' });
  });

  // 【補足】stdin が 30 秒の起動期限内に閉じられない場合、boot を拒否し入力ストリームを破棄（destroy）することを検証する。
  // vi.useFakeTimers() で時計を偽物にし、advanceTimersByTimeAsync で時間を進めて、
  // 29,999ms 時点ではまだ破棄されず、30,000ms ちょうどで破棄されることを確かめる。
  // ホストが stdin を閉じ忘れても、ワーカーが永久に待ち続けないための期限。
  it('rejects boot input that is not closed within the startup deadline', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    // A plain Readable never ends on its own; the deadline has to destroy it
    // rather than end it.
    // 素の Readable は自分からは終了しない。そのため期限処理は end ではなく destroy で止める必要がある。
    const input = new Readable({ read() {} });
    const result = readManagedRuntimeWorkerBoot(input).catch(
      (error: unknown) => error,
    );

    await vi.advanceTimersByTimeAsync(29_999);
    expect(input.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toEqual(
      new Error('Managed Runtime worker boot payload is invalid.'),
    );
    expect(input.destroyed).toBe(true);
    expect(input.readableEnded).toBe(false);
  }, 5_000);

  // 【補足】境界値テスト: 空白で水増ししてちょうど 32 KiB にした boot は受理される（上限は「以下」まで OK）。
  it('accepts a boot payload of exactly 32 KiB', async () => {
    const serialized = JSON.stringify(boot);
    const payload = serialized.padEnd(32 * 1024, ' ');
    expect(Buffer.byteLength(payload)).toBe(32 * 1024);

    await expect(
      readManagedRuntimeWorkerBoot(Readable.from([payload])),
    ).resolves.toEqual(boot);
  });

  // 【補足】境界値テスト: 32 KiB + 1 バイトが 2 チャンクに分かれて届いた場合、ストリームの終了を待たずに
  // 累積サイズの時点で拒否することを検証する（巨大入力を全部読み込んでから判定しない）。
  it('rejects a boot payload one byte over 32 KiB split across chunks', async () => {
    // Fake timers keep the startup deadline from firing, and the input never
    // ends, so only the running size count can reject it.
    // 偽タイマーにより起動期限は発火せず、入力も終わらないので、拒否できるのは逐次のサイズ集計だけになる。
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const serialized = JSON.stringify(boot);
    const input = new Readable({ read() {} });
    input.push(serialized);
    const result = readManagedRuntimeWorkerBoot(input);
    // The reader has already taken the first chunk, so the second arrives as
    // a separate byte chunk, as stdin delivers them.
    // 読み手はすでに 1 つ目のチャンクを受け取っているので、2 つ目は stdin と同じように別個のバイトチャンクとして届く。
    // 【補足】readableLength が 0（バッファに残っていない）ことで、その前提が成り立っていることを確認している。
    expect(
      input.readableLength,
      'precondition: the reader took the first chunk, so the second arrives on its own',
    ).toBe(0);
    input.push(' '.repeat(32 * 1024 + 1 - Buffer.byteLength(serialized)));

    await expect(result).rejects.toThrow(
      'Managed Runtime worker boot payload is invalid.',
    );
    expect(input.destroyed).toBe(true);
  }, 5_000);

  // 【補足】ワーカーが 127.0.0.1 だけで待ち受け、同じマシンの他のアドレス（127.0.0.2 や LAN 側 IP）からは
  // 接続できないことを検証する。手順:
  // 1. ワーカーに 127.0.0.1 で接続できることを確認
  // 2. 比較用に 0.0.0.0（全アドレス）で待ち受けるサーバーを立て、どの候補アドレスなら届くかを調べる
  // 3. 届くアドレスが 1 つ以上あることを確認（でないとテストが無意味になる）
  // 4. それらのアドレスからワーカーのポートには 1 つも届かないことを確認
  // 外部ネットワークから内部 API に到達されないための安全性の確認。
  it('does not accept connections on other local addresses', async () => {
    const worker = await startManagedRuntimeAttestationWorker(boot);
    openWorkers.add(worker);
    const port = Number(new URL(worker.ready.url).port);
    expect(await connects('127.0.0.1', port)).toBe(true);

    // Which extra loopback and interface addresses reach a wildcard
    // listener differs by platform, so probe only those that do here.
    // ワイルドカード（0.0.0.0）で待ち受けるサーバーに、どの追加のループバック/インターフェースアドレスから
    // 届くかはプラットフォームによって異なる。そのため、この環境で実際に届くアドレスだけを調べる。
    const wildcard = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      wildcard.once('error', reject);
      wildcard.listen(0, '0.0.0.0', resolve);
    });
    onTestFinished(
      () => new Promise<void>((resolve) => wildcard.close(() => resolve())),
    );
    const wildcardPort = (wildcard.address() as AddressInfo).port;
    const candidates = [
      '127.0.0.2',
      ...Object.values(networkInterfaces())
        .flatMap((entries) => entries ?? [])
        .filter((entry) => entry.family === 'IPv4' && !entry.internal)
        .map((entry) => entry.address),
    ];
    const answering = async (hosts: string[], target: number) => {
      const answers = await Promise.all(
        hosts.map((host) => connects(host, target)),
      );
      return hosts.filter((_, index) => answers[index]);
    };
    const probes = await answering(candidates, wildcardPort);
    expect(probes).not.toHaveLength(0);

    expect(await answering(probes, port)).toEqual([]);
  });

  // 【補足】ready の内容（URL が 127.0.0.1、秘密のトークンは含めない）と、attest ルートが 200 で
  // 身元を返すこと、Cache-Control: no-store が付き express の X-Powered-By ヘッダーが出ないこと、
  // 未宣言のルート（/health）は 404 になることを検証する。
  it('serves attestation on a loopback listener and rejects unknown routes', async () => {
    const worker = await startManagedRuntimeAttestationWorker(boot);
    openWorkers.add(worker);

    expect(worker.ready).toEqual({
      type: 'ready',
      version: 1,
      runtimeInstanceId: boot.runtimeInstanceId,
      runtimeIncarnation: boot.runtimeIncarnation,
      leaseId: boot.leaseId,
      epoch: boot.epoch,
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/u),
    });
    expect(worker.ready).not.toHaveProperty('token');

    const response = await attestationRequest(worker.ready.url);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-powered-by')).toBeNull();
    expect(await response.json()).toMatchObject({
      runtimeInstanceId: boot.runtimeInstanceId,
      runtimeIncarnation: boot.runtimeIncarnation,
      leaseId: boot.leaseId,
      epoch: boot.epoch,
    });

    const unknown = await fetch(`${worker.ready.url}/health`);
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('cache-control')).toBe('no-store');
  });

  // 【補足】外部公開（external publication）の設定が無い boot v2 ワーカーでは、外部公開用ルートが
  // 登録されず（ready.publication も無い）、正しい認証情報で叩いても 404 になることを検証する。
  it('keeps publication routes unowned without an external publication', async () => {
    const worker = await startManagedRuntimeAttestationWorker({
      ...contextFixtures.boot,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    });
    openWorkers.add(worker);
    expect(worker.ready.publication).toBeUndefined();
    for (const route of EXTERNAL_PUBLICATION_ROUTES) {
      const response = await fetch(worker.ready.url + route.path, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${contextFixtures.boot.token}`,
          'content-type': 'application/json',
          'x-qwen-managed-lease-id': contextFixtures.boot.leaseId,
          'x-qwen-managed-lease-epoch': String(contextFixtures.boot.epoch),
        },
        body: JSON.stringify({ protocolVersion: 2, channel: 'all' }),
      });
      expect(response.status).toBe(404);
    }
  });

  // 【補足】台帳（ledger。ワーカーが起動したプロセス等を記録するファイル）の扱いを boot v1/v2 で検証する:
  // 1. 環境変数 MANAGED_RUNTIME_LEDGER_ENV で指定されたパスに台帳を作り、watch() を 1 回開始する
  // 2. v1 ではツール実行器（ManagedToolExecutor.forWorkspace）に台帳が渡され、v2 では使わない
  // 3. 起動後はその環境変数を消す（ワーカーが実行する Shell コマンドに台帳のパスを継承させない）
  // 4. 台帳にはワーカーの incarnation（起動世代）が書かれ、close 後は台帳が消える
  // onTestFinished でスパイの復元・環境変数の復元・一時ディレクトリ削除を必ず行う。
  it.each([boot, contextFixtures.boot])(
    'creates a boot v$version ledger from the launch environment and never leaks its path',
    async (document) => {
      const sandbox = await mkdtemp(path.join(tmpdir(), 'qwen-worker-ledger-'));
      const ledgerFile = path.join(sandbox, 'worker.json');
      const previous = process.env[MANAGED_RUNTIME_LEDGER_ENV];
      const forWorkspace = vi.spyOn(ManagedToolExecutor, 'forWorkspace');
      const watch = vi.spyOn(ManagedRuntimeLedger.prototype, 'watch');
      onTestFinished(async () => {
        forWorkspace.mockRestore();
        watch.mockRestore();
        await worker.close().catch(() => undefined);
        if (previous === undefined) {
          delete process.env[MANAGED_RUNTIME_LEDGER_ENV];
        } else {
          process.env[MANAGED_RUNTIME_LEDGER_ENV] = previous;
        }
        await rm(sandbox, { recursive: true, force: true });
      });
      process.env[MANAGED_RUNTIME_LEDGER_ENV] = ledgerFile;

      const worker = await startManagedRuntimeAttestationWorker(document);

      if (document.version === 1) {
        expect(forWorkspace).toHaveBeenCalledWith(
          document.workspaceCwd,
          document.runtimeInstanceId,
          expect.objectContaining({ ledger: expect.any(ManagedRuntimeLedger) }),
        );
      } else expect(forWorkspace).not.toHaveBeenCalled();
      expect(watch).toHaveBeenCalledTimes(1);
      // The path is for the worker alone: no Shell command inherits the name
      // of the file that accounts for it.
      // このパスはワーカー専用: どの Shell コマンドも、自分を記録している台帳ファイルの名前を継承しない。
      expect(process.env[MANAGED_RUNTIME_LEDGER_ENV]).toBeUndefined();
      expect(
        testInternals.readLedgerDocument(ledgerFile)?.worker.incarnation,
      ).toBe(document.runtimeIncarnation);
      await worker.close();
      expect(testInternals.readLedgerDocument(ledgerFile)).toBeUndefined();
    },
  );

  // 【補足】身元が不正（空トークン）な boot では、TCP の待ち受けを開く前に失敗することを検証する。
  // process.getActiveResourcesInfo() で開いている TCP サーバー（TCPServerWrap）の数を前後比較し、
  // 失敗時にリスナーが漏れていないことを確かめている。
  it('rejects an invalid identity before opening a listener', async () => {
    const listeners = () =>
      process
        .getActiveResourcesInfo()
        .filter((resource) => resource === 'TCPServerWrap').length;
    const before = listeners();

    await expect(
      startManagedRuntimeAttestationWorker({ ...boot, token: '' }),
    ).rejects.toThrow('Managed Runtime attestation identity is invalid.');
    expect(listeners()).toBe(before);
  });

  // 【補足】本物の CLI（../cli.ts）を tsx 経由で子プロセスとして起動し、隠しコマンド
  // `managed-runtime-worker` を実行する（ビルド不要で TS ソースを直接動かす）。
  // テスト終了時にまだ生きていれば SIGKILL で確実に殺し、プロセスを残さない。
  function spawnWorker(): ReturnType<typeof spawn> {
    const cliEntry = fileURLToPath(new URL('../cli.ts', import.meta.url));
    const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
    const child = spawn(
      process.execPath,
      ['--import', 'tsx/esm', cliEntry, 'managed-runtime-worker'],
      {
        cwd: packageRoot,
        env: { ...process.env, NO_COLOR: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });
    return child;
  }

  // 【補足】エンドツーエンド: 実プロセスに boot v2 を stdin で渡し、ready が boot と整合すること、
  // v3 attest ルートが 200 を返すこと、SIGTERM で正常終了（終了コード 0）することを検証する。
  // Windows ではシグナルを受け取れず強制終了されるため終了コードは null になる。
  it('starts with boot v2 through the hidden CLI command', async () => {
    const contextBoot = contextFixtures.boot;
    const child = spawnWorker();
    child.stdin?.end(JSON.stringify(contextBoot));
    const ready = await waitForReady(child);

    expect(isManagedContextReady(ready, contextBoot)).toBe(true);
    const attestation = await fetch(
      `${ready.url}/internal/managed-runtime/v3/attest`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${contextBoot.token}`,
          'cache-control': 'no-store',
          'content-type': 'application/json',
          'x-qwen-managed-lease-id': contextBoot.leaseId,
          'x-qwen-managed-lease-epoch': String(contextBoot.epoch),
        },
        body: JSON.stringify(
          contextFixtures.attestationCases.find(
            (fixture) => fixture.id === 'canonical',
          )!.body,
        ),
      },
    );
    expect(attestation.status).toBe(200);

    const exited = new Promise<number | null>((resolve) =>
      child.once('exit', resolve),
    );
    child.kill('SIGTERM');
    expect(await exited).toBe(process.platform === 'win32' ? null : 0);
  }, 30_000);

  // 【補足】ワーカーのプロファイル（workspace、および Linux/macOS では extensions＝拡張機能付き）ごとに、
  // Shell 出力の公開先（publisher）登録ルートが存在し、かつインストールされていないセッション ID を
  // 指定すると 409（managed_runtime_identity_conflict）で拒否されることを検証する。
  // 「ルートはある（404 ではない）が、有効なセッションが必須」という点がポイント。
  // extensions は Linux では cgroup、macOS ではプロセスグループで子プロセスを管理するモード。
  it.each([
    'workspace',
    ...(process.platform === 'darwin' || process.platform === 'linux'
      ? ['extensions']
      : []),
  ])(
    'registers the Shell publisher in the native %s worker and requires an active Session',
    async (profile) => {
      const directory = await mkdtemp(path.join(tmpdir(), 'qwen-publisher-'));
      onTestFinished(() => rm(directory, { recursive: true, force: true }));
      const workspace = path.join(directory, 'workspace');
      await mkdir(workspace);
      const contextBoot: ManagedContextBoot = {
        ...contextFixtures.boot,
        mountRoot: workspace,
        capabilityDigest:
          profile === 'extensions'
            ? process.platform === 'linux'
              ? MANAGED_EXTENSION_LINUX_CAPABILITY_DIGEST
              : MANAGED_EXTENSION_DEVELOPER_CAPABILITY_DIGEST
            : WORKSPACE_CAPABILITY_DIGEST,
        ...(profile === 'extensions'
          ? {
              managedExtensions: {
                enabled: true,
                mode:
                  process.platform === 'linux'
                    ? 'linux-cgroup'
                    : 'developer-process-group',
                cacheDirectory: path.join(directory, 'private-cache'),
                ...(process.platform === 'linux'
                  ? { cgroupRoot: directory }
                  : {}),
              },
            }
          : {}),
      };
      const child = spawnWorker();
      child.stdin?.end(JSON.stringify(contextBoot));
      const ready = await waitForReady(child);
      const response = await fetch(
        ready.url + MANAGED_SHELL_PUBLISHER_ROUTE.path,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${contextBoot.token}`,
            'cache-control': 'no-store',
            'content-type': 'application/json',
            'x-qwen-managed-lease-id': contextBoot.leaseId,
            'x-qwen-managed-lease-epoch': String(contextBoot.epoch),
          },
          body: JSON.stringify({
            protocolVersion: 3,
            toolResult: MANAGED_TOOL_RESULT_PROTOCOL,
            sessionId: 'uninstalled-session',
            publisher: {
              url: 'http://127.0.0.1:43123/internal/hosted-shell-publisher/v1',
              token: 'a'.repeat(43),
            },
          }),
        },
      );
      expect(response.status).toBe(409);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        code: 'managed_runtime_identity_conflict',
      });
      const exited = new Promise<number | null>((resolve) =>
        child.once('exit', resolve),
      );
      child.kill('SIGTERM');
      expect(await exited).toBe(process.platform === 'win32' ? null : 0);
    },
    30_000,
  );

  // 【補足】不正な boot（余分なキー、相対パスのマウントルート、v1 なのに version 2）を受け取った実プロセスは、
  // ready 行を一切出力せずに 0 以外のコードで終了することを検証する。
  // ホストは ready 行の有無で起動成否を判断するので、拒否時に ready を出さないことが重要。
  it.each([
    ['boot v2 with an extra key', { ...contextFixtures.boot, extra: true }],
    [
      'boot v2 with a relative mount root',
      { ...contextFixtures.boot, mountRoot: 'mnt' },
    ],
    ['boot v1 marked as version 2', { ...boot, version: 2 }],
  ])(
    'exits before the ready line when it refuses %s',
    async (_label, document) => {
      const child = spawnWorker();
      let stdout = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      const exited = new Promise<number | null>((resolve) =>
        child.once('exit', resolve),
      );
      child.stdin?.end(JSON.stringify(document));

      expect(await exited).not.toBe(0);
      expect(stdout).toBe('');
    },
    30_000,
  );

  // ChildProcess.kill() on Windows terminates the process outright: the
  // worker never sees the signal, and Node reports it as killed by that
  // signal with a null exit code.
  //
  // 日本語
  // Windows の ChildProcess.kill() はプロセスを即座に強制終了する: ワーカーはシグナルを受け取れず、
  // Node は「そのシグナルで殺された」として終了コード null を報告する。
  // 【補足】このテストは boot v1 で実プロセスを起動し、ready と attest を確認した後、
  // SIGTERM / SIGINT のそれぞれで正常終了（コード 0）することを検証する。
  it.each(['SIGTERM', 'SIGINT'] as const)(
    'starts through the hidden CLI command and stops on %s',
    async (signal) => {
      const cliEntry = fileURLToPath(new URL('../cli.ts', import.meta.url));
      const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
      const child = spawn(
        process.execPath,
        ['--import', 'tsx/esm', cliEntry, 'managed-runtime-worker'],
        {
          cwd: packageRoot,
          env: { ...process.env, NO_COLOR: '1' },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      // Runs even when the test times out, so a worker that ignores the
      // signal is not left behind.
      // テストがタイムアウトした場合にも実行されるので、シグナルを無視するワーカーが残り続けることはない。
      onTestFinished(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      });
      child.stdin?.end(JSON.stringify(boot));
      const ready = await waitForReady(child);

      expect(ready).toMatchObject({
        type: 'ready',
        version: 1,
        runtimeInstanceId: boot.runtimeInstanceId,
        leaseId: boot.leaseId,
        epoch: boot.epoch,
      });
      expect(await attestationRequest(ready.url)).toHaveProperty('status', 200);

      const exited = new Promise<number | null>((resolve) =>
        child.once('exit', resolve),
      );
      child.kill(signal);
      expect(await exited).toBe(process.platform === 'win32' ? null : 0);
    },
    30_000,
  );

  // 【補足】IPC チャネル無しで起動されたワーカー（＝ホストのランチャー経由ではない起動）では、
  // NODE_OPTIONS などローダー系の環境変数を除去（scrub）しないことを検証する。
  // stderr に除去のログが出ていないことで判定している。次のテストと対になる。
  it('leaves the environment of a worker started without a channel to its launcher', async () => {
    const cliEntry = fileURLToPath(new URL('../cli.ts', import.meta.url));
    const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
    const child = spawn(
      process.execPath,
      ['--import', 'tsx/esm', cliEntry, 'managed-runtime-worker'],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          NO_COLOR: '1',
          NODE_OPTIONS: '--max-old-space-size=2048',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdin?.end(JSON.stringify(boot));
    await waitForReady(child);
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await exited;
    expect(stderr).not.toContain('scrubbed inherited loader env vars');
  }, 30_000);

  // 【補足】stdio に 'ipc' を含めて（親子間 IPC チャネル付きで）起動したワーカーについて、
  // 1. 親側がチャネルを切断（child.disconnect()）すると、ワーカーが自ら正常終了（コード 0）すること
  //    → 親プロセスが落ちても孤児ワーカーが残らない
  // 2. 起動に使った NODE_OPTIONS 等のローダー系環境変数を、ワーカーが実行するコマンドからは除去していること
  // を検証する。
  it('stops when the parent that started it with a channel goes away', async () => {
    const cliEntry = fileURLToPath(new URL('../cli.ts', import.meta.url));
    const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
    const child = spawn(
      process.execPath,
      ['--import', 'tsx/esm', cliEntry, 'managed-runtime-worker'],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          NO_COLOR: '1',
          NODE_OPTIONS: '--max-old-space-size=2048',
        },
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      },
    );
    onTestFinished(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.stdin?.end(JSON.stringify(boot));
    const ready = await waitForReady(child);
    expect(await attestationRequest(ready.url)).toHaveProperty('status', 200);

    const exited = new Promise<[number | null, string | null]>((resolve) =>
      child.once('exit', (code, signal) => resolve([code, signal])),
    );
    // What the channel's peer sees when the parent ends, however it ends.
    // 親がどのような形で終わっても、チャネルの相手側（ワーカー）から見えるのはこの切断である。
    child.disconnect();
    expect(await exited).toEqual([0, null]);
    // The loader vars only booted it; the commands it runs do not see them.
    // ローダー系の環境変数はワーカーの起動にだけ使われ、ワーカーが実行するコマンドには見えない。
    expect(stderr).toMatch(
      /scrubbed inherited loader env vars from the Managed Runtime worker process;.*NODE_OPTIONS/u,
    );
  }, 30_000);
});

// 【補足】CSI（Kubernetes の Container Storage Interface）ディスク付き boot v3 と、
// その ACK（確認応答）リクエスト、期待する Pod の身元を含む共有フィクスチャ。
const csiAckFixture = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-csi-worker-ack-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  boot: unknown;
  expectedPod: ManagedCsiPodIdentity;
  request: ManagedCsiAckRequest;
};

// 【補足】boot v3 のワーカーは CSI ディスクのルートを開いて保持（所有）する。起動途中や終了時のどこで
// 失敗しても、そのマウント（ManagedCsiMount）を必ず close し、複数の失敗が重なってもすべて報告することを検証する。
describe('CSI root descriptor ownership in worker startup', () => {
  // 【補足】共通準備: Pod の身元を環境変数（QWEN_POD_UID 等）に vi.stubEnv で設定し、
  // マウント観測（observe）を固定値を返すモックに、close をスパイにする。実ディスクは不要になる。
  function setup() {
    const boot = parseManagedCsiBoot(csiAckFixture.boot);
    vi.stubEnv('QWEN_POD_UID', csiAckFixture.expectedPod.uid);
    vi.stubEnv('QWEN_POD_NAMESPACE', csiAckFixture.expectedPod.namespace);
    vi.stubEnv('QWEN_NODE_NAME', csiAckFixture.expectedPod.nodeName);
    const observe = vi
      .spyOn(ManagedCsiMount.prototype, 'observe')
      .mockResolvedValue({
        mountId: '1',
        device: '259:8',
        source: '/dev/nvme0n1',
        diskSerial: boot.storage.diskSerial,
        rootDevice: '66312',
        rootInode: '2',
      });
    const close = vi.spyOn(ManagedCsiMount.prototype, 'close');
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    return { boot, observe, close };
  }

  // 【補足】ノード名が不正で Pod ルートの登録に失敗した場合、マウントは観測済みなので close され、
  // HTTP の listen までは進まないことを検証する。
  it('closes the mount owner when Pod route registration refuses startup', async () => {
    const { boot, observe, close } = setup();
    vi.stubEnv('QWEN_NODE_NAME', 'not/a/node');
    const listen = vi.spyOn(Server.prototype, 'listen');
    await expect(
      startManagedRuntimeAttestationWorker(boot, undefined, undefined, true),
    ).rejects.toThrow();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(listen).not.toHaveBeenCalled();
  });

  // 【補足】Server.prototype.listen を差し替えて待ち受け時に 'error' を発火させ、
  // その失敗でもマウントが close されることを検証する。
  // queueMicrotask は「現在の処理が終わった直後」に実行を予約する（同期的に emit すると
  // まだエラーリスナーが登録されていないため）。
  it('closes the mount owner on listener failure', async () => {
    const { boot, close } = setup();
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
    ) {
      queueMicrotask(() => this.emit('error', new Error('listener failed')));
      return this;
    });
    await expect(
      startManagedRuntimeAttestationWorker(boot, undefined, undefined, true),
    ).rejects.toThrow('listener failed');
    expect(close).toHaveBeenCalledTimes(1);
  });

  // 【補足】起動の 3 段階（ルート登録 / listen / アドレス取得）のどこで失敗しても、同時にマウントの close も
  // 失敗した場合に、両方の失敗が保持されることを検証する。
  // 期待する例外の形: message と cause は主たる失敗、errors には [主たる失敗, 後始末の失敗] の両方
  // （AggregateError 風）。後始末の失敗で本来の原因が隠れてしまうのを防ぐため。
  // 'address' 段階は 'listening' だけ発火させ、実際には待ち受けていない（アドレスが取れない）状況を作る。
  it.each(['registration', 'listen', 'address'])(
    'retains the %s error and a simultaneous mount cleanup failure',
    async (stage) => {
      const { boot, close } = setup();
      const cleanup = new Error('mount cleanup failed');
      close.mockRejectedValue(cleanup);
      let primary: string;
      if (stage === 'registration') {
        primary = 'Managed CSI Pod identity is unavailable.';
        vi.stubEnv('QWEN_NODE_NAME', 'not/a/node');
      } else if (stage === 'listen') {
        primary = 'listener failed';
        vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
          this: Server,
        ) {
          queueMicrotask(() => this.emit('error', new Error(primary)));
          return this;
        });
      } else {
        primary = 'Managed Runtime worker listener is unavailable.';
        vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
          this: Server,
        ) {
          queueMicrotask(() => this.emit('listening'));
          return this;
        });
      }
      await expect(
        startManagedRuntimeAttestationWorker(boot, undefined, undefined, true),
      ).rejects.toMatchObject({
        message: primary,
        cause: expect.objectContaining({ message: primary }),
        errors: [expect.objectContaining({ message: primary }), cleanup],
      });
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  // 【補足】終了時にツール実行器（ManagedToolExecutor）の close が失敗しても、その後のリスナーと
  // マウントの close は省略されずに実行されることを検証する（接続不可になっていることで確認）。
  // listen を 127.0.0.1 の空きポートに差し替えているのは、コンテナ用の固定ポート 0.0.0.0:43190 を避けるため。
  // Reflect.apply(関数, this, 引数配列) は元の listen を指定の this と引数で呼び出す書き方。
  it('closes the listener and mount even when executor shutdown fails', async () => {
    const { boot, close } = setup();
    const nativeListen = Server.prototype.listen;
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
    ) {
      return Reflect.apply(nativeListen, this, [0, '127.0.0.1']);
    });
    const worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      true,
    );
    vi.spyOn(ManagedToolExecutor.prototype, 'close').mockRejectedValue(
      new Error('executor close failed'),
    );
    await expect(worker.close()).rejects.toThrow('executor close failed');
    expect(close).toHaveBeenCalledTimes(1);
    const url = new URL(worker.ready.url);
    expect(await connects(url.hostname, Number(url.port))).toBe(false);
  });

  // 【補足】終了時に実行器・リスナー・マウントの 3 つすべてが失敗した場合でも、3 つとも試行した上で
  // すべての失敗を errors に保持する（最初の失敗が message/cause）ことを検証する。
  // また close() を 2 回呼ぶと同じ Promise が返る（終了処理が二重に走らない）ことも確認している。
  it('retains executor, listener and mount failures after attempting every shutdown', async () => {
    const { boot, close } = setup();
    const nativeListen = Server.prototype.listen;
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
    ) {
      return Reflect.apply(nativeListen, this, [0, '127.0.0.1']);
    });
    const worker = await startManagedRuntimeAttestationWorker(
      boot,
      undefined,
      undefined,
      true,
    );
    const executorFailure = new Error('executor close failed');
    const listenerFailure = new Error('listener close failed');
    const mountFailure = new Error('mount close failed');
    vi.spyOn(ManagedToolExecutor.prototype, 'close').mockRejectedValue(
      executorFailure,
    );
    const nativeClose = Server.prototype.close;
    vi.spyOn(Server.prototype, 'close').mockImplementation(function (
      this: Server,
      callback?: (error?: Error) => void,
    ) {
      return nativeClose.call(this, () => callback?.(listenerFailure));
    });
    close.mockRejectedValue(mountFailure);
    const closing = worker.close();
    expect(worker.close()).toBe(closing);
    await expect(closing).rejects.toMatchObject({
      message: executorFailure.message,
      cause: executorFailure,
      errors: [executorFailure, listenerFailure, mountFailure],
    });
    expect(close).toHaveBeenCalledTimes(1);
    const url = new URL(worker.ready.url);
    expect(await connects(url.hostname, Number(url.port))).toBe(false);
  });
});

// 【補足】CSI の ACK ルート（MANAGED_CSI_ACK_PATH）を「どのワーカーが所有するか」の検証。
describe('boot-v3 original-worker ACK ownership', () => {
  // 【補足】boot v3 の実際の起動経路で ACK ルートが登録されることを、キャプチャ用 publisher の有無の両方で検証する。
  // - listen は 0.0.0.0:43190（コンテナモードの固定ポート）で呼ばれることを確認しつつ、実際はポート 0 に差し替える
  // - フィクスチャの ACK 要求はこのワーカーの状態と食い違うため 409（managed_csi_ack_conflict）になる
  //   → 404 ではないので「ルートは登録されている」ことが分かる
  // - publisher.prepare は ACK 処理で呼ばれてはならない
  it.each([false, true])(
    'registers the owned ACK route in the actual boot-v3 startup (capture profile: %s)',
    async (captureProfile) => {
      const boot = parseManagedCsiBoot(csiAckFixture.boot);
      vi.stubEnv('QWEN_POD_UID', csiAckFixture.expectedPod.uid);
      vi.stubEnv('QWEN_POD_NAMESPACE', csiAckFixture.expectedPod.namespace);
      vi.stubEnv('QWEN_NODE_NAME', csiAckFixture.expectedPod.nodeName);
      const observation = vi
        .spyOn(ManagedCsiMount.prototype, 'observe')
        .mockResolvedValue({
          mountId: '1',
          device: '259:8',
          source: '/dev/nvme0n1',
          diskSerial: boot.storage.diskSerial,
          rootDevice: '66312',
          rootInode: '2',
        });
      const prepare = vi.fn(async () => {
        throw new Error('must never prepare');
      });
      const publisher: ManagedShellCapturePublisher | undefined = captureProfile
        ? { prepare }
        : undefined;
      const nativeListen = Server.prototype.listen;
      const listen = vi
        .spyOn(Server.prototype, 'listen')
        .mockImplementation(function (this: Server, ...args: unknown[]) {
          return Reflect.apply(nativeListen, this, [0, ...args.slice(1)]);
        });
      try {
        const worker = await startManagedRuntimeAttestationWorker(
          boot,
          publisher,
          undefined,
          true,
        );
        openWorkers.add(worker);
        expect(listen).toHaveBeenCalledWith(43190, '0.0.0.0');
        const response = await fetch(worker.ready.url + MANAGED_CSI_ACK_PATH, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + boot.context.token,
            'Cache-Control': 'no-store',
            'Content-Type': 'application/json',
            'X-Qwen-Managed-Lease-Id': boot.context.leaseId,
            'X-Qwen-Managed-Lease-Epoch': String(boot.context.epoch),
          },
          body: JSON.stringify(csiAckFixture.request),
        });
        expect(response.status).toBe(409);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({
          code: 'managed_csi_ack_conflict',
          error: 'Managed CSI acknowledgement conflicts.',
        });
        expect(prepare).not.toHaveBeenCalled();
        expect(observation).toHaveBeenCalledTimes(1);
      } finally {
        listen.mockRestore();
        observation.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );
  // 【補足】boot v2 のワーカーには ACK ルートが登録されず 404 になること（既存ワーカーの挙動を変えない）を検証する。
  it('keeps the ACK path unowned for unchanged boot-v2 workers', async () => {
    const worker = await startManagedRuntimeAttestationWorker(
      contextFixtures.boot,
    );
    openWorkers.add(worker);
    const response = await fetch(worker.ready.url + MANAGED_CSI_ACK_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(csiAckFixture.request),
    });
    expect(response.status).toBe(404);
  });
});
