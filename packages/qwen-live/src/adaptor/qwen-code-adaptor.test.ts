/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { QwenCodeAdaptor } from './qwen-code-adaptor.js';
import type {
  DaemonClientLike,
  QwenCodeAdaptorOptions,
} from './qwen-code-adaptor.js';
import type { BackendEvent, BackendHandle, ContentBlock } from './types.js';

// 【補足】このファイルの役割: qwen-code-adaptor.ts の QwenCodeAdaptor（`qwen serve` デーモンを REST/SSE で操作する
// バックエンドアダプター）の単体テスト。
// - デーモンとの通信部分（DaemonClientLike）を vi.fn() のモック（makeClient）に差し替え、HTTP を使わずに検証する。
// - SSE のイベントストリームは非同期ジェネレーター（envelopeStream）で、決まったイベント列を流して再現する。
// - 検証対象: preflight（機能確認）、セッション作成/一覧、prompt の受付とステアリング（実行中ターンへの追加指示）、
//   イベントの正規化（turn_started / activity / turn_complete / permission_request など）、
//   バックグラウンドターンの扱い、権限要求への投票（respondPermission）、close、画像の添付。
// 用語: promptId = qwen serve がプロンプトごとに発行する ID。アダプターはこれを jobRef としてオーケストレーターに渡す。

/** Mirrors REQUIRED_FEATURES in qwen-code-adaptor.ts. （qwen-code-adaptor.ts の REQUIRED_FEATURES と同じ内容。デーモンが広告すべき必須機能の一覧） */
const ALL_FEATURES = [
  'session_create',
  'session_prompt',
  'session_events',
  'session_cancel',
  'session_permission_vote',
  'session_mid_turn_message_mutation',
] as const;

const CLIENT_ID = 'live-client-1';
// The id the daemon issues on create/attach; per-session calls must echo it.
// デーモンがセッション作成/接続（attach）時に発行する ID。セッション単位の呼び出しではこれを送り返す必要がある。
// 【補足】CLIENT_ID はアダプター自身の ID（作成要求で使う）、ISSUED_CLIENT_ID はデーモンが発行した ID で、
// 以降の prompt や権限投票などで使われる。テストはどちらが使われたかを区別して検証する。
const ISSUED_CLIENT_ID = 'daemon-issued-7';
const BASE_URL = 'http://127.0.0.1:0';
const SESSION_ID = 'sess-1';

// 【補足】SSE で届くイベントの封筒（envelope）の形。type がイベント種別、data が中身、
// promptId はどのプロンプト（ターン）に属するか、originatorClientId はその操作をしたクライアントの ID。
interface EventEnvelope {
  id?: number;
  v: 1;
  type: string;
  data: unknown;
  promptId?: string;
  originatorClientId?: string;
}

// 【補足】ReturnType<...> は関数の戻り値の型を取り出すユーティリティ型。subscribeEvents の戻り値（非同期イテラブル）の型になる。
type EnvelopeStream = ReturnType<DaemonClientLike['subscribeEvents']>;

// 【補足】EventEnvelope を簡潔に作るヘルパー。extra で promptId / originatorClientId だけを任意指定できる。
function envelope(
  type: string,
  data: unknown = {},
  extra: Partial<Pick<EventEnvelope, 'promptId' | 'originatorClientId'>> = {},
): EventEnvelope {
  return { v: 1, type, data, ...extra };
}

// 【補足】与えた封筒を順に yield する非同期ジェネレーター（async function*）。SSE ストリームの代わりに使う。
// Java の Iterator を非同期にしたもので、受け手は for await で 1 件ずつ読む。
async function* envelopeStream(
  envelopes: readonly EventEnvelope[],
): EnvelopeStream {
  for (const item of envelopes) yield item;
}

// 【補足】DaemonClientLike のモックを作る。既定では全メソッドが成功し、必須機能をすべて広告する。
// overrides で一部のメソッドだけ差し替えて、エラーや特殊な応答を再現する。
function makeClient(
  overrides: Partial<DaemonClientLike> = {},
): DaemonClientLike {
  return {
    capabilities: vi.fn(async () => ({
      features: [...ALL_FEATURES],
      workspaceCwd: '/daemon-ws',
    })),
    createOrAttachSession: vi.fn(async () => ({
      sessionId: SESSION_ID,
      clientId: ISSUED_CLIENT_ID,
    })),
    listWorkspaceSessions: vi.fn(async () => []),
    promptNonBlocking: vi.fn(async () => ({ promptId: 'p1' })),
    subscribeEvents: vi.fn(() => envelopeStream([])),
    enqueueMidTurnMessage: vi.fn(async () => ({ accepted: true })),
    cancel: vi.fn(async () => undefined),
    removePendingPrompt: vi.fn(async () => ({ removed: true })),
    respondToSessionPermission: vi.fn(async () => true),
    uploadSessionAttachment: vi.fn(async () => ({
      type: 'resource_link',
      uri: 'attachment://shot',
    })),
    updateSessionMetadata: vi.fn(async () => ({})),
    ...overrides,
  };
}

// 【補足】モッククライアントを使う QwenCodeAdaptor を作る（defaultCwd は '/ws'）。
function makeAdaptor(
  client: DaemonClientLike,
  options: Partial<QwenCodeAdaptorOptions> = {},
): QwenCodeAdaptor {
  return new QwenCodeAdaptor({
    baseUrl: BASE_URL,
    client,
    clientId: CLIENT_ID,
    defaultCwd: '/ws',
    ...options,
  });
}

// 【補足】セッション ID からバックエンドハンドルを作る。
function handleFor(id: string = SESSION_ID): BackendHandle {
  return { id, adaptor: 'qwen-code' };
}

// 【補足】events() のストリームを最後まで読み、全イベントを配列で返す（ストリームが終わると session_closed で終了する）。
async function collect(
  adaptor: QwenCodeAdaptor,
  handle: BackendHandle,
): Promise<BackendEvent[]> {
  const events: BackendEvent[] = [];
  for await (const event of adaptor.events(handle)) events.push(event);
  return events;
}

// 【補足】権限要求（permission_request）イベントの封筒を作る。選択肢は 'allow'（表示名あり）と 'deny'。
function permissionRequestEnvelope(requestId = 'req-1'): EventEnvelope {
  return envelope('permission_request', {
    requestId,
    toolCall: { name: 'Bash', command: 'rm -rf /tmp' },
    // The ACP wire field for display text is `name` (there is no `label`).
    // ACP の通信上、表示テキストのフィールド名は `name`（`label` は存在しない）。
    options: [{ optionId: 'allow', name: 'Allow once' }, { optionId: 'deny' }],
  });
}

/** Feeds one permission_request through the event stream to seed options. （権限要求を 1 件イベントストリームに流し、アダプターに選択肢を記憶させる） */
// 【補足】respondPermission() は、事前に受け取った権限要求の選択肢（options）から投票する optionId を選ぶため、
// 投票テストの前にこれで選択肢を登録しておく。mockReturnValueOnce で次の 1 回の購読だけこのストリームにする。
async function seedPermissionOptions(
  adaptor: QwenCodeAdaptor,
  client: DaemonClientLike,
  requestId = 'req-1',
): Promise<void> {
  await adaptor.createSession();
  vi.mocked(client.subscribeEvents).mockReturnValueOnce(
    envelopeStream([permissionRequestEnvelope(requestId)]),
  );
  await collect(adaptor, handleFor());
}

