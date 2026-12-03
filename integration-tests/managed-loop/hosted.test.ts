/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  HostedHarnessProcess,
  waitUntil,
} from '../helpers/hosted-harness-process.js';
import { startHostedSessionStore } from '../helpers/hosted-session-store.js';
import { debugLog, loopEnv, mode, saveEvidence } from './evidence.js';

// 【補足】このファイルの役割: Hosted Harness モード（`qwen serve --profile hosted-harness`、
// 外部のセッションストアに状態を永続化して動くホスト型デーモン）で、`workflow_launch` プロンプトから
// ワークフロースクリプト内の agent()（サブエージェント呼び出し）が実行されることを確かめる統合テスト。
// 検証の観点:
//   1. デーモンの HTTP API で見えるトランスクリプトに、このターンの結果が期待どおりの形で出ること
//   2. 外部セッションストア（helpers/hosted-session-store.ts のフェイク）に turn.settled と
//      アシスタントメッセージが永続化され、回答本文がリソースとして読み戻せること
//   3. デバッグログに AgentCore のサブエージェントが shared agent loop（kernel モードなら event bus 上）で
//      ラウンドを回した痕跡が出ること
// daemon.test.ts と同じく evidence.ts の mode で shared / kernel の 2 通りを切り替えて走らせる。

// 【補足】トランスクリプト API（/session/:id/transcript）が返すイベントのうち、このテストで読む部分だけの型。

type TranscriptEvent = {
  type: string;
  promptId?: string;
  data?: {
    stopReason?: string;
    update?: { content?: { text?: string } };
  };
};

let cli: HostedHarnessProcess | undefined;
let model: FakeOpenAIServer | undefined;
let store: Awaited<ReturnType<typeof startHostedSessionStore>> | undefined;
let sessionId = '';
let clientId = '';
let transcriptEvidence: unknown;
let durableResult: string | undefined;
let passed = false;

