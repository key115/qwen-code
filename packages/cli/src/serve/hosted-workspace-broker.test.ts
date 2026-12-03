/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerExecutionUnresolved,
  HostedWorkspaceBrokerRejection,
  HostedWorkspaceBrokerTransportError,
} from './hosted-workspace-broker.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import {
  WORKSPACE_CAPABILITY_DIGEST,
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';

// 【補足】このファイルの役割: HostedWorkspaceBroker（Hosted Harness から Runtime Broker への HTTP クライアント）の
// 単体テスト。Runtime Broker はツールを実際に実行するワークスペース実行環境を仲介するサービス
// （Java 側 packages/managed-agent-server が提供）。テストでは node:http で偽の Broker を立て、
// 下の fixture() でリクエストのパスと本文を受け取り、任意の応答（HTTP コード・本文・接続切断）を返す。
// 主な検証観点:
//   1. 能力（capability）解決: 1 回だけ問い合わせて結果を固定（pin）し、同時呼び出しを 1 本にまとめる。
//      失敗時はキャッシュせず再試行できる。スコープ（テナント・ワークスペース等）の不一致は拒否。
//   2. warm / acquire（ランタイムの準備とリース獲得）: プロビジョナー種別の読み取り、スコープ検証。
//   3. prepare → execute → acknowledge のツール実行プロトコル: 冪等キー、返信喪失時の再送、
//      確定的な拒否は再送しない、中断（cancel）後も元の実行の最終結果を待つ、結果不明（unknown）時の照会。
//   4. 状態照会（status）、フック/モニター制御、Workspace コンテキスト、active-holds 一覧などの応答検証。
// 返信が失われた（drop）ときに「同じ要求をもう一度送ってよいか」「二重実行にならないか」が重要な観点。

// 【補足】各テスト後に偽サーバーの接続を強制切断して閉じる（`server?.` はオプショナルチェーンで、未作成なら何もしない）。
let server: Server;
afterEach(async () => {
  server?.closeAllConnections();
  if (server)
    await new Promise<void>((resolve) => server.close(() => resolve()));
});
// 【補足】Broker 応答に必ず含まれる識別情報。HostedWorkspaceBroker はこれが自分のセッションと一致するか検証する。
// fixture() で作る Broker は harnessSessionId='session'、runtimeSessionId='turn' に対応する。
const identity = {
  protocolVersion: 1,
  harnessSessionId: 'session',
  runtimeSessionId: 'turn',
};

// 【補足】能力解決（runtimes:capabilities）を同時に 2 回呼んでもリクエストは 1 回だけで、結果の digest が固定されること、
// そしてランタイムのリース獲得や warm は一切行われないこと（runtimeSessionId も送らない）を確認する。
it('resolves and pins Harness capability once without acquiring or warming a Runtime', async () => {
  const requests: string[] = [];
  const broker = await fixture((path, body) => {
    requests.push(path);
    expect(body['runtimeSessionId']).toBeUndefined();
    return {
      body: {
        protocolVersion: 1,
        harnessSessionId: 'session',
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          workspaceGeneration: '1',
          capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
          isolationClass: 'workspace',
        },
      },
    };
  });
  await Promise.all([
    broker.resolveCapabilities(),
    broker.resolveCapabilities(),
  ]);
  expect(broker.capabilityDigest).toBe(RESIDENT_WORKSPACE_CAPABILITY_DIGEST);
  expect(requests).toEqual([
    '/internal/runtime-broker/v1/runtimes:capabilities',
  ]);
  expect(broker.acquired).toBe(false);
  expect(broker.runtime).toBeUndefined();
});

// 【補足】status() で確定結果を読んだとき、結果の diagnostics に含まれる計測値（実行時間など）と resultDigest を
// toolMeasurements() で取り出せるよう保持し、releaseToolMeasurements() で破棄できることを確認する。
// 取り消し後のポーリングで観測した計測値も失わずに後段（ツール結果の記録）へ渡すため。
it('retains frozen measurements observed by a cancellation status poll', async () => {
  const metadata = {
    protocolVersion: 4,
    executionProtocol: 2,
    resultDigest: 'a'.repeat(64),
    measurements: {
      protocol: 'managed-tool-measurements/1',
      executionDurationMs: 0,
      executionOutcome: 'success',
      file: null,
    },
  };
  const broker = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'execution',
      status: {
        state: 'settled',
        result: {
          executionStatus: 'success',
          responseParts: [],
          diagnostics: metadata,
        },
      },
    },
  }));
  expect(await broker.status('execution')).toEqual({
    state: 'settled',
    executionStatus: 'success',
  });
  expect(broker.toolMeasurements('execution')).toEqual({
    resultDigest: metadata.resultDigest,
    measurements: metadata.measurements,
  });
  broker.releaseToolMeasurements('execution');
  expect(broker.toolMeasurements('execution')).toBeUndefined();
});

// 【補足】能力解決の結果はキャッシュされても、保存済み Workspace コンテキスト（作業ディレクトリの相対パスと版数）は
// readWorkspaceContext() のたびに Broker から最新を読み直すことを確認する（generation が毎回増える）。
it('reads a fresh saved Workspace context after capabilities were cached', async () => {
  let generation = 0;
  const broker = await fixture(() => ({
    body: {
      protocolVersion: 1,
      harnessSessionId: 'session',
      scope: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        workspaceGeneration: '1',
        capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
        isolationClass: 'session',
      },
      workspaceContext: {
        cwdRelative: `project-${++generation}`,
        contextRevision: String(generation),
      },
    },
  }));
  await broker.resolveCapabilities();
  expect(await broker.readWorkspaceContext()).toEqual({
    cwdRelative: 'project-2',
    contextRevision: '2',
  });
  expect(await broker.readWorkspaceContext()).toEqual({
    cwdRelative: 'project-3',
    contextRevision: '3',
  });
  expect(broker.acquired).toBe(false);
});

// 【補足】不正な Workspace コンテキストを拒否することを確認する。版数は先頭 0 なし・小数なし・桁あふれなしの
// 正の 10 進文字列でなければならない。cwdRelative は絶対パス、親ディレクトリへの脱出（..）、バックスラッシュ、
// URL、空要素（//）、NUL 文字を含んではならない（ワークスペース外への作業ディレクトリ指定を防ぐセキュリティ検証）。
it.each([
  { cwdRelative: '.', contextRevision: 1 },
  { cwdRelative: '.', contextRevision: '0' },
  { cwdRelative: '.', contextRevision: '01' },
  { cwdRelative: '.', contextRevision: '1.5' },
  { cwdRelative: '.', contextRevision: '9'.repeat(20) },
  { cwdRelative: '/absolute', contextRevision: '1' },
  { cwdRelative: '../escape', contextRevision: '1' },
  { cwdRelative: 'a\\b', contextRevision: '1' },
  { cwdRelative: 'https://other', contextRevision: '1' },
  { cwdRelative: 'a//b', contextRevision: '1' },
  { cwdRelative: 'a\u0000b', contextRevision: '1' },
])(
  'rejects an invalid saved Workspace context %j without acquiring a Runtime',
  async (workspaceContext) => {
    const broker = await fixture(() => ({
      body: {
        protocolVersion: 1,
        harnessSessionId: 'session',
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          workspaceGeneration: '1',
          capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
          isolationClass: 'session',
        },
        workspaceContext,
      },
    }));
    await expect(broker.readWorkspaceContext()).rejects.toThrow(
      'Invalid saved Workspace context.',
    );
    expect(broker.acquired).toBe(false);
  },
);

