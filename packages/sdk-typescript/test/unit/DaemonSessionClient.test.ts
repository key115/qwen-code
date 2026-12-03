/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { DaemonAttachmentUploadError } from '../../src/daemon/DaemonAttachmentUploadError.js';
import {
  DaemonClient,
  DaemonHttpError,
  DaemonPendingPromptLimitError,
} from '../../src/daemon/DaemonClient.js';
import {
  DaemonSessionClient,
  type DaemonSessionSubscribeOptions,
} from '../../src/daemon/DaemonSessionClient.js';
import type {
  GoalControlRequest,
  GoalSnapshotV2,
} from '../../src/daemon/types.js';
import { AutoReconnectTransport } from '../../src/daemon/AutoReconnectTransport.js';
import {
  DaemonTransportClosedError,
  type DaemonTransport,
  type DaemonTransportSubscribeOptions,
  type DaemonTransportType,
} from '../../src/daemon/DaemonTransport.js';

// 【補足】このファイルの役割: DaemonSessionClient（packages/sdk-typescript/src/daemon/DaemonSessionClient.ts）の単体テスト。
// DaemonSessionClient は、デーモン（qwen serve）の HTTP/SSE API を「1 つのセッションに束縛」したラッパーで、
// web-shell・TUI・IDE 連携などのアダプター層がプロンプト送信やイベント購読に使う。
// このテストでは実ネットワークを使わず、fetch をモック（recordingFetch）に差し替えて次を検証する:
//   1. 各 API がセッション ID と clientId（x-qwen-client-id ヘッダー）を正しい URL/ヘッダー/ボディで送ること。
//   2. create / load / resume（作成・読込・再開）と、SSE 購読の再開位置（Last-Event-ID・イベントエポック）の管理。
//   3. リプレイ（replay）スナップショットと添付ファイル（画像等）のハイドレーション（実データ取得）・キャッシュ。
//   4. 非ブロッキングのプロンプト送信、保留中プロンプト数の上限、キャンセル/中断の区別。
//   5. clientId が無効になったときの自己修復（再アタッチして 1 回だけ再試行: self-heal）と Generated UI の可否制御。
// 後半の describe('DaemonSessionClient clientId self-heal') が 5. を扱う。
const GOAL_SNAPSHOT: GoalSnapshotV2 = {
  v: 2,
  activity: 'idle',
  goal: {
    goalId: 'goal-1',
    revision: 4,
    objective: 'ship it',
    status: 'paused',
    evidenceCursor: { recordId: null },
    turnCount: 1,
    activeTimeMs: 2000,
    createdAt: 1000,
    updatedAt: 3000,
  },
};

// 【補足】GOAL_SNAPSHOT: Goal（エージェントに与える長期目標）API のテストで返すダミーのスナップショット。
// expectedRevision などの楽観的排他制御用フィールドを含む。
// 【補足】指定ステータスの JSON レスポンスを作るヘルパー。モック fetch の戻り値として多用する。
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// 【補足】SSE（Server-Sent Events）フレーム文字列をボディとして一度に流して閉じる 200 応答を作る。
// フレーム形式は "id: 1\nevent: 名前\ndata: JSON\n\n"。ストリームはすぐ close されるので、
// 購読ループは全イベントを受け取った後に終了する。
function sseResponse(frames: string): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frames));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

// Like sseResponse but stamps the daemon's bus epoch response header so
// tests can exercise the DAEMON-001 epoch learning path.
// 日本語
// sseResponse と同様だが、デーモンのイベントバスのエポック（epoch）を表すレスポンスヘッダー
// x-qwen-event-epoch を付ける。DAEMON-001（エポックをレスポンスから学習する経路）をテストするためのもの。
// 【補足】エポックは「デーモンのイベントバスの世代」。デーモン再起動などでイベント ID が振り直されたとき、
// 古い Last-Event-ID を新しい世代に誤適用しないよう、ID とエポックを組で送る。
function sseResponseWithEpoch(frames: string, epoch: string): Response {
  const res = sseResponse(frames);
  res.headers.set('x-qwen-event-epoch', epoch);
  return res;
}

// 【補足】閉じない（ずっと続く）SSE レスポンスを作るヘルパー。
// 最初に keepalive コメント（": keepalive"）だけを流し、その後はデータが来ないまま待機する。
// 購読を「アクティブなまま」保つ必要があるテスト（非ブロッキング prompt の経路など）で使う。
// - onCancel: 購読側がストリームをキャンセル（中断・終了）したときに呼ばれる。中断が伝わったかの確認用。
// - onStart: ReadableStream のコントローラーを受け取り、テスト側から後でイベントを enqueue できるようにする。
function pendingSseResponse(
  onCancel: () => void,
  onStart?: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      onStart?.(controller);
      controller.enqueue(encoder.encode(': keepalive\n\n'));
    },
    cancel() {
      onCancel();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

// 【補足】モック fetch が記録する 1 回分のリクエスト内容（URL・メソッド・小文字化したヘッダー・文字列ボディ・中断シグナル）。
interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  signal?: AbortSignal | null;
}

// 【補足】リクエストを記録しつつ、reply 関数で応答を返すモック fetch を作る。このファイルの中心的なヘルパー。
// - reply: 受け取ったリクエストに応じて Response を返す関数（URL で分岐して複数 API を模擬できる）。
// - 戻り値 calls: 送信されたリクエストの配列。テストは「どの順で・どの URL に・どのヘッダーで」送ったかを検査する。
// fetch の第 1 引数は string / URL / Request のいずれもあり得るため、ここで URL 文字列に正規化している。
// `as unknown as typeof globalThis.fetch` は vi.fn の型を fetch 型として扱わせるための二段キャスト
// （Java のような直接キャストができない型同士でも unknown を経由すれば変換できる）。
function recordingFetch(
  reply: (req: CapturedRequest) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const fetchImpl = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = init?.method ?? 'GET';
      const headers: Record<string, string> = {};
      if (init?.headers) {
        const h = new Headers(init.headers);
        h.forEach((v, k) => (headers[k.toLowerCase()] = v));
      }
      const body = typeof init?.body === 'string' ? init.body : null;
      const captured: CapturedRequest = {
        url,
        method,
        headers,
        body,
        signal: init?.signal,
      };
      calls.push(captured);
      return reply(captured);
    },
  ) as unknown as typeof globalThis.fetch;
  return { fetch: fetchImpl, calls };
}

// 【補足】URL のパス部分（クエリを除く）が suffix で終わるかを判定する。
function requestPathEndsWith(req: CapturedRequest, suffix: string): boolean {
  return new URL(req.url).pathname.endsWith(suffix);
}

// 【補足】DaemonSessionClient の private フィールド _pendingPrompts（完了待ちプロンプトの Map）のキー一覧を取り出す。
// テストから内部状態を覗くため、`as unknown as {...}` で型を付け替えてアクセスしている（本番コードでは使わない手法）。
function pendingPromptIds(session: DaemonSessionClient): string[] {
  return [
    ...(
      session as unknown as {
        _pendingPrompts: Map<string, unknown>;
      }
    )._pendingPrompts.keys(),
  ];
}

// 【補足】指定 promptId が完了待ちリストに登録されるまで待つ。
// vi.waitFor はコールバックが例外を投げなくなるまで繰り返し実行する（非同期処理の完了を待つためのポーリング）。
async function waitForPendingPrompt(
  session: DaemonSessionClient,
  promptId: string,
): Promise<void> {
  await vi.waitFor(() => {
    expect(pendingPromptIds(session)).toContain(promptId);
  });
}

// 【補足】指定 promptId の turn_complete（1 ターンの完了）イベントを表す SSE フレームを作る。
// 非ブロッキング prompt は、このイベントを SSE で受け取って初めて完了（resolve）する。
function turnCompleteFrame(promptId: string): string {
  return `id: 1\nevent: turn_complete\ndata: {"id":1,"v":1,"type":"turn_complete","promptId":"${promptId}","data":{"promptId":"${promptId}","stopReason":"end_turn"}}\n\n`;
}

