/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolResultSegmentLedger } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result.js';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  escapeShellArg,
  getShellConfiguration,
} from '@qwen-code/qwen-code-core/utils/shell-utils.js';
import type { ToolResultSegmentStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-tool-result-store.js';
import type { ManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-storage.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';
import { RemoteShellResultPublisher } from './remote-shell-result-publication.js';
import {
  createManagedToolSet,
  ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';

// 【補足】このファイルの役割: packages/cli/src/serve/remote-shell-result-publication.ts の
// RemoteShellResultPublisher（マネージドランタイムのワーカーが、シェルツールの stdout/stderr を
// 外部の「ツール結果公開サービス」へ HTTP で送る仕組み）のテスト。
// グローバル fetch を vi.stubGlobal で差し替え、公開サービス側の応答（202 PENDING、409 期限切れ、
// 429 ビジー、503、ネットワーク断など）を細かく作り分けて、次の性質を検証する:
// - 非同期操作（PENDING → ポーリング → SUCCEEDED/FAILED）の追跡と、FAILED の終端扱い
// - 冪等な操作 ID（例: 'seg-stdout-0'）を保ったままの再送・回復（/recover）と、その回数上限
// - 同一公開に対する操作の直列化、ストレージ拒否・容量枯渇の区別、grant（公開許可）の検証
// - 回復時に実際のシェルコマンドを二重実行しないこと（副作用の非重複）
// 最後に、core の契約フィクスチャ（managed-tool-result-v1.fixtures.json）を使い、
// ローカル実装（ToolResultSegmentLedger）と同じ結果をリモートアダプター経由でも返すことを確認する。
// 【補足】多くのテストで使う `Reflect.get(sink, 'store')` は、LocalShellResultCapture の private フィールドを
// 実行時に取り出すテスト用の抜け道（TypeScript の private はコンパイル時だけの制約なので実行時は読める）。

// 【補足】SHA-256 の 16 進ダイジェストを計算するヘルパーと、公開サービスの成功応答
// （{ state: 'SUCCEEDED', receipt }）の JSON を作るヘルパー。
const digest = (bytes: Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');
const succeeded = (receipt: unknown): string =>
  JSON.stringify({ state: 'SUCCEEDED', receipt });

// 【補足】以下はテスト共通のフィクスチャ。
// - boot: ワーカー起動時の文脈（テナント/ワークスペース）。install() は binding がこれと一致するかを検査する。
// - binding: コントロールプレーンが発行する公開バインディング（どのセッション・ターン・実行呼び出しの
//   どのキャプチャを公開してよいか）。キャプチャ方針は process_pipes / complete_required 固定。
// - installation: install ルートに届く本体。publicationToken は 43 文字（install の正規表現に合わせた値）。
// - request: prepare() に渡す 1 回分のシェル実行キャプチャ要求。reference/capture が binding と一致する必要がある。
const boot = {
  tenantId: 'tenant-a',
  workspaceId: 'workspace-a',
} as unknown as ManagedContextBoot;
const binding = {
  publication: 'managed-tool-publication/1',
  publicationId: 'publication-a',
  sessionKey: {
    tenantId: 'tenant-a',
    workspaceId: 'workspace-a',
    sessionId: 'session-a',
  },
  turnId: 'turn-a',
  executionCallId: 'execution-a',
  modelCallId: 'model-call-a',
  runtimeBindingId: 'binding-a',
  reference: {
    sessionId: 'runtime-a',
    promptId: 'runtime-a',
    callId: 'runtime-call-a',
    argsDigest: 'sha256:' + 'a'.repeat(64),
  },
  bindingGeneration: '1',
  captureId: 'capture-a',
  revision: 1,
  captureScope: 'process_pipes',
  capturePolicy: 'complete_required',
  argsRef: {
    resourceId: 'args-a',
    kind: 'managed-tool-input',
    schemaVersion: 1,
    byteLength: 2,
    digest: 'a'.repeat(64),
  },
  requestDigest: 'sha256:' + 'b'.repeat(64),
  writerId: 'writer-a',
  writerGeneration: 1,
  activationId: 'activation-a',
  activationEpoch: 1,
  intentSequence: 1,
  checkpointRef: {
    resourceId: 'checkpoint-a',
    kind: 'managed-checkpoint',
    schemaVersion: 1,
    byteLength: 2,
    digest: 'c'.repeat(64),
  },
};
const installation = {
  protocolVersion: 3,
  publication: 'managed-tool-publication/1',
  publicationId: 'publication-a',
  publicationToken: 'A'.repeat(43),
  serviceBaseUrl: 'http://127.0.0.1:4567/',
  binding,
};
const request = {
  reference: binding.reference,
  capture: {
    tenantId: 'tenant-a',
    sessionId: 'session-a',
    turnId: 'turn-a',
    executionCallId: 'execution-a',
    bindingGeneration: '1',
    capturePolicy: 'complete_required' as const,
  },
};

// 【補足】各テスト後に、vi.stubGlobal で差し替えた fetch を元に戻す。
afterEach(() => vi.unstubAllGlobals());

describe('remote Shell result publication', () => {
  // 【補足】セグメント送信に 202 PENDING が返った場合、/operations/<id> をポーリングして
  // SUCCEEDED になるまで待つことを確認する。送信 1 回・ポーリング 2 回（1 回目 PENDING、2 回目 SUCCEEDED）で、
  // その間ずっと同じ操作 ID（X-Qwen-Tool-Publication-Operation ヘッダー）が使われる（operations.size === 1）。
  it('waits for asynchronous verification with the same operation', async () => {
    let posts = 0;
    let polls = 0;
    const operations = new Set<string>();
    const bytes = Buffer.from('original');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL, init: RequestInit) => {
        const headers = new Headers(init.headers);
        operations.add(headers.get('X-Qwen-Tool-Publication-Operation')!);
        if (!url.pathname.includes('/operations/')) {
          posts++;
          return new Response(JSON.stringify({ state: 'PENDING' }), {
            status: 202,
          });
        }
        polls++;
        return new Response(
          JSON.stringify(
            polls < 2
              ? { state: 'PENDING' }
              : {
                  state: 'SUCCEEDED',
                  receipt: {
                    captureId: 'capture-a',
                    streamId: 'stdout',
                    ordinal: 0,
                    byteLength: bytes.length,
                    digest: digest(bytes),
                  },
                },
          ),
        );
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
    await expect(
      store.publish({
        captureId: 'capture-a',
        streamId: 'stdout',
        ordinal: 0,
        bytes,
      }),
    ).resolves.toMatchObject({ status: 'ok' });
    expect(posts).toBe(1);
    expect(polls).toBe(2);
    expect(operations.size).toBe(1);
  });

  // 【補足】ポーリング結果が FAILED なら、再送も /recover もせず終端として扱うことを確認する。
  // 結果の形はエラーコードで変わる:
  // - digest_mismatch: ストア契約上の「拒否」なので { status: 'refused', code } で解決する
  // - quota_exhausted（507）: Error('quota_exhausted') として reject
  // - その他（403 / 503）: PublicationRejection（'HTTP <status>' を含むメッセージ）で reject
  // `$status` はテスト名に it.each の各オブジェクトのプロパティを埋め込む vitest の記法。
  it.each([
    { status: 507, code: 'managed_tool_publication_quota_exhausted' },
    { status: 403, code: 'managed_tool_publication_storage_denied' },
    { status: 503, code: 'internal_error' },
    { status: 400, code: 'managed_tool_result_digest_mismatch' },
  ])(
    'treats asynchronous FAILED $status as terminal',
    async ({ status, code }) => {
      let posts = 0;
      let polls = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: URL) => {
          expect(url.pathname.endsWith('/recover')).toBe(false);
          if (!url.pathname.includes('/operations/')) {
            posts++;
            return new Response(JSON.stringify({ state: 'PENDING' }), {
              status: 202,
            });
          }
          polls++;
          return new Response(
            JSON.stringify({ state: 'FAILED', error: { status, code } }),
          );
        }),
      );
      const publisher = new RemoteShellResultPublisher();
      publisher.install(installation, boot);
      const { sink } = await publisher.prepare(request);
      const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
      const result = store.publish({
        captureId: 'capture-a',
        streamId: 'stdout',
        ordinal: 0,
        bytes: Buffer.from('original'),
      });
      if (code === 'managed_tool_result_digest_mismatch') {
        await expect(result).resolves.toMatchObject({
          status: 'refused',
          code,
        });
      } else {
        await expect(result).rejects.toThrow(
          status === 507 ? 'quota_exhausted' : `HTTP ${status}`,
        );
      }
      expect(posts).toBe(1);
      expect(polls).toBe(1);
    },
  );

  // 【補足】FAILED 応答の error が欠落・不正（status が整数でない、code が空など）な場合も、
  // 再試行せずに例外で終わることを確認する。error 自体が undefined のときはオブジェクト検証
  // （record()）で 'Publication record is invalid.'、それ以外は 'Invalid publication failure response.'。
  // `%j` はテスト名に値を JSON 形式で埋め込む指定子。
  it.each([
    undefined,
    {},
    { code: 'internal_error' },
    { status: 503 },
    { status: 503, code: '' },
    { status: 503.5, code: 'internal_error' },
  ])('rejects malformed FAILED without retrying: %j', async (error) => {
    let posts = 0;
    let polls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: URL) => {
        expect(url.pathname.endsWith('/recover')).toBe(false);
        if (!url.pathname.includes('/operations/')) {
          posts++;
          return new Response(JSON.stringify({ state: 'PENDING' }), {
            status: 202,
          });
        }
        polls++;
        return new Response(JSON.stringify({ state: 'FAILED', error }));
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
    await expect(
      store.publish({
        captureId: 'capture-a',
        streamId: 'stdout',
        ordinal: 0,
        bytes: Buffer.from('original'),
      }),
    ).rejects.toThrow(
      error === undefined
        ? 'Publication record is invalid.'
        : 'Invalid publication failure response.',
    );
    expect(posts).toBe(1);
    expect(polls).toBe(1);
  });

  // 【補足】公開許可がインストールされただけで、まだキャプチャもツールも始まっていない状態でも、
  // ワーカーの退役（retirement）時のドレイン観測は BLOCKED（blocker: publication_lifecycle_unqualified）になることを確認する。
  // 公開のライフサイクルが未確定のままワーカーを安全に止められると判定してはいけないため。
  // ManagedToolExecutor（managed-runtime-tool-executor.ts）の getDrainObservation() が publisher.hasInstalledPublication を参照する。
  // resolver（ツールセット解決）が一度も呼ばれない＝ツールは起動していないことも確認している。
  it('keeps an installed grant blocked before any capture or tool starts', () => {
    const publisher = new RemoteShellResultPublisher();
    const resolver = vi.fn(async () => undefined);
    const executor = new ManagedToolExecutor(resolver, publisher);
    expect(publisher.hasInstalledPublication).toBe(false);
    publisher.install(installation, boot);
    expect(publisher.hasInstalledPublication).toBe(true);
    const retirementId = '550e8400-e29b-41d4-a716-446655440000';
    executor.sealAdmission(retirementId);
    expect(executor.getDrainObservation(retirementId)).toMatchObject({
      workState: 'BLOCKED',
      pendingStarts: 0,
      pendingInvocations: 0,
      blockers: ['publication_lifecycle_unqualified'],
    });
    expect(resolver).not.toHaveBeenCalled();
  });

  // 【補足】実際のシェルコマンドを実行する結合寄りのテスト。手順:
  // 1. 一時ディレクトリに、実行のたびにマーカーファイルへ 'x' を追記し、stdout に 1 MiB を書く Node スクリプトを作る。
  // 2. 実行環境のシェル（bash / PowerShell）に合わせてエスケープしたコマンドを run_shell_command の入力にし、
  //    その入力のダイジェストを reference.argsDigest に設定する（prepare() の一致検査を通すため）。
  // 3. fetch モックでは、指定した箇所（segment または finish）の最初の送信だけ 409 operation_expired を返す。
  //    状態問い合わせは EXPIRED、/recover は RETRYABLE を返し、回復後の再送が元と同じバイト列かを検査する。
  // 4. executeV3 → statusV3 が settled になるまで待ち、captureStatus が complete、再送が起きた（replayed）ことを確認。
  // 5. 同じ実行要求で executeV3 をもう一度呼んでも、マーカーが 'x' のまま＝シェルが再実行されていないことを確認する。
  // つまり「公開の回復」はシェルの再実行ではなく、保持済みバイト列の再送で行われることを保証する。
  it.each(['segment', 'finish'])(
    'recovers %s publication without repeating a real Shell side effect',
    async (fault) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-expiry-'));
      const marker = path.join(root, 'effects');
      const script = path.join(root, 'output.cjs');
      await fs.writeFile(
        script,
        `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x'); process.stdout.write(Buffer.alloc(1048576));`,
      );
      const { shell } = getShellConfiguration();
      const input = {
        command: `${shell === 'powershell' ? '& ' : ''}${escapeShellArg(process.execPath, shell)} ${escapeShellArg(script, shell)}`,
        is_background: false,
      };
      const reference = {
        ...binding.reference,
        argsDigest: 'sha256:' + managedToolDigest(input),
      };
      let failedOperation: string | undefined;
      let recovered = false;
      let originalBytes: Buffer | undefined;
      let replayed = false;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: URL, init: RequestInit) => {
          const operation = (init.headers as Record<string, string>)[
            'X-Qwen-Tool-Publication-Operation'
          ];
          if (url.pathname.endsWith('/recover')) {
            expect(operation).toBe(failedOperation);
            recovered = true;
            return new Response(JSON.stringify({ state: 'RETRYABLE' }));
          }
          if (url.pathname.includes('/operations/'))
            return new Response(JSON.stringify({ state: 'EXPIRED' }));
          const bytes = Buffer.from(init.body as Buffer);
          const selected =
            fault === 'segment'
              ? url.pathname.includes('/segments/')
              : url.pathname.endsWith('/finish');
          if (selected && !failedOperation) {
            failedOperation = operation;
            originalBytes = Buffer.from(bytes);
            return new Response(
              JSON.stringify({
                error: { code: 'managed_tool_publication_operation_expired' },
              }),
              { status: 409 },
            );
          }
          if (operation === failedOperation) {
            expect(recovered).toBe(true);
            expect(bytes).toEqual(originalBytes);
            replayed = true;
          }
          // 【補足】ルートごとに、本物の公開サービスが返すはずの受領証（receipt）を組み立てる:
          // segments → セグメントの序数・長さ・ダイジェスト / seal → 送られた内容をそのまま返す /
          // finish → FINISHED と終端エンベロープの長さ・ダイジェスト / resources → 永続参照（durable ref）。
          const receipt = url.pathname.includes('/segments/')
            ? {
                captureId: 'capture-a',
                streamId: 'stdout',
                ordinal: 0,
                byteLength: bytes.length,
                digest: digest(bytes),
              }
            : url.pathname.endsWith('/seal')
              ? JSON.parse(bytes.toString('utf8'))
              : url.pathname.endsWith('/finish')
                ? {
                    producerPhase: 'FINISHED',
                    terminal: {
                      byteLength: bytes.length,
                      digest: digest(bytes),
                    },
                  }
                : {
                    resourceId: operation,
                    kind: url.pathname.split('/resources/')[1]!.split('/')[0],
                    schemaVersion: 1,
                    byteLength: bytes.length,
                    digest: digest(bytes),
                  };
          return new Response(succeeded(receipt));
        }),
      );
      const publisher = new RemoteShellResultPublisher();
      publisher.install(
        { ...installation, binding: { ...binding, reference } },
        boot,
      );
      const executor = new ManagedToolExecutor(
        async () => createManagedToolSet(root, 'runtime-a'),
        publisher,
      );
      const execution = {
        ...request,
        reference,
        toolName: 'run_shell_command',
        input,
      };
      try {
        await executor.executeV3(execution);
        await vi.waitFor(
          () => expect(executor.statusV3(reference).state).toBe('settled'),
          { timeout: 10_000 },
        );
        expect(
          executor.statusV3(reference).result?.capture?.captureStatus,
        ).toBe('complete');
        expect(replayed).toBe(true);
        await executor.executeV3(execution);
        expect(await fs.readFile(marker, 'utf8')).toBe('x');
      } finally {
        await executor.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】正常系の一連の流れを確認する: stdout に 3 バイトを書き、stdout/stderr を終了させ、
  // プロセス結果を設定して finalize → finish。
  // - すべての要求にテナント ID と公開トークンのヘッダーが付くこと
  // - segments 1 回（stdout のみ）、seal 2 回（stdout/stderr）、resources 2 回、最後が /finish であること
  // 後半では finish の冪等性を確認する: /finish が 409 conflict を返しても、状態問い合わせで同じ終端
  // （同じ長さ・ダイジェスト）が SUCCEEDED なら成功扱い。一方、内容を変えたエンベロープでは
  // ダイジェストが一致せず 'Publication finish was not confirmed.' で失敗する。
  it('publishes both raw streams, resources and the final envelope under one grant', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        const path = decodeURIComponent(input.pathname);
        calls.push(path);
        expect(init.headers).toMatchObject({
          'X-Qwen-Tenant-Id': 'tenant-a',
          'X-Qwen-Tool-Publication-Token': 'A'.repeat(43),
        });
        const bytes = Buffer.from(init.body as Buffer);
        let receipt: Record<string, unknown>;
        if (path.endsWith('/segments/stdout/0')) {
          receipt = {
            captureId: 'capture-a',
            streamId: 'stdout',
            ordinal: 0,
            byteLength: bytes.length,
            digest: digest(bytes),
          };
        } else if (path.endsWith('/seal')) {
          receipt = JSON.parse(bytes.toString('utf8')) as Record<
            string,
            unknown
          >;
        } else if (path.includes('/resources/')) {
          const kind = path.split('/resources/')[1]!.split('/')[0]!;
          receipt = {
            resourceId: 'resource-' + calls.length,
            kind,
            schemaVersion: 1,
            byteLength: bytes.length,
            digest: digest(bytes),
          };
        } else if (path.endsWith('/finish')) {
          receipt = {
            producerPhase: 'FINISHED',
            terminal: { byteLength: bytes.length, digest: digest(bytes) },
          };
        } else {
          throw new Error(`Unexpected publication route ${path}`);
        }
        return new Response(succeeded(receipt), { status: 200 });
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { identity, sink } = await publisher.prepare(request);
    sink.setStarted(42);
    await sink.write('stdout', Buffer.from([0, 255, 0x61]));
    await sink.finish('stdout', true);
    await sink.finish('stderr', true);
    sink.setProcessResult({
      rawOutput: Buffer.alloc(0),
      output: '',
      exitCode: 0,
      signal: null,
      error: null,
      aborted: false,
      pid: 42,
      executionMethod: 'child_process',
    });
    const envelope = await sink.finalize('success', []);
    expect(envelope.capture?.captureStatus).toBe('complete');
    await publisher.finish(identity, envelope);
    expect(calls.filter((path) => path.includes('/segments/'))).toHaveLength(1);
    expect(calls.filter((path) => path.endsWith('/seal'))).toHaveLength(2);
    expect(calls.filter((path) => path.includes('/resources/'))).toHaveLength(
      2,
    );
    expect(calls.at(-1)).toMatch(/\/finish$/u);
    const terminalBytes = Buffer.from(JSON.stringify(envelope));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL) =>
        input.pathname.endsWith('/finish') &&
        !input.pathname.includes('/operations/')
          ? new Response(
              JSON.stringify({
                error: { code: 'managed_tool_result_conflict' },
              }),
              { status: 409 },
            )
          : new Response(
              JSON.stringify({
                state: 'SUCCEEDED',
                receipt: {
                  producerPhase: 'FINISHED',
                  terminal: {
                    byteLength: terminalBytes.length,
                    digest: digest(terminalBytes),
                  },
                },
              }),
              { status: 200 },
            ),
      ),
    );
    await publisher.finish(identity, envelope);
    await expect(
      publisher.finish(identity, {
        ...envelope,
        responseParts: [{ text: 'changed' }],
      }),
    ).rejects.toThrow('Publication finish was not confirmed.');
  });

  // 【補足】stdout と stderr に同時に（Promise.all で）1 MiB ずつ書いても、同じ公開への HTTP 操作は
  // PublicationClient.operation() の Promise チェーンで 1 つずつ直列化されることを確認する。
  // fetch モックは処理中（active）に別の要求が来たら 429 busy を返すので、busy が 0 なら並行送信が起きていない。
  // 各要求で 5ms 待つことで、直列化されていなければ確実に重なるようにしている。
  it('serializes concurrent stdout and stderr operations for one publication', async () => {
    let active = false;
    let busy = 0;
    let resources = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        if (active) {
          busy++;
          return new Response(
            JSON.stringify({
              error: { code: 'managed_tool_publication_busy' },
            }),
            { status: 429 },
          );
        }
        active = true;
        try {
          await new Promise((resolve) => setTimeout(resolve, 5));
          const route = decodeURIComponent(input.pathname);
          const bytes = Buffer.from(init.body as Buffer);
          let receipt: Record<string, unknown>;
          if (route.includes('/segments/')) {
            const [, streamId, ordinal] =
              route.match(/\/segments\/(stdout|stderr)\/(\d+)$/u) ?? [];
            receipt = {
              captureId: 'capture-a',
              streamId,
              ordinal: Number(ordinal),
              byteLength: bytes.length,
              digest: digest(bytes),
            };
          } else if (route.endsWith('/seal')) {
            receipt = JSON.parse(bytes.toString('utf8')) as Record<
              string,
              unknown
            >;
          } else if (route.includes('/resources/')) {
            resources++;
            receipt = {
              resourceId: `resource-${resources}`,
              kind: route.split('/resources/')[1]!.split('/')[0],
              schemaVersion: 1,
              byteLength: bytes.length,
              digest: digest(bytes),
            };
          } else if (route.endsWith('/finish')) {
            receipt = {
              producerPhase: 'FINISHED',
              terminal: { byteLength: bytes.length, digest: digest(bytes) },
            };
          } else {
            throw new Error(`Unexpected publication route ${route}`);
          }
          return new Response(succeeded(receipt), { status: 200 });
        } finally {
          active = false;
        }
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { identity, sink } = await publisher.prepare(request);
    sink.setStarted(42);
    await Promise.all([
      sink.write('stdout', Buffer.alloc(1024 * 1024, 1)),
      sink.write('stderr', Buffer.alloc(1024 * 1024, 2)),
    ]);
    await Promise.all([
      sink.finish('stdout', true),
      sink.finish('stderr', true),
    ]);
    sink.setProcessResult({
      rawOutput: Buffer.alloc(0),
      output: '',
      exitCode: 0,
      signal: null,
      error: null,
      aborted: false,
      pid: 42,
      executionMethod: 'child_process',
    });
    const envelope = await sink.finalize('success', []);
    expect(envelope.capture?.captureStatus).toBe('complete');
    await publisher.finish(identity, envelope);
    expect(busy).toBe(0);
    expect(resources).toBe(3);
  });

  // 【補足】最初の送信が 429 busy、状態問い合わせはサーバー未知（404 operation_unknown）の場合、
  // 少し待って同じ操作 ID（'seg-stdout-0'）で再送し、成功することを確認する。
  it('retries a busy publication with the original operation identity', async () => {
    let attempts = 0;
    const operationIds: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        if (input.pathname.includes('/operations/'))
          return new Response(
            JSON.stringify({
              error: { code: 'managed_tool_publication_operation_unknown' },
            }),
            { status: 404 },
          );
        attempts++;
        operationIds.push(
          (init.headers as Record<string, string>)[
            'X-Qwen-Tool-Publication-Operation'
          ],
        );
        if (attempts === 1)
          return new Response(
            JSON.stringify({
              error: { code: 'managed_tool_publication_busy' },
            }),
            { status: 429 },
          );
        const bytes = Buffer.from(init.body as Buffer);
        return new Response(
          succeeded({
            captureId: 'capture-a',
            streamId: 'stdout',
            ordinal: 0,
            byteLength: bytes.length,
            digest: digest(bytes),
          }),
        );
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
    expect(
      await store.publish({
        captureId: 'capture-a',
        streamId: 'stdout',
        ordinal: 0,
        bytes: Buffer.from('x'),
      }),
    ).toMatchObject({ status: 'ok' });
    expect(operationIds).toEqual(['seg-stdout-0', 'seg-stdout-0']);
  });

  // 【補足】最初の送信が 3 種類の失敗（503 JSON エラー / 接続リセット＝fetch が TypeError を投げる /
  // ゲートウェイが返す HTML の 502）のいずれかで、サーバーが操作を知らない場合、
  // 操作 ID もバイト列もまったく同じ要求を 1 回だけ再送することを確認する（attempts[0] と attempts[1] が等しい）。
  it.each(['http failure', 'lost request', 'non-JSON gateway failure'])(
    'replays an unknown operation after %s',
    async (failure) => {
      const attempts: Array<{ id: string; bytes: Buffer }> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: URL, init: RequestInit) => {
          if (input.pathname.includes('/operations/'))
            return new Response(
              JSON.stringify({
                error: { code: 'managed_tool_publication_operation_unknown' },
              }),
              { status: 404 },
            );
          const bytes = Buffer.from(init.body as Buffer);
          attempts.push({
            id: (init.headers as Record<string, string>)[
              'X-Qwen-Tool-Publication-Operation'
            ],
            bytes,
          });
          if (attempts.length === 1) {
            if (failure === 'lost request')
              throw new TypeError('connection reset');
            if (failure === 'non-JSON gateway failure')
              return new Response('<html>gateway unavailable</html>', {
                status: 502,
              });
            return new Response(
              JSON.stringify({ error: { code: 'internal_error' } }),
              { status: 503 },
            );
          }
          return new Response(
            succeeded({
              captureId: 'capture-a',
              streamId: 'stdout',
              ordinal: 0,
              byteLength: bytes.length,
              digest: digest(bytes),
            }),
          );
        }),
      );
      const publisher = new RemoteShellResultPublisher();
      publisher.install(installation, boot);
      const { sink } = await publisher.prepare(request);
      const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
      expect(
        await store.publish({
          captureId: 'capture-a',
          streamId: 'stdout',
          ordinal: 0,
          bytes: Buffer.from('same bytes'),
        }),
      ).toMatchObject({ status: 'ok' });
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toEqual(attempts[1]);
    },
  );

  // 【補足】送信が 503 で失敗し、続く状態問い合わせ自体も 1 回目は 503 で失敗する場合、
  // 問い合わせを再試行して「操作は未知」と確定してから再送することを確認する（送信 2 回・問い合わせ 2 回）。
  // 状態が分からないまま再送しないことで、二重書き込みのリスクを避ける。
  it('waits through a failed status lookup before replaying the original segment', async () => {
    let posts = 0;
    let reads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        if (input.pathname.includes('/operations/')) {
          reads++;
          return reads === 1
            ? new Response(
                JSON.stringify({ error: { code: 'internal_error' } }),
                { status: 503 },
              )
            : new Response(
                JSON.stringify({
                  error: { code: 'managed_tool_publication_operation_unknown' },
                }),
                { status: 404 },
              );
        }
        posts++;
        if (posts === 1)
          return new Response(
            JSON.stringify({ error: { code: 'internal_error' } }),
            { status: 503 },
          );
        const bytes = Buffer.from(init.body as Buffer);
        return new Response(
          succeeded({
            captureId: 'capture-a',
            streamId: 'stdout',
            ordinal: 0,
            byteLength: bytes.length,
            digest: digest(bytes),
          }),
        );
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
    expect(
      await store.publish({
        captureId: 'capture-a',
        streamId: 'stdout',
        ordinal: 0,
        bytes: Buffer.from('replay'),
      }),
    ).toMatchObject({ status: 'ok' });
    expect(posts).toBe(2);
    expect(reads).toBe(2);
  });

  // 【補足】送信が 503 で、状態問い合わせが RETRYABLE（サーバー側のクレーム＝処理権が解放済み）の場合、
  // 同じ操作を再送して成功することを確認する。
  it('replays a failed server operation after its claim is released', async () => {
    let posts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        if (input.pathname.includes('/operations/'))
          return new Response(JSON.stringify({ state: 'RETRYABLE' }));
        posts++;
        if (posts === 1)
          return new Response(
            JSON.stringify({ error: { code: 'internal_error' } }),
            { status: 503 },
          );
        const bytes = Buffer.from(init.body as Buffer);
        return new Response(
          succeeded({
            captureId: 'capture-a',
            streamId: 'stdout',
            ordinal: 0,
            byteLength: bytes.length,
            digest: digest(bytes),
          }),
        );
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
    expect(
      await store.publish({
        captureId: 'capture-a',
        streamId: 'stdout',
        ordinal: 0,
        bytes: Buffer.from('replay'),
      }),
    ).toMatchObject({ status: 'ok' });
    expect(posts).toBe(2);
  });

  // 【補足】403 storage_denied（ストレージへの書き込み権限がないことが確定）なら、状態問い合わせも
  // 再試行もせずに即座に 'HTTP 403' で失敗することを確認する（statusReads === 0）。
  it('stops capture on a definite storage permission failure', async () => {
    let statusReads = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL) => {
        if (input.pathname.includes('/operations/')) statusReads++;
        return new Response(
          JSON.stringify({
            error: { code: 'managed_tool_publication_storage_denied' },
          }),
          { status: 403 },
        );
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
    await expect(
      store.publish({
        captureId: 'capture-a',
        streamId: 'stdout',
        ordinal: 0,
        bytes: Buffer.from('denied'),
      }),
    ).rejects.toThrow('HTTP 403');
    expect(statusReads).toBe(0);
  });

  // 【補足】送信が 409 operation_expired、状態が EXPIRED の場合、POST /operations/<id>/recover で
  // 操作を回復させ（RETRYABLE に戻す）、元とまったく同じバイト列を再送することを確認する。
  // loseRecoveryReply=true では /recover の応答が失われる（TypeError）が、その後の状態問い合わせで
  // RETRYABLE を観測して先へ進み、/recover は 1 回だけで済むことを確認する。
  it.each([false, true])(
    'recovers an expired original segment with fixed bytes (lost recovery response: %s)',
    async (loseRecoveryReply) => {
      const posts: Buffer[] = [];
      let recovered = false;
      let recoveries = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: URL, init: RequestInit) => {
          expect(init.headers).toMatchObject({
            'X-Qwen-Tool-Publication-Operation': 'seg-stdout-0',
          });
          if (input.pathname.endsWith('/recover')) {
            expect(init.method).toBe('POST');
            recovered = true;
            recoveries++;
            if (loseRecoveryReply)
              throw new TypeError('lost recovery response');
            return new Response(JSON.stringify({ state: 'RETRYABLE' }));
          }
          if (input.pathname.includes('/operations/'))
            return new Response(
              JSON.stringify({ state: recovered ? 'RETRYABLE' : 'EXPIRED' }),
            );
          const bytes = Buffer.from(init.body as Buffer);
          posts.push(bytes);
          if (!recovered)
            return new Response(
              JSON.stringify({
                error: { code: 'managed_tool_publication_operation_expired' },
              }),
              { status: 409 },
            );
          return new Response(
            succeeded({
              captureId: 'capture-a',
              streamId: 'stdout',
              ordinal: 0,
              byteLength: bytes.length,
              digest: digest(bytes),
            }),
          );
        }),
      );
      const publisher = new RemoteShellResultPublisher();
      publisher.install(installation, boot);
      const { sink } = await publisher.prepare(request);
      const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
      expect(
        await store.publish({
          captureId: 'capture-a',
          streamId: 'stdout',
          ordinal: 0,
          bytes: Buffer.from('original'),
        }),
      ).toMatchObject({ status: 'ok' });
      expect(posts).toEqual([Buffer.from('original'), Buffer.from('original')]);
      expect(recoveries).toBe(1);
    },
  );

  // 【補足】409 のうち「再開可能な拒否」（クレーム期限切れ・クレーム喪失・ビジー）では、状態問い合わせで
  // RETRYABLE を確認したうえで、/recover を使わずに同じセグメントを再送することを確認する。
  it.each([
    'managed_tool_publication_claim_expired',
    'managed_tool_publication_claim_lost',
    'managed_tool_publication_busy',
  ])('resumes the original retryable segment after %s', async (code) => {
    const posts: Buffer[] = [];
    let observations = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        expect(init.headers).toMatchObject({
          'X-Qwen-Tool-Publication-Operation': 'seg-stdout-0',
        });
        expect(input.pathname.endsWith('/recover')).toBe(false);
        if (input.pathname.includes('/operations/')) {
          observations++;
          return new Response(JSON.stringify({ state: 'RETRYABLE' }));
        }
        const bytes = Buffer.from(init.body as Buffer);
        posts.push(bytes);
        if (posts.length === 1)
          return new Response(JSON.stringify({ error: { code } }), {
            status: 409,
          });
        return new Response(
          succeeded({
            captureId: 'capture-a',
            streamId: 'stdout',
            ordinal: 0,
            byteLength: bytes.length,
            digest: digest(bytes),
          }),
        );
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
    expect(
      await store.publish({
        captureId: 'capture-a',
        streamId: 'stdout',
        ordinal: 0,
        bytes: Buffer.from('original'),
      }),
    ).toMatchObject({ status: 'ok' });
    expect(posts).toEqual([Buffer.from('original'), Buffer.from('original')]);
    expect(observations).toBe(1);
  });

  // 【補足】400 invalid_request や 409 result_conflict のような「確定的な」4xx 拒否は、状態問い合わせが
  // EXPIRED / RETRYABLE を返しても上書きされず、そのまま失敗として扱われることを確認する
  // （再送も /recover もしない）。400 は例外、409 result_conflict はストア契約上の refused になる。
  // flatMap で 2 状態 × 2 エラーの 4 通りの組み合わせを生成している。
  it.each(
    ['EXPIRED', 'RETRYABLE'].flatMap((state) => [
      { state, status: 400, code: 'invalid_request' },
      { state, status: 409, code: 'managed_tool_result_conflict' },
    ]),
  )(
    'does not override HTTP $status $code with $state status',
    async ({ state, status, code }) => {
      let posts = 0;
      let observations = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: URL) => {
          expect(input.pathname.endsWith('/recover')).toBe(false);
          if (input.pathname.includes('/operations/')) {
            observations++;
            return new Response(JSON.stringify({ state }));
          }
          posts++;
          return new Response(JSON.stringify({ error: { code } }), { status });
        }),
      );
      const publisher = new RemoteShellResultPublisher();
      publisher.install(installation, boot);
      const { sink } = await publisher.prepare(request);
      const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
      const publication = store.publish({
        captureId: 'capture-a',
        streamId: 'stdout',
        ordinal: 0,
        bytes: Buffer.from('original'),
      });
      if (status === 400) {
        await expect(publication).rejects.toThrow('HTTP 400');
      } else {
        await expect(publication).resolves.toMatchObject({
          status: 'refused',
          code,
        });
      }
      expect(posts).toBe(1);
      expect(observations).toBe(1);
    },
  );

  // 【補足】/recover 自体が 409/429 busy（他の処理と競合中）を 4 回返しても、それは回復試行回数（上限 3 回）を
  // 消費しないことを確認する。5 回目で回復に成功し、同じバイト列で再送される（recoveryRequests === 5）。
  it.each([409, 429])(
    'waits through HTTP %s recovery contention without consuming recovery attempts',
    async (status) => {
      const posts: Buffer[] = [];
      let recoveryRequests = 0;
      let recovered = false;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: URL, init: RequestInit) => {
          expect(init.headers).toMatchObject({
            'X-Qwen-Tool-Publication-Operation': 'seg-stdout-0',
          });
          if (input.pathname.endsWith('/recover')) {
            recoveryRequests++;
            if (recoveryRequests <= 4)
              return new Response(
                JSON.stringify({
                  error: { code: 'managed_tool_publication_busy' },
                }),
                { status },
              );
            recovered = true;
            return new Response(JSON.stringify({ state: 'RETRYABLE' }));
          }
          if (input.pathname.includes('/operations/'))
            return new Response(
              JSON.stringify({ state: recovered ? 'RETRYABLE' : 'EXPIRED' }),
            );
          const bytes = Buffer.from(init.body as Buffer);
          posts.push(bytes);
          if (!recovered)
            return new Response(
              JSON.stringify({
                error: { code: 'managed_tool_publication_operation_expired' },
              }),
              { status: 409 },
            );
          return new Response(
            succeeded({
              captureId: 'capture-a',
              streamId: 'stdout',
              ordinal: 0,
              byteLength: bytes.length,
              digest: digest(bytes),
            }),
          );
        }),
      );
      const publisher = new RemoteShellResultPublisher();
      publisher.install(installation, boot);
      const { sink } = await publisher.prepare(request);
      const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
      expect(
        await store.publish({
          captureId: 'capture-a',
          streamId: 'stdout',
          ordinal: 0,
          bytes: Buffer.from('original'),
        }),
      ).toMatchObject({ status: 'ok' });
      expect(posts).toEqual([Buffer.from('original'), Buffer.from('original')]);
      expect(recoveryRequests).toBe(5);
    },
  );

  // 【補足】状態がずっと EXPIRED のまま（/recover も EXPIRED を返す）なら、回復は 3 回で打ち切り、
  // 'EXPIRED' を含むエラーで失敗することを確認する（無限ループ防止）。
  // /recover のパスも '/operations/' を含むので、このモックでは EXPIRED 状態が返る点に注意。
  it('bounds expired-attempt recovery instead of retrying forever', async () => {
    let recoveries = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL) => {
        if (input.pathname.endsWith('/recover')) recoveries++;
        if (input.pathname.includes('/operations/'))
          return new Response(JSON.stringify({ state: 'EXPIRED' }));
        return new Response(
          JSON.stringify({ error: { code: 'internal_error' } }),
          { status: 503 },
        );
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
    await expect(
      store.publish({
        captureId: 'capture-a',
        streamId: 'stdout',
        ordinal: 0,
        bytes: Buffer.from('original'),
      }),
    ).rejects.toThrow('EXPIRED');
    expect(recoveries).toBe(3);
  });

  // 【補足】別のワークスペース向けの grant は install() が 'conflicts' で拒否し、記録もしないことを確認する。
  // その後の prepare() は grant が無いので 'missing' で失敗する（prepare は grant 不在時に同期的に throw する）。
  it('rejects a grant for another Workspace before recording it', () => {
    const publisher = new RemoteShellResultPublisher();
    expect(() =>
      publisher.install(
        {
          ...installation,
          binding: {
            ...binding,
            sessionKey: { ...binding.sessionKey, workspaceId: 'other' },
          },
        },
        boot,
      ),
    ).toThrow('conflicts');
    expect(() => publisher.prepare(request)).toThrow('missing');
  });

  // 【補足】結果ページリソースの保存先スロット名が 'page:<streamId>:<firstOrdinal>' になることを確認する。
  // 決定的なスロット名にすることで、再送しても同じページとして扱われる。
  it('uses the first segment ordinal as each page slot', async () => {
    const routes: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        routes.push(decodeURIComponent(input.pathname));
        const bytes = Buffer.from(init.body as Buffer);
        return new Response(
          succeeded({
            resourceId: 'resource-' + routes.length,
            kind: 'managed-tool-result-page',
            schemaVersion: 1,
            byteLength: bytes.length,
            digest: digest(bytes),
          }),
        );
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    const resources = Reflect.get(
      sink,
      'resources',
    ) as ManagedSessionResourceStore;
    for (const firstOrdinal of [0, 512]) {
      await resources.publish(
        'managed-tool-result-page',
        Buffer.from(JSON.stringify({ streamId: 'stdout', firstOrdinal })),
      );
    }
    expect(routes).toEqual([
      expect.stringContaining(
        '/resources/managed-tool-result-page/page:stdout:0',
      ),
      expect.stringContaining(
        '/resources/managed-tool-result-page/page:stdout:512',
      ),
    ]);
  });

  // 【補足】同じ内容の install をフィールド順だけ変えて再送しても、衝突ではなく冪等な再インストールとして
  // 受け入れられることを確認する（内容比較がキー順に依存しない深い等価判定であるため）。
  it('replays an installation with reordered JSON fields', () => {
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    expect(() =>
      publisher.install(
        {
          binding: {
            reference: { ...binding.reference },
            ...Object.fromEntries(
              Object.entries(binding).filter(([key]) => key !== 'reference'),
            ),
          },
          serviceBaseUrl: installation.serviceBaseUrl,
          publicationToken: installation.publicationToken,
          publicationId: installation.publicationId,
          publication: installation.publication,
          protocolVersion: installation.protocolVersion,
        },
        boot,
      ),
    ).not.toThrow();
  });

  // 【補足】セグメント送信が 507 quota_exhausted（容量枯渇）の場合、最終エンベロープの captureStatus が
  // 'unavailable'、captureReason が 'quota_exhausted' になることを確認する。ストレージ障害とは別の理由として
  // モデルや利用者に伝えるため。マニフェストリソースの保存だけは成功させている。
  it('reports exhausted capture capacity separately from storage failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        const path = decodeURIComponent(input.pathname);
        if (path.includes('/segments/'))
          return new Response(
            JSON.stringify({
              error: {
                code: 'managed_tool_publication_quota_exhausted',
              },
            }),
            { status: 507 },
          );
        const bytes = Buffer.from(init.body as Buffer);
        if (path.includes('/resources/'))
          return new Response(
            succeeded({
              resourceId: 'manifest-a',
              kind: 'managed-tool-result-manifest',
              schemaVersion: 1,
              byteLength: bytes.length,
              digest: digest(bytes),
            }),
          );
        throw new Error(`Unexpected publication route ${path}`);
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    publisher.install(installation, boot);
    const { sink } = await publisher.prepare(request);
    sink.setStarted(42);
    await sink.write('stdout', Buffer.from('abc'));
    await sink.finish('stdout', true);
    await sink.finish('stderr', true);
    sink.setProcessResult({
      rawOutput: Buffer.alloc(0),
      output: '',
      exitCode: 0,
      signal: null,
      error: null,
      aborted: false,
      pid: 42,
      executionMethod: 'child_process',
    });
    const envelope = await sink.finalize('success', []);
    expect(envelope.capture?.captureStatus).toBe('unavailable');
    expect(envelope.capture?.captureReason).toBe('quota_exhausted');
  });
});