// 【補足】能力解決の 1 回目が失敗（503・接続切断・スコープ不一致）した場合:
//   1. 同時の 2 呼び出しはどちらも失敗し、リクエストは 1 回だけ（失敗も共有される）。
//   2. 失敗はキャッシュされず、capabilityDigest は「unavailable」で例外。
//   3. 再度呼ぶと 2 回目のリクエストで成功し、その後は再リクエストしない。
// Promise.allSettled は全 Promise の成否をまとめて返す（1 つ失敗しても他を待つ）。
it.each(['http503', 'connection-drop', 'scope-mismatch'])(
  'retries capability resolution after %s while sharing concurrent reads',
  async (failure) => {
    let requests = 0;
    const broker = await fixture(() => {
      requests++;
      if (requests === 1 && failure === 'http503')
        return { code: 503, body: { error: 'unavailable' } };
      if (requests === 1 && failure === 'connection-drop')
        return { drop: true };
      return {
        body: {
          protocolVersion: 1,
          harnessSessionId: 'session',
          scope: {
            tenantId:
              requests === 1 && failure === 'scope-mismatch'
                ? 'foreign'
                : 'tenant',
            workspaceId: 'workspace',
            workspaceGeneration: '1',
            capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
            isolationClass: 'workspace',
          },
        },
      };
    });
    const failed = await Promise.allSettled([
      broker.resolveCapabilities(),
      broker.resolveCapabilities(),
    ]);
    expect(failed.map((result) => result.status)).toEqual([
      'rejected',
      'rejected',
    ]);
    expect(requests).toBe(1);
    expect(() => broker.capabilityDigest).toThrow('unavailable');
    await Promise.all([
      broker.resolveCapabilities(),
      broker.resolveCapabilities(),
    ]);
    await broker.resolveCapabilities();
    expect(requests).toBe(2);
    expect(broker.capabilityDigest).toBe(RESIDENT_WORKSPACE_CAPABILITY_DIGEST);
    expect(broker.runtime).toBeUndefined();
    expect(broker.acquired).toBe(false);
  },
);

// 【補足】能力解決の応答のスコープ（テナント・ワークスペース・能力 digest・分離クラス）が 1 つでも違えば拒否し、
// 能力を未解決のまま残すことを確認する。`[field]: 'wrong'` は計算されたプロパティ名で、指定フィールドだけ上書きする。
it.each(['tenantId', 'workspaceId', 'capabilityDigest', 'isolationClass'])(
  'refuses a mismatched %s in Harness capability resolution',
  async (field) => {
    const broker = await fixture(() => ({
      body: {
        protocolVersion: 1,
        harnessSessionId: 'session',
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          workspaceGeneration: '1',
          capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
          isolationClass: 'workspace',
          [field]: 'wrong',
        },
      },
    }));
    await expect(broker.resolveCapabilities()).rejects.toThrow('scope');
    expect(() => broker.capabilityDigest).toThrow('unavailable');
    expect(broker.runtime).toBeUndefined();
  },
);
// 【補足】偽の Runtime Broker を起動し、それに接続した HostedWorkspaceBroker を返すテスト用ヘルパー。
// handler には URL のパスと、リクエスト本文（JSON）またはクエリパラメータ（GET 時）が渡される。
// handler の戻り値: code（HTTP ステータス、既定 200）、body（応答 JSON）、drop（true なら応答せず接続を切る
// = 「Broker は処理したかもしれないが返信が失われた」状況の再現）。
// Authorization ヘッダーに Bearer トークンが付いていることもここで毎回検証している。
async function fixture(
  handler: (
    path: string,
    body: Record<string, unknown>,
  ) => { code?: number; body?: unknown; drop?: boolean },
) {
  server = createServer(async (req, res) => {
    expect(req.headers.authorization).toBe('Bearer test');
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString();
    const url = new URL(req.url!, 'http://fixture');
    const response = handler(
      url.pathname,
      body ? JSON.parse(body) : Object.fromEntries(url.searchParams),
    );
    if (response.drop) {
      res.destroy();
      return;
    }
    res.writeHead(response.code ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response.body));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('No fixture listener');
  return new HostedWorkspaceBroker(
    { baseUrl: `http://127.0.0.1:${address.port}`, token: 'test' },
    { tenantId: 'tenant', workspaceId: 'workspace', sessionId: 'session' },
    'turn',
  );
}

// 【補足】warm / acquire の正常応答を作る。provisionerKind（ローカルプロセス・SSH・外部ワークスペースなどの
// 実行環境の種類）を指定した場合だけ runtime に含める。
function runtimeResponse(provisionerKind?: unknown) {
  return {
    ...identity,
    ready: true,
    acquired: true,
    scope: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      workspaceGeneration: '3',
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
    },
    runtime: {
      bindingId: 'binding',
      generation: '7',
      ...(provisionerKind !== undefined ? { provisionerKind } : {}),
    },
  };
}

// 【補足】warm（ランタイムの事前準備。リースは取らない）と、復旧用の acquire（既知のバインディング・世代を指定して
// リース獲得）の両方でプロビジョナー種別を読み取れること、それがランタイム識別情報（broker.runtime）には
// 混ざらないことを確認する。acquire の本文には recoveryBindingId / recoveryGeneration が送られる。
it.each(['local-process', 'ssh-process', 'external-workspace'])(
  'reads %s provider metadata through HTTP warm and recovery acquire without extending identity',
  async (provider) => {
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const broker = await fixture((path, body) => {
      requests.push({ path, body });
      return { body: runtimeResponse(provider) };
    });
    await broker.warm();
    expect(broker.provisionerKind).toBe(provider);
    expect(broker.acquired).toBe(false);
    expect(broker.runtime).toEqual({
      bindingId: 'binding',
      generation: '7',
      workspaceGeneration: '3',
    });
    await broker.acquire({ runtimeBindingId: 'binding', generation: '7' });
    expect(broker.provisionerKind).toBe(provider);
    expect(broker.acquired).toBe(true);
    expect(broker.runtime).toEqual({
      bindingId: 'binding',
      generation: '7',
      workspaceGeneration: '3',
    });
    expect(requests.map((request) => request.path)).toEqual([
      '/internal/runtime-broker/v1/runtimes:warm',
      '/internal/runtime-broker/v1/tool-sessions:acquire',
    ]);
    expect(requests[1].body).toMatchObject({
      recoveryBindingId: 'binding',
      recoveryGeneration: '7',
    });
  },
);

// 【補足】2 回目の応答にプロビジョナー種別が無ければ（古い形式の応答）、前回の値を残さず undefined に戻すことを確認する。
// 古い値が残ると、別の実行環境だと誤認して後続の処理（マウント解放など）を誤る。
// `broker[operation]()` はメソッド名を文字列で指定して呼ぶ書き方。
it.each(['warm', 'acquire'] as const)(
  'clears stale provider metadata when HTTP %s returns an older binding response',
  async (operation) => {
    let response = runtimeResponse('local-process');
    const broker = await fixture(() => ({ body: response }));
    await broker[operation]();
    expect(broker.provisionerKind).toBe('local-process');
    response = runtimeResponse();
    await broker[operation]();
    expect(broker.provisionerKind).toBeUndefined();
    expect(broker.runtime).toEqual({
      bindingId: 'binding',
      generation: '7',
      workspaceGeneration: '3',
    });
  },
);

// 【補足】プロビジョナー種別が null・空文字・数値・真偽値・オブジェクト・配列なら拒否し、状態を一切更新しないことを確認する。
it.each(
  (['warm', 'acquire'] as const).flatMap((operation) =>
    [null, '', 1, false, {}, []].map((provider) => ({ operation, provider })),
  ),
)(
  'rejects invalid provider metadata from HTTP $operation ($provider)',
  async ({ operation, provider }) => {
    const broker = await fixture(() => ({ body: runtimeResponse(provider) }));
    await expect(broker[operation]()).rejects.toThrow(
      'Runtime Broker provider is invalid.',
    );
    expect(broker.provisionerKind).toBeUndefined();
    expect(broker.acquired).toBe(false);
    expect(broker.runtime).not.toHaveProperty('provisionerKind');
  },
);