describe('DaemonSessionClient', () => {
  // 【補足】setConfigOption('workflow_mode', ...) の引数検証を確認する。
  // Workflow モードは on/off のみで、persist オプションも受け付けない。不正な引数は同期的に throw するのではなく
  // 「reject された Promise」として返し、かつ HTTP リクエストを 1 件も送らないこと（calls が 0 件）を検証する。
  // Reflect.apply を使うのは、TypeScript の型チェックでは渡せない不正な引数をあえて渡すため。
  it.each([
    ['workflow_mode', 'invalid'],
    ['workflow_mode', 'on', { persist: true }],
  ])(
    'rejects invalid runtime mode arguments through its Promise: %j',
    async (...args) => {
      const { fetch, calls } = recordingFetch(() => jsonResponse(200, {}));
      const session = new DaemonSessionClient({
        client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
        session: {
          sessionId: 'workflow-session',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'workflow-client',
        },
      });
      const pending: unknown = Reflect.apply(
        session.setConfigOption,
        session,
        args,
      );
      await expect(pending).rejects.toThrow(
        'Workflow mode requires on/off and does not accept persist',
      );
      expect(calls).toHaveLength(0);
    },
  );

  // 【補足】Workflow モードの正常な書き込み。ボディに persist フラグを含めず {configId, value} だけを送り、
  // バインド済みの clientId がヘッダーに付くことを検証する（Workflow モードはセッション側で永続化されるため、
  // ユーザー設定への保存フラグは不要という設計）。
  it('writes durable Workflow mode without a user settings persistence flag', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, { configOptions: [], persisted: true }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'workflow-session',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'workflow-client',
      },
    });
    await expect(
      session.setConfigOption('workflow_mode', 'off'),
    ).resolves.toEqual({ configOptions: [], persisted: true });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      configId: 'workflow_mode',
      value: 'off',
    });
    expect(calls[0]!.headers['x-qwen-client-id']).toBe('workflow-client');
  });

  // 【補足】continueSession()（中断されたターンの続きを再開する要求）を検証する。
  // - POST /session/s-1/continue に clientId 付きで送り、応答ボディをそのまま返すこと。
  // - SSE 購読を待たずに即座に結果を返すこと。
  // - 応答に lastEventId: 12 が含まれていても、クライアントの再開位置（lastEventId: 20）を巻き戻さないこと。
  // - 完了待ちプロンプトを登録しないこと（continue はプロンプト送信とは別扱い）。
  it('binds continuation admission to the session without waiting for SSE', async () => {
    const body = {
      accepted: true,
      interruption: 'interrupted_turn',
      promptId: 'continue-1',
      lastEventId: 12,
      eventEpoch: 'epoch-1',
    };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
      lastEventId: 20,
      eventEpoch: 'epoch-1',
    });

    await expect(session.continueSession()).resolves.toEqual(body);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: 'http://daemon/session/s-1/continue',
      headers: { 'x-qwen-client-id': 'client-1' },
    });
    expect(session.lastEventId).toBe(20);
    expect(pendingPromptIds(session)).toEqual([]);
  });

  // 【補足】continue が 400 invalid_client_id で明示的に拒否されたときだけ、
  // resume で再登録（新しい clientId 取得）して 1 回だけ再試行することを検証する。
  // 呼び出し順が continue → resume → continue となり、再試行時は新しい clientId と同じボディを送ること。
  it('re-registers only an explicitly rejected continuation identity', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/resume')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'fresh-client',
        });
      }
      return req.headers['x-qwen-client-id'] === 'old-client'
        ? jsonResponse(400, {
            code: 'invalid_client_id',
            error: 'Invalid client',
          })
        : jsonResponse(200, { accepted: false, interruption: 'none' });
    });
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'old-client',
      },
    });

    await expect(
      session.continueSession(undefined, {
        confirmCancellation: 'legacy-daemon',
      }),
    ).resolves.toEqual({
      accepted: false,
      interruption: 'none',
    });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/session/s-1/continue',
      '/session/s-1/resume',
      '/session/s-1/continue',
    ]);
    expect(calls[2]?.headers['x-qwen-client-id']).toBe('fresh-client');
    expect([calls[0]?.body, calls[2]?.body]).toEqual([
      JSON.stringify({ confirmCancellation: 'legacy-daemon' }),
      JSON.stringify({ confirmCancellation: 'legacy-daemon' }),
    ]);
  });

  // 【補足】ネットワークエラー（fetch failed）のように「受理されたか不明」な結果では再試行しないことを検証する。
  // 受理済みなのに再送すると、ターンが二重に再開される恐れがあるため。
  it('does not retry an unknown continuation admission outcome', async () => {
    const { fetch, calls } = recordingFetch(() => {
      throw new TypeError('fetch failed');
    });
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.continueSession()).rejects.toThrow('fetch failed');
    expect(calls).toHaveLength(1);
  });

  // 【補足】ターンへの評価（up/down の高評価・低評価フィードバック）を POST /session/:id/feedback に
  // promptId と rating 付きで送ることを検証する。
  it('binds rateSessionTurn to the session and client identity', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, { recorded: true }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.rateSessionTurn('prompt-1', 'up')).resolves.toEqual({
      recorded: true,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://daemon/session/s-1/feedback');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      promptId: 'prompt-1',
      rating: 'up',
    });
  });

  // 【補足】サブエージェント一覧（agents）・エージェントのトレース（agentTrace）・添付一覧（listAttachments）が
  // 正しい URL と clientId で呼ばれ、呼び出し側の AbortSignal（中断シグナル）が各 fetch にそのまま渡ることを検証する。
  // controller.abort() 後にすべての呼び出しのシグナルが aborted になっていれば、中断が伝播している。
  it('binds agent, trace, and attachment reads to the session identity', async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/agents')) {
        return jsonResponse(200, { v: 1, sessionId: 's-1', tasks: [] });
      }
      if (req.url.includes('/agent-trace')) {
        return jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          nodes: [],
          rootAgentIds: [],
          warnings: [],
        });
      }
      return jsonResponse(200, { attachments: [] });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.agents(signal)).resolves.toMatchObject({ tasks: [] });
    await expect(
      session.agentTrace({ rootAgentId: 'root-1', signal }),
    ).resolves.toMatchObject({ nodes: [] });
    await expect(session.listAttachments(signal)).resolves.toEqual([]);
    expect(calls.map((call) => call.url)).toEqual([
      'http://daemon/session/s-1/agents',
      'http://daemon/session/s-1/agent-trace?rootAgentId=root-1',
      'http://daemon/session/s-1/attachments',
    ]);
    controller.abort();
    expect(calls.every((call) => call.signal?.aborted)).toBe(true);
    expect(
      calls.every((call) => call.headers['x-qwen-client-id'] === 'client-1'),
    ).toBe(true);
  });

  // 【補足】ターン一覧（turn-index）のページ取得で、limit がクエリ文字列に入り、clientId が付くことを検証する。
  it('binds turn-index reads to the session and client identity', async () => {
    const body = {
      v: 1 as const,
      sessionId: 's-1',
      snapshot: 'snap-1',
      totalTurns: 0,
      start: 0,
      turns: [],
    };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, body));
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.getTurnIndexPage({ limit: 10 })).resolves.toEqual(
      body,
    );
    expect(calls[0]?.url).toBe('http://daemon/session/s-1/turn-index?limit=10');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  // 【補足】保存済みワークフロー定義の取得が、自セッションの URL（/session/s-1/saved-workflows/:name）に
  // 送られることを検証する。想定外の URL には 500 を返すモックにして、誤ったルートを検出できるようにしている。
  it('reads a saved workflow definition for its own session', async () => {
    const status = {
      v: 1 as const,
      sessionId: 's-1',
      name: 'deep-review',
      workflow: null,
    };
    const { fetch, calls } = recordingFetch((req) =>
      req.url.endsWith('/session/s-1/saved-workflows/deep-review')
        ? jsonResponse(200, status)
        : jsonResponse(500, { error: `unexpected ${req.url}` }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.savedWorkflow('deep-review')).resolves.toEqual(status);
    expect(calls.map((c) => c.url)).toEqual([
      'http://daemon/session/s-1/saved-workflows/deep-review',
    ]);
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  // 【補足】Goal の読み取り（GET）と操作（POST: resume など）が同じ /goal ルートにメソッド違いで送られ、
  // 操作リクエスト（期待する goalId とリビジョンを含む）がボディにそのまま入ることを検証する。
  it('binds Goal reads and controls to the session and client identity', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, { snapshot: GOAL_SNAPSHOT }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });
    const request: GoalControlRequest = {
      action: 'resume',
      expectedGoalId: 'goal-1',
      expectedRevision: 4,
    };

    await expect(session.goal()).resolves.toEqual({ snapshot: GOAL_SNAPSHOT });
    await expect(session.controlGoal(request)).resolves.toEqual({
      snapshot: GOAL_SNAPSHOT,
    });

    expect(calls.map(({ url, method }) => ({ url, method }))).toEqual([
      { url: 'http://daemon/session/s-1/goal', method: 'GET' },
      { url: 'http://daemon/session/s-1/goal', method: 'POST' },
    ]);
    expect(calls.map((call) => call.headers['x-qwen-client-id'])).toEqual([
      'client-1',
      'client-1',
    ]);
    expect(JSON.parse(calls[1]!.body!)).toEqual(request);
  });

  // 【補足】静的メソッド createOrAttach() が POST /session に {cwd, modelServiceId} を送り、
  // 応答のセッション情報（sessionId, workspaceCwd, attached, clientId）をゲッターで公開することを検証する。
  // attached は「既存セッションに接続したか（true）/新規作成したか（false）」を表す。
  it('creates or attaches a daemon session and exposes session metadata', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: false,
        clientId: 'client-1',
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.createOrAttach(client, {
      workspaceCwd: '/work/a',
      modelServiceId: 'qwen-prod',
    });

    expect(session.sessionId).toBe('s-1');
    expect(session.workspaceCwd).toBe('/work/a');
    expect(session.attached).toBe(false);
    expect(session.clientId).toBe('client-1');
    expect(calls[0]?.url).toBe('http://daemon/session');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      cwd: '/work/a',
      modelServiceId: 'qwen-prod',
    });
  });

  // 【補足】standalone セッション（特定のプロジェクト/ワークスペースに属さない「会話だけ」のセッション）の作成を検証する。
  // 1. まず /capabilities でデーモンが standalone_sessions_v1 機能を持つか確認してから、
  // 2. POST /standalone/sessions で作成し、
  // 3. events() の購読では新規作成なので Last-Event-ID: 0 から（作成直後のイベントも含めて）リプレイする。
  // restoreStrategy は「後で再開するときにどのルートを使うか」で、ここでは standalone 用ルートになる。
  // `for await (const _event of ...) {}` は中身を使わずストリームを最後まで消費するための書き方（_ 始まりは未使用変数の慣習）。
  it('creates a standalone session with an explicit restore strategy', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/capabilities')) {
        return jsonResponse(200, {
          features: ['standalone_sessions_v1'],
        });
      }
      if (requestPathEndsWith(req, `/session/${sessionId}/events`)) {
        return sseResponse('');
      }
      return jsonResponse(200, {
        sessionId,
        workspaceCwd: '/conversations',
        attached: false,
        clientId: 'client-1',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/conversations/conversation-hash',
        workingDirectory: { state: 'ready' },
        eventEpoch: 'epoch-created',
      });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.createStandalone(client, {
      sessionId,
    });

    expect(session.sessionId).toBe(sessionId);
    expect(session.restoreStrategy).toEqual({ kind: 'standalone' });
    expect(session.eventEpoch).toBe('epoch-created');
    for await (const _event of session.events()) {
      /* empty */
    }
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/capabilities',
      '/standalone/sessions',
      `/session/${sessionId}/events`,
    ]);
    expect(calls[2]?.headers['last-event-id']).toBe('0');
  });

  // 【補足】standalone セッションの load（履歴付き読込）と resume（履歴なし再開）が
  // /standalone/sessions/:id/load と /resume を使い、ワークスペース指定（cwd）を送らないことを検証する。
  // load 側では次も確認している:
  // - 応答の lastEventId / eventEpoch を再開位置として保持し、購読時に Last-Event-ID: 42 を送る。
  // - partial / replayError / replayDegraded（リプレイが不完全・劣化していることを示すフラグ）をそのまま公開する。
  // - リプレイ内の画像参照（attachmentId: media-1）を実データ取得して base64（'AQID' = バイト 1,2,3）に置き換える
  //   （ハイドレーション）。画像の取得は 1 回だけ。
  // resume 側は応答に lastEventId が無いので 0 から購読する。
  // それぞれ引数で渡した clientId がヘッダーに使われることも確認する。
  it('loads and resumes standalone sessions without a workspace selector', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/capabilities')) {
        return jsonResponse(200, {
          features: ['standalone_sessions_v1'],
        });
      }
      if (req.url.endsWith(`/session/${sessionId}/attachments/media-1`)) {
        return new Response(Uint8Array.from([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (requestPathEndsWith(req, `/session/${sessionId}/events`)) {
        return sseResponse('');
      }
      const loading = req.url.endsWith('/load');
      return jsonResponse(200, {
        sessionId,
        workspaceCwd: '/conversations',
        attached: true,
        clientId: 'client-1',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/conversations/conversation-hash',
        workingDirectory: { state: 'ready' },
        state: loading ? { mode: 'loaded' } : { mode: 'resumed' },
        hasActivePrompt: true,
        ...(loading
          ? {
              lastEventId: 42,
              eventEpoch: 'epoch-loaded',
              compactedReplay: [
                {
                  id: 1,
                  v: 1,
                  type: 'session_update',
                  data: {
                    sessionUpdate: 'user_message_chunk',
                    content: {
                      type: 'image',
                      attachmentId: 'media-1',
                      mimeType: 'image/png',
                      size: 3,
                    },
                  },
                },
              ],
              replayDegraded: true,
              partial: true,
              replayError: 'journal read failed',
            }
          : { eventEpoch: 'epoch-resumed' }),
      });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const loaded = await DaemonSessionClient.loadStandalone(
      client,
      sessionId,
      { historyPageSize: 20 },
      'client-load',
    );
    const resumed = await DaemonSessionClient.resumeStandalone(
      client,
      sessionId,
      {},
      'client-resume',
    );

    expect(loaded.restoreStrategy).toEqual({ kind: 'standalone' });
    expect(loaded.state).toEqual({ mode: 'loaded' });
    expect(loaded.hasActivePrompt).toBe(true);
    expect(loaded.lastEventId).toBe(42);
    expect(loaded.eventEpoch).toBe('epoch-loaded');
    expect(loaded.replaySnapshotComplete).toBe(false);
    expect(loaded.replayPartial).toBe(true);
    expect(loaded.replayError).toBe('journal read failed');
    expect(loaded.replayDegraded).toBe(true);
    expect(loaded.replaySnapshot.compactedReplay[0]?.data).toEqual({
      sessionUpdate: 'user_message_chunk',
      content: {
        type: 'image',
        attachmentId: 'media-1',
        data: 'AQID',
        mimeType: 'image/png',
      },
    });
    expect(resumed.restoreStrategy).toEqual({ kind: 'standalone' });
    expect(resumed.state).toEqual({ mode: 'resumed' });
    expect(resumed.hasActivePrompt).toBe(true);
    expect(resumed.lastEventId).toBe(0);
    expect(resumed.eventEpoch).toBe('epoch-resumed');
    expect(resumed.replaySnapshotComplete).toBe(false);
    const restores = calls.filter((call) =>
      /\/(load|resume)$/u.test(new URL(call.url).pathname),
    );
    expect(restores.map((call) => new URL(call.url).pathname)).toEqual([
      `/standalone/sessions/${sessionId}/load`,
      `/standalone/sessions/${sessionId}/resume`,
    ]);
    expect(JSON.parse(restores[0]?.body ?? '{}')).toEqual({
      historyPageSize: 20,
    });
    expect(JSON.parse(restores[1]?.body ?? '{}')).toEqual({});
    expect(restores[0]?.headers['x-qwen-client-id']).toBe('client-load');
    expect(restores[1]?.headers['x-qwen-client-id']).toBe('client-resume');
    expect(
      calls.filter((call) => call.url.endsWith('/attachments/media-1')),
    ).toHaveLength(1);

    for await (const _event of loaded.events()) {
      /* empty */
    }
    for await (const _event of resumed.events()) {
      /* empty */
    }
    const eventCalls = calls.filter((call) =>
      requestPathEndsWith(call, `/session/${sessionId}/events`),
    );
    expect(eventCalls.map((call) => call.headers['last-event-id'])).toEqual([
      '42',
      '0',
    ]);
  });

  // 【補足】sourceType が 'standalone' でも context 等のメタデータが揃っていない場合は、
  // 安全側としてワークスペース経由の復元戦略（kind: 'workspace'）を使うことを検証する。
  // 中途半端な情報で standalone ルートを使うと再開に失敗するため。
  it('uses workspace restore when standalone source metadata is incomplete', () => {
    const { fetch } = recordingFetch(() => jsonResponse(500, {}));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        sourceType: 'standalone',
      },
    });

    expect(session.restoreStrategy).toEqual({
      kind: 'workspace',
      workspaceCwd: '/work/a',
    });
  });

  // 【補足】既存セッションに接続したとき、応答の hasActivePrompt（実行中のプロンプトがあるか）を保持することを検証する。
  // UI はこれを見て「実行中」表示やキャンセルボタンを出す。
  it('preserves active prompt state from createOrAttach responses', async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
        hasActivePrompt: true,
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.createOrAttach(client, {
      workspaceCwd: '/work/a',
    });

    expect(session.hasActivePrompt).toBe(true);
  });

  // 【補足】呼び出し側が保存しておいた clientId（ブラウザのリロードをまたいで再利用するもの）を、
  // create / load / resume のいずれでも x-qwen-client-id ヘッダーで送ることを検証する。
  // これによりデーモン側は同じクライアントとして識別でき、別クライアント扱いにならない。
  it('forwards a persisted client id through create, load, and resume', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-reuse',
        });
      }
      if (
        req.url.endsWith('/session/s-1/load') ||
        req.url.endsWith('/session/s-1/resume')
      ) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-reuse',
          state: {},
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await DaemonSessionClient.createOrAttach(
      client,
      { workspaceCwd: '/work/a' },
      'client-reuse',
    );
    await DaemonSessionClient.load(
      client,
      's-1',
      { workspaceCwd: '/work/a' },
      'client-reuse',
    );
    await DaemonSessionClient.resume(client, 's-1', {}, 'client-reuse');

    expect(calls.map((c) => c.headers['x-qwen-client-id'])).toEqual([
      'client-reuse',
      'client-reuse',
      'client-reuse',
    ]);
  });

  // 【補足】resume 時に sourceType / sourceId（どのチャネル等から来たセッションか。例: DingTalk 連携）を
  // ボディに含めることを検証する。デーモンが session_source_metadata 機能を持つ場合のみ送る
  // （そのため 1 件目は /capabilities の確認、2 件目が resume）。
  it('forwards source metadata through resume requests', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/capabilities')) {
        return jsonResponse(200, { features: ['session_source_metadata'] });
      }
      if (req.url.endsWith('/session/s-1/resume')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: {},
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await DaemonSessionClient.resume(client, 's-1', {
      workspaceCwd: '/work/a',
      sourceType: 'channel',
      sourceId: 'dingtalk-main',
    });

    expect(calls[1]?.url).toBe('http://daemon/session/s-1/resume');
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      cwd: '/work/a',
      sourceType: 'channel',
      sourceId: 'dingtalk-main',
    });
  });

  // 【補足】古いデーモン（session_source_metadata 機能なし）に対しては sourceType / sourceId を送らずに resume することを検証する。
  // 未知のフィールドを送ると古いデーモンがリクエストを拒否する可能性があるための後方互換対応。
  it('omits source metadata before resuming against an old daemon', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/capabilities')) {
        return jsonResponse(200, { features: [] });
      }
      if (req.url.endsWith('/session/s-1/resume')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: {},
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await DaemonSessionClient.resume(client, 's-1', {
      workspaceCwd: '/work/a',
      sourceType: 'channel',
      sourceId: 'dingtalk-main',
    });

    expect(calls.map((c) => c.url)).toEqual([
      'http://daemon/capabilities',
      'http://daemon/session/s-1/resume',
    ]);
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      cwd: '/work/a',
    });
  });

  // 【補足】機能確認（/capabilities）自体が失敗した場合は、推測で送ったり省略したりせず、エラーで中断することを検証する。
  // resume リクエストは 1 件も送られない。
  it('rejects source metadata resume when capability lookup fails', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/capabilities')) {
        return jsonResponse(500, { error: 'capability probe failed' });
      }
      if (req.url.endsWith('/session/s-1/resume')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: {},
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    await expect(
      DaemonSessionClient.resume(client, 's-1', {
        workspaceCwd: '/work/a',
        sourceType: 'channel',
        sourceId: 'dingtalk-main',
      }),
    ).rejects.toThrow('capability probe failed');

    expect(calls.map((c) => c.url)).toEqual(['http://daemon/capabilities']);
  });

  // 【補足】既存セッションに接続（attached: true）した場合でも、modelServiceId を指定していれば
  // 初回購読を Last-Event-ID: 0 から始めることを検証する。
  // 接続時にデーモンがモデル切り替えイベントを発行するため、それをリプレイで受け取れるようにする必要がある。
  it('replays attach-time model switch events on first subscription', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
        });
      }
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return sseResponse('');
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.createOrAttach(client, {
      workspaceCwd: '/work/a',
      modelServiceId: 'qwen-prod',
    });

    for await (const _event of session.events()) {
      /* empty */
    }

    expect(new URL(calls[1]!.url).pathname).toBe('/session/s-1/events');
    expect(calls[1]?.headers['last-event-id']).toBe('0');
  });

  // 【補足】上と同様に、approvalMode（ツール実行の承認モード。'yolo' は確認なしで実行）を指定して接続した場合も、
  // 接続時の承認モード変更イベントを受け取るため Last-Event-ID: 0 から購読することを検証する。
  it('replays attach-time approval mode events on first subscription', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
        });
      }
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return sseResponse('');
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.createOrAttach(client, {
      workspaceCwd: '/work/a',
      approvalMode: 'yolo',
    });

    for await (const _event of session.events()) {
      /* empty */
    }

    expect(new URL(calls[1]!.url).pathname).toBe('/session/s-1/events');
    expect(calls[1]?.headers['last-event-id']).toBe('0');
  });

  // 【補足】load() で既存セッションを読み込む流れを検証する。
  // - 応答の lastEventId（サーバー側の「ここまで送った」位置 = watermark）を記録し、購読時に Last-Event-ID: 42 で再開する。
  // - 応答の compactedReplay（圧縮済みの履歴）と liveJournal（直近の生イベント）をリプレイスナップショットとして保持する。
  // - 完全なスナップショット（replaySnapshotComplete: true, partial: false）として扱う。
  // これにより UI は履歴を描画した後、続きのイベントだけを SSE で受け取れる。
  it('loads an existing daemon session using server watermark and replay snapshot', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/load')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
          clientId: 'client-1',
          state: { configOptions: [] },
          hasActivePrompt: true,
          lastEventId: 42,
          eventEpoch: 'epoch-42',
          compactedReplay: [{ id: 1, v: 1, type: 'session_update', data: {} }],
          liveJournal: [{ id: 42, v: 1, type: 'session_update', data: {} }],
        });
      }
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return sseResponse('');
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.load(client, 's-1', {
      workspaceCwd: '/work/a',
    });

    expect(session.sessionId).toBe('s-1');
    expect(session.clientId).toBe('client-1');
    expect(session.hasActivePrompt).toBe(true);
    expect(session.state).toEqual({ configOptions: [] });
    expect(session.eventEpoch).toBe('epoch-42');
    expect(session.replaySnapshotComplete).toBe(true);
    expect(session.replayPartial).toBe(false);
    expect(session.replayError).toBeUndefined();
    expect(session.replaySnapshot.compactedReplay).toHaveLength(1);
    expect(session.replaySnapshot.liveJournal).toHaveLength(1);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ cwd: '/work/a' });

    for await (const _event of session.events()) {
      /* empty */
    }
    expect(calls[1]?.headers['last-event-id']).toBe('42');
  });

  // 【補足】consumeReplaySnapshot() でスナップショットを取り出すと内部から解放される（大きな履歴をメモリに残さない）ことを検証する。
  // - lifecycleReplay（実行ライフサイクル用のリプレイ）は別枠で保持され、session メタデータには混入しない。
  // - 2 回目の consume は空のスナップショットを返す（冪等: idempotent）。
  it('releases the replay snapshot once consumed', async () => {
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/load')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: {},
          lastEventId: 7,
          compactedReplay: [{ id: 1, v: 1, type: 'session_update', data: {} }],
          liveJournal: [{ id: 7, v: 1, type: 'session_update', data: {} }],
          lifecycleReplay: [
            {
              id: 6,
              v: 1,
              type: 'session_update',
              data: {
                _meta: {
                  executionLifecycle: { executionId: 'only-lifecycle' },
                },
              },
            },
          ],
          lifecycleReplayIncomplete: true,
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.load(client, 's-1');
    expect(session.replaySnapshot.compactedReplay).toHaveLength(1);
    expect(session.replaySnapshot.liveJournal).toHaveLength(1);

    expect(session.replaySnapshot.lifecycleReplay).toHaveLength(1);
    expect(session.replaySnapshot.lifecycleReplayIncomplete).toBe(true);
    expect(JSON.stringify(session.session)).not.toContain('only-lifecycle');
    const consumed = session.consumeReplaySnapshot();
    expect(consumed.lifecycleReplay).toHaveLength(1);
    expect(session.replaySnapshot.lifecycleReplay).toBeUndefined();
    expect(consumed.compactedReplay).toHaveLength(1);
    expect(consumed.liveJournal).toHaveLength(1);
    expect(session.replaySnapshot.compactedReplay).toHaveLength(0);
    expect(session.replaySnapshot.liveJournal).toHaveLength(0);
    // Idempotent: a second consume returns the empty snapshot.
    // 冪等（idempotent）: 2 回目の consume は空のスナップショットを返す。
    expect(session.consumeReplaySnapshot().compactedReplay).toHaveLength(0);
  });

  // 【補足】リプレイ内の添付参照のうち、画像だけを先にハイドレーション（実データを取得して base64 の data に埋め込む）し、
  // JSON や PDF などのファイル添付（type: 'resource'）は取得せず参照のまま残す（遅延: lazy）ことを検証する。
  // 画像は描画にすぐ必要だが、ファイルはユーザーが開くまで不要で、全部取ると通信量が増えるため。
  // 確認ポイント:
  // 1. 'update' でラップされた形式とラップなしの形式の両方の画像イベントが置き換わる。
  // 2. 同じ attachmentId の画像は 1 回しか取得しない（セッション内キャッシュ）。transcript ページ取得時もキャッシュを使う。
  // 3. 画像取得リクエストにも clientId が付く。
  // 4. 別の DaemonSessionClient（reloaded）はキャッシュを共有しないため再取得する（計 2 回）。
  // 5. notes.json / report.pdf は一度も取得されない。
  it('hydrates replay images but leaves file attachments lazy', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/load')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
          clientId: 'client-1',
          compactedReplay: [
            {
              id: 1,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: {
                    type: 'image',
                    attachmentId: 'media-1',
                    mimeType: 'image/png',
                    size: 3,
                  },
                },
              },
            },
            {
              id: 2,
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'user_message_chunk',
                content: {
                  type: 'image',
                  attachmentId: 'media-1',
                  mimeType: 'image/png',
                  size: 3,
                },
              },
            },
            {
              id: 3,
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'user_message_chunk',
                content: {
                  type: 'resource',
                  attachmentId: 'notes.json',
                  mimeType: 'application/json',
                  size: 6,
                },
              },
            },
            {
              id: 4,
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'user_message_chunk',
                content: {
                  type: 'resource',
                  attachmentId: 'report.pdf',
                  mimeType: 'application/pdf',
                  size: 3,
                },
              },
            },
          ],
        });
      }
      if (req.url.endsWith('/session/s-1/attachments/media-1')) {
        return new Response(Uint8Array.from([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (req.url.endsWith('/session/s-1/attachments/notes.json')) {
        return new Response(new TextEncoder().encode('你好'), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (req.url.endsWith('/session/s-1/attachments/report.pdf')) {
        return new Response(Uint8Array.from([0, 255, 1]), {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        });
      }
      if (req.url.endsWith('/session/s-1/transcript')) {
        return jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          hasMore: false,
          events: [
            {
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'user_message_chunk',
                content: {
                  type: 'image',
                  attachmentId: 'media-1',
                  mimeType: 'image/png',
                  size: 3,
                },
              },
            },
          ],
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.load(client, 's-1');

    expect(session.replaySnapshot.compactedReplay[0]?.data).toEqual({
      update: {
        sessionUpdate: 'user_message_chunk',
        content: {
          type: 'image',
          data: 'AQID',
          mimeType: 'image/png',
          attachmentId: 'media-1',
        },
      },
    });
    expect(session.replaySnapshot.compactedReplay[1]?.data).toEqual({
      sessionUpdate: 'user_message_chunk',
      content: {
        type: 'image',
        data: 'AQID',
        mimeType: 'image/png',
        attachmentId: 'media-1',
      },
    });
    expect(session.replaySnapshot.compactedReplay[2]?.data).toEqual({
      sessionUpdate: 'user_message_chunk',
      content: {
        type: 'resource',
        attachmentId: 'notes.json',
        mimeType: 'application/json',
        size: 6,
      },
    });
    expect(session.replaySnapshot.compactedReplay[3]?.data).toEqual({
      sessionUpdate: 'user_message_chunk',
      content: {
        type: 'resource',
        attachmentId: 'report.pdf',
        mimeType: 'application/pdf',
        size: 3,
      },
    });
    const page = await session.getTranscriptPage();
    expect(page.events[0]?.data).toEqual({
      sessionUpdate: 'user_message_chunk',
      content: {
        type: 'image',
        data: 'AQID',
        mimeType: 'image/png',
        attachmentId: 'media-1',
      },
    });
    expect(
      calls.find((call) => call.url.endsWith('/attachments/media-1'))?.headers[
        'x-qwen-client-id'
      ],
    ).toBe('client-1');
    expect(
      calls.filter((call) => call.url.endsWith('/attachments/media-1')),
    ).toHaveLength(1);

    const reloaded = await DaemonSessionClient.load(client, 's-1');
    expect(reloaded.replaySnapshot.compactedReplay[0]?.data).toMatchObject({
      update: { content: { attachmentId: 'media-1' } },
    });
    expect(
      calls.filter((call) => call.url.endsWith('/attachments/media-1')),
    ).toHaveLength(2);
    expect(
      calls.filter((call) => call.url.endsWith('/attachments/notes.json')),
    ).toHaveLength(0);
    expect(
      calls.filter((call) => call.url.endsWith('/attachments/report.pdf')),
    ).toHaveLength(0);
  });

  // 【補足】load() 中の画像ハイドレーションを AbortSignal で中断しても、load() 自体は失敗せずセッションクライアントを返し、
  // 後から detach（切断）できることを検証する。中断された画像は未取得の参照のまま残る。
  // モックの添付取得は、シグナルが abort されるまで resolve しない Promise を返し、中断の伝播を確認できるようにしている。
  it('returns a detachable client when replay hydration is aborted', async () => {
    const controller = new AbortController();
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/load')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
          clientId: 'client-1',
          compactedReplay: [
            {
              id: 1,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: {
                    type: 'image',
                    attachmentId: 'media-1',
                    mimeType: 'image/png',
                    size: 3,
                  },
                },
              },
            },
          ],
        });
      }
      if (req.url.endsWith('/session/s-1/attachments/media-1')) {
        return new Promise<Response>((_resolve, reject) => {
          const rejectOnAbort = (): void => reject(req.signal?.reason);
          if (req.signal?.aborted) {
            rejectOnAbort();
            return;
          }
          req.signal?.addEventListener('abort', rejectOnAbort, { once: true });
        });
      }
      if (req.url.endsWith('/session/s-1/detach')) {
        return new Response(null, { status: 204 });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const loading = DaemonSessionClient.load(client, 's-1', {
      signal: controller.signal,
    });
    await vi.waitFor(() => {
      expect(
        calls.some((call) => call.url.endsWith('/attachments/media-1')),
      ).toBe(true);
    });
    controller.abort();
    const session = await loading;

    expect(session.replaySnapshot.compactedReplay[0]?.data).toMatchObject({
      update: { content: { attachmentId: 'media-1' } },
    });
    expect(
      calls.find((call) => call.url.endsWith('/attachments/media-1'))?.signal
        ?.aborted,
    ).toBe(true);
    await session.detach();
    expect(calls.filter((call) => call.url.endsWith('/detach'))).toHaveLength(
      1,
    );
  });

  // 【補足】SSE で受信したライブイベント中の画像ハイドレーションが、購読（events()）に渡した AbortSignal で中断されることを検証する。
  // 中断されてもイベント自体は（画像を埋め込まない参照のまま）配信される。
  // iterator.next() を手動で呼ぶのは、1 件目のイベントを待っている途中で abort するタイミングを作るため。
  it('aborts live attachment hydration with the subscription signal', async () => {
    const controller = new AbortController();
    const { fetch, calls } = recordingFetch((req) => {
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return sseResponse(
          'id: 1\nevent: session_update\ndata: {"id":1,"v":1,"type":"session_update","data":{"update":{"sessionUpdate":"user_message_chunk","content":{"type":"image","attachmentId":"media-1","mimeType":"image/png","size":3}}}}\n\n',
        );
      }
      if (req.url.endsWith('/session/s-1/attachments/media-1')) {
        return new Promise<Response>((_resolve, reject) => {
          const rejectOnAbort = (): void => reject(req.signal?.reason);
          if (req.signal?.aborted) {
            rejectOnAbort();
            return;
          }
          req.signal?.addEventListener('abort', rejectOnAbort, { once: true });
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });
    const iterator = session.events({ signal: controller.signal });
    const next = iterator.next();
    await vi.waitFor(() => {
      expect(
        calls.some((call) => call.url.endsWith('/attachments/media-1')),
      ).toBe(true);
    });
    controller.abort();

    await expect(next).resolves.toMatchObject({
      done: false,
      value: {
        data: { update: { content: { attachmentId: 'media-1' } } },
      },
    });
    await iterator.return(undefined);
  });

  // 【補足】同じ画像を「SSE 購読」と「transcript ページ取得」の 2 つの利用者が同時に取得しているとき、
  // 購読側のシグナルを abort しても、transcript 側の取得は中断されないことを検証する（キャンセルは利用者単位）。
  // もし取得を共有して一緒に中断すると、無関係な transcript 表示まで画像が欠けてしまう。
  // subscriptionFirst で、どちらが先に取得を開始したかの両パターンを確認する。
  // 手順: 両方の取得を開始 → abort → 購読側だけ aborted になる → transcript 側の取得を resolve → transcript は画像付きで返る。
  it.each([true, false])(
    'keeps attachment cancellation scoped to its consumer (subscription first: %s)',
    async (subscriptionFirst) => {
      const controller = new AbortController();
      const attachmentReads: CapturedRequest[] = [];
      const attachmentResolvers: Array<(response: Response) => void> = [];
      const { fetch } = recordingFetch((req) => {
        if (requestPathEndsWith(req, '/session/s-1/events')) {
          return sseResponse(
            'id: 1\nevent: session_update\ndata: {"id":1,"v":1,"type":"session_update","data":{"update":{"sessionUpdate":"user_message_chunk","content":{"type":"image","attachmentId":"media-1","mimeType":"image/png","size":3}}}}\n\n',
          );
        }
        if (requestPathEndsWith(req, '/session/s-1/transcript')) {
          return jsonResponse(200, {
            v: 1,
            sessionId: 's-1',
            hasMore: false,
            events: [
              {
                v: 1,
                type: 'session_update',
                data: {
                  sessionUpdate: 'user_message_chunk',
                  content: {
                    type: 'image',
                    attachmentId: 'media-1',
                    mimeType: 'image/png',
                    size: 3,
                  },
                },
              },
            ],
          });
        }
        if (req.url.endsWith('/session/s-1/attachments/media-1')) {
          attachmentReads.push(req);
          return new Promise<Response>((resolve, reject) => {
            attachmentResolvers.push(resolve);
            const rejectOnAbort = (): void => reject(req.signal?.reason);
            if (req.signal?.aborted) {
              rejectOnAbort();
              return;
            }
            req.signal?.addEventListener('abort', rejectOnAbort, {
              once: true,
            });
          });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const session = new DaemonSessionClient({
        client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
        session: {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
        },
      });
      const iterator = session.events({ signal: controller.signal });
      let next: ReturnType<typeof iterator.next> | undefined;
      let page: ReturnType<typeof session.getTranscriptPage> | undefined;
      if (subscriptionFirst) {
        next = iterator.next();
        await vi.waitFor(() => expect(attachmentReads).toHaveLength(1));
        page = session.getTranscriptPage();
      } else {
        page = session.getTranscriptPage();
        await vi.waitFor(() => expect(attachmentReads).toHaveLength(1));
        next = iterator.next();
      }
      await vi.waitFor(() => expect(attachmentReads).toHaveLength(2));

      controller.abort();
      const subscriptionRead = attachmentReads[subscriptionFirst ? 0 : 1];
      const transcriptRead = attachmentReads[subscriptionFirst ? 1 : 0];
      expect(subscriptionRead?.signal?.aborted).toBe(true);
      expect(transcriptRead?.signal?.aborted).toBe(false);
      await expect(next).resolves.toMatchObject({
        done: false,
        value: {
          data: { update: { content: { attachmentId: 'media-1' } } },
        },
      });
      attachmentResolvers[subscriptionFirst ? 1 : 0]?.(
        new Response(Uint8Array.from([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        }),
      );
      await expect(page).resolves.toMatchObject({
        events: [
          {
            data: {
              sessionUpdate: 'user_message_chunk',
              content: {
                type: 'image',
                data: 'AQID',
                mimeType: 'image/png',
                attachmentId: 'media-1',
              },
            },
          },
        ],
      });
      await iterator.return(undefined);
    },
  );

  // 【補足】画像が恒久的に取得できない（410 Gone）場合、リプレイ内の画像を
  // 「[Attachment is no longer available]」というテキストのプレースホルダーに置き換えて、UI で欠落が分かるようにすることを検証する。
  // private メソッド hydrateBlock を直接呼び、失敗結果はキャッシュされず再度取得を試みる（計 2 回）ことも確認している。
  it('keeps a visible placeholder when replay media is unavailable', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/load')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
          clientId: 'client-1',
          compactedReplay: [
            {
              id: 1,
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'user_message_chunk',
                content: {
                  type: 'image',
                  attachmentId: 'missing-media',
                  mimeType: 'image/png',
                  size: 3,
                },
              },
            },
          ],
        });
      }
      if (req.url.endsWith('/session/s-1/attachments/missing-media')) {
        return jsonResponse(410, { error: 'gone' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.load(client, 's-1');

    expect(session.replaySnapshot.compactedReplay[0]?.data).toEqual({
      sessionUpdate: 'user_message_chunk',
      content: {
        type: 'text',
        text: '[Attachment is no longer available]',
      },
    });
    const hydrateBlock = (
      session as unknown as {
        hydrateBlock(block: unknown): Promise<unknown>;
      }
    ).hydrateBlock.bind(session);
    await hydrateBlock({
      type: 'image',
      attachmentId: 'missing-media',
      mimeType: 'image/png',
      size: 3,
    });
    expect(
      calls.filter((call) => call.url.endsWith('/attachments/missing-media')),
    ).toHaveLength(2);
  });

  // 【補足】一時的な失敗（500）の場合はプレースホルダーに置き換えず、参照（attachmentId）をそのまま残して、
  // 後のハイドレーション（ここでは transcript ページ取得）で再試行できることを検証する。
  // 対象は通常の session_update と、ターン途中に注入されたメッセージ（mid_turn_message_injected）の両方。
  it('keeps replay attachment references retryable after a transient media failure', async () => {
    let mediaRequests = 0;
    const reference = {
      type: 'image',
      attachmentId: 'flaky-media',
      mimeType: 'image/png',
      size: 3,
    };
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/load')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
          clientId: 'client-1',
          compactedReplay: [
            {
              id: 1,
              v: 1,
              type: 'session_update',
              data: {
                update: {
                  sessionUpdate: 'user_message_chunk',
                  content: reference,
                },
              },
            },
            {
              id: 2,
              v: 1,
              type: 'mid_turn_message_injected',
              data: {
                sessionId: 's-1',
                messages: [''],
                items: [{ content: [reference] }],
              },
            },
          ],
        });
      }
      if (req.url.endsWith('/session/s-1/attachments/flaky-media')) {
        mediaRequests += 1;
        if (mediaRequests === 1) {
          return jsonResponse(500, { error: 'boom' });
        }
        return new Response(Uint8Array.from([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      if (req.url.endsWith('/session/s-1/transcript')) {
        return jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          hasMore: false,
          events: [
            {
              v: 1,
              type: 'session_update',
              data: {
                sessionUpdate: 'user_message_chunk',
                content: reference,
              },
            },
          ],
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.load(client, 's-1');

    // A transient failure must keep the reference (and its attachmentId) in the
    // snapshot so a later hydration pass can retry instead of pinning the
    // permanent placeholder for the client's lifetime.
    // 日本語
    // 一時的な失敗では、参照（とその attachmentId）をスナップショットに残しておく必要がある。
    // そうしないと後のハイドレーション処理で再試行できず、クライアントが生きている間ずっと
    // 「利用不可」のプレースホルダーが固定されてしまう。
    expect(session.replaySnapshot.compactedReplay[0]?.data).toEqual({
      update: { sessionUpdate: 'user_message_chunk', content: reference },
    });
    expect(session.replaySnapshot.compactedReplay[1]?.data).toMatchObject({
      items: [{ content: [reference] }],
    });
    expect(
      calls.filter((call) => call.url.endsWith('/attachments/flaky-media')),
    ).toHaveLength(1);

    const page = await session.getTranscriptPage();
    expect(page.events[0]?.data).toEqual({
      sessionUpdate: 'user_message_chunk',
      content: {
        type: 'image',
        data: 'AQID',
        mimeType: 'image/png',
        attachmentId: 'flaky-media',
      },
    });
    expect(
      calls.filter((call) => call.url.endsWith('/attachments/flaky-media')),
    ).toHaveLength(2);
  });

  // 【補足】画像キャッシュが合計バイト数の上限（MAX_ATTACHMENT_CACHE_BYTES = 32 MiB）を超えたら、
  // 最も長く使われていないもの（LRU: least-recently-used）から追い出すことを検証する。
  // size を 8 MiB と申告した画像で手順を組んでいる:
  // 1. media-0〜3 を取得（合計 32 MiB でちょうど上限）。
  // 2. media-0 に再アクセス（キャッシュヒット。media-0 が「最近使った」側に移る）。
  // 3. media-4 を追加 → 上限超過で LRU の media-1 が追い出される。
  // 4. media-1 に再アクセス → 再取得が発生（計 2 回）。media-0 は 1 回の取得のまま。
  // 上限が無いと長いセッションで画像がメモリを圧迫し続けるため、この制御が必要。
  it('evicts least-recently-used media when the cache byte cap is exceeded', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.includes('/session/s-1/attachments/')) {
        return new Response(Uint8Array.from([1]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });
    const hydrateBlock = (
      session as unknown as {
        hydrateBlock(block: unknown): Promise<unknown>;
      }
    ).hydrateBlock.bind(session);

    for (let index = 0; index < 4; index += 1) {
      await hydrateBlock({
        type: 'image',
        attachmentId: `media-${index}`,
        mimeType: 'image/png',
        size: 8 * 1024 * 1024,
      });
    }
    await hydrateBlock({
      type: 'image',
      attachmentId: 'media-0',
      mimeType: 'image/png',
      size: 8 * 1024 * 1024,
    });
    await hydrateBlock({
      type: 'image',
      attachmentId: 'media-4',
      mimeType: 'image/png',
      size: 8 * 1024 * 1024,
    });
    await hydrateBlock({
      type: 'image',
      attachmentId: 'media-1',
      mimeType: 'image/png',
      size: 8 * 1024 * 1024,
    });

    expect(
      calls.filter((call) => call.url.endsWith('/attachments/media-0')),
    ).toHaveLength(1);
    expect(
      calls.filter((call) => call.url.endsWith('/attachments/media-1')),
    ).toHaveLength(2);
  });

  // 【補足】大きな添付（ここでは 524289 バイト = 1 チャンク 512 KiB を 1 バイト超える）をチャンク分割でアップロードする際、
  // clientId 無効（invalid_client_id）からの自己修復（resume で再登録して再試行）は
  // 「アップロード枠の確保（POST /attachment-uploads）」の時点でだけ行うことを検証する。
  // - 'create' で失敗: まだ何も確保していないので、resume で新しい clientId（client-2）を取得し、再試行して成功する。
  // - 'chunk' で失敗: 既にアップロード枠が確保済みで、別 clientId で続きを送ると整合が取れなくなるため、
  //   再登録せず DaemonAttachmentUploadError で失敗させる。
  // `as const` を付けると配列要素が 'create' | 'chunk' のリテラル型になり、failureAt の型が絞り込まれる。
  it.each(['create', 'chunk'] as const)(
    'repairs identity only before chunk upload allocation (%s)',
    async (failureAt) => {
      let rejected = false;
      const size = 524289;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/capabilities'))
          return jsonResponse(200, {
            features: ['session_attachment_chunk_upload'],
          });
        if (req.url.endsWith('/resume'))
          return jsonResponse(200, {
            sessionId: 's-1',
            workspaceCwd: '/work/a',
            attached: true,
            clientId: 'client-2',
            state: {},
          });
        if (
          !rejected &&
          ((failureAt === 'create' &&
            req.url.endsWith('/attachment-uploads')) ||
            (failureAt === 'chunk' && req.url.includes('/chunks?')))
        ) {
          rejected = true;
          return jsonResponse(400, { code: 'invalid_client_id' });
        }
        if (req.url.endsWith('/attachment-uploads'))
          return jsonResponse(201, {
            uploadId: '12345678-1234-4234-8234-123456789abc',
          });
        if (req.url.includes('/chunks?'))
          return jsonResponse(200, {
            offset: Math.min(
              Number(new URL(req.url).searchParams.get('offset')) + 524288,
              size,
            ),
          });
        if (req.method === 'DELETE') return new Response(null, { status: 204 });
        return jsonResponse(200, {
          type: 'resource',
          attachmentId: 'test.bin',
          mimeType: 'application/octet-stream',
          size,
        });
      });
      const session = new DaemonSessionClient({
        client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
        session: {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
        },
      });
      const upload = session.uploadAttachment(
        new Blob([new Uint8Array(size)]),
        'test.bin',
        'application/octet-stream',
      );
      if (failureAt === 'create') {
        await expect(upload).resolves.toMatchObject({ size });
        expect(
          calls.filter((call) => call.url.endsWith('/resume')),
        ).toHaveLength(1);
        expect(session.clientId).toBe('client-2');
      } else {
        await expect(upload).rejects.toBeInstanceOf(
          DaemonAttachmentUploadError,
        );
        expect(
          calls.filter((call) => call.url.endsWith('/resume')),
        ).toHaveLength(0);
      }
    },
  );

  // 【補足】添付アップロードが POST /session/:id/attachments を使い、ファイル名はヘッダーではなく
  // クエリパラメーター name に URL エンコードして送る（日本語・中国語などの非 ASCII 名も安全に送れる）ことを検証する。
  // HTTP ヘッダーは基本的に ASCII しか使えないため、名前をヘッダーに入れると文字化けや拒否の原因になる。
  it('uploads session attachment through the authenticated session route', async () => {
    const reference = {
      type: 'image' as const,
      attachmentId: 'media-1',
      mimeType: 'image/png',
      size: 3,
    };
    const { fetch, calls } = recordingFetch((req) =>
      req.method === 'POST'
        ? jsonResponse(201, reference)
        : jsonResponse(500, { error: `unexpected ${req.url}` }),
    );
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(
      session.uploadAttachment(
        new Blob([Uint8Array.of(1, 2, 3)]),
        'image 你好.png',
        'image/png',
      ),
    ).resolves.toEqual(reference);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      headers: expect.objectContaining({
        'content-type': 'image/png',
        'x-qwen-client-id': 'client-1',
      }),
    });
    expect(calls[0]?.headers).not.toHaveProperty('x-qwen-attachment-name');
    expect(calls[0]?.url).toBe(
      'http://daemon/session/s-1/attachments?name=image%20%E4%BD%A0%E5%A5%BD.png',
    );
  });

  // 【補足】添付の削除が DELETE /session/:id/attachments/:attachmentId に clientId 付きで送られ、
  // removed: true を boolean として返すことを検証する。
  it('removes session attachment through the authenticated session route', async () => {
    const { fetch, calls } = recordingFetch((req) =>
      req.method === 'DELETE'
        ? jsonResponse(200, { removed: true })
        : jsonResponse(500, { error: `unexpected ${req.url}` }),
    );
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.removeAttachment('media-1')).resolves.toBe(true);
    expect(calls[0]).toMatchObject({
      method: 'DELETE',
      headers: expect.objectContaining({ 'x-qwen-client-id': 'client-1' }),
    });
    expect(calls[0]?.url).toContain('/session/s-1/attachments/media-1');
  });

  // 【補足】添付を削除したら、キャッシュ済みの画像データも破棄することを検証する。
  // 削除後に同じ参照をハイドレーションすると、キャッシュを使わず再取得し（404）、プレースホルダーになる。
  // キャッシュを残すと、削除済みの画像が表示され続けてしまう。
  it('evicts a hydrated image after its attachment is removed', async () => {
    let removed = false;
    const { fetch, calls } = recordingFetch((req) => {
      if (req.method === 'DELETE') {
        removed = true;
        return jsonResponse(200, { removed: true });
      }
      if (req.method === 'GET' && !removed) {
        return new Response(Uint8Array.of(1, 2, 3), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return jsonResponse(404, { error: 'not found' });
    });
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });
    const hydrateBlock = (
      session as unknown as {
        hydrateBlock(block: unknown): Promise<unknown>;
      }
    ).hydrateBlock.bind(session);
    const reference = {
      type: 'image',
      attachmentId: 'media-1',
      mimeType: 'image/png',
      size: 3,
    };

    await expect(hydrateBlock(reference)).resolves.toMatchObject({
      type: 'image',
      data: 'AQID',
    });
    await expect(session.removeAttachment('media-1')).resolves.toBe(true);
    await expect(hydrateBlock(reference)).resolves.toEqual({
      type: 'text',
      text: '[Attachment is no longer available]',
    });
    expect(calls.filter((call) => call.method === 'GET')).toHaveLength(2);
  });

  // 【補足】readAttachment() が GET でバイナリを取得し、base64（'aGVsbG8=' = "hello"）と MIME タイプの組で返すことを検証する。
  it('reads session attachments through the authenticated media route', async () => {
    const { fetch, calls } = recordingFetch((req) =>
      req.method === 'GET'
        ? new Response('hello', {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          })
        : jsonResponse(500, { error: `unexpected ${req.url}` }),
    );
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.readAttachment('attachment-1')).resolves.toEqual({
      data: 'aGVsbG8=',
      mimeType: 'text/plain',
    });
    expect(calls[0]).toMatchObject({
      method: 'GET',
      headers: expect.objectContaining({ 'x-qwen-client-id': 'client-1' }),
    });
    expect(calls[0]?.url).toContain('/session/s-1/attachments/attachment-1');
  });

  // 【補足】load 応答の hasActivePrompt と backgroundTurn（ユーザー入力ではなくバックグラウンドタスク等から自動で始まったターン）
  // を保持することを検証する。replayDegraded が応答に無い場合は false（信頼できるスナップショット）とみなす。
  it('loads restored prompt activity from hasActivePrompt responses', async () => {
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/load')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: {},
          hasActivePrompt: true,
          backgroundTurn: {
            turnId: 'auto-1',
            taskId: 'task-1',
            kind: 'agent',
            startedAt: 100,
          },
          compactedReplay: [],
          liveJournal: [],
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.load(client, 's-1', {
      workspaceCwd: '/work/a',
    });

    expect(session.hasActivePrompt).toBe(true);
    expect(session.backgroundTurn).toEqual({
      turnId: 'auto-1',
      taskId: 'task-1',
      kind: 'agent',
      startedAt: 100,
    });
    // Absent on the response → defaults to a trustworthy snapshot.
    // 応答に無い場合 → 信頼できるスナップショット（false）として扱う。
    expect(session.replayDegraded).toBe(false);
  });

  // 【補足】hasRunningBackgroundTasks（バックグラウンドタスクが実行中か）を、hasActivePrompt とは独立に
  // true / false / 未指定（undefined のまま）の 3 通りでそのまま保持することを検証する。
  // 未指定を false に丸めないのは、「古いデーモンで不明」と「実行中でない」を区別するため。
  it.each([true, false, undefined])(
    'preserves background task activity %s independently of prompt activity',
    async (hasRunningBackgroundTasks) => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: {},
          hasActivePrompt: false,
          ...(hasRunningBackgroundTasks === undefined
            ? {}
            : { hasRunningBackgroundTasks }),
          compactedReplay: [],
          liveJournal: [],
        }),
      );
      const session = await DaemonSessionClient.load(
        new DaemonClient({ baseUrl: 'http://daemon', fetch }),
        's-1',
        { workspaceCwd: '/work/a' },
      );
      expect(session.hasRunningBackgroundTasks).toBe(hasRunningBackgroundTasks);
      expect(session.hasActivePrompt).toBe(false);
    },
  );

  // 【補足】backgroundTurn の形式が不正（startedAt が数値でない）なら、無理に使わず undefined として無視することを検証する。
  // サーバー側の不正データで UI が壊れないようにするための防御。
  it('ignores malformed background metadata in a load snapshot', async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
        state: {},
        hasActivePrompt: false,
        backgroundTurn: {
          turnId: 'auto',
          taskId: 'task',
          kind: 'agent',
          startedAt: 'invalid',
        },
        compactedReplay: [],
        liveJournal: [],
      }),
    );
    const session = await DaemonSessionClient.load(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      's-1',
      { workspaceCwd: '/work/a' },
    );
    expect(session.backgroundTurn).toBeUndefined();
  });

  // 【補足】load 応答の replayDegraded: true（リプレイが劣化している＝一部情報が欠けている可能性）を公開することを検証する。
  it('surfaces replayDegraded from the load response', async () => {
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/load')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: {},
          compactedReplay: [],
          liveJournal: [],
          replayDegraded: true,
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.load(client, 's-1', {
      workspaceCwd: '/work/a',
    });

    expect(session.replayDegraded).toBe(true);
  });

  // 【補足】復元時に応答に含まれる artifacts（セッションで作られた成果物一覧）を、
  // ワークスペース版 load/resume と standalone 版 load/resume の 4 経路すべてで restoredArtifacts として公開することを検証する。
  it('surfaces restoredArtifacts from workspace load/resume and standalone load/resume', async () => {
    const artifacts = [{ id: 'a1', title: 'T' }];
    const payload = (standalone: boolean) => ({
      sessionId: 's-1',
      workspaceCwd: '/work/a',
      attached: true,
      clientId: 'client-1',
      state: {},
      compactedReplay: [],
      liveJournal: [],
      artifacts,
      ...(standalone
        ? {
            sourceType: 'standalone',
            context: { kind: 'standalone' },
            projectlessOutputDirectory: '/conversations/example',
            workingDirectory: { state: 'ready' },
          }
        : {}),
    });
    const makeClient = (standalone: boolean) => {
      const { fetch } = recordingFetch((req) => {
        if (req.url.endsWith('/capabilities'))
          return jsonResponse(200, { features: ['standalone_sessions_v1'] });
        return jsonResponse(200, payload(standalone));
      });
      return new DaemonClient({ baseUrl: 'http://daemon', fetch });
    };

    const ws = await DaemonSessionClient.load(makeClient(false), 's-1', {
      workspaceCwd: '/work/a',
    });
    expect(ws.restoredArtifacts).toEqual(artifacts);
    const wr = await DaemonSessionClient.resume(makeClient(false), 's-1', {
      workspaceCwd: '/work/a',
    });
    expect(wr.restoredArtifacts).toEqual(artifacts);
    const ls = await DaemonSessionClient.loadStandalone(
      makeClient(true),
      's-1',
    );
    expect(ls.restoredArtifacts).toEqual(artifacts);
    const rs = await DaemonSessionClient.resumeStandalone(
      makeClient(true),
      's-1',
    );
    expect(rs.restoredArtifacts).toEqual(artifacts);
  });

  // 【補足】任意フィールド replayProjectionWatermark（リプレイの投影がどのイベント ID まで反映済みかを示す値）を、
  // ワークスペース版・standalone 版の両 load で、undefined / 0 / 7 のいずれもそのまま保持することを検証する。
  // 0 を「値なし」と誤判定しないこと、また session メタデータ側には混入させないことも確認する。
  // client.dispose() はループごとにクライアントを破棄して、リソースを残さないため。
  it.each([undefined, 0, 7])(
    'preserves optional replay projection watermark %s for both load factories',
    async (watermark) => {
      const sessionId = '550e8400-e29b-41d4-a716-446655440000';
      for (const standalone of [false, true]) {
        const { fetch } = recordingFetch((req) => {
          if (req.url.endsWith('/capabilities'))
            return jsonResponse(200, { features: ['standalone_sessions_v1'] });
          return jsonResponse(200, {
            sessionId,
            workspaceCwd: '/work/a',
            attached: true,
            clientId: 'client-1',
            state: {},
            compactedReplay: [],
            liveJournal: [],
            lastEventId: 10,
            eventEpoch: 'epoch',
            ...(watermark === undefined
              ? {}
              : { replayProjectionWatermark: watermark }),
            ...(standalone
              ? {
                  sourceType: 'standalone',
                  context: { kind: 'standalone' },
                  projectlessOutputDirectory: '/conversations/example',
                  workingDirectory: { state: 'ready' },
                }
              : {}),
          });
        });
        const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
        const session = standalone
          ? await DaemonSessionClient.loadStandalone(client, sessionId)
          : await DaemonSessionClient.load(client, sessionId, {
              workspaceCwd: '/work/a',
            });
        expect(session.replayProjectionWatermark).toBe(watermark);
        expect(session.session).not.toHaveProperty('replayProjectionWatermark');
        client.dispose();
      }
    },
  );

  // 【補足】応答に liveJournal が無く partial: true / replayError がある場合、
  // スナップショットが不完全（replaySnapshotComplete: false）として報告されることを検証する。
  // UI はこれを見て「履歴の一部を読めなかった」旨を表示できる。
  it('reports incomplete and partial load replay snapshots', async () => {
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/load')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: {},
          compactedReplay: [],
          partial: true,
          replayError: 'journal read failed',
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.load(client, 's-1');

    expect(session.replaySnapshotComplete).toBe(false);
    expect(session.replayPartial).toBe(true);
    expect(session.replayError).toBe('journal read failed');
  });

  // 【補足】resume()（履歴を受け取らずに再開）では、リプレイスナップショットは空で不完全扱い（replaySnapshotComplete: false）だが、
  // 応答の lastEventId: 99 を再開位置にして購読時に Last-Event-ID: 99 を送ることを検証する。
  it('resumes an existing daemon session using server watermark', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: { modes: null },
          hasActivePrompt: true,
          lastEventId: 99,
        });
      }
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return sseResponse('');
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.resume(client, 's-1');

    expect(session.attached).toBe(true);
    expect(session.clientId).toBe('client-1');
    expect(session.hasActivePrompt).toBe(true);
    expect(session.state).toEqual({ modes: null });
    expect(session.replaySnapshot.compactedReplay).toHaveLength(0);
    expect(session.replaySnapshot.liveJournal).toHaveLength(0);
    expect(session.replaySnapshotComplete).toBe(false);
    for await (const _event of session.events()) {
      /* empty */
    }
    expect(calls[1]?.headers['last-event-id']).toBe('99');
  });

  // 【補足】新規作成したセッション（attached: false）では、modelServiceId が無くても初回購読を Last-Event-ID: 0 から始め、
  // 作成直後に発生したイベント（MCP の予算超過警告など）も受け取れることを検証する。経緯は本体内のコメント参照。
  it('replays from id 0 on freshly-created sessions so startup-window guardrail events are observable (codex review fix #1)', async () => {
    // Codex review round 2, finding #1: PR 14b's
    // `mcp_budget_warning` / `mcp_child_refused_batch` events fire
    // during the child's `newSession` handler and are buffered on
    // `BridgeClient.earlyEvents` until `byId.set(sessionId, entry)`
    // runs. The bridge drains them onto the per-session bus before
    // `spawnOrAttach` returns, so they live in the replay ring with
    // ids — but the SDK's old default of `lastEventId: undefined`
    // started subscriptions live, so consumers never observed them.
    //
    // Fix: when `session.attached === false` (newly-created), seed
    // `Last-Event-ID: 0` to replay the startup-window events. The
    // existing `modelServiceId` carve-out still triggers seed for
    // re-attached sessions where attach-time switch events need to
    // replay.
    // 日本語
    // Codex レビュー 2 回目の指摘 #1: PR 14b で追加した mcp_budget_warning / mcp_child_refused_batch
    // イベントは、子プロセスの newSession ハンドラー実行中に発火し、byId.set(sessionId, entry) が
    // 実行されるまで BridgeClient.earlyEvents にバッファされる。ブリッジは spawnOrAttach が返る前に
    // それらをセッションごとのイベントバスへ流し込むので、ID 付きでリプレイ用リングバッファに入っている。
    // しかし SDK の旧デフォルト（lastEventId: undefined）では購読がライブ（最新から）で始まるため、
    // 利用者はこれらのイベントを一度も受け取れなかった。
    //
    // 修正: session.attached === false（新規作成）のときは Last-Event-ID: 0 を初期値にして、
    // 起動直後のイベントをリプレイする。既存の modelServiceId の特例は、接続時のモデル切り替えイベントを
    // リプレイする必要がある再アタッチ時にも引き続き初期値設定のきっかけになる。
    // 【補足】guardrail（ガードレール）イベント = MCP サーバー数の予算超過警告など、安全装置からの通知。
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
        });
      }
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return sseResponse('');
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.createOrAttach(client, {
      workspaceCwd: '/work/a',
      // No `modelServiceId` — the only signal that triggered seed
      // pre-fix. With the fix, `attached: false` alone is enough.
      // modelServiceId は指定しない。修正前はこれが初期値設定の唯一のきっかけだったが、
      // 修正後は attached: false だけで十分であることを確かめる。
    });

    for await (const _event of session.events()) {
      /* empty */
    }

    expect(session.attached).toBe(false);
    expect(new URL(calls[1]!.url).pathname).toBe('/session/s-1/events');
    expect(calls[1]?.headers['last-event-id']).toBe('0');
  });

  // 【補足】既存セッションへの接続（attached: true）で、modelServiceId などリプレイが必要な理由が無い場合は、
  // Last-Event-ID を付けずにライブ（現在以降のイベントのみ）で購読を始めることを検証する。
  // 不要に 0 からリプレイすると、既に表示済みの大量の履歴を再受信してしまう。
  it('starts live when createOrAttach has no model service replay need', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
        });
      }
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return sseResponse('');
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.createOrAttach(client, {
      workspaceCwd: '/work/a',
    });

    for await (const _event of session.events()) {
      /* empty */
    }

    expect(session.lastEventId).toBeUndefined();
    expect(new URL(calls[1]!.url).pathname).toBe('/session/s-1/events');
    expect(calls[1]?.headers['last-event-id']).toBeUndefined();
  });

  // 【補足】heartbeat()（クライアントの生存通知。デーモンは一定時間通知が無いクライアントを切断済みとみなす）が
  // POST /session/:id/heartbeat に clientId 付きで送られ、応答をそのまま返すことを検証する。
  // `1_700_000_000_002` の _ は数値の桁区切り（Java と同じ書き方）。
  it('forwards heartbeat through DaemonClient with the bound clientId', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 's-1',
        clientId: 'client-1',
        lastSeenAt: 1_700_000_000_002,
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });
    const result = await session.heartbeat();
    expect(result).toEqual({
      sessionId: 's-1',
      clientId: 'client-1',
      lastSeenAt: 1_700_000_000_002,
    });
    expect(calls[0]?.url).toBe('http://daemon/session/s-1/heartbeat');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  // 【補足】成果物（artifact）の一覧取得（GET）・追加（POST）・削除（DELETE）の 3 つが、それぞれ正しいメソッドと URL、
  // clientId で送られ、追加時のボディ {title, url} がそのまま JSON 化されることを検証する。
  it('forwards artifact helpers through DaemonClient with the bound clientId', async () => {
    const listEnvelope = {
      v: 1 as const,
      sessionId: 's-1',
      artifacts: [],
      generatedAt: '2026-07-01T00:00:00.000Z',
      limits: { maxArtifacts: 200 },
    };
    const mutationResult = {
      v: 1 as const,
      sessionId: 's-1',
      changes: [],
    };
    const { fetch, calls } = recordingFetch((req) => {
      if (
        req.method === 'GET' &&
        req.url === 'http://daemon/session/s-1/artifacts'
      ) {
        return jsonResponse(200, listEnvelope);
      }
      if (
        req.method === 'POST' &&
        req.url === 'http://daemon/session/s-1/artifacts'
      ) {
        return jsonResponse(200, mutationResult);
      }
      if (
        req.method === 'DELETE' &&
        req.url === 'http://daemon/session/s-1/artifacts/artifact-1'
      ) {
        return jsonResponse(200, mutationResult);
      }
      return jsonResponse(500, {
        error: `unexpected ${req.method} ${req.url}`,
      });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.artifacts()).resolves.toEqual(listEnvelope);
    await expect(
      session.addArtifact({
        title: 'Client report',
        url: 'https://example.com/report',
      }),
    ).resolves.toEqual(mutationResult);
    await expect(session.removeArtifact('artifact-1')).resolves.toEqual(
      mutationResult,
    );

    expect(calls.map((call) => call.headers['x-qwen-client-id'])).toEqual([
      'client-1',
      'client-1',
      'client-1',
    ]);
    expect(calls[1]?.body).toBe(
      JSON.stringify({
        title: 'Client report',
        url: 'https://example.com/report',
      }),
    );
  });

  // 【補足】recap()（これまでの作業内容の要約を LLM に生成させる API）が POST /session/:id/recap に送られ、
  // 呼び出し側の AbortSignal が同一オブジェクトのまま fetch に渡ることを検証する（長時間かかる生成を中断できるように）。
  it('forwards recap through DaemonClient with the bound clientId and signal', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        sessionId: 's-1',
        recap: 'Refactoring the auth flow. Next: run the integration tests.',
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });
    const ctrl = new AbortController();
    const result = await session.recap({ signal: ctrl.signal });
    expect(result).toEqual({
      sessionId: 's-1',
      recap: 'Refactoring the auth flow. Next: run the integration tests.',
    });
    expect(calls[0]?.url).toBe('http://daemon/session/s-1/recap');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    expect(calls[0]?.signal).toBe(ctrl.signal);
  });

  // 【補足】generateContent()（セッションのモデル設定を使った単発のテキスト生成。翻訳など）が
  // POST /session/:id/generate を SSE ストリームとして受け取り、イベントを 1 件ずつ yield することを検証する。
  it('forwards generation through DaemonClient with the bound clientId', async () => {
    const { fetch, calls } = recordingFetch(() =>
      sseResponse(
        'event: done\ndata: {"v":1,"type":"done","requestId":"r-1","model":"fast","modelSource":"fast","inputTokens":4,"outputTokens":2}\n\n',
      ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    const events = [];
    for await (const event of session.generateContent('Translate this')) {
      events.push(event);
    }

    expect(events).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://daemon/session/s-1/generate');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  // 【補足】保留中プロンプト（実行待ちキューにあるプロンプト）の一覧取得を検証する。
  // セッション ID に空白やスラッシュが含まれても encodeURIComponent でエンコード（%20, %2F）され、パスが壊れないことを確認する。
  it('forwards pending prompt list requests with encoded session id and clientId', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, {
        pendingPrompts: [
          {
            promptId: 'prompt-1',
            text: 'hello',
            state: 'queued',
            queuedAt: 1_700_000_000_000,
          },
        ],
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'session with/slash',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.getPendingPrompts()).resolves.toEqual({
      pendingPrompts: [
        {
          promptId: 'prompt-1',
          text: 'hello',
          state: 'queued',
          queuedAt: 1_700_000_000_000,
        },
      ],
    });
    expect(calls[0]?.url).toBe(
      'http://daemon/session/session%20with%2Fslash/pending-prompts',
    );
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  // 【補足】画像の添付参照が、保留中プロンプト一覧・ターン途中メッセージ（mid-turn message）一覧・SSE の
  // mid_turn_message_injected イベントのいずれでも base64 データに置き換えられる（ハイドレーション）ことを検証する。
  // mid-turn message とは、エージェントがターンを実行中にユーザーが追加で送るメッセージで、次の区切りで会話に注入される。
  it('hydrates attachment references in pending and mid-turn snapshots', async () => {
    const reference = {
      type: 'image' as const,
      attachmentId: 'media-1',
      mimeType: 'image/png',
      size: 3,
    };
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/pending-prompts')) {
        return jsonResponse(200, {
          pendingPrompts: [
            {
              promptId: 'prompt-1',
              text: 'look',
              state: 'queued',
              queuedAt: 1,
              content: [reference],
            },
          ],
        });
      }
      if (req.url.endsWith('/mid-turn-messages')) {
        return jsonResponse(200, {
          messages: [
            { messageId: 'mid-1', text: 'look', content: [reference] },
          ],
          settledMessageIds: [],
          promotedMessageIds: [],
        });
      }
      if (requestPathEndsWith(req, '/events')) {
        return sseResponse(
          `id: 1\nevent: mid_turn_message_injected\ndata: ${JSON.stringify({
            id: 1,
            v: 1,
            type: 'mid_turn_message_injected',
            data: {
              sessionId: 's-1',
              messages: ['look'],
              messageIds: ['mid-1'],
              items: [{ content: [reference] }],
            },
          })}\n\n`,
        );
      }
      if (req.url.endsWith('/attachments/media-1')) {
        return new Response(Uint8Array.of(1, 2, 3), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });
    const image = { type: 'image', data: 'AQID', mimeType: 'image/png' };

    await expect(session.getPendingPrompts()).resolves.toMatchObject({
      pendingPrompts: [{ content: [image] }],
    });
    await expect(session.getMidTurnMessages()).resolves.toMatchObject({
      messages: [{ content: [image] }],
    });
    const events = [];
    for await (const event of session.events()) events.push(event);
    expect(events).toMatchObject([
      {
        type: 'mid_turn_message_injected',
        data: { items: [{ content: [image] }] },
      },
    ]);
  });

  // 【補足】保留中プロンプトの削除で、セッション ID とプロンプト ID の両方が URL エンコードされ、
  // DELETE で送られることを検証する。removed: false（既に実行済みなどで削除できなかった）もそのまま返す。
  it('forwards pending prompt removals with encoded ids and clientId', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, { removed: false }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'session with/slash',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(
      session.removePendingPrompt('prompt with/slash'),
    ).resolves.toEqual({ removed: false });
    expect(calls[0]?.url).toBe(
      'http://daemon/session/session%20with%2Fslash/pending-prompts/prompt%20with%2Fslash',
    );
    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  // 【補足】ターン途中メッセージの追加で、呼び出し側が指定した安定 ID（messageId）と表示詳細度（eventDetailMode）をボディに含めることを検証する。
  // 安定 ID により、複数クライアント間や再送時に同じメッセージを識別できる。
  it('forwards stable mid-turn ids and the session clientId', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, { accepted: true, messageId: 'stable-1' }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'session with/slash',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(
      session.enqueueMidTurnMessage('shared message', {
        messageId: 'stable-1',
        eventDetailMode: 'summary',
      }),
    ).resolves.toEqual({ accepted: true, messageId: 'stable-1' });
    expect(calls[0]?.url).toBe(
      'http://daemon/session/session%20with%2Fslash/mid-turn-message',
    );
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      message: 'shared message',
      messageId: 'stable-1',
      eventDetailMode: 'summary',
    });
  });

  // 【補足】ターン途中メッセージのスナップショット（未注入・注入済み settled・通常プロンプトへ昇格 promoted の各 ID）を
  // GET で取得し、そのまま返すことを検証する。
  it('forwards the mid-turn snapshot query with session and client ids', async () => {
    const snapshot = {
      messages: [{ messageId: 'mid-1', text: 'shared message' }],
      settledMessageIds: ['mid-2'],
      promotedMessageIds: ['mid-3'],
    };
    const { fetch, calls } = recordingFetch(() => jsonResponse(200, snapshot));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'session with/slash',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.getMidTurnMessages()).resolves.toEqual(snapshot);
    expect(calls[0]?.url).toBe(
      'http://daemon/session/session%20with%2Fslash/mid-turn-messages',
    );
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  // 【補足】ターン途中メッセージの削除で、ID がエンコードされて DELETE で送られることを検証する。
  it('forwards mid-turn message removals with encoded ids and clientId', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, { removed: true }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'session with/slash',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(
      session.removeMidTurnMessage('message with/slash'),
    ).resolves.toEqual({ removed: true });
    expect(calls[0]?.url).toBe(
      'http://daemon/session/session%20with%2Fslash/mid-turn-messages/message%20with%2Fslash',
    );
    expect(calls[0]?.method).toBe('DELETE');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  // 【補足】キューにあるターン途中メッセージを「今すぐ送る」（次の区切りを待たずに注入を要求する）API が
  // POST .../mid-turn-messages/send-now に送られることを検証する。
  it('forwards send-now for queued mid-turn messages with clientId', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(200, { requested: false }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'session with/slash',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    await expect(session.sendMidTurnMessagesNow()).resolves.toEqual({
      requested: false,
    });
    expect(calls[0]?.url).toBe(
      'http://daemon/session/session%20with%2Fslash/mid-turn-messages/send-now',
    );
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers['x-qwen-client-id']).toBe('client-1');
  });

  // 【補足】保留中プロンプト API の HTTP エラー（404）が、DaemonClient のエラー（status を持つ DaemonHttpError）として
  // reject されることを検証する。clientId を持たないセッションでも動作する。
  it('maps pending prompt HTTP failures through DaemonClient errors', async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse(404, { error: 'not found' }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    await expect(session.getPendingPrompts()).rejects.toMatchObject({
      status: 404,
    });
    await expect(session.removePendingPrompt('p-1')).rejects.toMatchObject({
      status: 404,
    });
  });

  // 【補足】セッションに束縛された各種操作が、DaemonClient の対応メソッド経由で正しい URL に、
  // すべて同じ clientId 付きで送られることをまとめて検証する（呼び出し順の URL 一覧で確認）。
  // 対象: prompt（ブロッキング送信）/ setModel / setConfigOption / context / supportedCommands（スラッシュコマンド一覧）/
  // tasks / workflowTasks / lspStatus（LSP サーバー状態）/ resources（スキル・MCP サーバー）/ cancel /
  // respondToPermission（ツール実行許可への応答。プロセス全体の /permission ルート）/
  // respondToSessionPermission（セッション単位の許可応答）/ updateMetadata / close（DELETE /session/:id）。
  // prompt に渡した AbortSignal がそのまま fetch に渡ることと、setConfigOption の persist: true がボディに入ることも確認する。
  it('forwards session-scoped operations through DaemonClient', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/prompt')) {
        return jsonResponse(200, { stopReason: 'end_turn' });
      }
      if (req.url.endsWith('/session/s-1/model')) {
        return jsonResponse(200, { modelId: 'qwen3-coder' });
      }
      if (req.url.endsWith('/session/s-1/config-option')) {
        return jsonResponse(200, { configOptions: [], persisted: true });
      }
      if (req.url.endsWith('/session/s-1/context')) {
        return jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          state: { models: { currentModelId: 'qwen3-coder' } },
        });
      }
      if (req.url.endsWith('/session/s-1/supported-commands')) {
        return jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          availableCommands: [
            {
              name: 'init',
              description: 'Initialize',
              input: null,
            },
          ],
          availableSkills: ['review'],
        });
      }
      if (
        req.url.endsWith('/session/s-1/tasks') ||
        req.url.endsWith('/session/s-1/tasks?includeWorkflows=true')
      ) {
        return jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          now: 1_700_000_000_000,
          tasks: [],
        });
      }
      if (req.url.endsWith('/session/s-1/lsp')) {
        return jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          enabled: false,
          configuredServers: 0,
          readyServers: 0,
          failedServers: 0,
          inProgressServers: 0,
          notStartedServers: 0,
          servers: [],
        });
      }
      if (req.url.endsWith('/session/s-1/resources')) {
        return jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          skills: {
            v: 1,
            workspaceCwd: '/work/a',
            initialized: true,
            skills: [],
          },
          mcp: {
            v: 1,
            workspaceCwd: '/work/a',
            initialized: true,
            servers: [],
          },
        });
      }
      if (req.url.endsWith('/session/s-1/cancel')) {
        return new Response(null, { status: 204 });
      }
      if (req.url.endsWith('/permission/req-1')) {
        return jsonResponse(200, {});
      }
      if (req.url.endsWith('/session/s-1/permission/req-2')) {
        return jsonResponse(200, {});
      }
      if (req.method === 'DELETE' && req.url.endsWith('/session/s-1')) {
        return new Response(null, { status: 204 });
      }
      if (req.url.endsWith('/session/s-1/metadata')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          displayName: 'My Session',
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    const controller = new AbortController();
    await expect(
      session.prompt(
        { prompt: [{ type: 'text', text: 'hi' }] },
        controller.signal,
      ),
    ).resolves.toEqual({ stopReason: 'end_turn' });
    await expect(session.setModel('qwen3-coder')).resolves.toEqual({
      modelId: 'qwen3-coder',
    });
    await expect(
      session.setConfigOption('reasoning_effort', 'medium', { persist: true }),
    ).resolves.toEqual({ configOptions: [], persisted: true });
    await expect(session.context()).resolves.toEqual({
      v: 1,
      sessionId: 's-1',
      workspaceCwd: '/work/a',
      state: { models: { currentModelId: 'qwen3-coder' } },
    });
    await expect(session.supportedCommands()).resolves.toEqual({
      v: 1,
      sessionId: 's-1',
      availableCommands: [
        {
          name: 'init',
          description: 'Initialize',
          input: null,
        },
      ],
      availableSkills: ['review'],
    });
    await expect(session.tasks()).resolves.toEqual({
      v: 1,
      sessionId: 's-1',
      now: 1_700_000_000_000,
      tasks: [],
    });
    await expect(session.workflowTasks()).resolves.toEqual({
      v: 1,
      sessionId: 's-1',
      now: 1_700_000_000_000,
      tasks: [],
    });
    await expect(session.lspStatus()).resolves.toEqual({
      v: 1,
      sessionId: 's-1',
      workspaceCwd: '/work/a',
      enabled: false,
      configuredServers: 0,
      readyServers: 0,
      failedServers: 0,
      inProgressServers: 0,
      notStartedServers: 0,
      servers: [],
    });
    await expect(session.resources()).resolves.toMatchObject({
      sessionId: 's-1',
      workspaceCwd: '/work/a',
      skills: { initialized: true, skills: [] },
      mcp: { initialized: true, servers: [] },
    });
    await expect(session.cancel()).resolves.toBeUndefined();
    await expect(
      session.respondToPermission('req-1', {
        outcome: { outcome: 'selected', optionId: 'allow' },
      }),
    ).resolves.toBe(true);
    await expect(
      session.respondToSessionPermission('req-2', {
        outcome: { outcome: 'cancelled' },
      }),
    ).resolves.toBe(true);
    await expect(
      session.updateMetadata({ displayName: 'My Session' }),
    ).resolves.toEqual({ displayName: 'My Session' });
    await expect(session.close()).resolves.toBeUndefined();

    expect(calls.map((c) => c.url)).toEqual([
      'http://daemon/session/s-1/prompt',
      'http://daemon/session/s-1/model',
      'http://daemon/session/s-1/config-option',
      'http://daemon/session/s-1/context',
      'http://daemon/session/s-1/supported-commands',
      'http://daemon/session/s-1/tasks',
      'http://daemon/session/s-1/tasks?includeWorkflows=true',
      'http://daemon/session/s-1/lsp',
      'http://daemon/session/s-1/resources',
      'http://daemon/session/s-1/cancel',
      'http://daemon/permission/req-1',
      'http://daemon/session/s-1/permission/req-2',
      'http://daemon/session/s-1/metadata',
      'http://daemon/session/s-1',
    ]);
    expect(calls[0]?.signal).toBe(controller.signal);
    expect(JSON.parse(calls[2]!.body!)).toEqual({
      configId: 'reasoning_effort',
      value: 'medium',
      persist: true,
    });
    expect(calls.map((c) => c.headers['x-qwen-client-id'])).toEqual([
      'client-1',
      'client-1',
      'client-1',
      'client-1',
      'client-1',
      'client-1',
      'client-1',
      'client-1',
      'client-1',
      'client-1',
      'client-1',
      'client-1',
      'client-1',
      'client-1',
    ]);
  });

  // 【補足】SSE 購読中（購読モード）は prompt() が非ブロッキングで送信され（HTTP 202 で受理 → 完了は SSE の turn_complete で通知）、
  // 完了待ちのプロンプト数がクライアント側の上限（maxPendingPromptsPerSession: 1）に達したら、
  // 2 件目はサーバーに送らずローカルで DaemonPendingPromptLimitError として即座に失敗させることを検証する。
  // 手順:
  // 1. pendingSseResponse で終わらない SSE 購読を開始し、eventPump（バックグラウンドの消費ループ）で回し続ける。
  // 2. 1 件目を送信し、完了待ちリストに p-1 が入るまで待つ。
  // 3. 2 件目を送信 → 50ms 以内に上限エラーになり、/prompt への送信は 1 件のまま。
  // 4. finally で turn_complete を流して 1 件目を完了させ、購読・中断を後片付けする（テスト間でリソースを残さない）。
  // Promise.race は「先に決着した方」を返すので、タイムアウトしたら 'timed-out' になり、テストが失敗する仕組み。
  it('rejects locally in subscription mode when pending prompts reach the cap', async () => {
    let eventsController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    const encoder = new TextEncoder();
    const { fetch, calls } = recordingFetch((req) => {
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return pendingSseResponse(
          () => {},
          (controller) => {
            eventsController = controller;
          },
        );
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        return jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
      }
      if (req.url.endsWith('/session/s-1/cancel')) {
        return new Response(null, { status: 204 });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
      maxPendingPromptsPerSession: 1,
    });
    const eventsAbort = new AbortController();
    const eventPump = (async () => {
      for await (const _event of session.events({
        signal: eventsAbort.signal,
      })) {
        /* keep subscription active */
        // （購読を維持するためだけのループなので、受け取ったイベントは何もしない）
      }
    })().catch(() => {});

    await vi.waitFor(() => {
      expect(
        calls.filter((c) => requestPathEndsWith(c, '/events')),
      ).toHaveLength(1);
    });
    const first = session
      .prompt({ prompt: [{ type: 'text', text: 'first' }] })
      .catch((err: unknown) => err);
    await vi.waitFor(() => {
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(1);
    });
    await waitForPendingPrompt(session, 'p-1');

    const secondCtrl = new AbortController();
    const second = session
      .prompt({ prompt: [{ type: 'text', text: 'second' }] }, secondCtrl.signal)
      .catch((err: unknown) => err);
    try {
      const secondResult = await Promise.race<unknown>([
        second,
        new Promise((resolve) => setTimeout(() => resolve('timed-out'), 50)),
      ]);
      expect(secondResult).toBeInstanceOf(DaemonPendingPromptLimitError);
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(1);
    } finally {
      eventsController?.enqueue(encoder.encode(turnCompleteFrame('p-1')));
      eventsController?.close();
      secondCtrl.abort();
      eventsAbort.abort();
      await first;
      await second;
      await eventPump;
    }
  });

  // 【補足】prompt() に渡した AbortSignal による中断（機械的な中断: クライアント側の都合で待つのをやめた）と、
  // その後のユーザーによる明示的な cancel() を、別々のキャンセル要求として送ることを検証する。
  // - 中断時の /cancel ボディ: _meta['qwen.cancelReason'] = 'interrupted'（デーモンは「中断」と記録する）
  // - 明示的 cancel のボディ: {}（通常のユーザーキャンセル）
  // 1 回目の /cancel が完了していなくても、2 回目を合流（coalesce）させずに送る点がポイント。
  // 合流させると、ユーザーの明示的なキャンセル意図が「中断」として扱われてしまう。
  it('keeps a mechanical prompt abort separate from a later explicit cancel', async () => {
    let eventsController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    let resolveCancel!: (response: Response) => void;
    const cancelResponse = new Promise<Response>((resolve) => {
      resolveCancel = resolve;
    });
    const { fetch, calls } = recordingFetch((req) => {
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return pendingSseResponse(
          () => {},
          (controller) => {
            eventsController = controller;
          },
        );
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        return jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
      }
      if (req.url.endsWith('/session/s-1/cancel')) {
        return cancelResponse;
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });
    const eventsAbort = new AbortController();
    const eventPump = (async () => {
      for await (const _event of session.events({
        signal: eventsAbort.signal,
      })) {
        /* keep subscription active */
        // （購読を維持するためだけのループなので、受け取ったイベントは何もしない）
      }
    })().catch(() => {});

    await vi.waitFor(() => {
      expect(
        calls.filter((call) => requestPathEndsWith(call, '/events')),
      ).toHaveLength(1);
    });
    const promptAbort = new AbortController();
    const prompt = session
      .prompt(
        { prompt: [{ type: 'text', text: 'cancel me' }] },
        promptAbort.signal,
      )
      .catch((error: unknown) => error);
    await waitForPendingPrompt(session, 'p-1');

    promptAbort.abort();
    const explicitCancel = session.cancel();
    await vi.waitFor(() => {
      expect(calls.filter((call) => call.url.endsWith('/cancel'))).toHaveLength(
        2,
      );
    });

    expect(
      calls
        .filter((call) => call.url.endsWith('/cancel'))
        .map((call) => JSON.parse(call.body!)),
    ).toEqual([{ _meta: { 'qwen.cancelReason': 'interrupted' } }, {}]);
    resolveCancel(new Response(null, { status: 204 }));
    await explicitCancel;
    await prompt;
    eventsController?.close();
    eventsAbort.abort();
    await eventPump;
  });

  // 【補足】interrupt()（ライフサイクル都合の中断。例: クライアント終了時）と、その後の cancel() が
  // それぞれ独立したリクエスト（interrupted 理由付き / 理由なし）として送られることを検証する。
  // interrupt の応答を保留（release を呼ぶまで resolve しない）にしても cancel が待たされないことを確かめている。
  it('sends lifecycle interruption independently of a later user cancellation', async () => {
    let release!: () => void;
    const { fetch, calls } = recordingFetch((request) => {
      const body = JSON.parse(request.body ?? '{}');
      if (body._meta?.['qwen.cancelReason'] === 'interrupted') {
        return new Promise<Response>((resolve) => {
          release = () => resolve(new Response(null, { status: 204 }));
        });
      }
      return new Response(null, { status: 204 });
    });
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      session: { sessionId: 's-1', workspaceCwd: '/work/a', attached: true },
    });
    const interruption = session.interrupt();
    await session.cancel();
    expect(calls.map((request) => JSON.parse(request.body ?? '{}'))).toEqual([
      { _meta: { 'qwen.cancelReason': 'interrupted' } },
      {},
    ]);
    release();
    await interruption;
  });

  // 【補足】一方で、公開 API の cancel() が完了前に重ねて呼ばれた場合は、DaemonClient.cancel を 1 回だけ呼んで
  // 両方の呼び出しで同じ結果を共有する（合流: coalesce）ことを検証する。
  // vi.spyOn(...).mockImplementation で client.cancel を差し替え、呼び出し回数と引数（理由なし = undefined）を確認する。
  it('coalesces duplicate public cancellations with the existing request shape', async () => {
    const { fetch } = recordingFetch(() => new Response(null, { status: 204 }));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    let release!: () => void;
    const cancel = vi.spyOn(client, 'cancel').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const session = new DaemonSessionClient({
      client,
      session: { sessionId: 's-1', workspaceCwd: '/work/a', attached: true },
    });
    const first = session.cancel();
    const duplicate = session.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('s-1', undefined);
    release();
    await Promise.all([first, duplicate]);
  });

  // 【補足】購読モードでも、デーモンが 202 ではなく 200（ブロッキングで完了済み。古いデーモンなど）を返した場合は、
  // 完了待ちの枠（スロット）を即座に解放することを検証する。
  // 上限 1 でも 2 件目が送信できれば、1 件目の枠が解放されている。解放し忘れると以後のプロンプトがすべて上限エラーになる。
  it('releases a subscription prompt slot after a non-202 result', async () => {
    let eventsController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    const eventsAbort = new AbortController();
    const { fetch, calls } = recordingFetch((req) => {
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return pendingSseResponse(
          () => {},
          (controller) => {
            eventsController = controller;
          },
        );
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        return jsonResponse(200, { stopReason: 'end_turn' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
      maxPendingPromptsPerSession: 1,
    });
    const eventPump = (async () => {
      for await (const _event of session.events({
        signal: eventsAbort.signal,
      })) {
        /* keep subscription active */
        // （購読を維持するためだけのループなので、受け取ったイベントは何もしない）
      }
    })().catch(() => {});

    await vi.waitFor(() => {
      expect(
        calls.filter((c) => requestPathEndsWith(c, '/events')),
      ).toHaveLength(1);
    });
    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'first' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' });
    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'second' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' });
    expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(2);

    eventsController?.close();
    eventsAbort.abort();
    await eventPump;
  });

  // 【補足】maxPendingPromptsPerSession に null / 0 / Infinity を指定すると上限が無効化され、
  // 完了待ちが何件あっても送信できることを検証する（normalizePendingPromptLimit の仕様）。
  it.each([[null], [0], [Infinity]])(
    'disables the subscription prompt cap for %s',
    async (maxPendingPromptsPerSession) => {
      let eventsController:
        | ReadableStreamDefaultController<Uint8Array>
        | undefined;
      let nextPromptId = 0;
      const encoder = new TextEncoder();
      const { fetch, calls } = recordingFetch((req) => {
        if (requestPathEndsWith(req, '/session/s-1/events')) {
          return pendingSseResponse(
            () => {},
            (controller) => {
              eventsController = controller;
            },
          );
        }
        if (req.url.endsWith('/session/s-1/prompt')) {
          nextPromptId += 1;
          return jsonResponse(202, {
            promptId: `p-${nextPromptId}`,
            lastEventId: 0,
          });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
      const session = new DaemonSessionClient({
        client,
        session: {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
        },
        maxPendingPromptsPerSession,
      });
      const eventsAbort = new AbortController();
      const eventPump = (async () => {
        for await (const _event of session.events({
          signal: eventsAbort.signal,
        })) {
          /* keep subscription active */
          // （購読を維持するためだけのループなので、受け取ったイベントは何もしない）
        }
      })().catch(() => {});

      await vi.waitFor(() => {
        expect(
          calls.filter((c) => requestPathEndsWith(c, '/events')),
        ).toHaveLength(1);
      });
      const first = session.prompt({
        prompt: [{ type: 'text', text: 'first' }],
      });
      const second = session.prompt({
        prompt: [{ type: 'text', text: 'second' }],
      });
      await vi.waitFor(() => {
        expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(2);
      });
      await waitForPendingPrompt(session, 'p-1');
      await waitForPendingPrompt(session, 'p-2');
      eventsController!.enqueue(
        encoder.encode(turnCompleteFrame('p-1') + turnCompleteFrame('p-2')),
      );

      try {
        await expect(first).resolves.toEqual({ stopReason: 'end_turn' });
        await expect(second).resolves.toEqual({ stopReason: 'end_turn' });
      } finally {
        eventsController?.close();
        eventsAbort.abort();
        await eventPump;
      }
    },
  );

  // 【補足】既に abort 済みのシグナルで prompt() を呼ぶと、サーバーに送らず即 reject し、
  // 完了待ちの枠（上限 1）も消費しないことを検証する。その後の通常のプロンプトが上限エラーにならずに送れることで、
  // 枠が予約されたまま残っていない（リークしていない）ことを確かめている。
  it('does not reserve a subscription prompt slot for a pre-aborted signal', async () => {
    let eventsController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    const encoder = new TextEncoder();
    const { fetch, calls } = recordingFetch((req) => {
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              eventsController = controller;
              controller.enqueue(encoder.encode(': keepalive\n\n'));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        return jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
      }
      if (req.url.endsWith('/session/s-1/cancel')) {
        return new Response(null, { status: 204 });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
      maxPendingPromptsPerSession: 1,
    });
    const eventsAbort = new AbortController();
    const eventPump = (async () => {
      for await (const _event of session.events({
        signal: eventsAbort.signal,
      })) {
        /* keep subscription active */
        // （購読を維持するためだけのループなので、受け取ったイベントは何もしない）
      }
    })().catch(() => {});

    await vi.waitFor(() => {
      expect(
        calls.filter((c) => requestPathEndsWith(c, '/events')),
      ).toHaveLength(1);
    });
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      session.prompt(
        { prompt: [{ type: 'text', text: 'pre-aborted' }] },
        aborted.signal,
      ),
    ).rejects.toThrow();
    expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(0);

    const active = session
      .prompt({ prompt: [{ type: 'text', text: 'active' }] })
      .catch((err: unknown) => err);
    await vi.waitFor(() => {
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(1);
    });
    await waitForPendingPrompt(session, 'p-1');
    eventsController!.enqueue(encoder.encode(turnCompleteFrame('p-1')));

    try {
      await expect(active).resolves.toEqual({ stopReason: 'end_turn' });
    } finally {
      eventsController?.close();
      eventsAbort.abort();
      await eventPump;
    }
  });

  // 【補足】プロンプトの 202 受理応答が返る前に SSE ストリームが終了してしまった場合、
  // その後に受理されても turn_complete を受け取る手段が無いので、永久に待たず 'SSE stream ended' エラーで reject し、
  // 完了待ちリストにも残さないことを検証する。
  // 手順: /prompt の応答を保留 → SSE を close して購読ループ終了 → その後に 202 を返す → 50ms 以内にエラーになること。
  it('rejects an accepted subscription prompt if the event stream has ended', async () => {
    let eventsController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    let resolvePrompt: ((response: Response) => void) | undefined;
    const promptResponse = new Promise<Response>((resolve) => {
      resolvePrompt = resolve;
    });
    const encoder = new TextEncoder();
    const { fetch, calls } = recordingFetch((req) => {
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              eventsController = controller;
              controller.enqueue(encoder.encode(': keepalive\n\n'));
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        );
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        return promptResponse;
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
      maxPendingPromptsPerSession: 1,
    });
    const eventPump = (async () => {
      for await (const _event of session.events()) {
        /* keep subscription active */
        // （購読を維持するためだけのループなので、受け取ったイベントは何もしない）
      }
    })().catch(() => {});

    await vi.waitFor(() => {
      expect(
        calls.filter((c) => requestPathEndsWith(c, '/events')),
      ).toHaveLength(1);
    });
    const prompt = session
      .prompt({ prompt: [{ type: 'text', text: 'late accept' }] })
      .catch((err: unknown) => err);
    await vi.waitFor(() => {
      expect(calls.filter((c) => c.url.endsWith('/prompt'))).toHaveLength(1);
    });
    eventsController!.close();
    await eventPump;
    resolvePrompt!(jsonResponse(202, { promptId: 'p-1', lastEventId: 0 }));

    const result = await Promise.race<unknown>([
      prompt,
      new Promise((resolve) => setTimeout(() => resolve('timed-out'), 50)),
    ]);
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe('SSE stream ended');
    expect(pendingPromptIds(session)).toEqual([]);
  });

  // 【補足】submitPrompt() は受理応答（202: promptId と lastEventId）をそのまま返し、ターン完了を待たないことを検証する。
  // SSE 購読もしない（呼び出しは /prompt の 1 件のみ）。完了は呼び出し側が別途イベントで追跡する前提の API。
  it('submits prompts without waiting for turn completion', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/prompt')) {
        return jsonResponse(202, { promptId: 'p-1', lastEventId: 9 });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    await expect(
      session.submitPrompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).resolves.toEqual({ promptId: 'p-1', lastEventId: 9 });
    expect(calls.map((call) => call.url)).toEqual([
      'http://daemon/session/s-1/prompt',
    ]);
  });

  // 【補足】エラー時の扱いを検証する。
  // - 許可要求への応答で 404（既に他のクライアントが応答済み・タイムアウト済みなど「競合（race）に負けた」状態）は
  //   例外ではなく false を返す。複数クライアントが同時に応答し得るため、これは正常系の一つとして扱う。
  // - setModel の 404 や cancel の 500 は status 付きのエラーとして reject する。
  it('surfaces permission races and session operation failures', async () => {
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/permission/missing-req')) {
        return jsonResponse(404, { error: 'unknown request' });
      }
      if (req.url.endsWith('/session/s-1/model')) {
        return jsonResponse(404, { error: 'unknown session' });
      }
      if (req.url.endsWith('/session/s-1/cancel')) {
        return jsonResponse(500, { error: 'cancel failed' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    await expect(
      session.respondToPermission('missing-req', {
        outcome: { outcome: 'cancelled' },
      }),
    ).resolves.toBe(false);
    await expect(session.setModel('qwen3-coder')).rejects.toMatchObject({
      status: 404,
    });
    await expect(session.cancel()).rejects.toMatchObject({ status: 500 });
  });

  // 【補足】購読中に受け取ったイベント ID を記録し、次回の購読で Last-Event-ID として送ることを検証する。
  // ポイントは記録のタイミング: イベントを yield した直後ではなく、利用者が「次」を要求した時点（＝前のイベントの処理が終わった時点）で
  // lastEventId を進める。
  // - id 4 を受け取った直後: まだ undefined（処理完了前に進めると、途中で落ちたときにそのイベントを取りこぼす）
  // - id 5 を受け取った時点: 4 に進む
  // - ストリーム終了時: 5 に進む
  // 2 回目の購読は Last-Event-ID: 5 から再開する（1 回目は未設定なのでヘッダーなし）。
  it('tracks Last-Event-ID across event subscriptions', async () => {
    let eventCallCount = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (!requestPathEndsWith(req, '/session/s-1/events')) {
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      }
      eventCallCount++;
      if (eventCallCount === 1) {
        return sseResponse(
          'id: 4\nevent: session_update\ndata: {"id":4,"v":1,"type":"session_update","data":"a"}\n\n' +
            'id: 5\nevent: session_update\ndata: {"id":5,"v":1,"type":"session_update","data":"b"}\n\n',
        );
      }
      return sseResponse('');
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    const stream = session.events();
    const first = await stream.next();
    expect(first.value?.id).toBe(4);
    expect(session.lastEventId).toBeUndefined();

    const second = await stream.next();
    expect(second.value?.id).toBe(5);
    expect(session.lastEventId).toBe(4);

    await expect(stream.next()).resolves.toEqual({
      done: true,
      value: undefined,
    });
    expect(session.lastEventId).toBe(5);

    for await (const _event of session.events()) {
      /* empty */
    }

    expect(calls[0]?.headers['last-event-id']).toBeUndefined();
    expect(calls[1]?.headers['last-event-id']).toBe('5');
  });

  // 【補足】REST/SSE トランスポートでの「ストリームの系譜（lineage）」の追跡を検証する。
  // デーモンは受理した SSE ストリームに x-qwen-sse-stream-id を付けて返し、クライアントは再接続時に
  // connectReason=resume と previousStreamId（直前のストリーム ID）を送る。これによりデーモンは
  // 「同じ利用者の再接続」か「新規接続」かを区別し、接続数の管理や統計に使える。
  // 確認ポイント:
  // 1. 呼び出し側が渡した clientId / previousSseStreamId / onSseStreamAccepted（内部用オプション）は無視され、
  //    セッションの clientId と内部状態が使われる（なりすまし防止）。
  // 2. 1 回目: connectReason=initial、previousStreamId なし。
  // 3. 2 回目: resume + 1 回目のストリーム ID。
  // 4. 3 回目: 2 回目が古いデーモン（ID を返さない）に受理されたので、resume だが古い系譜（1 回目の ID）は送らない。
  it('tracks accepted REST stream state separately from adjacent lineage', async () => {
    const firstStreamId = '11111111-1111-4111-8111-111111111111';
    const callerAccepted = vi.fn();
    let eventCallCount = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (!requestPathEndsWith(req, '/session/s-1/events')) {
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      }
      eventCallCount += 1;
      const response = sseResponse('');
      if (eventCallCount === 1) {
        response.headers.set('x-qwen-sse-stream-id', firstStreamId);
      }
      return response;
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    for await (const _event of session.events({
      clientId: 'spoofed-client',
      previousSseStreamId: '22222222-2222-4222-8222-222222222222',
      onSseStreamAccepted: callerAccepted,
    } as unknown as DaemonSessionSubscribeOptions)) {
      /* empty */
    }
    for await (const _event of session.events()) {
      /* empty */
    }
    for await (const _event of session.events()) {
      /* empty */
    }

    const eventCalls = calls.filter((call) =>
      requestPathEndsWith(call, '/session/s-1/events'),
    );
    const firstUrl = new URL(eventCalls[0]!.url);
    const secondUrl = new URL(eventCalls[1]!.url);
    const thirdUrl = new URL(eventCalls[2]!.url);
    expect(eventCalls.map((call) => call.headers['x-qwen-client-id'])).toEqual([
      'client-1',
      'client-1',
      'client-1',
    ]);
    expect(firstUrl.searchParams.get('connectReason')).toBe('initial');
    expect(firstUrl.searchParams.has('previousStreamId')).toBe(false);
    expect(callerAccepted).not.toHaveBeenCalled();
    expect(secondUrl.searchParams.get('connectReason')).toBe('resume');
    expect(secondUrl.searchParams.get('previousStreamId')).toBe(firstStreamId);
    // The second handshake was accepted by an old daemon (no response id):
    // the next request remains a resume but must not claim stale lineage.
    // 日本語
    // 2 回目のハンドシェイクは古いデーモン（応答に ID なし）に受理された。そのため次のリクエストは
    // resume のままだが、古くなった系譜（1 回目のストリーム ID）を名乗ってはならない。
    expect(thirdUrl.searchParams.get('connectReason')).toBe('resume');
    expect(thirdUrl.searchParams.has('previousStreamId')).toBe(false);
  });

  // 【補足】呼び出し側（WebUI）が明示した接続理由 sseConnectReason（例: state_resync = 状態の再同期のための再接続）が、
  // クエリ connectReason としてそのまま送られることを検証する。デーモン側の接続統計・診断に使われる。
  it('forwards an explicit WebUI SSE connection reason', async () => {
    const { fetch, calls } = recordingFetch(() => sseResponse(''));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    for await (const _event of session.events({
      sseConnectReason: 'state_resync',
    })) {
      /* empty */
    }

    expect(new URL(calls[0]!.url).searchParams.get('connectReason')).toBe(
      'state_resync',
    );
  });

  // 【補足】トランスポート（通信方式）が REST/SSE から ACP（Agent Client Protocol over HTTP）に切り替わったら、
  // REST で受理されたストリームの系譜情報（previousSseStreamId）を引き継がないことを検証する。
  // ACP 側には REST のストリーム ID は意味を持たず、再び REST に戻ったときも古い ID を名乗ると誤った系譜になるため、
  // 切り替えのたびに connectReason は initial、previousSseStreamId は undefined に戻る。
  // ここでは DaemonTransport インターフェースを満たす手書きのモックで、type をテスト中に書き換えている
  // （`get type()` はゲッターなので、毎回最新の transportType を返す）。
  // `async *subscribeEvents` は非同期ジェネレーター関数、`yield* []` は何も yield せずに終了する書き方。
  it('clears accepted REST state across a switch to an ACP transport', async () => {
    let transportType: DaemonTransportType = 'rest';
    const subscribeCalls: DaemonTransportSubscribeOptions[] = [];
    const transport: DaemonTransport = {
      get type() {
        return transportType;
      },
      supportsReplay: true,
      connected: true,
      async fetch() {
        return jsonResponse(500, { error: 'unexpected fetch' });
      },
      async *subscribeEvents(_sessionId, opts) {
        subscribeCalls.push(opts);
        if (transportType === 'rest') {
          opts.onSseStreamAccepted?.('11111111-1111-4111-8111-111111111111');
        }
        yield* [];
      },
      dispose() {},
    };
    const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    for await (const _event of session.events()) {
      /* empty */
    }
    transportType = 'acp-http';
    for await (const _event of session.events()) {
      /* empty */
    }
    transportType = 'rest';
    for await (const _event of session.events()) {
      /* empty */
    }

    expect(subscribeCalls[0]?.sseConnectReason).toBe('initial');
    expect(subscribeCalls[1]?.sseConnectReason).toBe('initial');
    expect(subscribeCalls[1]?.previousSseStreamId).toBeUndefined();
    expect(subscribeCalls[1]?.onSseStreamAccepted).toBeTypeOf('function');
    expect(subscribeCalls[2]?.sseConnectReason).toBe('initial');
    expect(subscribeCalls[2]?.previousSseStreamId).toBeUndefined();
  });

  // 【補足】AutoReconnectTransport（接続断時に自動で再接続し、希望の方式が使えなければ REST にフォールバックするトランスポート）が、
  // 1 回の購読の途中で ACP から REST に切り替わった場合でも、REST の系譜情報を正しく記録することを検証する。
  // - 初期トランスポートは閉じた ACP（購読すると DaemonTransportClosedError）、ACP への再接続 factory も失敗する設定。
  // - そのため 1 回目の購読で REST にフォールバックし、そのストリーム ID（firstStreamId）を記録する。
  // - 2 回目の購読は resume + previousStreamId=firstStreamId で送られる。
  it('captures REST lineage when auto-reconnect falls back from ACP within one subscription', async () => {
    const firstStreamId = '11111111-1111-4111-8111-111111111111';
    const secondStreamId = '22222222-2222-4222-8222-222222222222';
    let restSubscriptions = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (!requestPathEndsWith(req, '/session/s-1/events')) {
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      }
      restSubscriptions += 1;
      const response = sseResponse('');
      response.headers.set(
        'x-qwen-sse-stream-id',
        restSubscriptions === 1 ? firstStreamId : secondStreamId,
      );
      return response;
    });
    const closedAcpTransport: DaemonTransport = {
      type: 'acp-http',
      supportsReplay: false,
      connected: false,
      async fetch() {
        throw new DaemonTransportClosedError();
      },
      async *subscribeEvents() {
        yield await Promise.reject(new DaemonTransportClosedError());
      },
      dispose() {},
    };
    const transport = new AutoReconnectTransport({
      baseUrl: 'http://daemon',
      fetch,
      preferredType: 'acp-http',
      initial: closedAcpTransport,
      factory: async () => {
        throw new Error('ACP reconnect unavailable');
      },
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
    });

    for await (const _event of session.events()) {
      /* empty */
    }
    for await (const _event of session.events()) {
      /* empty */
    }

    expect(transport.type).toBe('rest');
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.headers['x-qwen-client-id'])).toEqual([
      'client-1',
      'client-1',
    ]);
    const firstUrl = new URL(calls[0]!.url);
    const secondUrl = new URL(calls[1]!.url);
    expect(firstUrl.searchParams.get('connectReason')).toBe('initial');
    expect(firstUrl.searchParams.has('previousStreamId')).toBe(false);
    expect(secondUrl.searchParams.get('connectReason')).toBe('resume');
    expect(secondUrl.searchParams.get('previousStreamId')).toBe(firstStreamId);
  });

  // 【補足】load 応答の lastEventId と eventEpoch を初期値として、最初の購読で
  // Last-Event-ID: 42 と x-qwen-event-epoch: epoch-load を組で送ることを検証する。
  // デーモン側はエポックが現在の世代と異なれば「カーソルは無効」と判断して、全件リプレイなど安全な処理に切り替えられる。
  it('sends the load-seeded eventEpoch alongside the resume cursor (DAEMON-001)', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/load')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: false,
          clientId: 'client-1',
          state: {},
          lastEventId: 42,
          eventEpoch: 'epoch-load',
          compactedReplay: [],
          liveJournal: [],
        });
      }
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return sseResponse('');
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.load(client, 's-1', {
      workspaceCwd: '/work/a',
    });
    for await (const _event of session.events()) {
      /* empty */
    }

    expect(calls[1]?.headers['last-event-id']).toBe('42');
    expect(calls[1]?.headers['x-qwen-event-epoch']).toBe('epoch-load');
  });

  // 【補足】上と同様に、resume 応答の lastEventId / eventEpoch を組で送ることを検証する。
  it('sends the resume-seeded eventEpoch alongside the resume cursor (DAEMON-001)', async () => {
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-1',
          state: {},
          lastEventId: 99,
          eventEpoch: 'epoch-resume',
        });
      }
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return sseResponse('');
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });

    const session = await DaemonSessionClient.resume(client, 's-1');
    for await (const _event of session.events()) {
      /* empty */
    }

    expect(calls[1]?.headers['last-event-id']).toBe('99');
    expect(calls[1]?.headers['x-qwen-event-epoch']).toBe('epoch-resume');
  });

  // 【補足】SSE レスポンスヘッダー x-qwen-event-epoch からエポックを学習し、再接続時に記録したカーソル（Last-Event-ID）と組で送ることを検証する。
  it('learns the bus epoch from the response header and echoes it on reconnect (DAEMON-001)', async () => {
    let eventCallCount = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (!requestPathEndsWith(req, '/session/s-1/events')) {
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      }
      eventCallCount++;
      if (eventCallCount === 1) {
        // Old daemons never stamp `eventEpoch` on create responses, so the
        // first (live) subscription is the only place to learn the epoch.
        // 古いデーモンは create 応答に eventEpoch を付けないため、
        // 最初の（ライブ）購読のレスポンスヘッダーがエポックを知る唯一の手段になる。
        return sseResponseWithEpoch(
          'id: 4\nevent: session_update\ndata: {"id":4,"v":1,"type":"session_update","data":"a"}\n\n',
          'epoch-live',
        );
      }
      return sseResponse('');
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    for await (const _event of session.events()) {
      /* empty */
    }
    for await (const _event of session.events()) {
      /* empty */
    }

    // First subscription is live: no cursor, so no epoch header either.
    // 最初の購読はライブ（最新から）: カーソルが無いので、エポックヘッダーも送らない。
    expect(calls[0]?.headers['last-event-id']).toBeUndefined();
    expect(calls[0]?.headers['x-qwen-event-epoch']).toBeUndefined();
    // Reconnect pairs the tracked cursor with the learned epoch.
    // 再接続では、記録したカーソルと学習したエポックを組にして送る。
    expect(calls[1]?.headers['last-event-id']).toBe('4');
    expect(calls[1]?.headers['x-qwen-event-epoch']).toBe('epoch-live');
  });

  // 【補足】初期値として与えたエポック（epoch-old）よりも、レスポンスヘッダーから学習したエポック（epoch-new）を優先することを検証する。
  // デーモンが再起動していれば初期値は古い世代なので、最新の情報で上書きしないとカーソルの解釈を誤る。
  it('a header-learned epoch supersedes the seeded one (DAEMON-001)', async () => {
    let eventCallCount = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (!requestPathEndsWith(req, '/session/s-1/events')) {
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      }
      eventCallCount++;
      if (eventCallCount === 1) {
        return sseResponseWithEpoch(
          'id: 7\nevent: session_update\ndata: {"id":7,"v":1,"type":"session_update","data":"a"}\n\n',
          'epoch-new',
        );
      }
      return sseResponse('');
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
      lastEventId: 1,
      eventEpoch: 'epoch-old',
    });

    for await (const _event of session.events()) {
      /* empty */
    }
    for await (const _event of session.events()) {
      /* empty */
    }

    // First subscription echoes the seeded pair.
    // 最初の購読は初期値の組（カーソル 1 とエポック epoch-old）をそのまま送る。
    expect(calls[0]?.headers['last-event-id']).toBe('1');
    expect(calls[0]?.headers['x-qwen-event-epoch']).toBe('epoch-old');
    // Reconnect uses the epoch learned from the response header.
    // 再接続ではレスポンスヘッダーから学習したエポックを使う。
    expect(calls[1]?.headers['last-event-id']).toBe('7');
    expect(calls[1]?.headers['x-qwen-event-epoch']).toBe('epoch-new');
  });

  // 【補足】SSE の id 行が無いイベント（クライアント側やトランスポートで合成された synthetic イベントなど）を受け取っても、
  // lastEventId を上書き・消去しないことを検証する。消してしまうと次回の再接続で再開位置を失う。
  it('does not overwrite replay state for events without SSE ids', async () => {
    const { fetch } = recordingFetch(() =>
      sseResponse(
        'id: 4\nevent: session_update\ndata: {"id":4,"v":1,"type":"session_update","data":"a"}\n\n' +
          'event: session_update\ndata: {"v":1,"type":"session_update","data":"synthetic"}\n\n',
      ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    for await (const _event of session.events()) {
      /* empty */
    }

    expect(session.lastEventId).toBe(4);
  });

  // 【補足】events() を呼んだだけ（まだ next() していない）ではサブスクリプションガード（同時購読を 1 つに制限する排他）を取得しないことを検証する。
  // 非同期ジェネレーターは最初の next() まで本体が実行されないため、放置された（abandoned）イテレーターがガードを握ったままにならず、
  // 別の購読がすぐに開始できる。
  it('does not acquire the subscription guard until iteration starts', async () => {
    const { fetch, calls } = recordingFetch(() => sseResponse(''));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    const abandoned = session.events();
    await expect(session.events().next()).resolves.toEqual({
      done: true,
      value: undefined,
    });

    expect(calls).toHaveLength(1);
    await abandoned.return(undefined);
  });

  // 【補足】1 つのセッションクライアントで同時に 2 つの購読を走らせると、2 つ目は 'subscription active' エラーになることを検証する。
  // 同時に 2 本購読すると lastEventId の更新が競合し、再開位置が壊れるため。
  // 1 つ目を return() で終了させればガードが解放され、新しい購読ができる（最後の for await で確認）。
  it('rejects concurrent subscriptions on one session client', async () => {
    const { fetch } = recordingFetch(() =>
      sseResponse(
        'id: 4\nevent: session_update\ndata: {"id":4,"v":1,"type":"session_update","data":"a"}\n\n',
      ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    const first = session.events();
    await expect(first.next()).resolves.toMatchObject({
      done: false,
      value: { id: 4 },
    });

    const second = session.events();
    await expect(second.next()).rejects.toThrow('subscription active');

    await first.return(undefined);

    for await (const _event of session.events()) {
      /* guard recovered */
      // （ガードが解放され、再び購読できたことの確認）
    }
  });

  // 【補足】再開位置の 3 つの指定方法を検証する。
  // 1. コンストラクターの lastEventId: 7 → 初期値として使う。
  // 2. events({ lastEventId: 11 }) → その購読だけ上書きする。
  // 3. events({ resume: false }) → Last-Event-ID を送らずライブで購読する。
  it('allows callers to seed, override, and disable replay state', async () => {
    const { fetch, calls } = recordingFetch(() => sseResponse(''));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
      lastEventId: 7,
    });

    for await (const _event of session.events()) {
      /* empty */
    }
    for await (const _event of session.events({ lastEventId: 11 })) {
      /* empty */
    }
    for await (const _event of session.events({ resume: false })) {
      /* empty */
    }

    expect(calls[0]?.headers['last-event-id']).toBe('7');
    expect(calls[1]?.headers['last-event-id']).toBe('11');
    expect(calls[2]?.headers['last-event-id']).toBeUndefined();
  });

  // 【補足】setLastEventId() で再開位置を明示的に設定・消去できること、
  // および不正な値（負数・小数・NaN・Infinity）はコンストラクター・setLastEventId・events のいずれでも TypeError で拒否することを検証する。
  // 不正値をヘッダーに載せるとデーモン側で予期しない挙動になるため、入口で弾いている。
  it('allows callers to set and clear replay state explicitly', async () => {
    const { fetch, calls } = recordingFetch(() => sseResponse(''));
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    session.setLastEventId(12);
    expect(session.lastEventId).toBe(12);
    for await (const _event of session.events()) {
      /* empty */
    }

    session.setLastEventId(undefined);
    expect(session.lastEventId).toBeUndefined();
    for await (const _event of session.events()) {
      /* empty */
    }

    expect(calls[0]?.headers['last-event-id']).toBe('12');
    expect(calls[1]?.headers['last-event-id']).toBeUndefined();
    expect(() => session.setLastEventId(-1)).toThrow(TypeError);
    expect(() => session.setLastEventId(1.5)).toThrow(TypeError);
    expect(() => session.setLastEventId(Number.NaN)).toThrow(TypeError);
    expect(
      () =>
        new DaemonSessionClient({
          client,
          session: {
            sessionId: 's-1',
            workspaceCwd: '/work/a',
            attached: true,
          },
          lastEventId: Number.POSITIVE_INFINITY,
        }),
    ).toThrow(TypeError);
    expect(() => session.events({ lastEventId: -1 })).toThrow(TypeError);
  });

  // 【補足】購読中に AbortSignal を abort すると、待機中の next() が done: true で正常終了し、
  // SSE ストリームがキャンセル（cancelled = true）され、サブスクリプションガードも解放されることを検証する。
  // `await Promise.resolve()` はマイクロタスクを 1 回進めて、fetch の呼び出しが行われるのを待つためのもの。
  it('honors abort signals and releases the subscription guard', async () => {
    let cancelled = false;
    const { fetch, calls } = recordingFetch(() =>
      pendingSseResponse(() => {
        cancelled = true;
      }),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });
    const controller = new AbortController();

    const events = session.events({ signal: controller.signal });
    const next = events.next();
    await Promise.resolve();
    expect(calls).toHaveLength(1);

    controller.abort();

    await expect(next).resolves.toEqual({
      done: true,
      value: undefined,
    });
    expect(cancelled).toBe(true);

    const retry = session.events();
    await retry.return(undefined);
  });

  // 【補足】利用者が iterator.throw() でジェネレーターに例外を投げ込んだ場合も、ガードが解放され、
  // 次の購読ができることを検証する（ジェネレーター内の finally で後片付けされること）。
  it('releases the subscription guard when consumers throw into the iterator', async () => {
    const { fetch } = recordingFetch(() =>
      sseResponse(
        'id: 4\nevent: session_update\ndata: {"id":4,"v":1,"type":"session_update","data":"a"}\n\n',
      ),
    );
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    const events = session.events();
    await expect(events.next()).resolves.toMatchObject({
      done: false,
      value: { id: 4 },
    });

    await expect(events.throw(new Error('boom'))).rejects.toThrow('boom');

    for await (const _event of session.events()) {
      /* guard recovered */
      // （ガードが解放され、再び購読できたことの確認）
    }
  });

  // 【補足】プロンプト送信と購読の HTTP 500 エラーが、「メソッド パス: エラー内容」形式のメッセージで呼び出し側に伝わることを検証する。
  // 購読が失敗した後でもガードが解放され、再度購読（resume: false）を試みられることも確認している。
  it('propagates prompt and subscription errors', async () => {
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/prompt')) {
        return jsonResponse(500, { error: 'boom' });
      }
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return jsonResponse(500, { error: 'stream failed' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
      },
    });

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).rejects.toThrow('POST /session/:id/prompt: boom');

    const events = session.events();
    await expect(events.next()).rejects.toThrow(
      'GET /session/:id/events: stream failed',
    );

    const retry = session.events({ resume: false });
    await expect(retry.next()).rejects.toThrow(
      'GET /session/:id/events: stream failed',
    );
  });
});