// 【補足】ここからは契約フィクスチャによる互換性テスト。packages/core の
// managed-tool-result-v1.fixtures.json（テストは packages/cli をカレントディレクトリとして実行される前提）から、
// publish / seal / prefix の手順と期待結果の列（segmentSequences）を読み込む。
const fixtureSuite = JSON.parse(
  readFileSync(
    path.resolve(
      process.cwd(),
      '../core/src/managed-runtime/contracts/managed-tool-result-v1.fixtures.json',
    ),
    'utf8',
  ),
) as {
  segmentSequences: Array<{
    id: string;
    steps: Array<{
      op: 'publish' | 'seal' | 'prefix';
      request: Record<string, unknown>;
      expected: unknown;
    }>;
  }>;
};

// 【補足】フィクスチャの各シーケンスを、リモートアダプター（RemoteShellResultPublisher のストア）経由で再生する。
// fetch モックは「公開サービス」の代わりに core の参照実装 ToolResultSegmentLedger を呼び、その結果を
// HTTP 応答（成功は SUCCEEDED、拒否は 409/400 + error.code）に変換して返す。
// これにより、HTTP を挟んでもローカル実装（O1a 契約）と同じ結果になることを検証する。
// storeFor は captureId ごと（capture-01 / capture-02）に別の公開を install して、ストアをキャッシュする。
// フィクスチャのバイト列は base64 か { fill: { byte, length } } の形で記述されているので Buffer に変換して渡す。
it.each(fixtureSuite.segmentSequences)(
  'replays the original O1a segment sequence $id through the remote adapter',
  async ({ steps }) => {
    const ledger = new ToolResultSegmentLedger();
    const captures = new Map<string, string>();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: URL, init: RequestInit) => {
        const route = decodeURIComponent(input.pathname);
        const publicationId = route.match(/\/publications\/([^/]+)\//u)?.[1];
        const captureId = publicationId && captures.get(publicationId);
        if (!captureId) throw new Error('Unknown fixture publication.');
        if (route.includes('/operations/'))
          return new Response(
            JSON.stringify({
              error: { code: 'managed_tool_publication_operation_unknown' },
            }),
            { status: 404 },
          );
        const bytes = Buffer.from(init.body as Buffer);
        const segment = route.match(/\/segments\/([^/]+)\/([0-9]+)$/u);
        const stream = route.match(/\/streams\/([^/]+)\/(seal|prefix)$/u);
        let result;
        if (segment) {
          result = ledger.publish({
            captureId,
            streamId: segment[1],
            ordinal: Number(segment[2]),
            bytes,
            digest: (init.headers as Record<string, string>)[
              'X-Qwen-Tool-Segment-Digest'
            ],
          });
        } else if (stream?.[2] === 'seal') {
          result = ledger.seal({
            captureId,
            streamId: stream[1],
            ...JSON.parse(bytes.toString('utf8')),
          });
        } else if (stream?.[2] === 'prefix') {
          result = ledger.prefix({ captureId, streamId: stream[1] });
        } else {
          throw new Error('Unknown fixture route ' + route);
        }
        if (result.status === 'refused')
          return new Response(
            JSON.stringify({ error: { code: result.code } }),
            {
              status:
                result.code === 'managed_tool_result_conflict' ? 409 : 400,
            },
          );
        return new Response(
          succeeded(
            segment
              ? { ...result.result, captureId, streamId: segment[1] }
              : result.result,
          ),
          { status: 200 },
        );
      }),
    );
    const publisher = new RemoteShellResultPublisher();
    const stores = new Map<string, ToolResultSegmentStore>();
    const storeFor = async (captureId: string) => {
      const selected = captureId === 'capture-02' ? captureId : 'capture-01';
      const existing = stores.get(selected);
      if (existing) return existing;
      const suffix = selected.slice(-2);
      const publicationId = 'publication-' + suffix;
      const executionCallId = 'execution-' + suffix;
      captures.set(publicationId, selected);
      publisher.install(
        {
          ...installation,
          publicationId,
          binding: {
            ...binding,
            publicationId,
            executionCallId,
            captureId: selected,
          },
        },
        boot,
      );
      const { sink } = await publisher.prepare({
        ...request,
        capture: { ...request.capture, executionCallId },
      });
      const store = Reflect.get(sink, 'store') as ToolResultSegmentStore;
      stores.set(selected, store);
      return store;
    };
    for (const step of steps) {
      const captureId = String(step.request['captureId'] ?? 'capture-01');
      const store = await storeFor(captureId);
      const raw = { ...step.request };
      if (step.op === 'publish') {
        const bytes = raw['bytes'] as
          | { base64: string }
          | { fill: { byte: number; length: number } }
          | undefined;
        if (bytes && 'base64' in bytes)
          raw['bytes'] = Buffer.from(bytes.base64, 'base64');
        else if (bytes && 'fill' in bytes)
          raw['bytes'] = Buffer.alloc(bytes.fill.length, bytes.fill.byte);
      }
      const actual = await store[step.op](raw);
      expect(actual).toEqual(step.expected);
    }
  },
);