// 【補足】release（リース解放）に後片付けのフェンス（元のバインディング ID と世代）を付けると、
// cleanupBindingId / cleanupGeneration として送られることを確認する。フェンスは「別の新しいバインディングを
// 誤って解放しない」ための条件。drain 指定（実行中の処理を流し切る）は指定時だけ送る。
it.each([false, true])(
  'carries the original cleanup fence with drain=%s',
  async (drain) => {
    const requests: Array<Record<string, unknown>> = [];
    const broker = await fixture((_path, body) => {
      requests.push(body);
      return { body: { ...identity, released: true } };
    });
    await broker.release({
      bindingId: 'original-binding',
      generation: '7',
      ...(drain ? { drain: true } : {}),
    });
    expect(requests[0]).toMatchObject({
      runtimeSessionId: 'turn',
      cleanupBindingId: 'original-binding',
      cleanupGeneration: '7',
    });
    expect(requests[0]['drain']).toBe(drain ? true : undefined);
  },
);

// 【補足】フェンス無しの release でも drain 指定だけは送られ、cleanupBindingId キー自体が本文に存在しないことを確認する。
it.each([false, true])(
  'carries the drain marker without a cleanup fence (drain=%s)',
  async (drain) => {
    const requests: Array<Record<string, unknown>> = [];
    const broker = await fixture((_path, body) => {
      requests.push(body);
      return { body: { ...identity, released: true } };
    });
    await broker.release(drain ? { drain: true } : undefined);
    expect(requests).toHaveLength(1);
    expect(requests[0]['drain']).toBe(drain ? true : undefined);
    expect('cleanupBindingId' in requests[0]).toBe(false);
  },
);

// 【補足】acquire の応答スコープが不一致なら拒否する（別テナント・別ワークスペースのランタイムを掴まない）。
it.each(['tenantId', 'workspaceId', 'capabilityDigest'])(
  'rejects a mismatched %s at acquisition',
  async (field) => {
    const broker = await fixture(() => ({
      body: {
        ...identity,
        acquired: true,
        scope: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
          [field]: 'wrong',
        },
      },
    }));
    await expect(broker.acquire()).rejects.toThrow('scope');
  },
);

// 【補足】能力解決前に capabilityDigest を読むと例外。acquire で常駐型（resident）能力が固定された後、
// 次の acquire で別の能力に変わったら拒否する（セッション途中でツールプロファイルが変わるのを防ぐ）。
it('pins the resident capability and refuses a later profile change', async () => {
  let resident = true;
  const broker = await fixture(() => ({
    body: {
      ...identity,
      acquired: true,
      scope: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        isolationClass: 'workspace',
        capabilityDigest: resident
          ? RESIDENT_WORKSPACE_CAPABILITY_DIGEST
          : WORKSPACE_CAPABILITY_DIGEST,
      },
    },
  }));
  expect(() => broker.capabilityDigest).toThrow('before resolution');
  await broker.acquire();
  expect(broker.capabilityDigest).toBe(RESIDENT_WORKSPACE_CAPABILITY_DIGEST);
  resident = false;
  await expect(broker.acquire()).rejects.toThrow('scope');
});

// 【補足】常駐型ワークスペース能力は分離クラス 'workspace' 専用。'session' 分離と組み合わさった応答は矛盾として拒否する。
it('refuses the resident capability with Session isolation', async () => {
  const broker = await fixture(() => ({
    body: {
      ...identity,
      acquired: true,
      scope: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        isolationClass: 'session',
        capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
      },
    },
  }));
  await expect(broker.acquire()).rejects.toThrow('scope');
});

// 【補足】Shell 結果の発行者（publisher）登録で世代 '7' が返ることと、prepare で入力 digest を明示した場合に
// reference へ runtimeProtocol: 3 と inputDigest が付き、引数 digest（argsDigest / requestDigest）とは別に保持されることを確認する。
it('preserves payload identity separately from the explicitly selected v3 input digest', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const broker = await fixture((path, body) => {
    requests.push(body);
    return {
      body: {
        ...identity,
        ...(path.endsWith(':publisher')
          ? { installed: true, bindingGeneration: '7' }
          : {
              executionCallId: 'execution',
              status: { state: 'prepared' },
            }),
      },
    };
  });
  expect(
    await broker.registerPublisher({
      url: 'http://127.0.0.1:99/internal/hosted-shell-publisher/v1',
      token: 'x'.repeat(43),
    }),
  ).toBe('7');
  await broker.prepare(
    'runtime-call',
    `sha256:${'a'.repeat(64)}`,
    'b'.repeat(64),
  );
  expect(requests[1]).toMatchObject({
    requestDigest: `sha256:${'a'.repeat(64)}`,
    reference: {
      sessionId: 'turn',
      promptId: 'turn',
      callId: 'runtime-call',
      argsDigest: `sha256:${'a'.repeat(64)}`,
      runtimeProtocol: 3,
      inputDigest: 'b'.repeat(64),
    },
  });
});

// 【補足】prepareV3（Tool v3 の予約）では、冪等キーとランタイム側の識別は Runtime セッション（'turn'）基準のまま、
// turnId と reference.promptId には論理的な Turn ID（'arun_x:input'）が入ることを確認する。
it('reserves a Tool v3 original under the logical turn id and the mapped Runtime Session', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const broker = await fixture((_path, body) => {
    requests.push(body);
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        runtimeBindingId: 'binding',
        bindingGeneration: '7',
        status: { state: 'prepared' },
      },
    };
  });
  await broker.prepareV3(
    'runtime-call',
    `sha256:${'b'.repeat(64)}`,
    `sha256:${'a'.repeat(64)}`,
    'publication',
    'arun_x:input',
  );
  expect(requests).toHaveLength(1);
  // The publication store compares the persisted execution's turn id
  // against the reserve reference's promptId (`Broker execution
  // identity conflicts` when they split), while the Runtime identity
  // stays the mapped one — one pair, two axes.
  // 発行（publication）ストアは、永続化された実行の Turn ID と予約 reference の promptId を比較する
  // （両者が食い違うと `Broker execution identity conflicts`）。一方 Runtime 側の識別は対応付けられたもの
  // のまま。1 つの組に 2 つの軸がある。
  expect(requests[0]).toMatchObject({
    idempotencyKey: 'turn:runtime-call',
    turnId: 'arun_x:input',
    toolCallId: 'runtime-call',
    requestDigest: `sha256:${'a'.repeat(64)}`,
    toolProtocol: 'v3',
    publicationId: 'publication',
    reference: {
      sessionId: 'turn',
      promptId: 'arun_x:input',
      callId: 'runtime-call',
      argsDigest: `sha256:${'b'.repeat(64)}`,
    },
  });
});

// 【補足】prepare に別の Turn ID（'next-prompt'）を渡しても、runtimeSessionId と冪等キーは元のランタイム所有者（'turn'）の
// ままで、turnId と reference.promptId だけが新しい Turn を指すことを確認する。入力 digest は指定時だけ付く。
it.each([undefined, 'b'.repeat(64)])(
  'keeps the original Runtime owner separate from the prompt and input digest (%s)',
  async (inputDigest) => {
    const requests: Array<Record<string, unknown>> = [];
    const broker = await fixture((_path, body) => {
      requests.push(body);
      return {
        body: {
          ...identity,
          executionCallId: 'execution',
          status: { state: 'prepared' },
        },
      };
    });
    await broker.prepare('call', 'sha256:payload', inputDigest, 'next-prompt');
    expect(requests[0]).toMatchObject({
      runtimeSessionId: 'turn',
      turnId: 'next-prompt',
      idempotencyKey: 'turn:call',
      requestDigest: 'sha256:payload',
    });
    expect(requests[0]['reference']).toEqual({
      sessionId: 'turn',
      promptId: 'next-prompt',
      callId: 'call',
      argsDigest: 'sha256:payload',
      ...(inputDigest ? { runtimeProtocol: 3, inputDigest } : {}),
    });
  },
);