// 【補足】ここからは clientId の自己修復（self-heal）に関するテスト群。
// clientId はデーモンがクライアントごとに発行する識別子で、デーモン再起動やクライアントの期限切れで無効になると、
// リクエストが 400 invalid_client_id で拒否される。DaemonSessionClient はこのとき
// 1. resume（または standalone の resume ルート）でセッションに再アタッチ（reattach）して新しい clientId を取得し、
// 2. 元のリクエストを 1 回だけ再試行する（無限ループ防止のため 1 回のみ）。
// 同時に複数の要求が失敗しても再アタッチは 1 回にまとめる（coalesce）。
// また Generated UI（生成 UI）の利用可否は、所有者（owner）コンテキストが確認できたかどうかで切り替わるため、その制御もここで検証する。
describe('DaemonSessionClient clientId self-heal', () => {
  // 【補足】clientId が無効であることを示すデーモンの 400 応答（code: invalid_client_id）を作るヘルパー。
  // 自己修復が発動する唯一のエラー形式で、他のエラーコードでは再試行しない。
  function invalidClientIdResponse(): Response {
    return jsonResponse(400, {
      code: 'invalid_client_id',
      error: 'unknown client',
      sessionId: 's-1',
      clientId: 'client-1',
    });
  }

  // 【補足】clientId 'client-1' を持つ通常のワークスペースセッションを作るヘルパー（保留上限は 10 に緩めてある）。
  function newSession(client: DaemonClient): DaemonSessionClient {
    return new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
      },
      maxPendingPromptsPerSession: 10,
    });
  }

  // 【補足】git worktree（同じリポジトリの別作業ディレクトリ）上で動くセッションを作るヘルパー。
  // worktreeState: 'persisted-v1' は worktree 情報がデーモン側に永続化済みであることを表す。
  function newWorktreeSession(client: DaemonClient): DaemonSessionClient {
    return new DaemonSessionClient({
      client,
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-1',
        worktree: { slug: 'task', path: '/work/a-wt', branch: 'task' },
        worktreeState: 'persisted-v1',
      },
    });
  }

  // 【補足】再アタッチ（clientId の自己修復）後、resume 応答の generatedUi で Generated UI の状態を更新することを検証する。
  // - enabled: false が返った → 状態を無効に更新し、取り消し（revocation）リスナーを 1 回呼ぶ。
  // - generatedUi が応答に無い（undefined）→ 確認できないので状態を消去する（有効のまま残さない）が、
  //   「無効化が確定した」わけではないのでリスナーは呼ばない。
  // 古い有効状態を残すと、権限が変わったのに UI カードを表示・操作できてしまう恐れがある。
  it.each([false, undefined])(
    'refreshes or clears Generated UI state after reattachment: %s',
    async (enabled) => {
      let prompts = 0;
      const generatedUi =
        enabled === undefined ? undefined : { version: 1 as const, enabled };
      const { fetch } = recordingFetch((req) => {
        if (req.url.endsWith('/resume'))
          return jsonResponse(200, {
            sessionId: 's-1',
            workspaceCwd: '/work/a',
            attached: true,
            clientId: 'client-2',
            state: {},
            ...(generatedUi ? { generatedUi } : {}),
          });
        if (req.url.endsWith('/prompt')) {
          prompts++;
          return prompts === 1
            ? invalidClientIdResponse()
            : jsonResponse(200, { stopReason: 'end_turn' });
        }
        return jsonResponse(500, { error: 'unexpected request' });
      });
      const session = newSession(
        new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      );
      session.session.generatedUi = { version: 1, enabled: true };
      const revoked = vi.fn();
      session.subscribeGeneratedUiRevocation(revoked);
      await session.prompt({ prompt: [{ type: 'text', text: 'hello' }] });
      expect(session.clientId).toBe('client-2');
      expect(session.session.generatedUi).toEqual(generatedUi);
      expect(revoked).toHaveBeenCalledTimes(enabled === false ? 1 : 0);
    },
  );

  // 【補足】context() の応答（state._meta.generatedUi）から Generated UI の状態を更新する規則を表形式で検証する。
  // - 自セッション（s-1）かつ version 1 で enabled が boolean → その値を採用。enabled: false ならリスナーに通知。
  // - 応答の sessionId が他セッション（other）→ 所有者コンテキストが一致しないので信用せず undefined（消去）。
  // - version が未知（2）や enabled の型が不正（文字列 'true'）→ 解釈できないので undefined。
  // `%j` はテスト名に引数を JSON 形式で埋め込む指定。
  it.each([
    {
      sessionId: 's-1',
      generatedUi: { version: 1, enabled: false },
      expected: { version: 1, enabled: false },
    },
    { sessionId: 's-1', generatedUi: undefined, expected: undefined },
    {
      sessionId: 's-1',
      generatedUi: { version: 1, enabled: true },
      expected: { version: 1, enabled: true },
    },
    {
      sessionId: 'other',
      generatedUi: { version: 1, enabled: false },
      expected: undefined,
    },
    {
      sessionId: 'other',
      generatedUi: { version: 1, enabled: true },
      expected: undefined,
    },
    {
      sessionId: 's-1',
      generatedUi: { version: 2, enabled: true },
      expected: undefined,
    },
    {
      sessionId: 's-1',
      generatedUi: { version: 1, enabled: 'true' },
      expected: undefined,
    },
  ])(
    'refreshes Generated UI from the current owner context: %j',
    async ({ sessionId, generatedUi, expected }) => {
      const { fetch } = recordingFetch(() =>
        jsonResponse(200, {
          v: 1,
          sessionId,
          workspaceCwd: '/work/a',
          state: { _meta: { generatedUi } },
        }),
      );
      const session = newSession(
        new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      );
      session.session.generatedUi = { version: 1, enabled: true };
      const revoked = vi.fn();
      session.subscribeGeneratedUiRevocation(revoked);
      await session.context();
      expect(session.session.generatedUi).toEqual(expected);
      expect(revoked).toHaveBeenCalledTimes(
        expected?.enabled === false ? 1 : 0,
      );
    },
  );

  // 【補足】context() 自体が失敗して所有者コンテキストを確認できない場合、Generated UI の状態を消去する（安全側に倒す）ことを検証する。
  // 無効化が確定したわけではないので、取り消しリスナーは呼ばない。
  it('clears Generated UI if the owner context cannot be confirmed', async () => {
    const { fetch } = recordingFetch(() =>
      jsonResponse(500, { error: 'unavailable' }),
    );
    const session = newSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );
    session.session.generatedUi = { version: 1, enabled: true };
    const revoked = vi.fn();
    session.subscribeGeneratedUiRevocation(revoked);
    await expect(session.context()).rejects.toThrow('unavailable');
    expect(session.session.generatedUi).toBeUndefined();
    expect(revoked).not.toHaveBeenCalled();
  });

  // 【補足】context() を 2 回並行に呼び、先に送った方（古い要求）の応答が後から届いた場合、その古い結果で状態を上書きしないことを検証する。
  // （ネットワークの遅延で応答順が入れ替わっても、最新の要求の結果が勝つ。）
  // ただし古い応答が enabled: false（無効化）だった場合は、取り消しリスナーへの通知だけは行う（olderEnabled=true のケースで 1 回）。
  // これは「一度確定した無効化は取りこぼさない」という安全側の設計。
  it.each([true, false])(
    'ignores an older Generated UI context receipt: enabled=%s',
    async (olderEnabled) => {
      let resolveOlder!: (response: Response) => void;
      let calls = 0;
      const older = new Promise<Response>((resolve) => {
        resolveOlder = resolve;
      });
      const reply = (enabled: boolean) =>
        jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          state: { _meta: { generatedUi: { version: 1, enabled } } },
        });
      const { fetch } = recordingFetch(() =>
        ++calls === 1 ? older : reply(!olderEnabled),
      );
      const session = newSession(
        new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      );
      const revoked = vi.fn();
      session.subscribeGeneratedUiRevocation(revoked);
      const first = session.context();
      await session.context();
      expect(session.session.generatedUi?.enabled).toBe(!olderEnabled);
      resolveOlder(reply(olderEnabled));
      await first;
      expect(session.session.generatedUi?.enabled).toBe(!olderEnabled);
      expect(revoked).toHaveBeenCalledTimes(olderEnabled ? 1 : 0);
    },
  );

  // 【補足】取り消し（revocation）通知の購読の仕組みを検証する。
  // 1. 無効化が確定するとリスナーにリビジョン番号（1）付きで通知される。
  // 2. その後に再度有効化されても、後から購読したリスナー（late）には確定済みの最新の取り消し（リビジョン 1）が即座に再通知される
  //    （購読タイミングの差で無効化を見逃さないため）。
  // 3. unsubscribe() したリスナーには以後通知されず、残ったリスナーには次の取り消し（リビジョン 2）が届く。
  it('replays confirmed Generated UI revocations after re-enabling and releases subscriptions', async () => {
    let enabled = true;
    const { fetch } = recordingFetch(() =>
      jsonResponse(200, {
        v: 1,
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        state: { _meta: { generatedUi: { version: 1, enabled } } },
      }),
    );
    const session = newSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );
    const first = vi.fn();
    const unsubscribe = session.subscribeGeneratedUiRevocation(first);
    expect(first).not.toHaveBeenCalled();
    enabled = false;
    await session.context();
    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenLastCalledWith(1);
    enabled = true;
    await session.context();
    const late = vi.fn();
    session.subscribeGeneratedUiRevocation(late);
    expect(late).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenLastCalledWith(1);
    unsubscribe();
    enabled = false;
    await session.context();
    expect(first).toHaveBeenCalledTimes(1);
    expect(late).toHaveBeenLastCalledWith(2);
  });

  // 【補足】コンストラクターに渡したセッション情報が最初から generatedUi.enabled: false の場合、
  // 最初の購読者にも取り消し（リビジョン 1）が即座に通知されることを検証する。
  it('replays a disabled load receipt to the first Generated UI subscriber', () => {
    const session = new DaemonSessionClient({
      client: new DaemonClient({ baseUrl: 'http://daemon' }),
      session: {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        generatedUi: { version: 1, enabled: false },
      },
    });
    const revoked = vi.fn();
    session.subscribeGeneratedUiRevocation(revoked);
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(revoked).toHaveBeenLastCalledWith(1);
  });

  // 【補足】再アタッチ（resume）の応答待ちの間に context() で「ポリシーにより無効（policy-disabled）」という新しい制限を受け取った場合、
  // 後から届いた resume 応答の enabled: true（古い情報）で、その新しい制限を上書きしないことを検証する。
  // clientId だけは resume 応答の新しい値（client-2）に更新される。
  it('does not replace a newer Generated UI restriction with an older reattach response', async () => {
    let resolveResume!: (response: Response) => void;
    const resume = new Promise<Response>((resolve) => {
      resolveResume = resolve;
    });
    let prompts = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/resume')) return resume;
      if (req.url.endsWith('/context'))
        return jsonResponse(200, {
          v: 1,
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          state: {
            _meta: {
              generatedUi: {
                version: 1,
                enabled: false,
                reason: 'policy-disabled',
              },
            },
          },
        });
      if (req.url.endsWith('/prompt'))
        return ++prompts === 1
          ? invalidClientIdResponse()
          : jsonResponse(200, { stopReason: 'end_turn' });
      return jsonResponse(500, { error: 'unexpected request' });
    });
    const session = newSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );
    const prompt = session.prompt({
      prompt: [{ type: 'text', text: 'hello' }],
    });
    await vi.waitFor(() =>
      expect(calls.some((req) => req.url.endsWith('/resume'))).toBe(true),
    );
    await session.context();
    resolveResume(
      jsonResponse(200, {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-2',
        state: {},
        generatedUi: { version: 1, enabled: true },
      }),
    );
    await prompt;
    expect(session.clientId).toBe('client-2');
    expect(session.session.generatedUi).toEqual({
      version: 1,
      enabled: false,
      reason: 'policy-disabled',
    });
  });

  // 【補足】submitPrompt() の第 3 引数 beforeDispatch（送信直前に呼び出し側がまだ有効かを確認するフック）が
  // 例外を投げたら、HTTP リクエストを 1 件も送らずに reject することを検証する。
  // beforeDispatch には現在の clientId（client-1）が渡される。例えば web-shell で画面遷移済みの古い呼び出しを止めるのに使う。
  it('checks the caller before the first admission request', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(202, { promptId: 'p-1', lastEventId: 0 }),
    );
    const session = newSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );
    const beforeDispatch = vi.fn(() => {
      throw new DOMException('Caller expired', 'AbortError');
    });

    await expect(
      session.submitPrompt(
        { prompt: [{ type: 'text', text: 'hi' }] },
        undefined,
        beforeDispatch,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(beforeDispatch).toHaveBeenCalledWith('client-1');
    expect(calls).toHaveLength(0);
  });

  // 【補足】beforeDispatch の非同期チェック中（まだ HTTP 送信前）に呼び出し側が abort した場合、
  // 1. beforeDispatch の完了を待たずに即座に決着（settled）し、
  // 2. HTTP リクエストを送らず、
  // 3. abort の理由（reason）をそのまま reject 値として返すことを検証する。
  // 理由が invalid_client_id 形の DaemonHttpError でも自己修復（resume）を起動しないこと、
  // 理由なし（AbortError）や null でも正しく伝わることを 3 パターンで確認する。
  // `$label` はテスト名にオブジェクトの label プロパティを埋め込む指定。
  // outcome は Promise の成功/失敗を { kind } 付きのオブジェクトに変換し、未処理の reject 警告を防ぎつつ結果を検査するための工夫。
  it.each([
    { label: 'default abort', reason: undefined },
    {
      label: 'invalid_client_id-shaped abort reason',
      reason: new DaemonHttpError(
        400,
        { code: 'invalid_client_id' },
        'caller stop',
      ),
    },
    { label: 'null abort reason', reason: null },
  ])(
    'preserves cancellation before the first admission: $label',
    async ({ reason }) => {
      let releaseGuard!: () => void;
      const guard = new Promise<void>((resolve) => {
        releaseGuard = resolve;
      });
      let releaseResume!: (response: Response) => void;
      const resume = new Promise<Response>((resolve) => {
        releaseResume = resolve;
      });
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/resume')) return resume;
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const session = newSession(
        new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      );
      const caller = new AbortController();
      const beforeDispatch = vi.fn(async () => {
        await guard;
      });
      const pending = session.submitPrompt(
        { prompt: [{ type: 'text', text: 'hi' }] },
        caller.signal,
        beforeDispatch,
      );
      let settled = false;
      const outcome = pending.then(
        (value) => ({ kind: 'accepted', value }) as const,
        (error: unknown) => ({ kind: 'error', error }) as const,
      );
      void outcome.then(() => {
        settled = true;
      });

      await vi.waitFor(() =>
        expect(beforeDispatch).toHaveBeenCalledWith('client-1'),
      );
      expect(calls).toHaveLength(0);
      if (reason === undefined) caller.abort();
      else caller.abort(reason);
      try {
        await vi.waitFor(() => expect(settled).toBe(true), {
          timeout: 1000,
          interval: 1,
        });
      } finally {
        releaseGuard();
        releaseResume(jsonResponse(500, { error: 'unused recovery' }));
      }
      expect(calls).toHaveLength(0);
      const result = await outcome;
      if (reason === undefined) {
        expect(result).toMatchObject({
          kind: 'error',
          error: { name: 'AbortError' },
        });
      } else if (reason === null) {
        expect(result).toEqual({ kind: 'error', error: null });
      } else {
        expect(result).toEqual({ kind: 'error', error: reason });
      }
    },
  );

  // 【補足】invalid_client_id → 再アタッチで clientId が client-2 に変わった後の再試行でも beforeDispatch を新しい clientId で呼び、
  // その非同期の再検証（revalidation）が完了するまで 2 回目の /prompt を送らないことを検証する。
  // 呼び出し側シグナルの有無の両方で確認する（シグナルありの場合は waitForCallerAbort 経由で待つ経路になるため）。
  it.each([false, true])(
    'waits for asynchronous revalidation before retrying admission (callerSignal=$withCallerSignal)',
    async (withCallerSignal) => {
      let releaseResume!: (response: Response) => void;
      const resume = new Promise<Response>((resolve) => {
        releaseResume = resolve;
      });
      let releaseRevalidation!: () => void;
      const revalidation = new Promise<void>((resolve) => {
        releaseRevalidation = resolve;
      });
      let promptCalls = 0;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/resume')) return resume;
        if (req.url.endsWith('/prompt')) {
          promptCalls++;
          return promptCalls === 1
            ? invalidClientIdResponse()
            : jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const session = newSession(
        new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      );
      const beforeDispatch = vi.fn(async (clientId: string | undefined) => {
        if (clientId === 'client-2') await revalidation;
      });
      const caller = withCallerSignal ? new AbortController() : undefined;
      const pending = session.submitPrompt(
        { prompt: [{ type: 'text', text: 'hi' }] },
        caller?.signal,
        beforeDispatch,
      );

      await vi.waitFor(() =>
        expect(calls.some((call) => call.url.endsWith('/resume'))).toBe(true),
      );
      releaseResume(
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        }),
      );
      await vi.waitFor(() =>
        expect(beforeDispatch).toHaveBeenCalledWith('client-2'),
      );
      expect(calls.filter((call) => call.url.endsWith('/prompt'))).toHaveLength(
        1,
      );
      releaseRevalidation();
      await expect(pending).resolves.toEqual({
        promptId: 'p-1',
        lastEventId: 0,
      });
      expect(calls.filter((call) => call.url.endsWith('/prompt'))).toHaveLength(
        2,
      );
    },
  );

  // 【補足】再アタッチ（resume）の応答待ちの間に呼び出し側が abort した場合、resume の成否（success / failure）にかかわらず、
  // 1. 呼び出しはすぐに abort 理由で reject され、
  // 2. 2 回目の /prompt は送られない（promptCalls は 1 のまま）ことを検証する。
  // abort 理由に invalid_client_id 形のエラーを使い、それを「再試行すべきエラー」と誤認しないことも確かめている。
  it.each(['success', 'failure'] as const)(
    'aborts the caller during reattach: %s',
    async (resumeOutcome) => {
      let releaseResume!: (response: Response) => void;
      const resume = new Promise<Response>((resolve) => {
        releaseResume = resolve;
      });
      let promptCalls = 0;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/resume')) return resume;
        if (req.url.endsWith('/prompt')) {
          promptCalls++;
          return promptCalls === 1
            ? invalidClientIdResponse()
            : jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const session = newSession(
        new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      );
      const caller = new AbortController();
      const pending = session.submitPrompt(
        { prompt: [{ type: 'text', text: 'hi' }] },
        caller.signal,
      );
      let settled = false;
      const outcome = pending.then(
        (value) => ({ kind: 'accepted', value }) as const,
        (error: unknown) => ({ kind: 'error', error }) as const,
      );
      void outcome.then(() => {
        settled = true;
      });
      await vi.waitFor(() =>
        expect(calls.some((call) => call.url.endsWith('/resume'))).toBe(true),
      );
      expect(promptCalls).toBe(1);
      const reason = new DaemonHttpError(
        400,
        { code: 'invalid_client_id' },
        'caller stop',
      );
      caller.abort(reason);
      try {
        await vi.waitFor(() => expect(settled).toBe(true), {
          timeout: 1000,
          interval: 1,
        });
      } finally {
        if (resumeOutcome === 'success') {
          releaseResume(
            jsonResponse(200, {
              sessionId: 's-1',
              workspaceCwd: '/work/a',
              attached: true,
              clientId: 'client-2',
              state: {},
            }),
          );
        } else {
          releaseResume(jsonResponse(500, { error: 'recovery failed' }));
        }
      }
      expect(promptCalls).toBe(1);
      const result = await outcome;
      expect(result.kind).toBe('error');
      if (result.kind !== 'error') throw new Error('unexpected acceptance');
      expect(result.error).toBe(reason);
    },
  );

  // 【補足】2 つの呼び出しが同時に invalid_client_id を受けると再アタッチは 1 回に共有（coalesce）されるが、
  // 片方（first）が abort しても共有中の再アタッチは止めず、もう片方（second）は新しい clientId で再試行して受理されることを検証する。
  // 共有処理を最初の呼び出し側のシグナルに結び付けてしまうと、無関係な呼び出しまで巻き添えで失敗するため。
  // 最後の /prompt が client-2 で送られ、resume は 1 回だけであることを確認する。
  it('keeps a shared reattach alive for the unaborted caller', async () => {
    let releaseResume!: (response: Response) => void;
    const resume = new Promise<Response>((resolve) => {
      releaseResume = resolve;
    });
    let promptCalls = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/resume')) return resume;
      if (req.url.endsWith('/prompt')) {
        promptCalls++;
        return promptCalls <= 2
          ? invalidClientIdResponse()
          : jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = newSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );
    const first = new AbortController();
    const second = new AbortController();
    const firstPending = session.submitPrompt(
      { prompt: [{ type: 'text', text: 'first' }] },
      first.signal,
    );
    const secondPending = session.submitPrompt(
      { prompt: [{ type: 'text', text: 'second' }] },
      second.signal,
    );
    let firstSettled = false;
    let secondSettled = false;
    const firstOutcome = firstPending.then(
      (value) => ({ kind: 'accepted', value }) as const,
      (error: unknown) => ({ kind: 'error', error }) as const,
    );
    const secondOutcome = secondPending.then(
      (value) => ({ kind: 'accepted', value }) as const,
      (error: unknown) => ({ kind: 'error', error }) as const,
    );
    void firstOutcome.then(() => {
      firstSettled = true;
    });
    void secondOutcome.then(() => {
      secondSettled = true;
    });

    await vi.waitFor(() =>
      expect(calls.filter((call) => call.url.endsWith('/resume'))).toHaveLength(
        1,
      ),
    );
    expect(promptCalls).toBe(2);
    const reason = new DaemonHttpError(
      400,
      { code: 'invalid_client_id' },
      'first caller cancels',
    );
    first.abort(reason);
    try {
      await vi.waitFor(() => expect(firstSettled).toBe(true), {
        timeout: 1000,
        interval: 1,
      });
      expect(secondSettled).toBe(false);
    } finally {
      releaseResume(
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        }),
      );
    }
    const firstResult = await firstOutcome;
    expect(firstResult.kind).toBe('error');
    if (firstResult.kind !== 'error') {
      throw new Error('unexpected first acceptance');
    }
    expect(firstResult.error).toBe(reason);
    await expect(secondOutcome).resolves.toEqual({
      kind: 'accepted',
      value: { promptId: 'p-1', lastEventId: 0 },
    });
    expect(promptCalls).toBe(3);
    expect(calls.filter((call) => call.url.endsWith('/resume'))).toHaveLength(
      1,
    );
    expect(calls.at(-1)?.headers['x-qwen-client-id']).toBe('client-2');
  });

  // 【補足】再アタッチ後の beforeDispatch（client-2 での非同期再検証）を待っている間に abort した場合、
  // 再検証の完了を待たずに AbortError で終わり、2 回目の /prompt は送られないことを検証する。
  it('honors cancellation while asynchronous revalidation is pending', async () => {
    let releaseResume!: (response: Response) => void;
    const resume = new Promise<Response>((resolve) => {
      releaseResume = resolve;
    });
    let releaseRevalidation!: () => void;
    const revalidation = new Promise<void>((resolve) => {
      releaseRevalidation = resolve;
    });
    let promptCalls = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/resume')) return resume;
      if (req.url.endsWith('/prompt')) {
        promptCalls++;
        return promptCalls === 1
          ? invalidClientIdResponse()
          : jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = newSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );
    const caller = new AbortController();
    const beforeDispatch = vi.fn(async (clientId: string | undefined) => {
      if (clientId === 'client-2') await revalidation;
    });
    const pending = session.submitPrompt(
      { prompt: [{ type: 'text', text: 'hi' }] },
      caller.signal,
      beforeDispatch,
    );
    let settled = false;
    const outcome = pending.then(
      (value) => ({ kind: 'accepted', value }) as const,
      (error: unknown) => ({ kind: 'error', error }) as const,
    );
    void outcome.then(() => {
      settled = true;
    });

    await vi.waitFor(() =>
      expect(calls.some((call) => call.url.endsWith('/resume'))).toBe(true),
    );
    releaseResume(
      jsonResponse(200, {
        sessionId: 's-1',
        workspaceCwd: '/work/a',
        attached: true,
        clientId: 'client-2',
        state: {},
      }),
    );
    await vi.waitFor(() =>
      expect(beforeDispatch).toHaveBeenCalledWith('client-2'),
    );
    expect(promptCalls).toBe(1);
    expect(caller.signal.aborted).toBe(false);

    caller.abort();
    try {
      await vi.waitFor(() => expect(settled).toBe(true), {
        timeout: 1000,
        interval: 1,
      });
    } finally {
      releaseRevalidation();
    }
    expect(await outcome).toMatchObject({
      kind: 'error',
      error: { name: 'AbortError' },
    });
    expect(promptCalls).toBe(1);
    expect(beforeDispatch).toHaveBeenCalledTimes(2);
  });

  // 【補足】clientId 回復後の再試行の前に beforeDispatch で呼び出し側を再検証し、状況の変化に応じて送信可否が決まることを検証する。
  // - cancel: 回復待ちの間に呼び出し側が中断 → 送信しない（AbortError）。
  // - owner: 回復待ちの間に所有者（画面・会話など呼び出しの持ち主）が変わった → 送信しない。
  // - client: clientId が変わったこと自体を呼び出し側が拒否する → 送信しない。
  // - unchanged: 変化なし → client-2 で再送して受理される。
  // - no-guard: beforeDispatch 未指定 → そのまま再送して受理される。
  // ガードありの場合、beforeDispatch は client-1（初回）と client-2（再試行前）の 2 回呼ばれる。
  it.each(['cancel', 'owner', 'client', 'unchanged', 'no-guard'] as const)(
    'revalidates admission after client recovery: %s',
    async (change) => {
      let releaseResume!: (response: Response) => void;
      const resume = new Promise<Response>((resolve) => {
        releaseResume = resolve;
      });
      let promptCalls = 0;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/resume')) return resume;
        if (req.url.endsWith('/prompt')) {
          promptCalls++;
          return promptCalls === 1
            ? invalidClientIdResponse()
            : jsonResponse(202, { promptId: 'p-1', lastEventId: 0 });
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const session = newSession(
        new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      );
      const caller = new AbortController();
      let ownerCurrent = true;
      const beforeDispatch = vi.fn((clientId: string | undefined) => {
        caller.signal.throwIfAborted();
        if (!ownerCurrent || (change === 'client' && clientId !== 'client-1')) {
          throw new DOMException('Caller expired', 'AbortError');
        }
      });
      const pending = session.submitPrompt(
        { prompt: [{ type: 'text', text: 'hi' }] },
        undefined,
        change === 'no-guard' ? undefined : beforeDispatch,
      );
      const result = pending.catch((error: unknown) => error);
      await vi.waitFor(() =>
        expect(calls.some((call) => call.url.endsWith('/resume'))).toBe(true),
      );
      if (change === 'cancel') caller.abort();
      if (change === 'owner') ownerCurrent = false;
      releaseResume(
        jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        }),
      );

      if (change === 'unchanged' || change === 'no-guard') {
        expect(await result).toEqual({ promptId: 'p-1', lastEventId: 0 });
        expect(promptCalls).toBe(2);
        expect(calls.at(-1)?.headers['x-qwen-client-id']).toBe('client-2');
      } else {
        expect(await result).toMatchObject({ name: 'AbortError' });
        expect(promptCalls).toBe(1);
      }
      if (change !== 'no-guard') {
        expect(beforeDispatch.mock.calls).toEqual([['client-1'], ['client-2']]);
      }
    },
  );

  // 【補足】ある呼び出し（queued caller）が beforeDispatch で待機している間に、別の呼び出し（other caller）が
  // invalid_client_id → 再アタッチを済ませて clientId が client-2 に変わった場合、待機していた呼び出しは
  // 古い client-1 のまま送らず、新しい clientId で beforeDispatch をやり直す（ここでは拒否される）ことを検証する。
  // submitPrompt 内の do-while ループ（検証中に clientId が変わったら再検証）の動作確認。
  it('revalidates a queued admission after another caller reattaches', async () => {
    let releaseGuard!: () => void;
    const firstGuard = new Promise<void>((resolve) => {
      releaseGuard = resolve;
    });
    const promptRequests: string[] = [];
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/resume')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        });
      }
      if (req.url.endsWith('/prompt')) {
        const clientId = req.headers['x-qwen-client-id'];
        promptRequests.push(clientId);
        return clientId === 'client-1'
          ? invalidClientIdResponse()
          : jsonResponse(202, { promptId: 'accepted', lastEventId: 0 });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = newSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );
    const beforeDispatch = vi.fn(async (clientId: string | undefined) => {
      if (clientId !== 'client-1') {
        throw new DOMException('Caller expired', 'AbortError');
      }
      await firstGuard;
    });
    const pending = session.submitPrompt(
      { prompt: [{ type: 'text', text: 'queued caller' }] },
      undefined,
      beforeDispatch,
    );
    await vi.waitFor(() => expect(beforeDispatch).toHaveBeenCalledOnce());

    await expect(
      session.submitPrompt({
        prompt: [{ type: 'text', text: 'other caller' }],
      }),
    ).resolves.toEqual({ promptId: 'accepted', lastEventId: 0 });
    expect(session.clientId).toBe('client-2');
    expect(promptRequests).toEqual(['client-1', 'client-2']);

    releaseGuard();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(beforeDispatch.mock.calls).toEqual([['client-1'], ['client-2']]);
    expect(promptRequests).toEqual(['client-1', 'client-2']);
  });

  // 【補足】abort 理由が null（falsy な値）でも中断として正しく扱うことを検証する。
  // 1. 事前に abort(null) 済みのシグナル → beforeDispatch を呼ばずに null で reject。
  // 2. beforeDispatch の中で clientId を書き換えつつ abort(null) → clientId 変化による再検証ループに入らず、
  //    beforeDispatch は 1 回だけ、HTTP リクエストは 0 件で null で reject。
  // 理由が falsy だと「中断されていない」と誤判定しやすいため、その回帰を防ぐテスト。
  it('does not invoke beforeDispatch after a synchronous caller abort(null) even when clientId changes', async () => {
    const { fetch, calls } = recordingFetch(() =>
      jsonResponse(202, { promptId: 'unexpected', lastEventId: 0 }),
    );
    const session = newSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );
    const preAborted = new AbortController();
    preAborted.abort(null);
    const skippedGuard = vi.fn();
    await expect(
      session.submitPrompt(
        { prompt: [{ type: 'text', text: 'already aborted' }] },
        preAborted.signal,
        skippedGuard,
      ),
    ).rejects.toBeNull();
    expect(skippedGuard).not.toHaveBeenCalled();

    const caller = new AbortController();
    const beforeDispatch = vi.fn(() => {
      (
        session as unknown as { session: { clientId: string } }
      ).session.clientId = 'client-2';
      caller.abort(null);
    });
    await expect(
      session.submitPrompt(
        { prompt: [{ type: 'text', text: 'aborted in guard' }] },
        caller.signal,
        beforeDispatch,
      ),
    ).rejects.toBeNull();
    expect(beforeDispatch).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  // 【補足】worktree 上のセッションでは、再アタッチ後に同じ worktree（パスが一致し、worktreeState: persisted-v1 で永続化が確認できる）
  // に戻れた場合にのみプロンプトを再試行することを検証する。ブランチ名の変化（task → task-v2）は許容し、新しい情報に更新する。
  // 別の作業ディレクトリでプロンプトを実行すると、意図しないファイルを編集してしまう危険があるため厳しく確認している。
  it('retries a worktree prompt only after matching durable reattachment', async () => {
    let promptCalls = 0;
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          worktree: { slug: 'task', path: '/work/a-wt', branch: 'task-v2' },
          worktreeState: 'persisted-v1',
          state: {},
        });
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        return promptCalls === 1
          ? invalidClientIdResponse()
          : jsonResponse(200, { stopReason: 'end_turn' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = newWorktreeSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' });
    expect(promptCalls).toBe(2);
    expect(session.clientId).toBe('client-2');
    expect(session.worktreeState).toBe('persisted-v1');
    expect(session.worktree).toEqual({
      slug: 'task',
      path: '/work/a-wt',
      branch: 'task-v2',
    });
  });

  // 【補足】再アタッチ後の worktree が「永続化の証明（attestation = worktreeState）が無い」または「パスが変わった」場合は、
  // 同じ worktree だと確信できないので再試行せず 'durable worktree identity' エラーで失敗させることを検証する。
  // このとき新しく取得した clientId（client-2）で detach（切断）して後始末し、セッションの clientId・worktree 情報は元のまま維持する。
  it.each([
    ['missing attestation', undefined, '/work/a-wt'],
    ['changed path', 'persisted-v1', '/work/other-wt'],
  ] as const)(
    'does not retry a worktree prompt after %s',
    async (_label, worktreeState, worktreePath) => {
      let promptCalls = 0;
      let detachCalls = 0;
      const { fetch, calls } = recordingFetch((req) => {
        if (req.url.endsWith('/session/s-1/resume')) {
          return jsonResponse(200, {
            sessionId: 's-1',
            workspaceCwd: '/work/a',
            attached: true,
            clientId: 'client-2',
            worktree: { slug: 'task', path: worktreePath, branch: 'task' },
            ...(worktreeState ? { worktreeState } : {}),
            state: {},
          });
        }
        if (req.url.endsWith('/session/s-1/detach')) {
          detachCalls++;
          return new Response(null, { status: 204 });
        }
        if (req.url.endsWith('/session/s-1/prompt')) {
          promptCalls++;
          return invalidClientIdResponse();
        }
        return jsonResponse(500, { error: `unexpected ${req.url}` });
      });
      const session = newWorktreeSession(
        new DaemonClient({ baseUrl: 'http://daemon', fetch }),
      );

      await expect(
        session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
      ).rejects.toThrow('durable worktree identity');
      expect(promptCalls).toBe(1);
      expect(detachCalls).toBe(1);
      expect(session.clientId).toBe('client-1');
      expect(session.worktreeState).toBe('persisted-v1');
      expect(session.worktree).toEqual({
        slug: 'task',
        path: '/work/a-wt',
        branch: 'task',
      });
      expect(
        calls.find((call) => call.url.endsWith('/detach'))?.headers[
          'x-qwen-client-id'
        ],
      ).toBe('client-2');
    },
  );

  // 【補足】再アタッチの応答に worktree 情報が無い（worktree が正当に終了済みで、デーモンが worktree なしで再開した）場合は、
  // クライアントがキャッシュしていた古い worktree 情報を消去して（修復: heal）、プロンプトを再試行することを検証する。
  // パス不一致の場合（上のテスト）と違い、detach はせず、新しい clientId で正常に再送される。
  it('heals the cached worktree claim when the daemon resumes with no worktree object', async () => {
    let promptCalls = 0;
    let detachCalls = 0;
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        // The worktree was legitimately exited (its sidecar is gone), so the
        // daemon's own restore gate resumed the session without one.
        // 日本語
        // worktree は正当に終了されている（その sidecar ファイルが無い）ため、デーモン自身の復元ゲートが
        // worktree なしでセッションを再開した。
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        });
      }
      if (req.url.endsWith('/session/s-1/detach')) {
        detachCalls++;
        return new Response(null, { status: 204 });
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        return promptCalls === 1
          ? invalidClientIdResponse()
          : jsonResponse(200, { stopReason: 'end_turn' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = newWorktreeSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' });
    expect(promptCalls).toBe(2);
    expect(detachCalls).toBe(0);
    expect(session.clientId).toBe('client-2');
    expect(session.worktreeState).toBeUndefined();
    expect(session.worktree).toBeUndefined();
  });

  // 【補足】自己修復の基本形（ブロッキング prompt）を検証する。
  // 1. 1 回目の /prompt（client-1）が 400 invalid_client_id で拒否される。
  // 2. /resume で再登録し、新しい clientId（client-2）を取得する。このとき古い clientId はヘッダーに付けず、ボディは {cwd} のみ。
  // 3. client-2 で /prompt を 1 回だけ再送し、成功する。
  it('re-registers and retries once when the blocking prompt is rejected with invalid_client_id', async () => {
    let promptCalls = 0;
    let resumeCalls = 0;
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        resumeCalls++;
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        });
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        if (promptCalls === 1) return invalidClientIdResponse();
        return jsonResponse(200, { stopReason: 'end_turn' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = newSession(client);

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' });

    expect(resumeCalls).toBe(1);
    expect(promptCalls).toBe(2);
    // The retried prompt carries the freshly registered clientId.
    // 再送したプロンプトには、新しく登録された clientId が付いている。
    const promptRequests = calls.filter((c) =>
      c.url.endsWith('/session/s-1/prompt'),
    );
    expect(promptRequests[0]?.headers['x-qwen-client-id']).toBe('client-1');
    expect(promptRequests[1]?.headers['x-qwen-client-id']).toBe('client-2');
    expect(session.clientId).toBe('client-2');
    // resume re-registers without sending the stale clientId.
    // resume は古い（無効になった）clientId を送らずに再登録する。
    const resumeReq = calls.find((c) => c.url.endsWith('/session/s-1/resume'));
    expect(resumeReq?.headers['x-qwen-client-id']).toBeUndefined();
    expect(resumeReq?.body).toBe(JSON.stringify({ cwd: '/work/a' }));
  });

  // 【補足】standalone セッションの自己修復では、ワークスペース用の /session/:id/resume ではなく、
  // standalone 専用の /standalone/sessions/:id/resume で再登録することを検証する（ボディは {}、古い clientId は送らない）。
  // restoreStrategy（kind: 'standalone'）に従ってルートが選ばれる。
  it('re-registers standalone sessions through the dedicated resume route', async () => {
    const sessionId = '550e8400-e29b-41d4-a716-446655440000';
    let promptCalls = 0;
    const { fetch, calls } = recordingFetch((req) => {
      const path = new URL(req.url).pathname;
      if (path === '/capabilities') {
        return jsonResponse(200, { features: ['standalone_sessions_v1'] });
      }
      if (path === `/standalone/sessions/${sessionId}/resume`) {
        return jsonResponse(200, {
          sessionId,
          workspaceCwd: '/conversations',
          attached: true,
          clientId: 'client-2',
          sourceType: 'standalone',
          context: { kind: 'standalone' },
          projectlessOutputDirectory: '/conversations/conversation-hash',
          workingDirectory: { state: 'ready' },
          state: {},
        });
      }
      if (path === `/session/${sessionId}/prompt`) {
        promptCalls += 1;
        if (promptCalls === 1) {
          return jsonResponse(400, {
            code: 'invalid_client_id',
            error: 'unknown client',
            sessionId,
            clientId: 'client-1',
          });
        }
        return jsonResponse(200, { stopReason: 'end_turn' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId,
        workspaceCwd: '/conversations',
        attached: true,
        clientId: 'client-1',
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      },
    });

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' });

    const resume = calls.find((call) =>
      new URL(call.url).pathname.endsWith('/resume'),
    );
    expect(resume?.body).toBe('{}');
    expect(resume?.headers['x-qwen-client-id']).toBeUndefined();
    expect(
      calls.some((call) =>
        new URL(call.url).pathname.endsWith(`/session/${sessionId}/resume`),
      ),
    ).toBe(false);
    expect(session.clientId).toBe('client-2');
  });

  // 【補足】プロンプト以外の操作（添付のアップロード・削除・ハイドレーションのための取得）でも、
  // invalid_client_id なら再登録して 1 回再試行することを検証する。
  // 各操作の 1 回目は必ず拒否されるモックにしているため、操作ごとに resume が走り clientId が client-2 → 3 → 4 と進む。
  // ヘッダーの並び [client-1, client-2, client-2, client-3, client-3, client-4] は「失敗した旧 ID → 再試行の新 ID」が 3 組続いたもの。
  it('re-registers and retries attachment upload, removal, and hydration', async () => {
    let resumeCalls = 0;
    const attempts = new Map<string, number>();
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        resumeCalls += 1;
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: `client-${resumeCalls + 1}`,
          state: {},
        });
      }
      const operation = `${req.method} ${new URL(req.url).pathname}`;
      const attempt = (attempts.get(operation) ?? 0) + 1;
      attempts.set(operation, attempt);
      if (attempt === 1) return invalidClientIdResponse();
      if (req.method === 'POST') {
        return jsonResponse(201, {
          type: 'image',
          attachmentId: 'media-uploaded',
          mimeType: 'image/png',
          size: 3,
        });
      }
      if (req.method === 'DELETE') {
        return jsonResponse(200, { removed: true });
      }
      if (req.method === 'GET') {
        return new Response(Uint8Array.of(1, 2, 3), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const session = newSession(
      new DaemonClient({ baseUrl: 'http://daemon', fetch }),
    );

    await expect(
      session.uploadAttachment(
        new Blob([Uint8Array.of(1, 2, 3)]),
        'image.png',
        'image/png',
      ),
    ).resolves.toMatchObject({ attachmentId: 'media-uploaded' });
    await expect(session.removeAttachment('media-uploaded')).resolves.toBe(
      true,
    );
    const hydrateBlock = (
      session as unknown as {
        hydrateBlock(block: unknown): Promise<unknown>;
      }
    ).hydrateBlock.bind(session);
    await expect(
      hydrateBlock({
        type: 'image',
        attachmentId: 'media-read',
        mimeType: 'image/png',
        size: 3,
      }),
    ).resolves.toEqual({
      type: 'image',
      data: 'AQID',
      mimeType: 'image/png',
      attachmentId: 'media-read',
    });

    expect(resumeCalls).toBe(3);
    expect(session.clientId).toBe('client-4');
    expect(
      calls
        .filter((call) => !call.url.endsWith('/resume'))
        .map((call) => call.headers['x-qwen-client-id']),
    ).toEqual([
      'client-1',
      'client-2',
      'client-2',
      'client-3',
      'client-3',
      'client-4',
    ]);
  });

  // 【補足】SSE 購読中の非ブロッキング prompt（202 受理 → turn_complete で完了）でも自己修復が働くことを検証する。
  // 再試行で受理された新しい promptId（p-2）で完了待ちに登録され、その turn_complete で prompt() が完了する。
  it('re-registers and retries once on the non-blocking prompt path', async () => {
    let promptCalls = 0;
    let resumeCalls = 0;
    let eventsController:
      | ReadableStreamDefaultController<Uint8Array>
      | undefined;
    const encoder = new TextEncoder();
    const { fetch, calls } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        resumeCalls++;
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        });
      }
      if (requestPathEndsWith(req, '/session/s-1/events')) {
        return pendingSseResponse(
          () => {},
          (controller) => {
            eventsController = controller;
          },
        );
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        if (promptCalls === 1) return invalidClientIdResponse();
        return jsonResponse(202, { promptId: 'p-2', lastEventId: 0 });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = newSession(client);
    // Activate the SSE subscription so prompt() takes the non-blocking path.
    // SSE 購読を有効にして、prompt() が非ブロッキング経路を通るようにする。
    const eventsAbort = new AbortController();
    const eventPump = (async () => {
      for await (const _event of session.events({
        signal: eventsAbort.signal,
      })) {
        /* keep subscription active */
        // （購読を維持するためだけのループなので、受け取ったイベントは何もしない）
      }
    })().catch(() => {});
    await vi.waitFor(() => {
      expect(
        calls.filter((c) => requestPathEndsWith(c, '/events')),
      ).toHaveLength(1);
    });

    const promptPromise = session
      .prompt({ prompt: [{ type: 'text', text: 'hi' }] })
      .catch((err: unknown) => err);
    // The retried prompt registers a pending entry under the new promptId.
    // 再送したプロンプトは、新しい promptId で完了待ちリストに登録される。
    await waitForPendingPrompt(session, 'p-2');
    eventsController?.enqueue(encoder.encode(turnCompleteFrame('p-2')));

    await expect(promptPromise).resolves.toEqual({ stopReason: 'end_turn' });
    expect(resumeCalls).toBe(1);
    expect(promptCalls).toBe(2);
    const promptRequests = calls.filter((c) =>
      c.url.endsWith('/session/s-1/prompt'),
    );
    expect(promptRequests[1]?.headers['x-qwen-client-id']).toBe('client-2');

    eventsController?.close();
    eventsAbort.abort();
    await eventPump;
  });

  // 【補足】再試行でも invalid_client_id が返った場合は、それ以上再登録・再試行せずにエラーを返すことを検証する（無限ループ防止）。
  // resume は 1 回、/prompt は 2 回で止まる。
  it('propagates the error when the retried prompt is also invalid_client_id (no loop)', async () => {
    let promptCalls = 0;
    let resumeCalls = 0;
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        resumeCalls++;
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        });
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        return invalidClientIdResponse();
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = newSession(client);

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).rejects.toMatchObject({
      status: 400,
      body: { code: 'invalid_client_id' },
    });
    expect(resumeCalls).toBe(1);
    expect(promptCalls).toBe(2);
  });

  // 【補足】500 など invalid_client_id 以外のエラーでは、再登録も再試行もしないことを検証する。
  // 無関係なエラーで再送すると、プロンプトが二重実行される恐れがあるため。
  it('does not re-register or retry on a non-invalid_client_id error', async () => {
    let promptCalls = 0;
    let resumeCalls = 0;
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        resumeCalls++;
        return jsonResponse(200, { clientId: 'client-2' });
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        return jsonResponse(500, { error: 'boom' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = newSession(client);

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).rejects.toThrow('POST /session/:id/prompt: boom');
    expect(promptCalls).toBe(1);
    expect(resumeCalls).toBe(0);
    expect(session.clientId).toBe('client-1');
  });

  // 【補足】同じ 400 でも code が invalid_client_id 以外（validation_error など）なら再試行しないことを検証する。
  // ステータスコードだけでなく code まで見て判定していることの確認。
  it('does not re-register or retry on 400 with a different error code', async () => {
    let promptCalls = 0;
    let resumeCalls = 0;
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        resumeCalls++;
        return jsonResponse(200, { clientId: 'client-2' });
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        return jsonResponse(400, {
          code: 'validation_error',
          error: 'bad request',
        });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = newSession(client);

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).rejects.toMatchObject({
      status: 400,
      body: { code: 'validation_error' },
    });
    expect(promptCalls).toBe(1);
    expect(resumeCalls).toBe(0);
    expect(session.clientId).toBe('client-1');
  });

  // 【補足】再登録（resume）自体が失敗（404 session gone）した場合、そのエラーを呼び出し側に返し、
  // clientId は元のまま、さらに「再登録処理中」のガード（in-flight の Promise）を解除することを検証する。
  // ガードが残ると、次のプロンプトが失敗した再登録の結果を待ち続けたり、再利用したりしてしまう。
  // 2 回目のプロンプトでは改めて resume が走り（計 2 回）、成功する。
  it('propagates a reattach failure and clears the in-flight guard', async () => {
    let promptCalls = 0;
    let resumeCalls = 0;
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        resumeCalls++;
        if (resumeCalls === 1) {
          return jsonResponse(404, { error: 'session gone' });
        }
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        });
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        if (promptCalls <= 2) return invalidClientIdResponse();
        return jsonResponse(200, { stopReason: 'end_turn' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = newSession(client);

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'hi' }] }),
    ).rejects.toThrow('POST /session/:id/resume: session gone');
    expect(resumeCalls).toBe(1);
    expect(session.clientId).toBe('client-1');

    await expect(
      session.prompt({ prompt: [{ type: 'text', text: 'retry' }] }),
    ).resolves.toEqual({ stopReason: 'end_turn' });
    expect(resumeCalls).toBe(2);
    expect(promptCalls).toBe(3);
    expect(session.clientId).toBe('client-2');
  });

  // 【補足】2 つのプロンプトが同時に invalid_client_id を受けても、resume は 1 回だけ行い、その結果（client-2）を両方で共有して再試行することを検証する。
  // 並行して何度も再登録すると、clientId が次々と入れ替わり、互いの再試行を無効にしてしまうため。
  it('coalesces concurrent reattach into a single re-registration', async () => {
    let promptCalls = 0;
    let resumeCalls = 0;
    const { fetch } = recordingFetch((req) => {
      if (req.url.endsWith('/session/s-1/resume')) {
        resumeCalls++;
        return jsonResponse(200, {
          sessionId: 's-1',
          workspaceCwd: '/work/a',
          attached: true,
          clientId: 'client-2',
          state: {},
        });
      }
      if (req.url.endsWith('/session/s-1/prompt')) {
        promptCalls++;
        // First two concurrent prompts are rejected; retries succeed.
        // 同時に送られた最初の 2 件は拒否し、再試行分は成功させる。
        if (promptCalls <= 2) return invalidClientIdResponse();
        return jsonResponse(200, { stopReason: 'end_turn' });
      }
      return jsonResponse(500, { error: `unexpected ${req.url}` });
    });
    const client = new DaemonClient({ baseUrl: 'http://daemon', fetch });
    const session = newSession(client);

    const [a, b] = await Promise.all([
      session.prompt({ prompt: [{ type: 'text', text: 'a' }] }),
      session.prompt({ prompt: [{ type: 'text', text: 'b' }] }),
    ]);
    expect(a).toEqual({ stopReason: 'end_turn' });
    expect(b).toEqual({ stopReason: 'end_turn' });
    expect(resumeCalls).toBe(1);
    expect(session.clientId).toBe('client-2');
  });

  // 【補足】workspaceCwd を持たない standalone セッション情報でも構築でき、workspaceCwd は undefined ではなく空文字列 '' になることを検証する。
  // 既存の利用者コードが workspaceCwd を string 前提で扱っているため、型の互換性を保つための仕様。
  it('accepts workspace-less standalone metadata while keeping workspaceCwd a string', () => {
    const client = new DaemonClient({ baseUrl: 'http://daemon' });
    const standalone = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'sa-1',
        attached: false,
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      },
    });
    expect(standalone.restoreStrategy).toEqual({ kind: 'standalone' });
    expect(standalone.workspaceCwd).toBe('');
    expect(standalone.session.workspaceCwd).toBe('');
  });

  // 【補足】waitForEventStream() の動作を検証する。
  // 1. 購読を開始し、トランスポートがストリーム受理（onSseStreamAccepted）を通知すると、待っていた waitForEventStream が resolve する。
  //    （プロンプト送信前に「イベントを受け取れる状態」になったことを保証するために使う。）
  // 2. ストリームが閉じると準備完了状態がリセットされ、次の waitForEventStream は再び待機状態になり、abort で reject できる。
  // vi.spyOn(client, 'subscribeEvents') でトランスポートの購読を、手動で終了させられる非同期ジェネレーターに差し替えている。
  it('waits for accepted event stream readiness and resets when the stream closes', async () => {
    let releaseStream: (() => void) | undefined;
    let notifyAccepted: ((streamId?: string) => void) | undefined;
    const client = new DaemonClient({ baseUrl: 'http://daemon' });
    vi.spyOn(client, 'subscribeEvents').mockImplementation(
      async function* (_sessionId, opts) {
        notifyAccepted = opts.onSseStreamAccepted;
        await new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        yield* [];
      },
    );
    const session = new DaemonSessionClient({
      client,
      session: {
        sessionId: 'sa-stream',
        attached: false,
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      },
    });

    const controller = new AbortController();
    const waitPromise = session.waitForEventStream(controller.signal);
    const iter = session.events();
    const nextPromise = iter.next();
    await Promise.resolve();

    notifyAccepted?.('stream-1');
    await expect(waitPromise).resolves.toBeUndefined();

    // Closing the stream clears readiness so a subsequent wait respects abort.
    // ストリームを閉じると準備完了状態が消えるので、次の待機は abort に従って中断できる。
    releaseStream?.();
    await nextPromise;

    const aborted = new AbortController();
    const secondWait = session.waitForEventStream(aborted.signal);
    aborted.abort(new DOMException('Cancelled', 'AbortError'));
    await expect(secondWait).rejects.toThrow('Cancelled');
  });
});