// 【補足】preflight()（起動時のデーモン接続確認）のテスト群。エラーメッセージが原因と対処を正しく示すことが重要。
describe('QwenCodeAdaptor.preflight', () => {
  // 【補足】デーモンが必須機能の一部を広告しない（古いバージョンなど）場合、不足している機能名を列挙したエラーになることを確認する。
  it('throws listing the missing capabilities', async () => {
    const client = makeClient({
      capabilities: vi.fn(async () => ({
        features: ALL_FEATURES.filter(
          (feature) =>
            feature !== 'session_cancel' &&
            feature !== 'session_mid_turn_message_mutation',
        ),
        workspaceCwd: '/daemon-ws',
      })),
    });
    const adaptor = makeAdaptor(client);

    await expect(adaptor.preflight()).rejects.toThrow(
      /missing required capabilities.*session_cancel, session_mid_turn_message_mutation/,
    );
  });

  // 【補足】接続拒否（ECONNREFUSED）などのネットワークエラーでは、接続先 URL と元のエラー、
  // そして「qwen serve を起動してください」というヒントを含むエラーにすることを確認する。
  it('wraps network errors with the baseUrl and a start hint', async () => {
    const client = makeClient({
      capabilities: vi.fn(async () => {
        throw new Error('connect ECONNREFUSED');
      }),
    });
    const adaptor = makeAdaptor(client);

    const error = await adaptor.preflight().then(
      () => {
        throw new Error('preflight resolved unexpectedly');
      },
      (raised: unknown) => raised as Error,
    );
    expect(error.message).toContain(BASE_URL);
    expect(error.message).toContain('connect ECONNREFUSED');
    expect(error.message).toContain('qwen serve');
  });

  // 【補足】HTTP 401 など「デーモンは応答したが拒否した」場合は、「到達できない/起動して」という誤った案内をせず、
  // ステータスコードとトークン（認証）の問題であることを示すことを確認する。
  it('distinguishes an HTTP refusal from an unreachable daemon', async () => {
    const client = makeClient({
      capabilities: vi.fn(async () => {
        throw Object.assign(new Error('Unauthorized'), {
          name: 'DaemonHttpError',
          status: 401,
        });
      }),
    });
    const adaptor = makeAdaptor(client);

    const error = await adaptor.preflight().then(
      () => {
        throw new Error('preflight resolved unexpectedly');
      },
      (raised: unknown) => raised as Error,
    );
    // The daemon responded — telling the operator to start one misdirects.
    // デーモンは応答している。それなのに「起動して」と案内すると利用者を誤った方向へ導いてしまう。
    expect(error.message).not.toContain('not reachable');
    expect(error.message).not.toContain('Start it');
    expect(error.message).toContain('401');
    expect(error.message).toContain('token');
    expect(error.message).toContain(BASE_URL);
  });

  // 【補足】defaultCwd を指定しない場合、preflight で取得したデーモンの作業ディレクトリ（workspaceCwd）が
  // 以降の createSession で使われることを確認する。
  it('remembers the daemon workspaceCwd for later createSession calls', async () => {
    const client = makeClient();
    const adaptor = new QwenCodeAdaptor({
      baseUrl: BASE_URL,
      client,
      clientId: CLIENT_ID,
      // No defaultCwd: the preflight-discovered workspaceCwd must win.
      // defaultCwd なし: preflight で見つけた workspaceCwd が採用されなければならない。
    });

    await adaptor.preflight();
    await adaptor.createSession();

    expect(client.createOrAttachSession).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: '/daemon-ws' }),
      CLIENT_ID,
    );
  });
});

// 【補足】createSession()（コーディングセッションの作成）のテスト群。
describe('QwenCodeAdaptor.createSession', () => {
  // 【補足】作成要求が「thread スコープ・作成元 qwen-live」で送られ、ハンドルが返り、まだ busy ではないことを確認する。
  it('requests a thread-scoped qwen-live session and returns the handle', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);

    const handle = await adaptor.createSession();

    expect(client.createOrAttachSession).toHaveBeenCalledWith(
      {
        workspaceCwd: '/ws',
        sessionScope: 'thread',
        sourceType: 'qwen-live',
      },
      CLIENT_ID,
    );
    expect(handle).toEqual({ id: SESSION_ID, adaptor: 'qwen-code' });
    expect(adaptor.isBusy(handle)).toBe(false);
    // No label requested: no metadata round-trip.
    // ラベル指定なし: メタデータ更新の往復通信は発生しない。
    expect(client.updateSessionMetadata).not.toHaveBeenCalled();
  });

  // 【補足】label を指定すると、デーモン発行の clientId を使ってセッションの表示名（displayName）を更新することを確認する。
  it('applies the requested label via a session metadata update', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);

    await adaptor.createSession({ label: 'payroll refactor' });

    expect(client.updateSessionMetadata).toHaveBeenCalledWith(
      SESSION_ID,
      { displayName: 'payroll refactor' },
      ISSUED_CLIENT_ID,
    );
  });

  // 【補足】既存セッションに接続した際、デーモンが「実行中のプロンプトあり（hasActivePrompt）」と返したら、
  // 即座に busy として扱うことを確認する（イベントを待たずに状態を正しくするため）。
  it('marks the session busy immediately when hasActivePrompt is set', async () => {
    const client = makeClient({
      createOrAttachSession: vi.fn(async () => ({
        sessionId: SESSION_ID,
        hasActivePrompt: true,
      })),
    });
    const adaptor = makeAdaptor(client);

    const handle = await adaptor.createSession();

    expect(adaptor.isBusy(handle)).toBe(true);
  });
});

// 【補足】listSessions()（既存セッション一覧）のテスト群。
describe('QwenCodeAdaptor.listSessions', () => {
  // 【補足】SDK の既定（最初の 1 ページ分だけ）ではなく、pageSize 1000 で一覧全体を要求することを確認する。
  it('requests a full catalog page instead of the SDK default first page', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);

    await adaptor.listSessions();

    expect(client.listWorkspaceSessions).toHaveBeenCalledWith('/ws', {
      pageSize: 1000,
    });
  });

  // 【補足】セッション一覧はディレクトリ（cwd）単位でしか取得できないため、既定 cwd と、セッションを作成した
  // 全 cwd を問い合わせ、sessionId で重複を除くことを確認する。重複行が先の情報（ラベル 'main'）を上書きしないことも確認する。
  it('queries every cwd sessions were created in, deduping by sessionId', async () => {
    const client = makeClient({
      listWorkspaceSessions: vi.fn(async (cwd: string) =>
        cwd === '/other'
          ? [{ sessionId: 'sess-other' }, { sessionId: SESSION_ID }]
          : [{ sessionId: SESSION_ID, displayName: 'main' }],
      ),
    });
    const adaptor = makeAdaptor(client);
    vi.mocked(client.createOrAttachSession).mockResolvedValueOnce({
      sessionId: 'sess-other',
      clientId: ISSUED_CLIENT_ID,
    });
    await adaptor.createSession({ cwd: '/other' });

    const sessions = await adaptor.listSessions();

    const queried = vi
      .mocked(client.listWorkspaceSessions)
      .mock.calls.map((call) => call[0]);
    expect(queried).toContain('/ws');
    expect(queried).toContain('/other');
    expect(sessions.map((s) => s.handle.id).sort()).toEqual([
      SESSION_ID,
      'sess-other',
    ]);
    // The duplicate row from '/other' must not clobber the first mapping.
    // '/other' から来た重複行が、最初の対応付けを上書きしてはならない。
    expect(sessions.find((s) => s.handle.id === SESSION_ID)?.label).toBe(
      'main',
    );
    expect(sessions.find((s) => s.handle.id === 'sess-other')?.cwd).toBe(
      '/other',
    );
  });

  // 【補足】アダプターが追跡していないセッションの状態は hasActivePrompt から決める（true=busy、false=idle、なし=unknown）。
  it('derives busy/idle for untracked sessions from hasActivePrompt', async () => {
    const client = makeClient({
      listWorkspaceSessions: vi.fn(async () => [
        { sessionId: 'a', hasActivePrompt: true },
        { sessionId: 'b', hasActivePrompt: false },
        { sessionId: 'c' },
      ]),
    });
    const adaptor = makeAdaptor(client);

    const sessions = await adaptor.listSessions();

    expect(sessions.map((s) => s.state)).toEqual(['busy', 'idle', 'unknown']);
  });
});