// 【補足】acknowledge（結果を永続化した後の受領通知）で、Broker が別の実行 ID を確認として返したら失敗にする。
// また送る receipt には outcomeRef（Harness 内部の保存先参照）を含めないことも確認する。
it('requires confirmation for the exact Shell receipt acknowledgement', async () => {
  const broker = await fixture((_path, body) => {
    expect(body['receipt']).toMatchObject({
      executionCallId: 'execution',
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
    expect(body['receipt']).not.toHaveProperty('outcomeRef');
    return {
      body: { ...identity, executionCallId: 'other', acknowledged: true },
    };
  });
  await expect(
    broker.acknowledge('execution', {
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
      outcomeRef: {
        resourceId: 'outcome',
        kind: 'managed-tool-outcome',
        schemaVersion: 1,
        byteLength: 0,
        digest: 'a'.repeat(64),
      },
    }),
  ).rejects.toThrow('acknowledge');
});

// 【補足】acknowledge の返信が失われた（drop）場合、同じ内容（requestId だけ新規）で 1 回再送し成功することを確認する。
// 受領通知は冪等なので再送しても安全。
it('replays a Shell receipt acknowledgement whose reply was lost', async () => {
  const attempts: Array<Record<string, unknown>> = [];
  const broker = await fixture((_path, body) => {
    attempts.push(body);
    // The Broker applies the acknowledgement, but the reply never arrives.
    // Broker は受領通知を適用するが、その返信は届かない。
    if (attempts.length === 1) return { drop: true };
    return {
      body: { ...identity, executionCallId: 'execution', acknowledged: true },
    };
  });
  await expect(
    broker.acknowledge('execution', {
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
      outcomeRef: {
        resourceId: 'outcome',
        kind: 'managed-tool-outcome',
        schemaVersion: 1,
        byteLength: 0,
        digest: 'a'.repeat(64),
      },
    }),
  ).resolves.toBeUndefined();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual({
    ...attempts[0],
    requestId: expect.any(String),
  });
  expect((attempts[1] as Record<string, unknown>)['receipt']).toEqual(
    attempts[0]!['receipt'],
  );
});

// 【補足】409 など明確な拒否が返った場合は再送せず、HostedWorkspaceBrokerRejection を投げることを確認する。
it('does not replay a refused Shell receipt acknowledgement', async () => {
  const attempts: Array<Record<string, unknown>> = [];
  const broker = await fixture((_path, body) => {
    attempts.push(body);
    return {
      code: 409,
      body: { code: 'runtime_execution_conflict', message: 'conflict' },
    };
  });
  await expect(
    broker.acknowledge('execution', {
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
      outcomeRef: {
        resourceId: 'outcome',
        kind: 'managed-tool-outcome',
        schemaVersion: 1,
        byteLength: 0,
        digest: 'a'.repeat(64),
      },
    }),
  ).rejects.toBeInstanceOf(HostedWorkspaceBrokerRejection);
  expect(attempts).toHaveLength(1);
});

// 【補足】acknowledgeV3 では receipt がそのまま送られ、status 付きの応答エンベロープも受理されることを確認する。
it('accepts the Broker acknowledgement envelope for a remote v3 receipt', async () => {
  const broker = await fixture((_path, body) => {
    expect(body['receipt']).toEqual({
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
    });
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        acknowledged: true,
        status: { state: 'settled' },
      },
    };
  });
  await expect(
    broker.acknowledgeV3('execution', {
      executionCallId: 'execution',
      manifest: null,
      deliveryStatus: 'blocked',
      historyRevision: null,
    }),
  ).resolves.toBeUndefined();
});

// 【補足】実行中に中断した場合の流れを検証する:
//   1. execute() が start を送り、executing をポーリング中に abort する。
//   2. cancel が送られても、Broker が cancel_requested の間は execute() は完了しない。
//   3. 元の実行が settled（cancelled）になって初めて結果が返る。start は 1 回だけ（再実行しない）。
// 中断要求を送っただけで終わりにすると、実際にはまだ動いているコマンドを「止まった」と誤認するため。
it('waits for original terminal evidence after a cancellation request', async () => {
  let cancelled = false;
  let stopped = false;
  let starts = 0;
  const broker = await fixture((path) => {
    if (path.endsWith(':start')) starts++;
    if (path.endsWith(':cancel')) cancelled = true;
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: {
          state: stopped
            ? 'settled'
            : cancelled
              ? 'cancel_requested'
              : 'executing',
          ...(stopped ? { result: { executionStatus: 'cancelled' } } : {}),
        },
      },
    };
  });
  const abort = new AbortController();
  let finished = false;
  const execution = broker
    .execute('execution', '{}', abort.signal)
    .then((value) => {
      finished = true;
      return value;
    });
  await vi.waitFor(() => expect(starts).toBe(1));
  abort.abort();
  await vi.waitFor(() => expect(cancelled).toBe(true));
  expect(finished).toBe(false);
  stopped = true;
  await expect(execution).resolves.toMatchObject({
    executionStatus: 'cancelled',
    responseParts: [],
  });
  expect(starts).toBe(1);
});

// 【補足】start 後の状態ポーリングで接続が切れたら、v2 / v3 どちらでも HostedWorkspaceBrokerTransportError
// （通信障害を表す型付きエラー）として呼び出し側へ知らせることを確認する。
it.each(['v2', 'v3'] as const)(
  'marks a dropped execution poll in Tool %s',
  async (protocol) => {
    const paths: string[] = [];
    const broker = await fixture((path) => {
      paths.push(path);
      return path.endsWith(':start')
        ? {
            body: {
              ...identity,
              executionCallId: 'execution',
              status: { state: 'executing' },
            },
          }
        : { drop: true };
    });
    const signal = new AbortController().signal;
    const result =
      protocol === 'v2'
        ? broker.execute('execution', '{}', signal)
        : broker.executeV3('execution', '{}', 'publication', 'token', signal);
    await expect(result).rejects.toBeInstanceOf(
      HostedWorkspaceBrokerTransportError,
    );
    expect(paths).toEqual([
      '/internal/runtime-broker/v1/executions/execution:start',
      '/internal/runtime-broker/v1/executions/execution',
    ]);
  },
);

// 【補足】prepare の返信が失われたら、同じ予約内容（冪等キー・引数 digest 等。requestId だけ新規）で再送し、
// Broker が予約した実行 ID を受け取れることを確認する。冪等キーのおかげで二重予約にならない。
it('retries a lost prepare reply with the original reservation', async () => {
  const requests: Array<Record<string, unknown>> = [];
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/executions:prepare');
    requests.push(body);
    return requests.length === 1
      ? { drop: true }
      : {
          body: {
            ...identity,
            executionCallId: 'reserved',
            status: { state: 'prepared' },
          },
        };
  });
  await expect(broker.prepare('call', 'sha256:original')).resolves.toBe(
    'reserved',
  );
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual({
    ...requests[0],
    requestId: expect.any(String),
  });
  expect(requests[0]).toMatchObject({
    idempotencyKey: 'turn:call',
    toolCallId: 'call',
    requestDigest: 'sha256:original',
    reference: {
      sessionId: 'turn',
      promptId: 'turn',
      callId: 'call',
      argsDigest: 'sha256:original',
    },
  });
});

// 【補足】再送は 1 回まで（合計 2 回）で、それも失われたら諦めて例外にする（無限再送しない）。
it('stops after two lost prepare replies', async () => {
  let requests = 0;
  const broker = await fixture(() => {
    requests++;
    return { drop: true };
  });
  await expect(broker.prepare('call', 'digest')).rejects.toThrow();
  expect(requests).toBe(2);
});

