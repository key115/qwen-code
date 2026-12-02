/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve --experimental-paired-engines`（双エンジン構成）の
// ホスト配線（host wiring）を、server.ts の createServeApp() から HTTP ルート経由で検証する結合テスト。
// 双エンジン構成では 1 つの Bridge が Legacy（従来の ACP 子プロセス）と Managed の 2 つの実行エンジンを持ち、
// 新規セッションは「用途と設定互換性」で、コールド復元は「トランスクリプトに永続化された owner 記録」で
// エンジンを選ぶ。失敗しても他方のエンジンへフォールバックしないことが不変条件。
// 設計: docs/design/2026-09-26-paired-engine-host-wiring.md（B2d）、
//       docs/design/2026-09-26-paired-engine-owner-selection.md（B2a）。
// 両エンジンとも acp-bridge のテスト用チャネル（makeChannel）で偽装し、実際の子プロセスは起動しない。
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  makeChannel,
  type ChannelHandle,
} from '@qwen-code/acp-bridge/internal/testUtils';
import {
  SESSION_EXECUTION_ENGINE_META_KEY,
  type BridgeExecutionEngine,
} from '@qwen-code/acp-bridge/bridgeOptions';
import { REQUESTED_SESSION_ID_META_KEY } from '@qwen-code/acp-bridge/bridgeTypes';
import type { ChannelFactory } from '@qwen-code/acp-bridge/channel';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { isSlowTestHost } from '../test-utils/slow-test-host.js';
import type { ManagedExecutionEngineCompatibility } from './session-execution-engine-selector.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

// Every test re-imports the whole serve module graph, which can take seconds
// under parallel load.
// 各テストは serve モジュール群全体を読み込み直すため、並列実行の負荷下では数秒かかることがある。
// 【補足】そのため遅いホスト（isSlowTestHost）では 60 秒、通常は 30 秒にタイムアウトを延ばす。
const timeoutMs = isSlowTestHost() ? 60_000 : 30_000;
vi.setConfig({ testTimeout: timeoutMs, hookTimeout: timeoutMs });

let root: string;
let workspaceCwd: string;
let runtimeBaseDir: string;
let previousRuntimeDir: string | undefined;
let shutdown: (() => Promise<void>) | undefined;

// 【補足】テストごとに一時ディレクトリを作り、ワークスペースと QWEN_RUNTIME_DIR（セッションの
// トランスクリプト保存先）をその中に向ける。afterEach で Bridge 停止・モック解除・モジュールキャッシュ破棄
// （vi.resetModules）・環境変数復元・ディレクトリ削除を行い、テスト間で状態を共有しない。
beforeEach(async () => {
  root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'qwen-paired-host-')),
  );
  workspaceCwd = path.join(root, 'workspace');
  runtimeBaseDir = path.join(root, '.runtime');
  await mkdir(workspaceCwd);
  previousRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
  process.env['QWEN_RUNTIME_DIR'] = runtimeBaseDir;
});

afterEach(async () => {
  await shutdown?.();
  shutdown = undefined;
  vi.doUnmock('./acp-session-bridge.js');
  vi.resetModules();
  vi.restoreAllMocks();
  if (previousRuntimeDir === undefined) {
    delete process.env['QWEN_RUNTIME_DIR'];
  } else {
    process.env['QWEN_RUNTIME_DIR'] = previousRuntimeDir;
  }
  await rm(root, { recursive: true, force: true });
});

// 【補足】本番と同じ SessionService の規則で、セッションのトランスクリプト（JSONL）のパスを求める。
function transcriptPath(sessionId: string): string {
  return new SessionService(workspaceCwd, {
    runtimeBaseDir,
  }).getSessionTranscriptPath(sessionId);
}

// 【補足】トランスクリプトに「このセッションの owner はどのエンジンか」を表す system レコード
// （subtype: session_execution_engine）を 1 行書き込む。コールド復元時、ホストはこの記録を読んで
// 復元先のエンジンを決める。
async function writeOwner(
  sessionId: string,
  engine: BridgeExecutionEngine,
): Promise<void> {
  const file = transcriptPath(sessionId);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(
    file,
    `${JSON.stringify({
      uuid: crypto.randomUUID(),
      parentUuid: null,
      sessionId,
      timestamp: new Date().toISOString(),
      type: 'system',
      subtype: 'session_execution_engine',
      cwd: workspaceCwd,
      systemPayload: { version: 1, engine },
    })}\n`,
  );
}

// An engine that honors the B2a host contract: it persists the owner before
// answering a new session, and answers every creation and restore with its
// receipt.
// B2a のホスト契約に従う偽エンジン: 新規セッションに応答する前に owner を永続化し、すべての作成と
// 復元に対して自分のエンジン名を示す受領情報（receipt）を返す。
// 【補足】返すオブジェクト:
// - factory: Bridge に渡す ChannelFactory（呼ばれるたびに偽チャネルを作り channels に記録）
// - created() / restored() / prompted(): そのエンジンで行われた作成数・復元したセッション ID・
//   プロンプト送信先セッション ID。どちらのエンジンに振り分けられたかの検証に使う。
// 要求されたセッション ID（REQUESTED_SESSION_ID_META_KEY）があればそれを採用する。
function engine(name: BridgeExecutionEngine) {
  const channels: ChannelHandle[] = [];
  const receipt = () => ({
    _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: name },
  });
  const factory: ChannelFactory = async () => {
    const handle = makeChannel({
      newSessionImpl: async (params) => {
        const requested = params._meta?.[REQUESTED_SESSION_ID_META_KEY];
        const sessionId =
          typeof requested === 'string' ? requested : crypto.randomUUID();
        await writeOwner(sessionId, name);
        return { sessionId, ...receipt() };
      },
      loadSessionImpl: receipt,
      resumeSessionImpl: receipt,
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true }
          : method === SERVE_CONTROL_EXT_METHODS.sessionSource
            ? { persisted: true }
            : {},
    });
    channels.push(handle);
    return handle.channel;
  };
  // 【補足】ジェネリクス `<K extends keyof ...>` で agent のプロパティ名だけを受け付け、全チャネル分の
  // 呼び出し記録を平坦化（flatMap）して返す。
  const calls = <K extends keyof ChannelHandle['agent']>(key: K) =>
    channels.flatMap(
      (channel) =>
        channel.agent[key] as unknown as Array<{ sessionId?: string }>,
    );
  return {
    factory,
    channels,
    created: () => calls('newSessionCalls').length,
    restored: () =>
      [...calls('loadSessionCalls'), ...calls('resumeSessionCalls')].map(
        (call) => call.sessionId,
      ),
    prompted: () => calls('promptCalls').map((call) => call.sessionId),
  };
}

// 【補足】双エンジン構成の serve アプリを組み立てるヘルパー。
// - Legacy: acp-session-bridge.js の defaultSpawnChannelFactory を vi.doMock で偽エンジンに差し替える
//   （doMock は巻き上げ（hoist）されないので、その後の動的 import から有効になる）
// - Managed: withManaged=true のときだけ createServeApp の第 3 引数で登録する。evaluate() は
//   state.compatibility を返すので、テスト中に互換性の判定結果を切り替えられる
// 戻り値の post/close は supertest で HTTP ルート（POST /session 等、DELETE /session/:id）を叩く。
async function pairedHost(options: { withManaged: boolean }) {
  const legacy = engine('legacy');
  const managed = engine('managed');
  const state: { compatibility: ManagedExecutionEngineCompatibility } = {
    compatibility: { status: 'compatible' },
  };
  vi.doMock('./acp-session-bridge.js', async () => {
    const actual = await vi.importActual<
      typeof import('./acp-session-bridge.js')
    >('./acp-session-bridge.js');
    return { ...actual, defaultSpawnChannelFactory: legacy.factory };
  });
  const { createServeApp } = await import('./server.js');
  const app = createServeApp(
    {
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
      workspace: workspaceCwd,
      experimentalPairedEngines: true,
    },
    undefined,
    options.withManaged
      ? {
          managedExecutionEngine: {
            factory: managed.factory,
            evaluate: () => state.compatibility,
          },
        }
      : {},
  );
  const bridge = (app.locals as { workspaceRegistry: WorkspaceRegistry })
    .workspaceRegistry.primary.bridge;
  shutdown = () => bridge.shutdown();
  const post = (route: string, body: Record<string, unknown> = {}) =>
    request(app)
      .post(route)
      .set('Host', '127.0.0.1:4170')
      .send({ cwd: workspaceCwd, sessionScope: 'thread', ...body });
  const close = (sessionId: string) =>
    request(app).delete(`/session/${sessionId}`).set('Host', '127.0.0.1:4170');
  return { bridge, legacy, managed, state, post, close };
}

describe('a paired embedded serve host', () => {
  // 【補足】両エンジンでの作成・復元・停止: 通常のセッションは Managed、sourceType: 'channel' の
  // セッションは（用途の条件を満たさないため）Legacy で作られる。閉じた後の load/resume はそれぞれ
  // owner のエンジンで復元され、shutdown で両エンジンのチャネルがすべて kill されることを検証する。
  it('starts, restores and shuts down with both engines', async () => {
    const { bridge, legacy, managed, post, close } = await pairedHost({
      withManaged: true,
    });

    const onManaged = await post('/session');
    expect(onManaged.status).toBe(200);
    const onLegacy = await post('/session', { sourceType: 'channel' });
    expect(onLegacy.status).toBe(200);
    expect(managed.created()).toBe(1);
    expect(legacy.created()).toBe(1);
    const managedId = onManaged.body.sessionId as string;
    const legacyId = onLegacy.body.sessionId as string;

    expect((await close(managedId)).status).toBe(204);
    expect((await close(legacyId)).status).toBe(204);
    expect((await post(`/session/${managedId}/load`)).status).toBe(200);
    expect((await post(`/session/${legacyId}/resume`)).status).toBe(200);
    expect(managed.restored()).toEqual([managedId]);
    expect(legacy.restored()).toEqual([legacyId]);

    await bridge.shutdown();
    expect(legacy.channels.every((channel) => channel.killed)).toBe(true);
    expect(managed.channels.every((channel) => channel.killed)).toBe(true);
    expect(legacy.channels.length + managed.channels.length).toBeGreaterThan(1);
  });

  // 【補足】互換性の判定が途中で変わっても、既存セッションはエンジンが固定されたままであること:
  // 1. compatible のとき Managed でセッションを作成
  // 2. deferred（MCP サーバーがあるため延期）に変わると、新規セッションは Legacy で作られるが、
  //    接続中の既存セッションへのプロンプトは Managed に送られ続ける
  // 3. 閉じた後の load は、Managed が使えないので 409 session_execution_engine_unavailable で拒否され、
  //    Legacy へフォールバックせず、トランスクリプト（owner 記録）も書き換えない
  // 4. compatible に戻ると同じセッションを Managed で復元できる
  it('keeps attached and durably owned sessions on their engine when the outcome changes', async () => {
    const { bridge, legacy, managed, state, post, close } = await pairedHost({
      withManaged: true,
    });
    const created = await post('/session');
    expect(created.status).toBe(200);
    const sessionId = created.body.sessionId as string;

    state.compatibility = { status: 'deferred', reason: 'MCP servers' };
    expect((await post('/session')).status).toBe(200);
    expect(legacy.created()).toBe(1);
    await bridge.sendPrompt(sessionId, {
      sessionId,
      prompt: [{ type: 'text', text: 'still on Managed' }],
    });
    expect(managed.prompted()).toEqual([sessionId]);
    expect(legacy.prompted()).toEqual([]);

    expect((await close(sessionId)).status).toBe(204);
    const before = await readFile(transcriptPath(sessionId), 'utf8');
    const refused = await post(`/session/${sessionId}/load`);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'session_execution_engine_unavailable',
    });
    expect(managed.restored()).toEqual([]);
    expect(legacy.restored()).toEqual([]);
    expect(await readFile(transcriptPath(sessionId), 'utf8')).toBe(before);

    state.compatibility = { status: 'compatible' };
    expect((await post(`/session/${sessionId}/load`)).status).toBe(200);
    expect(managed.restored()).toEqual([sessionId]);
    expect(legacy.restored()).toEqual([]);
  });

  // 【補足】Managed エンジンが登録されていない双エンジン構成: 新規セッションはすべて Legacy で動き、
  // owner が managed と記録されたセッションの resume は 409 で拒否される。Legacy で代わりに開いたり
  // 新しいチャネルを起動したりせず（channels は 1 つのまま）、トランスクリプトも不変であることを確認する。
  it('runs every session on Legacy and refuses Managed owners without a Managed engine', async () => {
    const { legacy, post } = await pairedHost({ withManaged: false });

    expect((await post('/session')).status).toBe(200);
    expect(legacy.created()).toBe(1);

    const managedId = crypto.randomUUID();
    await writeOwner(managedId, 'managed');
    const before = await readFile(transcriptPath(managedId), 'utf8');
    const refused = await post(`/session/${managedId}/resume`);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'session_execution_engine_unavailable',
    });
    expect(legacy.restored()).toEqual([]);
    expect(legacy.channels).toHaveLength(1);
    expect(await readFile(transcriptPath(managedId), 'utf8')).toBe(before);
  });
});