// 【補足】prompt()（プロンプト送信）の基本動作と、ステアリング結果の識別に関するテスト群。
describe('QwenCodeAdaptor.prompt', () => {
  // 【補足】ステアリング（途中注入: enqueueMidTurnMessage）の応答が遅れて返る間に、注入されたターンが完了し、
  // 無関係な次のターン（unrelated-next-turn）が始まった場合を再現する。
  // 受領証は自分の messageId（'our-message'）を保持し、無関係な次ターンの jobRef を誤って付けないことを確認する。
  // `let finish!:` で応答 Promise の resolve を外に取り出し、応答のタイミングをテストが制御している。
  it('does not attribute an acknowledged message to the next turn after its enqueue round trip', async () => {
    let finish!: (value: { accepted: boolean; messageId?: string }) => void;
    const client = makeClient({
      createOrAttachSession: vi.fn(async () => ({
        sessionId: SESSION_ID,
        hasActivePrompt: true,
      })),
      enqueueMidTurnMessage: vi.fn(
        () =>
          new Promise<{ accepted: boolean; messageId?: string }>((resolve) => {
            finish = resolve;
          }),
      ),
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope(
            'mid_turn_message_injected',
            { messageIds: ['our-message'] },
            { promptId: 'joined-turn' },
          ),
          envelope('turn_complete', {}, { promptId: 'joined-turn' }),
          envelope(
            'pending_prompt_started',
            {},
            { promptId: 'unrelated-next-turn' },
          ),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();
    const pending = adaptor.prompt(
      handle,
      [{ type: 'text', text: 'Append instruction' }],
      { steer: true },
    );
    await collect(adaptor, handle);
    finish({ accepted: true, messageId: 'our-message' });
    const receipt = await pending;
    expect(receipt.joinedMessageId).toBe('our-message');
    expect(receipt.jobRef).toBeUndefined();
    expect(adaptor.isBusy(handle)).toBe(true);
  });

  // 【補足】外部（他クライアント）が始めたターンにまだ jobRef が観測されていない状態でステアリングした場合、
  // 受領証は jobRef なし・joinedMessageId = 自分のメッセージ ID になること、その後のイベントで
  // turn_joined（メッセージごと）と turn_complete が外部ターンの jobRef で通知され、busy が解除されることを確認する。
  it('preserves the exact message identity when an external active turn has no observed ref yet', async () => {
    const client = makeClient({
      createOrAttachSession: vi.fn(async () => ({
        sessionId: SESSION_ID,
        clientId: ISSUED_CLIENT_ID,
        hasActivePrompt: true,
      })),
      enqueueMidTurnMessage: vi.fn(async () => ({
        accepted: true,
        messageId: 'our-message',
      })),
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope(
            'mid_turn_message_injected',
            { messageIds: ['our-message', 'another-message'] },
            { promptId: 'external-turn' },
          ),
          envelope('turn_complete', {}, { promptId: 'external-turn' }),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();
    const receipt = await adaptor.prompt(
      handle,
      [{ type: 'text', text: 'Join external' }],
      {
        steer: true,
      },
    );
    expect(receipt.jobRef).toBeUndefined();
    expect(receipt).toMatchObject({
      status: 'accepted',
      joinedActiveTurn: true,
      joinedMessageId: 'our-message',
    });
    const events = await collect(adaptor, handle);
    expect(events.slice(0, 2)).toEqual([
      {
        type: 'turn_joined',
        messageId: 'our-message',
        jobRef: 'external-turn',
      },
      {
        type: 'turn_joined',
        messageId: 'another-message',
        jobRef: 'external-turn',
      },
    ]);
    expect(events[2]).toMatchObject({
      type: 'turn_complete',
      jobRef: 'external-turn',
    });
    expect(adaptor.isBusy(handle)).toBe(false);
  });

  // 【補足】通常のプロンプト: テキストブロックがそのまま promptNonBlocking に渡され、デーモン発行の clientId が使われ、
  // promptId（'p1'）を jobRef とする accepted の受領証が返り、busy になることを確認する。
  it('converts text blocks, returns an accepted receipt, and turns busy', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();

    const receipt = await adaptor.prompt(handle, [
      { type: 'text', text: 'run the tests' },
    ]);

    expect(client.promptNonBlocking).toHaveBeenCalledWith(
      SESSION_ID,
      { prompt: [{ type: 'text', text: 'run the tests' }] },
      undefined,
      ISSUED_CLIENT_ID,
    );
    expect(receipt).toEqual({ status: 'accepted', jobRef: 'p1' });
    expect(adaptor.isBusy(handle)).toBe(true);
  });

  // 【補足】デーモンが 503（キュー満杯など）で拒否した場合、例外ではなく rejected の受領証（note に 'busy'）にし、
  // busy 状態にもしないことを確認する。音声モデルがユーザーに「混んでいる」と伝えられるようにするため。
  it('maps a 503 rejection to a rejected receipt with a busy note', async () => {
    const client = makeClient({
      promptNonBlocking: vi.fn(async () => {
        throw Object.assign(new Error('queue full'), { status: 503 });
      }),
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();

    const receipt = await adaptor.prompt(handle, [
      { type: 'text', text: 'hi' },
    ]);

    expect(receipt.status).toBe('rejected');
    expect(receipt.note).toContain('busy');
    expect(adaptor.isBusy(handle)).toBe(false);
  });
});

// 【補足】ステアリング（steer: true。実行中のターンに追加指示を差し込む）のテスト群。
// 基本方針: 差し込める確証があるときだけ「合流した（joinedActiveTurn）」と報告し、それ以外は通常プロンプトとして
// キューに入れ 'queued' と正直に報告する。
describe('QwenCodeAdaptor.prompt steering', () => {
  // 【補足】接続時点で実行中のプロンプトがある（busy な）セッションを持つアダプターを作るヘルパー。
  async function busyAdaptor(client: DaemonClientLike) {
    vi.mocked(client.createOrAttachSession).mockResolvedValueOnce({
      sessionId: SESSION_ID,
      hasActivePrompt: true,
      clientId: ISSUED_CLIENT_ID,
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();
    return { adaptor, handle };
  }

  // 【補足】接続時にバックグラウンドターン（backgroundTurn）が実行中と分かっている場合、SSE をまだ 1 件も受信していなくても、
  // 途中注入はせず通常プロンプトとしてキューに入れる（'queued'）ことを確認する。
  it('queues a steer when attaching during a background turn before any SSE frame', async () => {
    const client = makeClient({
      createOrAttachSession: vi.fn(async () => ({
        sessionId: SESSION_ID,
        clientId: ISSUED_CLIENT_ID,
        hasActivePrompt: true,
        backgroundTurn: { turnId: 'bg-1' },
      })),
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();

    const receipt = await adaptor.prompt(
      handle,
      [{ type: 'text', text: 'do X' }],
      { steer: true },
    );

    expect(client.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(client.promptNonBlocking).toHaveBeenCalledOnce();
    expect(receipt).not.toHaveProperty('joinedActiveTurn');
    expect(receipt).toMatchObject({ status: 'queued', jobRef: 'p1' });
  });

  it('queues a steer instead of joining a background-only turn', async () => {
    // Attach while only an automatic background turn runs: busy was seeded
    // from the widened hasActivePrompt, and the background drain can never
    // produce a turn_joined/terminal for an orchestrator job, so the
    // handoff must queue as a full prompt instead of steering.
    // 自動のバックグラウンドターンだけが走っているときに接続した場合: busy は拡張された hasActivePrompt から設定されるが、
    // バックグラウンドの drain はオーケストレーターのジョブに対する turn_joined や終了イベントを決して生まない。
    // したがって引き継ぎ（handoff）はステアリングではなく完全なプロンプトとしてキューに入れなければならない。
    // 【補足】ストリームの最初のフレーム（バックグラウンドターン開始）を処理させてから prompt() を呼ぶため、
    // processed / streamGate の 2 つの Promise で進行を制御している。
    let firstFrameProcessed!: () => void;
    const processed = new Promise<void>((resolve) => {
      firstFrameProcessed = resolve;
    });
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((resolve) => {
      releaseStream = resolve;
    });
    const client = makeClient({
      createOrAttachSession: vi.fn(async () => ({
        sessionId: SESSION_ID,
        clientId: ISSUED_CLIENT_ID,
        hasActivePrompt: true,
      })),
      subscribeEvents: vi.fn(() =>
        (async function* () {
          yield envelope(
            'session_update',
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Background turn' },
                _meta: {
                  source: 'background_notification_turn_started',
                  qwenDiscreteMessage: true,
                  backgroundTurn: { turnId: 'bg-1' },
                },
              },
            },
            { promptId: 'bg-1' },
          );
          // The consumer pulls the next frame only after normalizing this
          // one, so reaching here proves backgroundTurnId is armed.
          // 消費側はこのフレームを正規化し終えてから次のフレームを要求するので、ここに到達した時点で
          // backgroundTurnId が設定済みであることが保証される。
          firstFrameProcessed();
          await streamGate;
        })(),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();
    const drained = (async () => {
      for await (const event of adaptor.events(handle)) void event;
    })();
    await processed;

    const receipt = await adaptor.prompt(
      handle,
      [{ type: 'text', text: 'do X' }],
      { steer: true },
    );

    expect(client.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(client.promptNonBlocking).toHaveBeenCalledOnce();
    expect(receipt).not.toHaveProperty('joinedActiveTurn');
    expect(receipt).toMatchObject({ status: 'queued', jobRef: 'p1' });

    releaseStream();
    await drained;
  });

  // 【補足】実行中のターンへの途中注入が受け付けられた場合、複数のテキストブロックを空行区切りで 1 つのメッセージにして送り、
  // 通常プロンプトは送らず、accepted + joinedActiveTurn=true を返すことを確認する。
  it('joins the active turn when the mid-turn injection is accepted', async () => {
    const client = makeClient();
    const { adaptor, handle } = await busyAdaptor(client);

    const receipt = await adaptor.prompt(
      handle,
      [
        { type: 'text', text: 'also update the docs' },
        { type: 'text', text: 'and keep it short' },
      ],
      { steer: true },
    );

    expect(client.enqueueMidTurnMessage).toHaveBeenCalledWith(
      SESSION_ID,
      'also update the docs\n\nand keep it short',
      { clientId: ISSUED_CLIENT_ID },
    );
    expect(client.promptNonBlocking).not.toHaveBeenCalled();
    expect(receipt.status).toBe('accepted');
    expect(receipt.joinedActiveTurn).toBe(true);
  });

  // 【補足】途中注入が拒否された（accepted: false）場合、通常プロンプトとしてキューに入れ、'queued' を返すことを確認する。
  it('falls back to a queued prompt when the injection is rejected', async () => {
    const client = makeClient({
      enqueueMidTurnMessage: vi.fn(async () => ({ accepted: false })),
    });
    const { adaptor, handle } = await busyAdaptor(client);

    const receipt = await adaptor.prompt(
      handle,
      [{ type: 'text', text: 'next up' }],
      { steer: true },
    );

    expect(client.enqueueMidTurnMessage).toHaveBeenCalledOnce();
    expect(client.promptNonBlocking).toHaveBeenCalledOnce();
    expect(receipt.status).toBe('queued');
    expect(receipt.jobRef).toBe('p1');
    expect(receipt.joinedActiveTurn).toBeUndefined();
  });

  // 【補足】途中注入が 400（メッセージが長すぎる等）で失敗した場合も、通常プロンプトにフォールバックすることを確認する。
  it('falls back to a queued prompt when the injection is rejected with 400', async () => {
    // The mid-turn route caps the message length with a 400; the identical
    // payload is admissible as a queued full prompt.
    // 途中注入のルートはメッセージ長を 400 で制限するが、同じ内容でもキューに入れる通常プロンプトとしては受け付けられる。
    const client = makeClient({
      enqueueMidTurnMessage: vi.fn(async () => {
        throw Object.assign(new Error('message too long'), {
          name: 'DaemonHttpError',
          status: 400,
        });
      }),
    });
    const { adaptor, handle } = await busyAdaptor(client);

    const receipt = await adaptor.prompt(
      handle,
      [{ type: 'text', text: 'a very long steer' }],
      { steer: true },
    );

    expect(client.enqueueMidTurnMessage).toHaveBeenCalledOnce();
    expect(client.promptNonBlocking).toHaveBeenCalledOnce();
    expect(receipt.status).toBe('queued');
    expect(receipt.joinedActiveTurn).toBeUndefined();
  });

  // 【補足】400 以外（500 など）の失敗は想定外の障害なので、フォールバックせずにそのまま例外を投げることを確認する。
  it('rethrows non-400 mid-turn injection failures', async () => {
    const client = makeClient({
      enqueueMidTurnMessage: vi.fn(async () => {
        throw Object.assign(new Error('daemon exploded'), { status: 500 });
      }),
    });
    const { adaptor, handle } = await busyAdaptor(client);

    await expect(
      adaptor.prompt(handle, [{ type: 'text', text: 'x' }], { steer: true }),
    ).rejects.toThrow('daemon exploded');
    expect(client.promptNonBlocking).not.toHaveBeenCalled();
  });

  // 【補足】画像を含むステアリングは、途中注入（テキストのみ対応）を使わず、画像をアップロードしたうえで通常プロンプトにすることを確認する。
  it('falls back to a full prompt when a steer payload carries images', async () => {
    const client = makeClient();
    const { adaptor, handle } = await busyAdaptor(client);

    const receipt = await adaptor.prompt(
      handle,
      [
        { type: 'text', text: 'look at this' },
        {
          type: 'image',
          mimeType: 'image/png',
          data: new Uint8Array([1, 2, 3]),
          name: 'shot.png',
        },
      ],
      { steer: true },
    );

    // Mid-turn injection is text-only; dropping the screenshot silently
    // would betray the handoff contract.
    // 途中注入はテキストのみ対応。スクリーンショットを黙って捨てると、引き継ぎの約束を破ることになる。
    expect(client.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(client.uploadSessionAttachment).toHaveBeenCalledOnce();
    expect(client.promptNonBlocking).toHaveBeenCalledOnce();
    expect(receipt.status).toBe('queued');
  });

  // 【補足】クライアント側で待機中プロンプト数の上限に達したエラー（DaemonPendingPromptLimitError）は、
  // rejected の受領証（note に 'queue is full'）に変換されることを確認する。
  it('maps the client-side pending-prompt limit error to a rejected receipt', async () => {
    const client = makeClient({
      promptNonBlocking: vi.fn(async () => {
        const error = new Error('Pending prompts full: "sess" (2/2)');
        error.name = 'DaemonPendingPromptLimitError';
        throw error;
      }),
    });
    const { adaptor, handle } = await busyAdaptor(client);
    vi.mocked(client.enqueueMidTurnMessage).mockResolvedValueOnce({
      accepted: false,
    });

    const receipt = await adaptor.prompt(
      handle,
      [{ type: 'text', text: 'one more thing' }],
      { steer: true },
    );

    expect(receipt.status).toBe('rejected');
    expect(receipt.note).toContain('queue is full');
  });

  // 【補足】セッションが待機中（idle）なら差し込む先のターンがないので、途中注入を試みずに通常プロンプトとして送ることを確認する。
  it('skips the mid-turn injection entirely when the session is idle', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();

    const receipt = await adaptor.prompt(
      handle,
      [{ type: 'text', text: 'do the thing' }],
      { steer: true },
    );

    expect(client.enqueueMidTurnMessage).not.toHaveBeenCalled();
    expect(client.promptNonBlocking).toHaveBeenCalledOnce();
    expect(receipt.status).toBe('queued');
  });
});

// 【補足】events()（SSE イベントを BackendEvent に正規化するストリーム）のテスト群。
// 主な関心: どのイベントをどのジョブ（jobRef）に帰属させるか、busy 状態をいつ立てて/解除するか、
// バックグラウンドターン（ユーザーの指示ではなく自動で走るターン）を前景のジョブと混同しないこと。
describe('QwenCodeAdaptor.events', () => {
  // 【補足】ターン開始イベントを見逃した状態（途中から購読を再開した場合など）でも、promptId 'A' の出力から
  // 実行中のジョブ A を復元して busy にすること、別の promptId（'old'）の出力を A の結果に混ぜないことを確認する。
  // [Symbol.asyncIterator]() でイテレーターを取り出し、next() で 1 件ずつ進めながら途中の状態を検証している。
  it('recovers an active ref from resumed public updates without mixing a different ref into its output', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope(
            'session_update',
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Current output' },
              },
            },
            { promptId: 'A' },
          ),
          envelope(
            'session_update',
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Stale output' },
              },
            },
            { promptId: 'old' },
          ),
          envelope('turn_complete', {}, { promptId: 'A' }),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();
    const events = adaptor.events(handle)[Symbol.asyncIterator]();
    await events.next();
    expect(adaptor.isBusy(handle)).toBe(true);
    await events.next();
    expect((await events.next()).value).toMatchObject({
      type: 'turn_complete',
      jobRef: 'A',
      detail: 'Current output',
    });
    expect(adaptor.isBusy(handle)).toBe(false);
  });

  // 【補足】A の実行中に、キュー待ちの B が終了系イベント（キャンセル・エラー・完了）を出しても、
  // そのイベントは B に帰属し、A の出力を含まず、A は busy のまま最後に正しく完了することを確認する。
  // stopReason 'cancelled' 付きの turn_complete は turn_error（'cancelled'）に変換される。
  it.each([
    ['turn_complete', { stopReason: 'cancelled' }],
    ['turn_error', { message: 'queued failure' }],
    ['prompt_cancelled', {}],
    ['turn_complete', {}],
  ])('keeps running A intact when queued B emits %s %j', async (type, data) => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope('pending_prompt_started', {}, { promptId: 'A' }),
          envelope(
            'session_update',
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Only A output' },
              },
            },
            { promptId: 'A' },
          ),
          envelope(type as string, data, { promptId: 'B' }),
          envelope('turn_complete', {}, { promptId: 'A' }),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();
    const events = adaptor.events(handle)[Symbol.asyncIterator]();
    await events.next();
    await events.next();
    const cancelled = (await events.next()).value as BackendEvent;
    expect(cancelled).toMatchObject({ jobRef: 'B' });
    expect(JSON.stringify(cancelled)).not.toContain('Only A output');
    if (type === 'turn_complete' && 'stopReason' in data)
      expect(cancelled).toMatchObject({
        type: 'turn_error',
        error: 'cancelled',
      });
    expect(adaptor.isBusy(handle)).toBe(true);
    expect((await events.next()).value).toMatchObject({
      type: 'turn_complete',
      jobRef: 'A',
      detail: 'Only A output',
    });
    expect(adaptor.isBusy(handle)).toBe(false);
  });

  // 【補足】cancelJob は jobRef を指定した待機中プロンプトの削除（removePendingPrompt）だけを使い、
  // セッション全体のキャンセル（cancel）には決してフォールバックしないことを確認する。
  // 全体キャンセルだと他のジョブ（実行中の別タスク）まで止めてしまうため。削除対象がなければ 'not_found'。
  it('uses exact pending-prompt removal and never falls back to session cancel', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();
    await adaptor.prompt(handle, [{ type: 'text', text: 'A' }]);
    expect(await adaptor.cancelJob(handle, 'p1')).toBe('stopping');
    expect(client.removePendingPrompt).toHaveBeenCalledExactlyOnceWith(
      handle.id,
      'p1',
      { clientId: ISSUED_CLIENT_ID },
    );
    expect(adaptor.isBusy(handle)).toBe(true);
    vi.mocked(client.removePendingPrompt).mockResolvedValue({ removed: false });
    expect(await adaptor.cancelJob(handle, 'missing')).toBe('not_found');
    expect(client.cancel).not.toHaveBeenCalled();
  });

  // 【補足】1 ターン分の典型的なイベント列の正規化を確認する:
  // pending_prompt_started → turn_started（busy に）、メッセージ断片 → activity（jobRef 付き）、
  // tool_call → progress（ツール名を要約として）、turn_complete → 断片を連結した summary/detail（busy 解除）、
  // そしてストリーム終了（done）。
  it('normalizes a full turn: started, buffered chunks, progress, complete', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope('pending_prompt_started', {}, { promptId: 'p1' }),
          envelope('session_update', {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Hello ' },
            },
          }),
          envelope('session_update', {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'world' },
            },
          }),
          envelope('session_update', {
            update: { sessionUpdate: 'tool_call', title: 'Run npm test' },
          }),
          envelope('turn_complete', {}, { promptId: 'p1' }),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = handleFor();

    const iterator = adaptor.events(handle)[Symbol.asyncIterator]();

    const started = await iterator.next();
    expect(started.value).toEqual({ type: 'turn_started', jobRef: 'p1' });
    expect(adaptor.isBusy(handle)).toBe(true);

    expect((await iterator.next()).value).toEqual({
      type: 'activity',
      jobRef: 'p1',
      kind: 'message',
      text: 'Hello ',
    });
    expect((await iterator.next()).value).toEqual({
      type: 'activity',
      jobRef: 'p1',
      kind: 'message',
      text: 'world',
    });
    const progress = await iterator.next();
    expect(progress.value).toEqual({
      type: 'progress',
      summary: 'Run npm test',
    });

    const complete = await iterator.next();
    expect(complete.value).toEqual({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'Hello world',
      detail: 'Hello world',
    });
    expect(adaptor.isBusy(handle)).toBe(false);

    const end = await iterator.next();
    expect(end.done).toBe(true);
  });

  // 【補足】バックグラウンドタスクの状態通知（_meta.source が background_*）を、最終回答（summary/detail）にも
  // message の activity にも含めないことを確認する。音声で読み上げる回答にノイズが混ざらないようにするため。
  // text() は agent_message_chunk の封筒を作る小さなヘルパー（source 指定時だけ _meta を付ける）。
  it('keeps background status out of the main answer', async () => {
    const text = (value: string, source?: string) =>
      envelope('session_update', {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: value },
          ...(source ? { _meta: { source } } : {}),
        },
      });
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope('pending_prompt_started', {}, { promptId: 'p1' }),
          text('answer'),
          ...[
            'background_task_completed',
            'background_notification',
            'background_notification_turn_started',
          ].map((source) => text('background status', source)),
          text(' tail'),
          envelope('turn_complete', {}, { promptId: 'p1' }),
        ]),
      ),
    });
    const events = await collect(makeAdaptor(client), handleFor());
    expect(events).toContainEqual({
      type: 'turn_complete',
      jobRef: 'p1',
      summary: 'answer tail',
      detail: 'answer tail',
    });
    expect(
      events.flatMap((event) =>
        event.type === 'activity' && event.kind === 'message'
          ? [event.text]
          : [],
      ),
    ).toEqual(['answer', ' tail']);
  });

  // 【補足】メインのジョブ p1 の実行中にバックグラウンドターンの turn_complete が届いても、それは無視され、
  // p1 は busy のまま、自分の turn_complete で正しく完了することを確認する。
  it('ignores a background terminal and keeps the main job active', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope('pending_prompt_started', {}, { promptId: 'p1' }),
          envelope(
            'turn_complete',
            {
              promptId: 'background-1',
              backgroundTurn: { turnId: 'background-1' },
            },
            { promptId: 'background-1' },
          ),
          envelope(
            'session_update',
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'main answer' },
              },
            },
            { promptId: 'p1' },
          ),
          envelope('turn_complete', {}, { promptId: 'p1' }),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = handleFor();
    const iterator = adaptor.events(handle)[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toEqual({
      type: 'turn_started',
      jobRef: 'p1',
    });
    expect((await iterator.next()).value).toMatchObject({
      type: 'activity',
      jobRef: 'p1',
      text: 'main answer',
    });
    expect(adaptor.isBusy(handle)).toBe(true);
    expect((await iterator.next()).value).toMatchObject({
      type: 'turn_complete',
      jobRef: 'p1',
      detail: 'main answer',
    });
    expect(adaptor.isBusy(handle)).toBe(false);
    expect((await iterator.next()).done).toBe(true);
  });

  // 【補足】待機中のセッションでバックグラウンドの実行が始まっても、それを「実行中のジョブ」として採用しないことを確認する。
  // ターン完了イベントは出さず、busy にもしない。ただしバックグラウンドの返信は activity として書き起こしに届ける。
  it('does not adopt a background execution as the active job of an idle session', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope(
            'session_update',
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Working on it' },
                _meta: {
                  source: 'background_notification_turn_started',
                  backgroundTurn: { turnId: 'background-1' },
                },
              },
            },
            { promptId: 'background-1' },
          ),
          envelope('session_update', {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'background reply' },
              _meta: {
                source: 'background_notification_response',
                backgroundTask: { taskId: 'task-1' },
              },
            },
          }),
          envelope(
            'turn_complete',
            {
              promptId: 'background-1',
              backgroundTurn: { turnId: 'background-1' },
              stopReason: 'end_turn',
            },
            { promptId: 'background-1' },
          ),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = handleFor();
    const events = await collect(adaptor, handle);
    // The background execution is not an orchestrator-dispatched job: no
    // terminal may be emitted for it, and the session must not read busy.
    // バックグラウンドの実行はオーケストレーターが依頼したジョブではない: その終了イベントを出してはならず、
    // セッションを busy と見せてもならない。
    expect(events.filter((event) => event.type === 'turn_complete')).toEqual(
      [],
    );
    expect(adaptor.isBusy(handle)).toBe(false);
    // The reply activity still reaches the live transcript.
    // 返信の activity はライブの書き起こしに届く。
    expect(events).toContainEqual({
      type: 'activity',
      kind: 'message',
      text: 'background reply',
    });
  });

  // 【補足】バックグラウンドの activity / progress には jobRef を付けない（セッション単位のイベントにする）ことを確認する。
  it('does not stamp background activity with the unowned background jobRef', async () => {
    // Production background chunks carry both the background turnId as the
    // envelope promptId (bridgeClient attributes them to the background turn)
    // and _meta.backgroundTurn. The activity must stay session-level: the
    // turnId belongs to no orchestrator job, so jobByRef cannot resolve it
    // and the event would be dropped or buffered into an unrelated pending
    // submission.
    //
    // 日本語
    // 本番のバックグラウンドの断片には、封筒の promptId としてバックグラウンドの turnId（bridgeClient がそれを
    // バックグラウンドターンに帰属させる）と、_meta.backgroundTurn の両方が付いている。activity はセッション単位のままに
    // しなければならない: その turnId はどのオーケストレーターのジョブにも属さないので jobByRef で解決できず、
    // jobRef を付けるとイベントが捨てられるか、無関係な送信待ちのジョブにバッファされてしまう。
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope(
            'session_update',
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'background reply' },
                _meta: {
                  source: 'background_notification_response',
                  backgroundTurn: { turnId: 'background-1' },
                  backgroundTask: { taskId: 'task-1' },
                },
              },
            },
            { promptId: 'background-1' },
          ),
          envelope(
            'session_update',
            {
              update: {
                sessionUpdate: 'tool_call',
                title: 'Read file',
                _meta: { backgroundTurn: { turnId: 'background-1' } },
              },
            },
            { promptId: 'background-1' },
          ),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);

    const events = await collect(adaptor, handleFor());

    expect(events).toContainEqual({
      type: 'activity',
      kind: 'message',
      text: 'background reply',
    });
    const progress = events.filter((event) => event.type === 'progress');
    expect(progress).toHaveLength(1);
    expect(progress[0]).not.toHaveProperty('jobRef');
    for (const event of events) {
      expect(event).not.toHaveProperty('jobRef');
    }
  });

  // 【補足】ステアリング用の途中メッセージがバックグラウンドの実行に取り込まれた（mid_turn_message_injected）場合、
  // オーケストレーターのジョブへの合流（turn_joined）としては報告せず、busy も残さないことを確認する。
  it('ignores a mid-turn drain consumed by a background execution', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope(
            'session_update',
            {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Working on it' },
                _meta: {
                  source: 'background_notification_turn_started',
                  backgroundTurn: { turnId: 'background-1' },
                },
              },
            },
            { promptId: 'background-1' },
          ),
          envelope(
            'mid_turn_message_injected',
            { messageIds: ['m-1'], messages: ['keep going'] },
            { promptId: 'background-1' },
          ),
          envelope(
            'turn_complete',
            {
              promptId: 'background-1',
              backgroundTurn: { turnId: 'background-1' },
              stopReason: 'end_turn',
            },
            { promptId: 'background-1' },
          ),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = handleFor();

    const events = await collect(adaptor, handle);

    // The background turnId is no orchestrator job: no join event, and the
    // dropped background terminal must not leave busy state behind.
    // バックグラウンドの turnId はオーケストレーターのジョブではない: 合流イベントは出さず、
    // 捨てたバックグラウンドの終了イベントが busy 状態を残してもならない。
    expect(events.filter((event) => event.type === 'turn_joined')).toEqual([]);
    expect(adaptor.isBusy(handle)).toBe(false);
  });

  // 【補足】接続時に hasActivePrompt で busy になったが、実はバックグラウンドターンだった場合、
  // そのバックグラウンドの終了イベントで busy を解除する（ターン完了イベント自体は出さない）ことを確認する。
  it('releases attach-seeded busy state on a background terminal', async () => {
    // Attaching while a background turn runs seeds busy from the widened
    // hasActivePrompt; the start marker is already gone, so the terminal is
    // the only frame that can release it.
    // バックグラウンドターンの実行中に接続すると、拡張された hasActivePrompt から busy が設定される。開始マーカーは
    // すでに過ぎているので、終了イベントだけがその busy を解除できる唯一のフレームになる。
    const client = makeClient({
      createOrAttachSession: vi.fn(async () => ({
        sessionId: SESSION_ID,
        clientId: ISSUED_CLIENT_ID,
        hasActivePrompt: true,
      })),
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope(
            'turn_complete',
            {
              promptId: 'background-1',
              backgroundTurn: { turnId: 'background-1' },
              stopReason: 'end_turn',
            },
            { promptId: 'background-1' },
          ),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();
    expect(adaptor.isBusy(handle)).toBe(true);

    const events = await collect(adaptor, handle);

    expect(events.filter((event) => event.type === 'turn_complete')).toEqual(
      [],
    );
    expect(adaptor.isBusy(handle)).toBe(false);
  });

  // 【補足】前景のジョブ p1 が実行中なら、バックグラウンドの終了イベントで busy を解除しないことを確認する（前のテストとの対比）。
  it('keeps a foreground job busy across a background terminal', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope('pending_prompt_started', {}, { promptId: 'p1' }),
          envelope(
            'turn_complete',
            {
              promptId: 'background-1',
              backgroundTurn: { turnId: 'background-1' },
              stopReason: 'end_turn',
            },
            { promptId: 'background-1' },
          ),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = handleFor();

    const events = await collect(adaptor, handle);

    expect(events).toEqual([{ type: 'turn_started', jobRef: 'p1' }]);
    expect(adaptor.isBusy(handle)).toBe(true);
  });

  // 【補足】デーモンの turn_error がエラーメッセージ付きの turn_error イベントになることを確認する。
  it('maps turn_error to a turn_error event carrying the message', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([envelope('turn_error', { message: 'boom' })]),
      ),
    });
    const adaptor = makeAdaptor(client);

    const events = await collect(adaptor, handleFor());

    expect(events).toEqual([{ type: 'turn_error', error: 'boom' }]);
  });

  // 【補足】プロンプトのキャンセル通知（prompt_cancelled）が error 'cancelled' の turn_error になり、busy が解除されることを確認する。
  it('maps prompt_cancelled to a cancelled turn_error', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([envelope('prompt_cancelled', {}, { promptId: 'p1' })]),
      ),
    });
    const adaptor = makeAdaptor(client);
    const handle = handleFor();

    const events = await collect(adaptor, handle);

    expect(events).toEqual([
      { type: 'turn_error', jobRef: 'p1', error: 'cancelled' },
    ]);
    expect(adaptor.isBusy(handle)).toBe(false);
  });

  // 【補足】権限要求が、ツール名とコマンドを含む分かりやすいタイトル（音声で読み上げる内容）と、
  // 分類済みの選択肢（kind: proceed/reject、escalation: once = 今回だけの許可）に正規化され、
  // promptId からジョブ（jobRef）に紐づけられることを確認する。
  it('normalizes permission_request with a descriptive title and classified options', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          {
            ...permissionRequestEnvelope('req-1'),
            promptId: 'p1',
          },
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);

    const events = await collect(adaptor, handleFor());

    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.type).toBe('permission_request');
    if (event.type !== 'permission_request') return;
    expect(event.requestId).toBe('req-1');
    expect(event.jobRef).toBe('p1');
    expect(event.title).toContain('Bash');
    expect(event.title).toContain('rm -rf /tmp');
    expect(event.options).toEqual([
      {
        optionId: 'allow',
        label: 'Allow once',
        kind: 'proceed',
        escalation: 'once',
      },
      { optionId: 'deny', kind: 'reject' },
    ]);
  });

  // 【補足】権限要求が解決された通知（permission_resolved）について、originatorClientId がデーモン発行の自分の ID なら
  // byUs=true（自分が投票して解決）、他クライアント（Web シェルなど）なら byUs=false とすることを確認する。
  // 他の画面で解決された場合、音声側は「別の場所で回答されました」と扱える。
  it('attributes permission_resolved by comparing the originator clientId', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope(
            'permission_resolved',
            { requestId: 'req-ours' },
            { originatorClientId: ISSUED_CLIENT_ID },
          ),
          envelope(
            'permission_resolved',
            { requestId: 'req-theirs' },
            { originatorClientId: 'webshell-42' },
          ),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);
    // Register the session so the daemon-issued clientId is tracked.
    // セッションを登録し、デーモン発行の clientId を追跡させる。
    await adaptor.createSession();

    const events = await collect(adaptor, handleFor());

    expect(events).toEqual([
      { type: 'permission_resolved', requestId: 'req-ours', byUs: true },
      { type: 'permission_resolved', requestId: 'req-theirs', byUs: false },
    ]);
  });

  // 【補足】ツールのタイトルから端末の制御シーケンス（ANSI エスケープ \x1b[31m など）を除去し、1 行目だけを使うことを確認する。
  // 音声読み上げや UI に制御文字や長い複数行が混ざらないようにするため。
  it('strips terminal escapes and keeps only the first line of tool titles', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope('session_update', {
            update: {
              sessionUpdate: 'tool_call',
              title: '\x1b[31mRun\x1b[0m npm\ntest',
            },
          }),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);

    const events = await collect(adaptor, handleFor());

    expect(events).toEqual([{ type: 'progress', summary: 'Run npm' }]);
  });

  // 【補足】要約（summary）は末尾 4000 文字（UTF-16 単位）に切り詰められ、先頭に '…' が付く。
  // 絵文字はサロゲートペア（2 単位で 1 文字）なので、単純に切るとペアの後半（low surrogate: 0xDC00〜0xDFFF）だけが
  // 先頭に残り文字化けする。切り位置をペアの境界にずらす処理を確認する。
  // Java の String も同じく UTF-16 なので、substring で同様の問題が起きる点は共通。
  it('never starts a clamped summary with a lone low surrogate', async () => {
    // 5001 UTF-16 units; the 4000-unit tail cut lands between the halves of
    // an emoji surrogate pair unless the clamp snaps off it.
    // 5001 UTF-16 単位。末尾 4000 単位で切ると、境界に合わせる処理がなければ絵文字のサロゲートペアの途中で切れる。
    const detail = `${'😀'.repeat(1000)}x${'😀'.repeat(1500)}`;
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope('pending_prompt_started', {}, { promptId: 'p1' }),
          envelope('session_update', {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: detail },
            },
          }),
          envelope('turn_complete', {}, { promptId: 'p1' }),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);

    const events = await collect(adaptor, handleFor());

    const complete = events.find((event) => event.type === 'turn_complete');
    if (complete?.type !== 'turn_complete') throw new Error('no turn_complete');
    expect(complete.summary.startsWith('…')).toBe(true);
    const lead = complete.summary.charCodeAt(1);
    expect(lead >= 0xdc00 && lead <= 0xdfff).toBe(false);
    expect(complete.summary.length).toBe(4000); // '…' + 3999 snapped units （'…' + 境界に合わせた 3999 単位）
  });

  // 【補足】ターン中の出力を溜めるバッファの上限（48000 単位）で切るときも、サロゲートペアの途中で切らないことを確認する。
  it('keeps the turn-buffer cap off surrogate boundaries', async () => {
    // 48001 units: the 48000-unit buffer cap cut lands mid-pair.
    // 48001 単位: 48000 単位のバッファ上限で切るとペアの途中になる。
    const oversized = `${'😀'.repeat(24000)}x`;
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope('pending_prompt_started', {}, { promptId: 'p1' }),
          envelope('session_update', {
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: oversized },
            },
          }),
          envelope('turn_complete', {}, { promptId: 'p1' }),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);

    const events = await collect(adaptor, handleFor());

    const complete = events.find((event) => event.type === 'turn_complete');
    if (complete?.type !== 'turn_complete') throw new Error('no turn_complete');
    expect(complete.detail).toBeDefined();
    const lead = complete.detail?.charCodeAt(0) ?? 0;
    expect(lead >= 0xdc00 && lead <= 0xdfff).toBe(false);
  });

  // 【補足】createSession せず一覧から採用したセッション（デーモン発行の clientId がない）では、解決通知に
  // originatorClientId が付かない。その場合は「自分が投票した requestId の記録（own-vote）」で byUs を判定することを確認する。
  it('attributes byUs via the own-vote record for adopted sessions', async () => {
    // Adopted via session_list: no createSession, so no daemon-issued
    // clientId and no originator stamp on the anonymous vote.
    // session_list から採用したセッション: createSession していないのでデーモン発行の clientId がなく、
    // 匿名の投票には originator の刻印が付かない。
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([permissionRequestEnvelope('req-1')]),
    );
    await collect(adaptor, handleFor());

    await adaptor.respondPermission(handleFor(), 'req-1', 'allow');
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([envelope('permission_resolved', { requestId: 'req-1' })]),
    );
    const events = await collect(adaptor, handleFor());

    expect(events).toEqual([
      { type: 'permission_resolved', requestId: 'req-1', byUs: true },
    ]);
  });

  // 【補足】デーモンが投票を拒否した（false: 既に解決済みなど）場合は、自分の投票として記録せず byUs=false になることを確認する。
  it('does not claim byUs for a vote the daemon refused', async () => {
    const client = makeClient({
      respondToSessionPermission: vi.fn(async () => false),
    });
    const adaptor = makeAdaptor(client);
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([permissionRequestEnvelope('req-1')]),
    );
    await collect(adaptor, handleFor());

    await adaptor.respondPermission(handleFor(), 'req-1', 'allow');
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([envelope('permission_resolved', { requestId: 'req-1' })]),
    );
    const events = await collect(adaptor, handleFor());

    expect(events).toEqual([
      { type: 'permission_resolved', requestId: 'req-1', byUs: false },
    ]);
  });

  // 【補足】権限要求が他所で解決されたら、記憶していた選択肢を破棄することを確認する。
  // その後に遅れて来た投票は、古い optionId を再送せず cancelled にフォールバックする。
  it('drops stored permission options when the request resolves elsewhere', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    await seedPermissionOptions(adaptor, client);
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([
        envelope(
          'permission_resolved',
          { requestId: 'req-1' },
          { originatorClientId: 'webshell-42' },
        ),
      ]),
    );
    await collect(adaptor, handleFor());

    // With the stored options gone, a late vote can only fall back to the
    // cancelled outcome instead of replaying a stale optionId.
    // 記憶した選択肢がなくなったので、遅れた投票は古い optionId を再送せず、cancelled の結果にしかならない。
    await adaptor.respondPermission(handleFor(), 'req-1', 'allow');

    expect(client.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'req-1',
      { outcome: { outcome: 'cancelled' } },
      ISSUED_CLIENT_ID,
    );
  });

  // 【補足】session_closed を受け取ったらそれを最後のイベントとして出し、上流のジェネレーターをそれ以上読まない
  // （pulls が 1 のまま）こと、ジェネレーターの finally が実行され資源が解放される（finalized）ことを確認する。
  // for await を途中で抜けると、ジェネレーターの return() が呼ばれて finally が走る仕組みを利用している。
  it('emits session_closed and stops consuming the upstream generator', async () => {
    let pulls = 0;
    let finalized = false;
    async function* stream(): EnvelopeStream {
      try {
        pulls += 1;
        yield envelope('session_closed');
        pulls += 1;
        yield envelope('turn_error', { message: 'never delivered' });
      } finally {
        finalized = true;
      }
    }
    const client = makeClient({ subscribeEvents: vi.fn(() => stream()) });
    const adaptor = makeAdaptor(client);
    const handle = handleFor();

    const events = await collect(adaptor, handle);

    expect(events).toEqual([{ type: 'session_closed' }]);
    expect(pulls).toBe(1);
    expect(finalized).toBe(true);
    expect(adaptor.isBusy(handle)).toBe(false);
  });

  // 【補足】未知のイベント種別（将来追加されるものを含む）は無視し、例外にもイベントにもしないことを確認する（前方互換性）。
  it('ignores unknown envelope types', async () => {
    const client = makeClient({
      subscribeEvents: vi.fn(() =>
        envelopeStream([
          envelope('git_status_changed', { branch: 'main' }),
          envelope('some_future_thing'),
        ]),
      ),
    });
    const adaptor = makeAdaptor(client);

    const events = await collect(adaptor, handleFor());

    expect(events).toEqual([]);
  });
});