// 【補足】確定的な拒否（409 冪等性衝突、503 利用不可）や不正な応答（別セッション、実行 ID 欠落）は
// 再送しても結果が変わらないので、1 回で失敗にすることを確認する。
it.each([
  { code: 409, body: { code: 'runtime_idempotency_conflict' } },
  { code: 503, body: { code: 'runtime_unavailable' } },
  { body: { ...identity, harnessSessionId: 'wrong' } },
  { body: { ...identity, status: { state: 'prepared' } } },
])('does not retry a definite or invalid prepare reply: %j', async (reply) => {
  let requests = 0;
  const broker = await fixture(() => {
    requests++;
    return reply;
  });
  await expect(broker.prepare('call', 'digest')).rejects.toThrow();
  expect(requests).toBe(1);
});

// 【補足】既に中断済みのシグナル（AbortSignal.abort()）で execute() を呼ぶと、start を送らず cancel だけを送り、
// cancelled の結果を返すことを確認する（取り消された予約を実行し始めない）。
it('never starts a pre-cancelled reservation', async () => {
  const paths: string[] = [];
  const broker = await fixture((path) => {
    paths.push(path);
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: { state: 'settled', result: { executionStatus: 'cancelled' } },
      },
    };
  });
  await expect(
    broker.execute('execution', '{}', AbortSignal.abort()),
  ).resolves.toMatchObject({ executionStatus: 'cancelled' });
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:cancel',
  ]);
});

// 【補足】start が確定的な 409 拒否を返したら、ポーリングせずにそのままの拒否を返すことを確認する。
it.each(['runtime_idempotency_conflict', 'runtime_execution_conflict'])(
  'preserves a definite %s start rejection without polling',
  async (code) => {
    const paths: string[] = [];
    const broker = await fixture((path) => {
      paths.push(path);
      return { code: 409, body: { code } };
    });
    await expect(
      broker.execute('execution', '{}', new AbortController().signal),
    ).rejects.toEqual(new HostedWorkspaceBrokerRejection(409, code));
    expect(paths).toEqual([
      '/internal/runtime-broker/v1/executions/execution:start',
    ]);
  },
);

// 【補足】ペイロード不正（400）の start 拒否も同様にポーリングせず返す。
it('preserves a definite payload-invalid start rejection without polling', async () => {
  const paths: string[] = [];
  const broker = await fixture((path) => {
    paths.push(path);
    return { code: 400, body: { code: 'runtime_payload_invalid' } };
  });
  await expect(
    broker.execute('execution', '{}', new AbortController().signal, 50),
  ).rejects.toMatchObject({ status: 400, code: 'runtime_payload_invalid' });
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
  ]);
});

// 【補足】start が「実行不明（runtime_broker_execution_unknown）」を返したら、元の実行 ID で状態を 1 回照会する。
// 照会でも不明なら 409 で失敗する。通常の実行では reconcile（照合要求）を付けない。
it('queries the original identity when start reports an unknown execution', async () => {
  const paths: string[] = [];
  const broker = await fixture((path, fields) => {
    paths.push(path);
    expect(fields).not.toHaveProperty('reconcile');
    return { code: 409, body: { code: 'runtime_broker_execution_unknown' } };
  });
  await expect(
    broker.execute('execution', '{}', new AbortController().signal),
  ).rejects.toThrow('409');
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
    '/internal/runtime-broker/v1/executions/execution',
  ]);
});

// 【補足】execute の 6 番目の引数 reconcileUnknownOnce=true（復旧時の読み出し）では、通常照会で不明なら reconcile=true を付けて
// Broker に照合を 1 回だけ要求し、確定結果が得られればそれを返すことを確認する。
it('reconciles an unknown recovery read once and reports the settled result', async () => {
  const paths: string[] = [];
  const queries: Array<Record<string, unknown>> = [];
  const broker = await fixture((path, fields) => {
    paths.push(path);
    if (path.endsWith(':start'))
      return { code: 409, body: { code: 'runtime_broker_execution_unknown' } };
    if (fields['reconcile'] !== 'true') {
      queries.push(fields);
      return { code: 409, body: { code: 'runtime_broker_execution_unknown' } };
    }
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: {
          state: 'settled',
          result: { executionStatus: 'success', responseParts: [] },
        },
      },
    };
  });
  await expect(
    broker.execute(
      'execution',
      '{}',
      new AbortController().signal,
      undefined,
      false,
      true,
    ),
  ).resolves.toMatchObject({ executionStatus: 'success' });
  expect(queries).toHaveLength(1);
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
    '/internal/runtime-broker/v1/executions/execution',
    '/internal/runtime-broker/v1/executions/execution',
  ]);
});

// 【補足】照合しても実行中・不明のままなら、HostedWorkspaceBrokerExecutionUnresolved で保留（park）にすることを確認する。
// 結果が分からないのに成功/失敗を決めつけない。
it.each([{ state: 'executing' }, { state: 'unknown' }])(
  'parks a recovery read reconciliation cannot settle (%o)',
  async (observation) => {
    const broker = await fixture((path, fields) => {
      if (path.endsWith(':start'))
        return {
          code: 409,
          body: { code: 'runtime_broker_execution_unknown' },
        };
      if (fields['reconcile'] !== 'true')
        return {
          code: 409,
          body: { code: 'runtime_broker_execution_unknown' },
        };
      return {
        body: {
          ...identity,
          executionCallId: 'execution',
          status: observation,
        },
      };
    });
    await expect(
      broker.execute(
        'execution',
        '{}',
        new AbortController().signal,
        undefined,
        false,
        true,
      ),
    ).rejects.toThrow(HostedWorkspaceBrokerExecutionUnresolved);
  },
);

// 【補足】照合の結果「記録は放棄済み（details.terminal: true）」と言われたら、その終端情報を保ったまま拒否を返すことを確認する。
it('keeps the terminal fence when reconciliation reports the record abandoned', async () => {
  const broker = await fixture((path, fields) => {
    if (path.endsWith(':start') || fields['reconcile'] !== 'true')
      return { code: 409, body: { code: 'runtime_broker_execution_unknown' } };
    return {
      code: 409,
      body: {
        code: 'runtime_broker_execution_unknown',
        details: { terminal: true },
      },
    };
  });
  await expect(
    broker.execute(
      'execution',
      '{}',
      new AbortController().signal,
      undefined,
      false,
      true,
    ),
  ).rejects.toMatchObject({
    status: 409,
    code: 'runtime_broker_execution_unknown',
    details: { terminal: true },
  });
});

// 【補足】status() は既定では reconcile を送らず、{ reconcile: true } を指定したときだけ 'true' を送ることを確認する。
it('asks for reconciliation only on a recovery status read', async () => {
  const queries: Array<Record<string, unknown>> = [];
  const broker = await fixture((_path, fields) => {
    queries.push(fields);
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: { state: 'executing' },
      },
    };
  });
  await broker.status('execution');
  await broker.status('execution', { reconcile: true });
  expect(queries).toHaveLength(2);
  expect(queries[0]?.['reconcile']).toBeUndefined();
  expect(queries[1]?.['reconcile']).toBe('true');
});

// 【補足】中断済みシグナル + 5 番目の引数 waitForUnknown=true（不明でも待ち続ける）で、cancel も最初の照会も「不明」だった場合でも、
// 再度 start せずに照会を続け、遅れて届いた元の実行結果（success）を返すことを確認する。照会にはすべて reconcile=true が付く。
it('observes a late original result after unknown cancellation without starting again', async () => {
  const paths: string[] = [];
  const queries: Array<Record<string, unknown>> = [];
  let observations = 0;
  const broker = await fixture((path, fields) => {
    paths.push(path);
    if (!path.endsWith(':cancel')) queries.push(fields);
    if (path.endsWith(':cancel') || observations++ === 0)
      return { code: 409, body: { code: 'runtime_broker_execution_unknown' } };
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: {
          state: 'settled',
          result: { executionStatus: 'success', responseParts: [] },
        },
      },
    };
  });
  const abort = new AbortController();
  abort.abort();
  await expect(
    broker.execute('execution', '{}', abort.signal, 5000, true),
  ).resolves.toMatchObject({ executionStatus: 'success' });
  expect(paths.filter((path) => path.endsWith(':cancel'))).toHaveLength(1);
  expect(paths.filter((path) => path.endsWith(':start'))).toHaveLength(0);
  expect(paths.filter((path) => path.endsWith('/execution'))).toHaveLength(2);
  for (const query of queries)
    expect(query).toMatchObject({
      reconcile: 'true',
      harnessSessionId: 'session',
      runtimeSessionId: 'turn',
    });
});