// 【補足】デーモンの HTTP API を叩く小さなヘルパー。body があれば POST（JSON）、無ければ GET。
// ステータスコードが expected と一致することを検証し（不一致時は応答本文をメッセージに出す）、
// 本文を JSON として型 T にキャストして返す。`<T>` はジェネリクスで、Java の <T> と同じく呼び出し側が型を指定する。
// `cli!` の `!` は「null/undefined ではない」とコンパイラに伝える非 null アサーション。
async function json<T>(
  route: string,
  body?: unknown,
  expected = 200,
): Promise<T> {
  const response = await cli!.request(route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...cli!.headers(clientId), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  expect(response.status, text).toBe(expected);
  return (text ? JSON.parse(text) : undefined) as T;
}

// 【補足】成否にかかわらず証跡を保存し、CLI → セッションストア → フェイクモデルの順で確実に閉じる
// （try/finally の入れ子により、どれかの close が失敗しても残りは実行される）。
afterEach(async () => {
  try {
    await saveEvidence('hosted-agent-core', {
      status: passed ? 'pass' : 'fail',
      output: cli?.output,
      requests: model?.requests,
      transcript: transcriptEvidence,
      durable: store ? await store.scan() : undefined,
      durableResult,
      debug: cli?.root ? await debugLog(path.join(cli.root, 'runtime')) : '',
    });
  } finally {
    try {
      await cli?.close();
    } finally {
      try {
        await store?.close();
      } finally {
        await model?.close();
      }
    }
  }
});

it(`Hosted workflow_launch executes agent() on the ${mode} loop`, async () => {
  // 【補足】準備: フェイクモデルは常に sentinel（ランダムな目印）を回答として返す。
  // HostedHarnessProcess で hosted-harness デーモンを起動し、このセッション専用のフェイクストアを立てる。
  sessionId = randomUUID();
  const parentSessionId = randomUUID();
  const sentinel = `HOSTED_SUBAGENT_${randomUUID()}`;
  model = await startFakeOpenAIServer(() => ({
    content: sentinel,
  }));
  cli = await new HostedHarnessProcess().start(model.baseUrl, { env: loopEnv });
  store = await startHostedSessionStore(sessionId);

  // 【補足】デーモンが外部セッションストアへ書き込むための接続情報。writerId にデーモンの起動 ID を
  // 使い、leaseDurationMs で書き込み権（リース）の有効期間を指定する。
  // lineage はこのセッションが親セッションから派生した子（depth 1）であることを表す。
  const connection = {
    baseUrl: store.baseUrl,
    tenantId: 'tenant',
    workspaceId: 'workspace',
    writerId: cli.bootId,
    leaseDurationMs: 60_000,
  };
  const created = await json<{ sessionId: string; clientId: string }>(
    '/session',
    {
      sessionId,
      sessionScope: 'thread',
      managedSessionStore: connection,
      lineage: {
        parentSessionId,
        rootSessionId: parentSessionId,
        parentChildRunId: 'run-1',
        depth: 1,
      },
    },
  );
  expect(created.sessionId).toBe(sessionId);
  clientId = created.clientId;

  // 【補足】workflow_launch プロンプトの組み立て。script はワークフロー本体（JavaScript）で、
  // agent() でサブエージェントを 1 回呼び、その答えを返すだけの最小構成。
  // definitionDigest / payloadDigest は内容の SHA-256 ハッシュで、デーモン側が改ざんや取り違えを
  // 検出するために照合する【推測】。送信は非同期受付なので 202（Accepted）が返る。
  const script =
    'const answer = await agent("Complete the managed loop probe."); return { answer };';
  const prompt = [
    {
      type: 'workflow_launch',
      definition: {
        definitionId: 'workflow/managed-loop',
        definitionRevision: 1,
        definitionDigest: createHash('sha256')
          .update(script, 'utf8')
          .digest('hex'),
      },
      script,
    },
  ];
  const promptId = randomUUID();
  const body = {
    prompt,
    promptId,
    payloadDigest: `sha256:${createHash('sha256')
      .update(JSON.stringify(prompt))
      .digest('hex')}`,
  };
  const submitted = await json<{ promptId: string }>(
    `/session/${sessionId}/prompt`,
    body,
    202,
  );
  expect(submitted.promptId).toBe(promptId);

  // 【補足】status API をポーリングし、実行中のプロンプトが無くなる（ターン終了）まで最大 60 秒待つ。
  await waitUntil(async () => {
    const status = await json<{ hasActivePrompt: boolean }>(
      `/session/${sessionId}/status`,
    );
    return status.hasActivePrompt === false;
  }, 60_000);

  const transcript = await json<{ events: TranscriptEvent[] }>(
    `/session/${sessionId}/transcript?cursor=0&limit=256`,
  );
  transcriptEvidence = transcript;
  const visible = transcript.events.filter(
    (event) => event.promptId === promptId,
  );
  // The turn-scoped spine here is two events, not three. A `workflow_launch`
  // run result is committed as one message that never streamed as deltas, so
  // it projects as a single `session_update` chunk rather than as the
  // `managed_journal_event` a streamed message produces. The transcript's
  // other entries are the projector's `managed_journal_event` fallback for
  // journal kinds with no dedicated projection (activation.changed,
  // input.accepted, wake.requested, both checkpoints and the user-message
  // commit); that fallback returns `{ sessionId }` only — by design it carries
  // no `promptId` — so filtering on `promptId` cannot see them.
  //
  // 日本語
  // ここでのターン単位の骨格（spine）は 3 イベントではなく 2 イベントになる。`workflow_launch` の
  // 実行結果は差分（delta）としてストリームされずに 1 つのメッセージとしてコミットされるため、
  // ストリームされたメッセージが生む `managed_journal_event` ではなく、単一の `session_update`
  // チャンクとして投影（project）される。トランスクリプト内のその他のエントリは、専用の投影を持たない
  // ジャーナル種別（activation.changed、input.accepted、wake.requested、2 つのチェックポイント、
  // ユーザーメッセージのコミット）に対するプロジェクターのフォールバック `managed_journal_event` である。
  // そのフォールバックは `{ sessionId }` だけを返し、設計上 `promptId` を持たないため、
  // `promptId` で絞り込むとそれらは見えない。
  expect(visible.map((event) => event.type)).toEqual([
    'session_update',
    'turn_complete',
  ]);
  expect(visible[0]?.data?.update?.content?.text).toContain(sentinel);
  expect(visible[1]?.data?.stopReason).toBe('end_turn');

  // 【補足】ここからは外部セッションストアに実際に書き込まれた（永続化された）イベントを検証する。
  // このプロンプト（turnId = promptId）について、completed / end_turn で決着した turn.settled があること。
  const committed = (await store.scan()).events;
  const settled = committed.find(
    (event) =>
      event.kind === 'turn.settled' && event.payload['turnId'] === promptId,
  );
  expect(settled).toMatchObject({
    kind: 'turn.settled',
    payload: {
      turnId: promptId,
      outcome: 'completed',
      stopReason: 'end_turn',
    },
  });
  // Narrow through the module's own validator: `payload` is a JSON value map,
  // so asserting the ref's shape directly neither compiles (it does not
  // overlap `ManagedSessionDurableRef`) nor would it check `resourceId` or
  // `digest` against the bytes read back below.
  //
  // 日本語
  // モジュール自身のバリデーター（assertManagedSessionDurableRef）で型を絞り込む。`payload` は JSON 値の
  // マップなので、参照（ref）の形を直接アサートしようとしてもコンパイルが通らない
  // （`ManagedSessionDurableRef` と型が重ならない）し、仮に通っても、下で読み戻すバイト列に対して
  // `resourceId` や `digest` を検証することにはならない。
  const resultRef = assertManagedSessionDurableRef(
    settled?.payload['resultRef'],
    'turn.settled resultRef',
  );
  // `turn.settled` carries the turn *record* (`managed-session-record-sink`'s
  // `commitTurnSettled` publishes the `turn_result` record: promptId, state,
  // stopReason, endedAt), not the answer text. The answer's durable home is
  // the assistant message commit, so read the text from there and keep the
  // turn record as the settlement witness it is.
  //
  // 日本語
  // `turn.settled` が運ぶのはターンの *記録*（`managed-session-record-sink` の `commitTurnSettled` が
  // 公開する `turn_result` レコード: promptId、state、stopReason、endedAt）であり、回答本文ではない。
  // 回答の永続的な置き場所はアシスタントメッセージのコミットなので、本文はそちらから読み、
  // ターン記録は決着の証拠（witness）として扱う。
  // 【補足】手順: (1) resultRef の種別が 'managed-turn-result' であることを確認、
  // (2) message.committed（role=assistant）の contentRef からリソースを読み出して sentinel を含むか確認、
  // (3) ストア側で書き込み失敗（failures）が 1 件も無いことを確認。
  expect(resultRef.kind).toBe('managed-turn-result');
  const assistantMessage = committed.find(
    (event) =>
      event.kind === 'message.committed' &&
      event.payload['role'] === 'assistant',
  );
  const answerRef = assertManagedSessionDurableRef(
    assistantMessage?.payload['contentRef'],
    'message.committed contentRef',
  );
  durableResult = Buffer.from(await store.readResource(answerRef)).toString(
    'utf8',
  );
  expect(durableResult).toContain(sentinel);
  expect(store.failures).toEqual([]);

  // 【補足】モデルへのストリーミング要求はサブエージェントの 1 回だけで、ツール定義は空（agent() に
  // ツールを渡していないため）、メッセージには agent() に渡したタスク文が含まれることを確認する。
  // `{ body: request }` は分割代入で、body プロパティを request という名前の変数で受け取る書き方。
  const requests = model.requests.filter(
    ({ body: request }) => request['stream'] === true,
  );
  expect(requests).toHaveLength(1);
  const request = requests[0]!.body;
  const tools = request['tools'];
  expect(
    tools === undefined ||
      tools === null ||
      (Array.isArray(tools) && tools.length === 0),
  ).toBe(true);
  expect(JSON.stringify(request['messages'])).toContain(
    'Complete the managed loop probe.',
  );

  // Same shape the parity suites pin (`agent-loop-parity.test.ts`):
  // `core/agents/runtime/agent-core.ts` emits `subagent ${id} round ${round}`,
  // so `.*` would also accept an empty id or a non-numeric round — the exact
  // drift this lane exists to catch, while the parity suites stay the ones that
  // fail.
  //
  // 日本語
  // パリティ（同等性）テスト群（`agent-loop-parity.test.ts`）が固定しているのと同じ形を使う。
  // `core/agents/runtime/agent-core.ts` は `subagent ${id} round ${round}` を出力するので、
  // `.*` にしてしまうと空の id や数字でない round も受け入れてしまう。それはまさにこのレーン
  // （テスト経路）が検出するために存在するずれであり、`.*` ではこのレーンが見逃して、
  // 失敗するのはパリティテスト側だけ、という状態になってしまう。
  // 【補足】ログ行の末尾が kernel モードなら 'on the event bus' を含み、shared モードなら含まないことで、
  // 環境変数で選んだループ実装が実際に使われたことを確認する。
  const loopMarker =
    /\[AgentCore\] subagent \S+ round \d+ on the shared agent loop[^\n]*/;
  let executedLoop = '';
  await waitUntil(async () => {
    const debug = await debugLog(path.join(cli!.root, 'runtime'));
    executedLoop = debug.match(loopMarker)?.[0] ?? '';
    return executedLoop !== '';
  });
  if (mode === 'kernel') expect(executedLoop).toContain('on the event bus');
  else expect(executedLoop).not.toContain('on the event bus');

  passed = true;
});