// 【補足】respondPermission()（音声で受けた許可/拒否/キャンセルの判断を、権限要求の具体的な選択肢への投票に変換する）のテスト群。
// 安全側の原則: 判断に合う選択肢が確実に分からない場合は cancelled（拒否扱い）にする（fail closed）。
describe('QwenCodeAdaptor.respondPermission', () => {
  // 【補足】'allow' の判断で、proceed に分類された選択肢（'allow'）に投票し、'delivered' を返すことを確認する。
  it('votes the proceed option for an allow decision', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    await seedPermissionOptions(adaptor, client);

    const result = await adaptor.respondPermission(
      handleFor(),
      'req-1',
      'allow',
    );

    expect(client.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'req-1',
      { outcome: { outcome: 'selected', optionId: 'allow' } },
      ISSUED_CLIENT_ID,
    );
    expect(result).toBe('delivered');
  });

  // 【補足】qwen serve 実機の optionId（proceed_once など snake_case、表示名なし）でも正しく分類できることを確認する回帰テスト。
  it('classifies real serve snake_case option ids (proceed_once)', async () => {
    // Regression: `\b` treats "_" as a word character, so a boundary match
    // against the raw id never fires — an allow vote silently degraded to a
    // cancelled outcome and serve dropped the turn.
    // 回帰テスト: 正規表現の `\b`（単語境界）は "_" を単語の文字とみなすので、生の ID に対する境界マッチが一度も成立せず、
    // 許可の投票が黙って cancelled に格下げされ、serve がターンを打ち切っていた。
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    await adaptor.createSession();
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([
        envelope('permission_request', {
          requestId: 'req-1',
          toolCall: { name: 'write_file' },
          // Bare ids, no labels: nothing else may rescue the classification.
          // ID のみで表示名なし: 分類を助ける手がかりが他にない状態にする。
          options: [
            { optionId: 'proceed_once' },
            { optionId: 'proceed_always' },
            { optionId: 'cancel' },
          ],
        }),
      ]),
    );
    await collect(adaptor, handleFor());

    const result = await adaptor.respondPermission(
      handleFor(),
      'req-1',
      'allow',
    );

    expect(client.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'req-1',
      { outcome: { outcome: 'selected', optionId: 'proceed_once' } },
      ISSUED_CLIENT_ID,
    );
    expect(result).toBe('delivered');
  });

  // 【補足】許可の選択肢が複数ある場合、最も権限拡大の小さい（least-escalating）「今回だけ許可」を選ぶことを確認する。
  // qwen serve は「常に許可」を先頭に並べるが、音声の単なる「許可」で恒久的なルールを作ってしまうのは危険なため。
  it('votes the least-escalating allow option in production order', async () => {
    // qwen serve offers always-allow options FIRST (toPermissionOptions);
    // a bare voice "allow" must still take the one-shot grant, not persist
    // a project-scoped always-allow rule.
    // qwen serve は「常に許可」の選択肢を先に提示する（toPermissionOptions）。それでも音声での単なる "allow" は、
    // プロジェクト単位の「常に許可」ルールを保存するのではなく、1 回限りの許可を選ばなければならない。
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    await adaptor.createSession();
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([
        envelope('permission_request', {
          requestId: 'req-1',
          toolCall: { name: 'Bash', command: 'git push' },
          options: [
            {
              optionId: 'proceed_always_project',
              name: 'Always Allow in project: git',
              kind: 'allow_always',
            },
            {
              optionId: 'proceed_always_user',
              name: 'Always Allow for user: git',
              kind: 'allow_always',
            },
            { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
          ],
        }),
      ]),
    );
    await collect(adaptor, handleFor());

    const result = await adaptor.respondPermission(
      handleFor(),
      'req-1',
      'allow',
    );

    expect(client.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'req-1',
      { outcome: { outcome: 'selected', optionId: 'proceed_once' } },
      ISSUED_CLIENT_ID,
    );
    expect(result).toBe('delivered');
  });

  // 【補足】拒否でも同様に、「常に拒否」ではなく「今回だけ拒否」（reject_once）を選ぶことを確認する。
  it('votes the least-escalating reject option for a deny decision', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    await adaptor.createSession();
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([
        envelope('permission_request', {
          requestId: 'req-1',
          toolCall: { name: 'Bash', command: 'git push' },
          options: [
            {
              optionId: 'reject_always',
              name: 'Always Reject',
              kind: 'reject_always',
            },
            { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
          ],
        }),
      ]),
    );
    await collect(adaptor, handleFor());

    await adaptor.respondPermission(handleFor(), 'req-1', 'deny');

    expect(client.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'req-1',
      { outcome: { outcome: 'selected', optionId: 'cancel' } },
      ISSUED_CLIENT_ID,
    );
  });

  // 【補足】未知の kind（allow_v2_mystery）が付いた選択肢は、optionId の単語（proceed）から推測して投票せず、
  // cancelled にすること（fail closed）を確認する。意味の分からない選択肢を誤って許可しないため。
  it('fails closed to cancelled when the wire kinds are unknown', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    await adaptor.createSession();
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([
        envelope('permission_request', {
          requestId: 'req-1',
          toolCall: { name: 'write_file' },
          // A structured kind we do not understand must not be votable
          // through the word heuristics.
          // 理解できない構造化された kind を、単語による推測（ヒューリスティック）で投票可能にしてはならない。
          options: [{ optionId: 'proceed_once', kind: 'allow_v2_mystery' }],
        }),
      ]),
    );
    await collect(adaptor, handleFor());

    await adaptor.respondPermission(handleFor(), 'req-1', 'allow');

    expect(client.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'req-1',
      { outcome: { outcome: 'cancelled' } },
      ISSUED_CLIENT_ID,
    );
  });

  // 【補足】'deny' の判断で reject に分類された選択肢（'deny'）に投票することを確認する。
  it('votes the reject option for a deny decision', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    await seedPermissionOptions(adaptor, client);

    const result = await adaptor.respondPermission(
      handleFor(),
      'req-1',
      'deny',
    );

    expect(client.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'req-1',
      { outcome: { outcome: 'selected', optionId: 'deny' } },
      ISSUED_CLIENT_ID,
    );
    expect(result).toBe('delivered');
  });

  // 【補足】'cancel' の判断では選択肢を選ばず、cancelled の結果を送ることを確認する。
  it('votes cancelled for a cancel decision', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    await seedPermissionOptions(adaptor, client);

    await adaptor.respondPermission(handleFor(), 'req-1', 'cancel');

    expect(client.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'req-1',
      { outcome: { outcome: 'cancelled' } },
      ISSUED_CLIENT_ID,
    );
  });

  // 【補足】デーモンが投票を拒否した（既に他で解決済み）場合、結果を 'already_resolved' として返すことを確認する。
  it('reports already_resolved when the daemon refuses the vote', async () => {
    const client = makeClient({
      respondToSessionPermission: vi.fn(async () => false),
    });
    const adaptor = makeAdaptor(client);
    await seedPermissionOptions(adaptor, client);

    const result = await adaptor.respondPermission(
      handleFor(),
      'req-1',
      'allow',
    );

    expect(result).toBe('already_resolved');
  });

  // 【補足】選択肢を受け取っていない未知の requestId への投票は、安全側の cancelled にフォールバックすることを確認する。
  it('falls back to cancelled when no options are known for the request', async () => {
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    await adaptor.createSession();

    await adaptor.respondPermission(handleFor(), 'req-unknown', 'allow');

    expect(client.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'req-unknown',
      { outcome: { outcome: 'cancelled' } },
      ISSUED_CLIENT_ID,
    );
  });
});