// 【補足】start が 503（実行失敗。実際に始まったかどうか不確か）を返したら、元の実行 ID で状態を照会し、
// 確定結果があればそれを返すことを確認する。
it('queries the original identity after an uncertain start failure', async () => {
  const paths: string[] = [];
  const broker = await fixture((path) => {
    paths.push(path);
    if (path.endsWith(':start'))
      return { code: 503, body: { code: 'runtime_execution_failed' } };
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: {
          state: 'settled',
          result: { executionStatus: 'success', responseParts: [] },
        },
      },
    };
  });
  await expect(
    broker.execute('execution', '{}', new AbortController().signal),
  ).resolves.toMatchObject({ executionStatus: 'success' });
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/execution:start',
    '/internal/runtime-broker/v1/executions/execution',
  ]);
});

// 【補足】Tool v3 で start が不確かに失敗し、照会すると予約がまだ prepared（未開始）だった場合は、
// 同じ予約・同じペイロードで start をやり直して成功することを確認する（始まっていないと分かれば再開は安全）。
it('restarts the same Tool v3 reservation after an uncertain start leaves it prepared', async () => {
  let starts = 0;
  const broker = await fixture((path, body) => {
    if (path.endsWith(':start')) {
      starts++;
      expect(body['payloadJson']).toBe(
        '{"toolName":"run_shell_command","input":{}}',
      );
      if (starts === 1)
        return { code: 503, body: { code: 'runtime_execution_failed' } };
    }
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status:
          starts < 2
            ? { state: 'prepared' }
            : {
                state: 'settled',
                result: { executionStatus: 'success', responseParts: [] },
              },
      },
    };
  });
  await expect(
    broker.executeV3(
      'execution',
      '{"toolName":"run_shell_command","input":{}}',
      'publication',
      'token',
      new AbortController().signal,
    ),
  ).resolves.toMatchObject({ executionStatus: 'success' });
  expect(starts).toBe(2);
});

// 【補足】Broker が Tool v3 非対応（501）と明示したら、状態照会をせずにその拒否を返すことを確認する。
it('preserves an explicit unsupported Tool v3 start rejection', async () => {
  let statusReads = 0;
  const broker = await fixture((path) => {
    if (path.endsWith(':start'))
      return { code: 501, body: { code: 'runtime_tool_v3_unsupported' } };
    statusReads++;
    return { body: { ...identity, status: { state: 'prepared' } } };
  });
  await expect(
    broker.executeV3(
      'execution',
      '{"toolName":"run_shell_command","input":{}}',
      'publication',
      'token',
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({
    status: 501,
    code: 'runtime_tool_v3_unsupported',
  });
  expect(statusReads).toBe(0);
});

// 【補足】acquire がワークスペース使用中（409 workspace_busy）で拒否されたら、そのコードを持つ型付き例外を返す。
it('preserves a definite acquisition refusal from the HTTP response', async () => {
  const broker = await fixture(() => ({
    code: 409,
    body: { code: 'workspace_busy' },
  }));
  await expect(broker.acquire()).rejects.toEqual(
    new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
  );
});

// 【補足】マウントのクレーム ID は acquire リクエストを送る前に記録されるので、返信が失われても同じ ID で
// releaseMount（マウントの返却）ができることを確認する。返信で解放が確認されなければ（mountReleased が無い）失敗にする。
it('hands the mount back only under the claim its acquire recorded before the reply (#13800)', async () => {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  let mountReleased: unknown = true;
  const broker = await fixture((path, body) => {
    requests.push({ path, body });
    if (path.endsWith('/tool-sessions:acquire')) return { drop: true };
    return { body: { ...identity, mountReleased } };
  });
  expect(broker.mountClaim()).toBeUndefined();
  // A reply lost after the grant still names the claim the request carried.
  // 付与後に返信が失われても、リクエストが運んだクレームを名指しできる。
  await expect(broker.acquire()).rejects.toThrow();
  const claim = broker.mountClaim();
  expect(requests[0].body['mountClaimId']).toBe(claim);
  await broker.releaseMount(claim!);
  expect(requests[1]).toMatchObject({
    path: '/internal/runtime-broker/v1/tool-sessions/turn:release-mount',
    body: { ...identity, mountClaimId: claim },
  });
  // An answer that does not confirm the release never passes for one.
  // 解放を確認しない応答を、解放されたとみなすことは決してない。
  mountReleased = undefined;
  await expect(broker.releaseMount(claim!)).rejects.toThrow('unconfirmed');
});

// 【補足】cancel の返信が失われたら cancel だけを再送し（計 2 回）、start は一度も送らないことを確認する。
it('retries a cancellation whose transport reply was lost without restarting', async () => {
  const paths: string[] = [];
  let cancellations = 0;
  const broker = await fixture((path) => {
    paths.push(path);
    if (path.endsWith(':cancel') && ++cancellations === 1)
      return { drop: true };
    return {
      body: {
        ...identity,
        executionCallId: 'execution',
        status: {
          state: 'settled',
          result: { executionStatus: 'cancelled' },
        },
      },
    };
  });
  const abort = new AbortController();
  abort.abort();
  await expect(
    broker.execute('execution', '{}', abort.signal, 3000, true),
  ).resolves.toMatchObject({ executionStatus: 'cancelled' });
  expect(paths.filter((entry) => entry.endsWith(':cancel'))).toHaveLength(2);
  expect(paths.some((entry) => entry.endsWith(':start'))).toBe(false);
});

// 【補足】Broker が「終端的に不明（terminal: true、例: ランタイム消失）」と答えたら、それ以上照会せず即座に
// その拒否を返すことを確認する（リクエストは 1 回だけ）。
it('stops observation immediately when the original execution is terminally unknown', async () => {
  const paths: string[] = [];
  const broker = await fixture((path) => {
    paths.push(path);
    return {
      code: 409,
      body: {
        code: 'runtime_broker_execution_unknown',
        details: { terminal: true, reason: 'runtime_lost' },
      },
    };
  });
  const abort = new AbortController();
  abort.abort();
  await expect(
    broker.execute('execution', '{}', abort.signal, 500, true),
  ).rejects.toMatchObject({
    code: 'runtime_broker_execution_unknown',
    details: { terminal: true, reason: 'runtime_lost' },
  });
  expect(paths).toHaveLength(1);
});

// 【補足】フックの状態照会（hook-status）を制御ルートへ転送し、応答の operationId が照会対象と違えば拒否することを確認する。
// 別のフックの結果を取り違えないための検証。
it('forwards hook recovery to the original owner and rejects a changed receipt identity', async () => {
  let changed = false;
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/tool-sessions/turn/control');
    expect(body['operation']).toMatchObject({
      kind: 'hook-status',
      targetOperationId: 'original-hook',
    });
    return {
      body: {
        ...identity,
        result: {
          operationId: changed ? 'different-hook' : 'original-hook',
          state: 'outcome_unknown',
        },
      },
    };
  });
  const control = {
    kind: 'hook-status' as const,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: 'session',
    },
    operationId: 'lookup',
    targetOperationId: 'original-hook',
  };
  expect(await broker.hookControl(control)).toEqual({
    operationId: 'original-hook',
    state: 'outcome_unknown',
  });
  changed = true;
  await expect(broker.hookControl(control)).rejects.toThrow(
    'Hook response identity',
  );
});

// 【補足】モニター停止（monitor-stop）を制御ルートへ転送し、応答が「監視（watch）の答え」の形のときだけ受理することを確認する。
// 受理: exited（終了の証拠付き）、running、unknown。拒否: 別の operationId、フック/MCP 用の settled、証拠なしの exited。
it('forwards a Monitor stop on the control route and admits only a watch answer (#13896)', async () => {
  const control = {
    kind: 'monitor-stop' as const,
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: 'session',
    },
    operationId: 'execution',
    targetOperationId: 'runtime-call',
  };
  const exited = {
    operationId: 'runtime-call',
    state: 'exited',
    unitName: 'qwen-mon-runtime-call',
    evidence: { exitCode: null, exitSignal: 'SIGTERM' },
  };
  let answer: Record<string, unknown> = exited;
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/tool-sessions/turn/control');
    expect(body['operation']).toEqual(control);
    return { body: { ...identity, result: answer } };
  });
  expect(await broker.monitorControl(control)).toEqual(exited);
  // An unproven answer is still a watch answer: the handle, not the
  // wrapper, maps it to an unproven stop.
  // 証明されていない答えも監視の答えであることに変わりはない。それを「停止が未証明」に読み替えるのは
  // このラッパーではなくハンドル側。
  for (const accepted of [
    {
      operationId: 'runtime-call',
      state: 'running',
      unitName: 'qwen-mon-runtime-call',
    },
    { operationId: 'runtime-call', state: 'unknown' },
  ]) {
    answer = accepted;
    expect(await broker.monitorControl(control)).toEqual(accepted);
  }
  for (const invalid of [
    { ...exited, operationId: 'another-call' },
    // A Hook/MCP settlement state is not a watch answer.
    // フック/MCP の確定状態（settled）は監視の答えではない。
    { operationId: 'runtime-call', state: 'settled' },
    // `exited` is the proof, so it never arrives without its evidence.
    // `exited` 自体が証明なので、証拠（evidence）なしで届くことはない。
    { operationId: 'runtime-call', state: 'exited' },
  ]) {
    answer = invalid;
    await expect(broker.monitorControl(control)).rejects.toThrow(
      'Runtime Monitor response is invalid.',
    );
  }
});

// 【補足】別セッションのモニターを操作しようとして Broker が 400 で拒否した場合、その拒否をそのまま呼び出し側へ返す。
it('surfaces the refusal of a Monitor control that names another Session (#13896)', async () => {
  const broker = await fixture(() => ({
    code: 400,
    body: {
      code: 'runtime_control_operation_invalid',
      error: 'Monitor operation does not belong to the acquired Session.',
    },
  }));
  await expect(
    broker.monitorControl({
      kind: 'monitor-stop',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: 'another-session',
      },
      operationId: 'execution',
      targetOperationId: 'runtime-call',
    }),
  ).rejects.toMatchObject({
    status: 400,
    code: 'runtime_control_operation_invalid',
  });
});

// 【補足】ファイル履歴操作の拒否で、Broker のエラー文（ordinary files only = 通常ファイルのみ対象）が reason として保持されることを確認する。
it('preserves a worker history refusal reason', async () => {
  const broker = await fixture(() => ({
    code: 409,
    body: {
      code: 'managed_runtime_provider_operation_failed',
      error: 'ordinary files only',
    },
  }));
  await expect(
    broker.fileHistory({
      kind: 'raw-file-history',
      action: 'prepare',
      promptId: 'prompt',
      paths: ['dir'],
    }),
  ).rejects.toMatchObject({
    status: 409,
    code: 'managed_runtime_provider_operation_failed',
    reason: 'ordinary files only',
  });
});

it('reads Workspace context on its own tool-session route, through the result parser', async () => {
  // The parser is the only gate between the Broker's reply and the system
  // instruction: a name outside the closed list must not get through.
  // パーサーは Broker の返信とシステム指示の間にある唯一の関門。許可された閉じたリストの外にある名前は通してはならない。
  // 【補足】Workspace コンテキスト（QWEN.md などのプロジェクト指示ファイル）はシステムプロンプトに入るため、
  // '../etc/passwd' のような名前を拒否することで、意図しないファイル内容がモデルに渡るのを防ぐ。
  const paths: string[] = [];
  let files: unknown = [{ name: 'QWEN.md', text: 'project rules' }];
  const broker = await fixture((path) => {
    paths.push(path);
    return { body: { ...identity, result: { files } } };
  });
  await expect(broker.workspaceContext()).resolves.toEqual([
    { name: 'QWEN.md', text: 'project rules' },
  ]);
  expect(paths[0]).toBe(
    '/internal/runtime-broker/v1/tool-sessions/turn/control',
  );
  files = [{ name: '../etc/passwd', text: 'host' }];
  await expect(broker.workspaceContext()).rejects.toThrow(
    'Invalid Workspace context result.',
  );
});

// 【補足】復旧レポート用に、status() が確定済みの実行状態（settled + success）を返すことを確認する。
it('resolves a durable execution status for recovery reports', async () => {
  const broker = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'execution',
      status: {
        state: 'settled',
        result: { executionStatus: 'success', responseParts: [] },
      },
    },
  }));
  await expect(broker.status('execution')).resolves.toEqual({
    state: 'settled',
    executionStatus: 'success',
  });
});

// 【補足】status() の応答の分類を確認する:
//   404 not_found → undefined（記録が無い = 既に止まっている扱い）
//   409 unknown + terminal → { state: 'abandoned' }（放棄済み）
//   409 unknown（マーカー無し）→ { state: 'unknown' }（まだ照合可能）
//   500 や他の 409（workspace_busy）→ 型付き例外
// 「不明」を「見つからない」と混同すると、まだ動いているかもしれない処理を停止済みと誤認してしまう。
it('distinguishes unknown outcomes from definitive not-found records', async () => {
  const missing = await fixture(() => ({
    code: 404,
    body: { code: 'runtime_execution_not_found' },
  }));
  await expect(missing.status('execution')).resolves.toBeUndefined();

  // A terminally abandoned record carries the terminal marker and reaches
  // the caller as its own state — never folded into the not-found sentinel
  // the stop path reads as "already stopped".
  // 終端的に放棄された記録は終端マーカーを持ち、独自の状態として呼び出し側に届く。停止処理が「既に停止済み」と
  // 読む not-found の番兵値（sentinel）にまとめられることは決してない。
  const abandoned = await fixture(() => ({
    code: 409,
    body: {
      code: 'runtime_broker_execution_unknown',
      details: { terminal: true },
    },
  }));
  await expect(abandoned.status('execution')).resolves.toEqual({
    state: 'abandoned',
  });

  // A still-reconcilable UNKNOWN carries no marker, so it reaches the caller
  // as a state instead of reading as stopped.
  // まだ照合可能な UNKNOWN はマーカーを持たないので、停止済みと読まれるのではなく状態として呼び出し側に届く。
  const unknown = await fixture(() => ({
    code: 409,
    body: { code: 'runtime_broker_execution_unknown' },
  }));
  await expect(unknown.status('execution')).resolves.toEqual({
    state: 'unknown',
  });

  const failing = await fixture(() => ({
    code: 500,
    body: { code: 'runtime_broker_internal_error' },
  }));
  await expect(failing.status('execution')).rejects.toEqual(
    new HostedWorkspaceBrokerRejection(500, 'runtime_broker_internal_error'),
  );

  const busy = await fixture(() => ({
    code: 409,
    body: { code: 'workspace_busy' },
  }));
  await expect(busy.status('execution')).rejects.toEqual(
    new HostedWorkspaceBrokerRejection(409, 'workspace_busy'),
  );
});

// 【補足】未知の状態名（'mystery'）は推測で扱わず拒否する。
it('refuses a runtime state it cannot name', async () => {
  const broker = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'execution',
      status: { state: 'mystery' },
    },
  }));
  await expect(broker.status('execution')).rejects.toThrow(
    'Runtime execution outcome is unknown.',
  );
});