// 【補足】close()（アダプターの終了）のテスト。
describe('QwenCodeAdaptor.close', () => {
  // 【補足】close() で追跡していたセッション状態（busy・発行済み clientId・記憶した権限の選択肢）がすべて消えることを確認する。
  it('clears all tracked session state', async () => {
    const client = makeClient({
      createOrAttachSession: vi.fn(async () => ({
        sessionId: SESSION_ID,
        hasActivePrompt: true,
        clientId: ISSUED_CLIENT_ID,
      })),
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([permissionRequestEnvelope('req-1')]),
    );
    await collect(adaptor, handle);
    expect(adaptor.isBusy(handle)).toBe(true);

    await adaptor.close();

    // Busy flag, issued clientId, and stored permission options are gone:
    // isBusy resets and a late vote can only fall back to the anonymous
    // cancelled outcome.
    // busy フラグ、発行済み clientId、記憶した権限の選択肢はすべて消える: isBusy は false に戻り、
    // 遅れた投票は匿名（clientId なし）の cancelled にしかならない。
    expect(adaptor.isBusy(handle)).toBe(false);
    await adaptor.respondPermission(handle, 'req-1', 'allow');
    expect(client.respondToSessionPermission).toHaveBeenCalledWith(
      SESSION_ID,
      'req-1',
      { outcome: { outcome: 'cancelled' } },
      undefined,
    );
  });
});

// 【補足】画像ブロック付きプロンプトと、権限解決の帰属に関するテスト群。
describe('QwenCodeAdaptor prompt image blocks', () => {
  // 【補足】画像ブロックは先にセッションの添付ファイルとして Blob でアップロードし、返ってきた参照（resource_link）を
  // プロンプト中の画像の位置に差し替えて送ることを確認する。テキストブロックはそのまま。
  it('uploads image blocks and splices the returned reference into the prompt', async () => {
    const reference = { type: 'resource_link', uri: 'attachment://shot' };
    const client = makeClient({
      uploadSessionAttachment: vi.fn(async () => reference),
    });
    const adaptor = makeAdaptor(client);
    const handle = await adaptor.createSession();
    const blocks: ContentBlock[] = [
      { type: 'text', text: 'see the screenshot' },
      {
        type: 'image',
        mimeType: 'image/png',
        data: new Uint8Array([1, 2, 3]),
        name: 'shot.png',
      },
    ];

    await adaptor.prompt(handle, blocks);

    const uploadCall = vi.mocked(client.uploadSessionAttachment).mock.calls[0]!;
    expect(uploadCall[0]).toBe(SESSION_ID);
    expect(uploadCall[1]).toBeInstanceOf(Blob);
    expect(uploadCall[1].type).toBe('image/png');
    expect(uploadCall[1].size).toBe(3);
    expect(uploadCall[2]).toBe('shot.png');
    expect(uploadCall[3]).toBe('image/png');

    const promptCall = vi.mocked(client.promptNonBlocking).mock.calls[0]!;
    const body = promptCall[1] as { prompt: unknown[] };
    expect(body.prompt).toHaveLength(2);
    expect(body.prompt[0]).toEqual({
      type: 'text',
      text: 'see the screenshot',
    });
    expect(body.prompt[1]).toBe(reference);
  });

  // 【補足】自分の投票の HTTP 応答待ちの間に、他クライアントが同じ要求を解決した場合を再現する:
  // 1. respondToSessionPermission の応答を保留させる（releaseVote を呼ぶまで完了しない）。
  // 2. その間に他クライアントの ID が付いた permission_resolved を流す。
  // 3. 自分の投票記録（ownVotes）に requestId があっても、デーモンの刻印（originatorClientId）を優先して byUs=false とする。
  it('attributes a resolution to the daemon stamp, not our own in-flight vote', async () => {
    // R1-2 regression pin: we record the vote BEFORE the HTTP round-trip
    // (the SSE resolution can beat the response). When another client
    // resolves the request during that window, the frame carries THEIR
    // originatorClientId — byUs must be false even though ownVotes still
    // holds the requestId.
    // R1-2 の回帰防止: SSE の解決通知が HTTP 応答より先に届くことがあるため、投票は HTTP の往復の「前に」記録する。
    // その間に別のクライアントが要求を解決した場合、フレームには「相手の」originatorClientId が付いている。
    // ownVotes にまだ requestId が残っていても byUs は false でなければならない。
    const client = makeClient();
    const adaptor = makeAdaptor(client);
    await adaptor.createSession();
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([permissionRequestEnvelope('req-1')]),
    );
    await collect(adaptor, handleFor());

    // Park the vote mid-round-trip, then let the pump deliver the
    // resolution stamped with the OTHER client's id.
    // 投票を往復の途中で止めておき、その間にポンプ（イベント処理）に他クライアントの ID 付きの解決通知を届けさせる。
    let releaseVote: (() => void) | undefined;
    vi.mocked(client.respondToSessionPermission).mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          releaseVote = () => resolve(true);
        }),
    );
    const vote = adaptor.respondPermission(handleFor(), 'req-1', 'allow');
    await vi.waitFor(() => {
      expect(client.respondToSessionPermission).toHaveBeenCalled();
    });

    // Feed the resolution through a second stream subscription.
    // 2 回目のストリーム購読を通して解決通知を流す。
    vi.mocked(client.subscribeEvents).mockReturnValueOnce(
      envelopeStream([
        envelope(
          'permission_resolved',
          { requestId: 'req-1' },
          { originatorClientId: 'webshell-42' },
        ),
      ]),
    );
    const resolved = await collect(adaptor, handleFor());
    releaseVote?.();
    await vote;

    expect(
      resolved.some(
        (event) => event.type === 'permission_resolved' && event.byUs,
      ),
    ).toBe(false);
  });
});