// 【補足】照会した実行 ID と応答の executionCallId が違えば拒否する（別の実行の状態を取り違えない）。
it('refuses a status answer for a different execution', async () => {
  const broker = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'other',
      status: { state: 'settled' },
    },
  }));
  await expect(broker.status('execution')).rejects.toThrow(
    'Runtime execution identity changed.',
  );
});

// 【補足】active-holds（このハーネスセッションがリースを保持している Runtime セッションの一覧）を読み取り専用ルートから
// 取得できること、空配列も受理されることを確認する。セッション終了時の後片付け（close drain）で使われる。
it('lists the held Runtime Sessions the read-only route answers (#13930 R1-2)', async () => {
  let seenBody: Record<string, unknown> | undefined;
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/tool-sessions:active-holds');
    seenBody = body;
    return {
      body: {
        protocolVersion: 1,
        harnessSessionId: 'session',
        // The Harness-scoped answer carries no Runtime Session identity.
        // ハーネス単位の答えなので、Runtime セッションの識別情報は含まない。
        heldRuntimeSessionIds: ['turn-a', `wake-${'b'.repeat(64)}`],
      },
    };
  });
  await expect(broker.activeHoldRuntimeSessionIds()).resolves.toEqual([
    'turn-a',
    `wake-${'b'.repeat(64)}`,
  ]);
  expect(seenBody?.['harnessSessionId']).toBe('session');

  const empty = await fixture(() => ({
    body: {
      protocolVersion: 1,
      harnessSessionId: 'session',
      heldRuntimeSessionIds: [],
    },
  }));
  await expect(empty.activeHoldRuntimeSessionIds()).resolves.toEqual([]);
});

// 【補足】active-holds の不正な応答（配列でない、数値、'.'、'..'、スラッシュ入り、空文字）を拒否する。
// これらの ID はパスに使われうるため、ディレクトリ脱出につながる値を通さない。
it.each([
  { heldRuntimeSessionIds: 'not-an-array' },
  { heldRuntimeSessionIds: [7] },
  { heldRuntimeSessionIds: ['.'] },
  { heldRuntimeSessionIds: ['..'] },
  { heldRuntimeSessionIds: ['a/b'] },
  { heldRuntimeSessionIds: [''] },
])('refuses the malformed active-holds answer %j', async (answer) => {
  const broker = await fixture(() => ({
    body: { protocolVersion: 1, harnessSessionId: 'session', ...answer },
  }));
  await expect(broker.activeHoldRuntimeSessionIds()).rejects.toThrow(
    'Runtime Broker active-holds answer is invalid.',
  );
});

it('accepts exactly the id shape the close drain maps idempotently (#13930 R1-4)', async () => {
  // The validator and hostedRuntimeSessionId's pass-through are one
  // invariant kept in two places: a drift between them makes a legitimate
  // Broker answer fail validation, and the load then restores nothing.
  // この検証器と hostedRuntimeSessionId の素通し（pass-through）は、2 か所で保たれている 1 つの不変条件。
  // 両者がずれると、正当な Broker の答えが検証で落ち、読み込み時に何も復元されなくなる。
  // 【補足】受理される ID は hostedRuntimeSessionId() でもそのまま返り、拒否される ID は別の値に変換されることを
  // 突き合わせて、両者の規則が一致していることを確認している。
  const accepted = [
    'turn',
    `wake-${'b'.repeat(64)}`,
    'a.b-c_d',
    'x'.repeat(512),
  ];
  const broker = await fixture(() => ({
    body: {
      protocolVersion: 1,
      harnessSessionId: 'session',
      heldRuntimeSessionIds: accepted,
    },
  }));
  await expect(broker.activeHoldRuntimeSessionIds()).resolves.toEqual(accepted);
  for (const id of accepted) expect(hostedRuntimeSessionId(id)).toBe(id);

  for (const rejected of [
    '.',
    '..',
    'a..b',
    'a/b',
    'a b',
    '',
    'x'.repeat(513),
  ]) {
    expect(hostedRuntimeSessionId(rejected)).not.toBe(rejected);
    const refusing = await fixture(() => ({
      body: {
        protocolVersion: 1,
        harnessSessionId: 'session',
        heldRuntimeSessionIds: [rejected],
      },
    }));
    await expect(refusing.activeHoldRuntimeSessionIds()).rejects.toThrow(
      'Runtime Broker active-holds answer is invalid.',
    );
  }
});
// 【補足】backgroundProcessStatus('call-1') は内部で ':process' 接尾辞付きの実行 ID（URL エンコードで %3A）を照会し、
// 応答もその接尾辞付き ID でなければ拒否することを確認する。404 なら undefined。
// バックグラウンドプロセスの台帳キーを呼び出し側から隠し、この関数が管理していることの検証。
it('owns the :process ledger key behind a plain execution id', async () => {
  const paths: string[] = [];
  const found = await fixture((path) => {
    paths.push(path);
    return {
      body: {
        ...identity,
        executionCallId: 'call-1:process',
        status: { state: 'executing' },
      },
    };
  });
  await expect(found.backgroundProcessStatus('call-1')).resolves.toEqual({
    state: 'executing',
  });
  expect(paths).toEqual([
    '/internal/runtime-broker/v1/executions/call-1%3Aprocess',
  ]);

  const missing = await fixture(() => ({
    code: 404,
    body: { code: 'runtime_execution_not_found' },
  }));
  await expect(
    missing.backgroundProcessStatus('call-1'),
  ).resolves.toBeUndefined();

  const unsuffixed = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'call-1',
      status: { state: 'executing' },
    },
  }));
  await expect(unsuffixed.backgroundProcessStatus('call-1')).rejects.toThrow(
    'Runtime execution identity changed.',
  );
});

// 【補足】prepareReplayable は、予約が新規（prepared）なら実行 ID だけを、既に確定済み（settled）ならその結果も返す。
// 予約内容はすべて引数から導出されるので、再試行しても同じ内容が送られることを確認する。
it('reserves a replayable execution afresh, or reads the terminal one back', async () => {
  const requests: Array<Record<string, unknown>> = [];
  let settled = false;
  const broker = await fixture((path, body) => {
    expect(path).toBe('/internal/runtime-broker/v1/executions:prepare');
    requests.push(body);
    return {
      body: {
        ...identity,
        executionCallId: 'gate-execution',
        status: settled
          ? {
              state: 'settled',
              result: {
                executionStatus: 'success',
                responseParts: [{ text: '{"kind":"quiet","durationMs":3}' }],
              },
            }
          : { state: 'prepared' },
      },
    };
  });
  await expect(
    broker.prepareReplayable('run:gate', 'sha256:digest'),
  ).resolves.toEqual({ executionCallId: 'gate-execution' });
  // Every part of the reservation is derived, so a retry sends the same.
  // 予約のすべての部分は導出値なので、再試行しても同じものが送られる。
  expect(requests[0]).toMatchObject({
    idempotencyKey: 'turn:run:gate',
    turnId: 'turn',
    toolCallId: 'run:gate',
    requestDigest: 'sha256:digest',
    reference: {
      sessionId: 'turn',
      promptId: 'turn',
      callId: 'run:gate',
      argsDigest: 'sha256:digest',
    },
  });
  settled = true;
  await expect(
    broker.prepareReplayable('run:gate', 'sha256:digest'),
  ).resolves.toEqual({
    executionCallId: 'gate-execution',
    settled: {
      executionStatus: 'success',
      responseParts: [{ text: '{"kind":"quiet","durationMs":3}' }],
    },
  });
});

// 【補足】Broker が実行途中（executing）と答えた場合は「新規でも確定済みでもない」として拒否する。
it('refuses a replayable reservation the Broker answers mid-flight', async () => {
  const broker = await fixture(() => ({
    body: {
      ...identity,
      executionCallId: 'gate-execution',
      status: { state: 'executing' },
    },
  }));
  await expect(
    broker.prepareReplayable('run:gate', 'sha256:digest'),
  ).rejects.toThrow(/neither fresh nor settled/);
});
