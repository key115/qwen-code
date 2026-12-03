/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  automationGateCallId,
  createHostedAutomationGateRelease,
  createHostedAutomationGateRunner,
  HostedAutomationGateHeld,
} from './hosted-automation-gate.js';
import {
  HOSTED_WORKSPACE_SHELL_PROFILE,
  HOSTED_WORKSPACE_FILE_PROFILE,
} from './hosted-workspace-profiles.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import { WORKSPACE_CAPABILITY_DIGEST } from './managed-workspace-activation.js';

// 【補足】このファイルの役割: ./hosted-automation-gate.ts（Managed オートメーションの「ゲート（gate）」を
// Hosted ハーネス側で実行するランナー）の単体テスト。
// ゲートとは、cron で起動されるオートメーションの各発生（occurrence）ごとに、モデルの Turn を起こす前に
// 走らせる軽いシェルコマンド（プローブ / probe）。その結果（quiet / output / failed / blocked / unknown）で
// Turn を起こすかどうかが決まる。プローブは Runtime Broker（ワークスペース実行の HTTP API）経由で
// Tool v2 の実行として走り、識別子（Runtime セッション ID・呼び出し ID・冪等キー）がすべて発生から
// 決まるので、再試行や再起動があっても「同じプローブを二度実行しない」ことが設計の要。
// このテストは本物の HTTP サーバーで Broker を台本どおりに応答させ（rig()）、
//   - どの順序でどの API が呼ばれるか（prepare → acquire → prepare → start → release）
//   - 応答の喪失・Broker の再起動・UNKNOWN 状態などの異常時に、
//     「答える（結果を返す）」「unknown と答える」「HostedAutomationGateHeld で再試行させる」の
//     どれを選ぶか
// を細かく固定している。基本方針は「開始したかもしれないプローブを『開始できなかった』とは言わない」
// 「Runtime セッションを解放できない限り発生を確定させない（再試行させる）」。
//
// 【補足】テスト全体で共通の固定値:
//   - RUN_ID / REVISION: オートメーション実行 ID と定義のリビジョン。ここから呼び出し ID（CALL_ID）と
//     Runtime セッション ID が導出される（発生ごとに決定的に同じ値になる）。
//   - GATE: プローブとして実行するシェルコマンド。PREFIX: Broker API のパス接頭辞。
//   - identity: Broker 応答に必ず含まれる識別情報。settled(text): 実行完了（settled）の応答を作る。
//   - rejection(code, reason): Broker のエラー応答（HTTP ステータスとエラーコード）を作る。

const RUN_ID = 'arun_fixture';
const REVISION = 3;
const CALL_ID = automationGateCallId(RUN_ID, REVISION);
const RUNTIME_SESSION_ID = hostedRuntimeSessionId(CALL_ID);
const GATE = 'sh ./probe.sh';
const PREFIX = '/internal/runtime-broker/v1';
const identity = {
  protocolVersion: 1,
  harnessSessionId: 'session',
  runtimeSessionId: RUNTIME_SESSION_ID,
};
const settled = (text: string) => ({
  ...identity,
  executionCallId: 'gate-execution',
  status: {
    state: 'settled',
    result: { executionStatus: 'success', responseParts: [{ text }] },
  },
});
const rejection = (code: number, reason: string) => ({
  code,
  body: { code: reason, message: reason },
});

/** `drop` destroys the connection: the request arrived, its answer never does. （`drop` は接続を破棄する: リクエストは届いたが、その応答は決して返らない。） */
// 【補足】Answer は台本の 1 応答（HTTP ステータス + JSON ボディ、または 'drop'）。Script はパスとリクエストボディから
// 応答を決める関数。テストごとに Script を書いて Broker の振る舞いを再現する。
type Answer = { code?: number; body: unknown } | 'drop';
type Script = (path: string, body: Record<string, unknown>) => Answer;

// 【補足】各テスト後に、フィクスチャの HTTP サーバーの接続をすべて閉じてからサーバーを停止する。
let server: Server | undefined;
afterEach(async () => {
  server?.closeAllConnections();
  if (server)
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

/** A scripted Broker and the runner bound to it; `calls` lists what the runner sent. （台本どおりに応答する Broker と、それに結び付けたランナー。`calls` はランナーが送ったリクエストの一覧。） */
// 【補足】rig() の動き:
//   1. 空きポートで HTTP サーバーを起動し、届いたリクエストのパス（PREFIX を除いたもの）とボディを calls に記録する。
//      GET などボディが無いリクエストはクエリパラメータをボディ代わりにする（例: ?reconcile=true）。
//   2. script の返す Answer で応答する（'drop' ならソケットを破棄して応答を返さない＝応答喪失の再現）。
//   3. そのサーバーを Broker とするゲートランナー（run）と解放関数（release）を作る。
//   4. probe() は固定の発生（RUN_ID / REVISION / GATE）でゲートを 1 回実行し、release() はその発生の
//      Runtime セッションを解放する。
// profile はセッションのツールプロファイル（既定は Shell を持つプロファイル）。
async function rig(
  script: Script,
  profile: unknown = HOSTED_WORKSPACE_SHELL_PROFILE,
) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(req.url!, 'http://fixture');
    const body = raw
      ? (JSON.parse(raw) as Record<string, unknown>)
      : Object.fromEntries(url.searchParams);
    const path = url.pathname.slice(PREFIX.length);
    calls.push({ path, body });
    const answer = script(path, body);
    if (answer === 'drop') {
      req.socket.destroy();
      return;
    }
    res.writeHead(answer.code ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('No fixture listener');
  const options = {
    broker: { baseUrl: `http://127.0.0.1:${address.port}`, token: 'test' },
    sessionKey: {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: 'session',
    },
    toolProfile: () => profile,
    // Shared, as the Harness wires them.
    // Harness が配線するのと同じく、ランナーと解放関数で共有する。
    // 【補足】startedProbes は「どの発生のプローブを開始したか」を覚えておく Map。ランナーと解放関数が同じ
    // インスタンスを共有することで、別の試行でも「以前に開始した」ことを忘れずに判断できる。
    startedProbes: new Map<string, string>(),
  };
  const run = createHostedAutomationGateRunner(options);
  const release = createHostedAutomationGateRelease(options);
  return {
    calls,
    probe: () =>
      run({
        automationRunId: RUN_ID,
        definitionRevision: REVISION,
        gate: GATE,
        signal: new AbortController().signal,
      }),
    release: () => release(RUN_ID, REVISION),
  };
}

// 【補足】Runtime セッションの取得（acquire）に成功したときの Broker 応答。
const acquired = {
  ...identity,
  acquired: true,
  scope: {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
  },
};

// 【補足】Broker の API（テスト中に出てくるパス）:
//   - /executions:prepare: 発生の冪等キーで実行を予約する。既に予約・完了済みならその状態（レシート）を返す。
//     Runtime セッションが無ければ 404 runtime_session_not_found。
//   - /tool-sessions:acquire: 発生用の Runtime セッションを取得する（ワークスペースの実行メンバーになる）。
//   - /executions/<id>:start: 予約したプローブの実行を開始する。
//   - /executions/<id>: 実行状態を読む（reconcile=true なら Runtime に問い合わせて UNKNOWN を解消させる）。
//   - /executions/<id>:cancel: 未開始の予約を取り消す。
//   - /tool-sessions/<id>:release: Runtime セッションを解放する。
describe('createHostedAutomationGateRunner', () => {
  const RELEASE = `/tool-sessions/${encodeURIComponent(RUNTIME_SESSION_ID)}:release`;
  // 【補足】この発生の Runtime セッションを解放する API のパス。

  // 【補足】最初の prepare で既に完了済みのレシートが返る場合（＝前の試行がプローブを完了させていた）、
  // セッションを取得し直さずにレシートを結果として返し、前の試行が解放し損ねたかもしれないセッションを解放する。
  // 解放が成功しても、Broker がセッションを知らない（404）場合でも「解放済み」とみなす。
  it.each([
    ['released', { body: { ...identity, released: true } }],
    ['unknown to the Broker', rejection(404, 'runtime_session_not_found')],
  ] as const)(
    'reads the occurrence’s receipt back without acquiring, and releases the Session it may have inherited (%s)',
    async (_what, release) => {
      // The attempt that settled the probe may have failed to release, or
      // died first: the replay releases, and a Session already gone counts.
      // プローブを完了させた試行は、解放に失敗したか、その前に死んだかもしれない。
      // 再実行（replay）が解放を行い、セッションが既に無ければそれも解放済みとして数える。
      const { calls, probe } = await rig((path) =>
        path === RELEASE
          ? release
          : { body: settled('{"kind":"quiet","durationMs":3}') },
      );
      await expect(probe()).resolves.toEqual({ kind: 'quiet', durationMs: 3 });
      expect(calls.map((call) => call.path)).toEqual([
        '/executions:prepare',
        RELEASE,
      ]);
    },
  );

  // 【補足】プローブは完了したが、セッションの解放が 503 で失敗した場合、結果を返さずに例外で fire を失敗させる。
  it('fails the fire instead of answering while the probe’s Session is unreleased', async () => {
    // Answering would let the scanner settle the occurrence with the Session
    // still a Workspace execution member; failing re-drives it.
    // ここで結果を答えると、セッションがワークスペースの実行メンバーのまま、スキャナーが発生を確定させてしまう。
    // 失敗させれば、スキャナーが再駆動（re-drive）してくれる。
    let prepares = 0;
    const { calls, probe } = await rig((path) => {
      switch (path) {
        case '/executions:prepare':
          prepares++;
          return prepares === 1
            ? rejection(404, 'runtime_session_not_found')
            : {
                body: {
                  ...identity,
                  executionCallId: 'gate-execution',
                  status: { state: 'prepared' },
                },
              };
        case '/tool-sessions:acquire':
          return { body: acquired };
        case '/executions/gate-execution:start':
          return { body: settled('{"kind":"quiet","durationMs":3}') };
        case RELEASE:
          return rejection(503, 'runtime_unavailable');
        default:
          throw new Error(`unexpected ${path}`);
      }
    });
    await expect(probe()).rejects.toThrow(
      /Runtime Session was not released.*runtime_unavailable/,
    );
    expect(calls.at(-1)?.path).toBe(RELEASE);
  });

  // 【補足】再実行で完了済みレシートを読んでも、引き継いだセッションを解放できなければ失敗させる。
  it('fails a replay whose inherited Session still cannot be released', async () => {
    const { probe } = await rig((path) =>
      path === RELEASE
        ? rejection(503, 'runtime_unavailable')
        : { body: settled('{"kind":"quiet","durationMs":3}') },
    );
    await expect(probe()).rejects.toThrow(/Runtime Session was not released/);
  });

  // 【補足】正常系の全手順: Broker が発生用のセッションを知らない（404）ときだけ、
  // 取得（acquire）→ 予約（prepare）→ 開始（start）→ 解放（release）を行い、出力（output）結果を返す。
  // 後半では、予約の冪等キー・参照・ペイロードがすべて発生から決定的に導出されていることを確認する。
  it('acquires, reserves, starts and releases only when the Broker knows no Session for the occurrence', async () => {
    let prepares = 0;
    const { calls, probe } = await rig((path) => {
      switch (path) {
        case '/executions:prepare':
          prepares++;
          return prepares === 1
            ? rejection(404, 'runtime_session_not_found')
            : {
                body: {
                  ...identity,
                  executionCallId: 'gate-execution',
                  status: { state: 'prepared' },
                },
              };
        case '/tool-sessions:acquire':
          return { body: acquired };
        case '/executions/gate-execution:start':
          return {
            body: settled(
              '{"kind":"output","stdout":"event: comment\\n","truncated":false,"durationMs":9}',
            ),
          };
        case `/tool-sessions/${encodeURIComponent(RUNTIME_SESSION_ID)}:release`:
          return { body: { ...identity, released: true } };
        default:
          throw new Error(`unexpected ${path}`);
      }
    });
    await expect(probe()).resolves.toEqual({
      kind: 'output',
      stdout: 'event: comment\n',
      truncated: false,
      durationMs: 9,
    });
    expect(calls.map((call) => call.path)).toEqual([
      '/executions:prepare',
      '/tool-sessions:acquire',
      '/executions:prepare',
      '/executions/gate-execution:start',
      `/tool-sessions/${encodeURIComponent(RUNTIME_SESSION_ID)}:release`,
    ]);
    // Every part of the reservation and the payload derives from the
    // occurrence, so a re-drive meets the same key and reference.
    // 予約とペイロードのすべての要素が発生から導出されるので、再駆動しても同じキーと参照に行き着く。
    const reservation = calls[2].body;
    expect(reservation).toMatchObject({
      runtimeSessionId: RUNTIME_SESSION_ID,
      idempotencyKey: `${RUNTIME_SESSION_ID}:${CALL_ID}`,
      toolCallId: CALL_ID,
      reference: {
        sessionId: RUNTIME_SESSION_ID,
        promptId: RUNTIME_SESSION_ID,
        callId: CALL_ID,
      },
    });
    expect(calls[0].body).toMatchObject({
      idempotencyKey: reservation['idempotencyKey'],
      requestDigest: reservation['requestDigest'],
    });
    expect(JSON.parse(calls[3].body['payloadJson'] as string)).toEqual({
      toolName: 'managed_automation_gate',
      input: { gate: GATE },
    });
  });

  // 【補足】prepare が 409 runtime_session_not_ready（セッションを別の試行が保持中）なら、何もせず再試行させる。
  it('fails the fire for a retry while the occurrence’s Session is held', async () => {
    // An attempt still running, or a lost acquisition still being admitted:
    // settling now could strand a late acquisition, and the Session is not
    // this attempt's to release.
    // まだ実行中の試行がある、または失われた取得がまだ受理処理中かもしれない。今確定させると遅れて届く
    // 取得を置き去りにしかねず、そのセッションはこの試行が解放すべきものでもない。
    const { calls, probe } = await rig(() =>
      rejection(409, 'runtime_session_not_ready'),
    );
    await expect(probe()).rejects.toThrow(
      "the occurrence's Runtime Session is held by another attempt",
    );
    expect(calls.map((call) => call.path)).toEqual(['/executions:prepare']);
  });

  // 【補足】最初の prepare で「実行中」の予約が見つかる、または Broker 障害（503）の場合も、
  // 解放せずに再試行させる（例外メッセージは「別の試行が保持中」）。
  it.each([
    [
      'an execution still running',
      {
        body: {
          ...identity,
          executionCallId: 'gate-execution',
          status: { state: 'executing' },
        },
      },
    ],
    ['a Broker fault', rejection(503, 'runtime_store_unavailable')],
  ] as const)(
    'fails the fire for a retry, releasing nothing, on %s',
    async (_what, prepare) => {
      // The probe may still be running under another attempt's Session, or
      // a Session may still be held: a later attempt reads the settled
      // receipt and releases. "Could not start" would settle the occurrence
      // and strand the Session.
      // プローブは別の試行のセッションでまだ実行中かもしれないし、セッションがまだ保持されているかもしれない。
      // 後の試行が完了済みレシートを読んで解放する。「開始できなかった」と答えると発生が確定し、
      // セッションが置き去りになる。
      const { calls, probe } = await rig(() => prepare);
      await expect(probe()).rejects.toThrow(
        "the occurrence's Runtime Session is held by another attempt",
      );
      expect(calls.map((call) => call.path)).toEqual(['/executions:prepare']);
    },
  );

  // 【補足】Broker が「実行を見失った（execution_unknown）」または「同じ冪等キーで別のリクエストが既に予約済み
  // （idempotency_conflict）」と答えた場合は、確定的な情報なので unknown と理由を答え、セッションを解放する。
  it.each([
    [
      'runtime_broker_execution_unknown',
      "the Runtime lost the occurrence's probe before it settled",
    ],
    [
      'runtime_idempotency_conflict',
      'this occurrence was already probed under another request',
    ],
  ])('answers unknown and releases the Session on %s', async (code, reason) => {
    const { calls, probe } = await rig((path) =>
      path === RELEASE
        ? { body: { ...identity, released: true } }
        : rejection(409, code),
    );
    await expect(probe()).resolves.toEqual({ kind: 'unknown', reason });
    expect(calls.map((call) => call.path)).toEqual([
      '/executions:prepare',
      RELEASE,
    ]);
  });

  // 【補足】開始後に実行状態の読み取りが UNKNOWN になったら、reconcile=true で Runtime に 1 回だけ問い合わせ、
  // 完了レシートが得られればそれを結果として返し、セッションを解放する。
  it('asks the Runtime once about a probe whose record went UNKNOWN while it was watched', async () => {
    // The Broker lost its worker's answer: a Tool v2 record stays UNKNOWN
    // until someone asks, and its Session cannot be released meanwhile.
    // Broker がワーカーの応答を失った。Tool v2 の記録は誰かが問い合わせるまで UNKNOWN のままで、
    // その間セッションは解放できない。
    let prepares = 0;
    const { calls, probe } = await rig((path, body) => {
      switch (path) {
        case '/executions:prepare':
          prepares++;
          return prepares === 1
            ? rejection(404, 'runtime_session_not_found')
            : {
                body: {
                  ...identity,
                  executionCallId: 'gate-execution',
                  status: { state: 'prepared' },
                },
              };
        case '/tool-sessions:acquire':
          return { body: acquired };
        case '/executions/gate-execution:start':
          return {
            body: {
              ...identity,
              executionCallId: 'gate-execution',
              status: { state: 'executing' },
            },
          };
        case '/executions/gate-execution':
          return body['reconcile'] === 'true'
            ? { body: settled('{"kind":"quiet","durationMs":4}') }
            : rejection(409, 'runtime_broker_execution_unknown');
        case RELEASE:
          return { body: { ...identity, released: true } };
        default:
          throw new Error(`unexpected ${path}`);
      }
    });
    await expect(probe()).resolves.toEqual({ kind: 'quiet', durationMs: 4 });
    expect(calls.slice(-3)).toEqual([
      { path: '/executions/gate-execution', body: expect.anything() },
      {
        path: '/executions/gate-execution',
        body: expect.objectContaining({ reconcile: 'true' }),
      },
      { path: RELEASE, body: expect.anything() },
    ]);
  });

  // 【補足】試行 1 では問い合わせても UNKNOWN が解消せず解放もできない（busy）ので失敗する。
  // 再駆動された試行 2 では、再び問い合わせてレシートを読み、結果を返して解放する。
  // attempt 変数で台本の応答を試行ごとに切り替えている。
  it('asks the Runtime again, on a later attempt, about a probe it started that stayed UNKNOWN', async () => {
    // The first ask could not settle the record, so its Session could not
    // be released; the re-driven fire asks again and reads the receipt.
    // 最初の問い合わせでは記録を確定できなかったので、セッションも解放できなかった。
    // 再駆動された fire が再び問い合わせ、レシートを読む。
    let attempt = 1;
    let prepares = 0;
    const { calls, probe } = await rig((path, body) => {
      switch (path) {
        case '/executions:prepare':
          prepares++;
          if (attempt === 1) {
            return prepares === 1
              ? rejection(404, 'runtime_session_not_found')
              : {
                  body: {
                    ...identity,
                    executionCallId: 'gate-execution',
                    status: { state: 'prepared' },
                  },
                };
          }
          return prepares === 3
            ? rejection(409, 'runtime_broker_execution_unknown')
            : { body: settled('{"kind":"quiet","durationMs":6}') };
        case '/tool-sessions:acquire':
          return { body: acquired };
        case '/executions/gate-execution:start':
          return {
            body: {
              ...identity,
              executionCallId: 'gate-execution',
              status: { state: 'executing' },
            },
          };
        case '/executions/gate-execution':
          return attempt === 2 && body['reconcile'] === 'true'
            ? { body: settled('{"kind":"quiet","durationMs":6}') }
            : rejection(409, 'runtime_broker_execution_unknown');
        case RELEASE:
          return attempt === 1
            ? rejection(409, 'runtime_session_busy')
            : { body: { ...identity, released: true } };
        default:
          throw new Error(`unexpected ${path}`);
      }
    });
    await expect(probe()).rejects.toThrow(/was not released/);
    attempt = 2;
    const before = calls.length;
    await expect(probe()).resolves.toEqual({ kind: 'quiet', durationMs: 6 });
    expect(calls.slice(before).map((call) => call.path)).toEqual([
      '/executions:prepare',
      '/executions/gate-execution',
      '/executions:prepare',
      RELEASE,
    ]);
  });

  // 【補足】試行 2 が Runtime に問い合わせた（reconcile）ときの応答ごとに、どう振る舞うべきかを検証するグループ。
  describe('a later attempt that asks the Runtime about a probe it started that went UNKNOWN', () => {
    // Attempt 1 starts the probe, its record goes UNKNOWN, the Runtime
    // cannot say yet and the Session cannot be released. What attempt 2
    // hears decides: only the Broker saying the record is still UNKNOWN (or
    // fenced for good) lets it answer unknown. Its own ask may have settled
    // the record, so a reply or a read lost after it retries the fire.
    // 試行 1 がプローブを開始し、その記録が UNKNOWN になり、Runtime はまだ答えられず、セッションも解放できない。
    // 試行 2 が何を聞くかで決まる: 記録がまだ UNKNOWN である（または恒久的に封鎖された）と Broker が言う場合に限り、
    // unknown と答えてよい。試行 2 自身の問い合わせが記録を確定させたかもしれないので、その後に応答や読み取りが
    // 失われたら fire を再試行する。
    // 【補足】laterAttempt(reconcile, reread, release) は、試行 1 を失敗まで進めた状態を作り、試行 2 での
    // 問い合わせ応答（reconcile）・再読み取りの応答（reread）・解放の応答（release）を差し替えられるようにする。
    // 戻り値の later() は試行 2 で呼ばれた API パスの一覧。
    async function laterAttempt(
      reconcile: Answer,
      reread: Answer,
      release: Answer = { body: { ...identity, released: true } },
    ) {
      let attempt = 1;
      let prepares = 0;
      const rigged = await rig((path, body) => {
        switch (path) {
          case '/executions:prepare':
            prepares++;
            if (attempt === 1) {
              return prepares === 1
                ? rejection(404, 'runtime_session_not_found')
                : {
                    body: {
                      ...identity,
                      executionCallId: 'gate-execution',
                      status: { state: 'prepared' },
                    },
                  };
            }
            return prepares === 3
              ? rejection(409, 'runtime_broker_execution_unknown')
              : reread;
          case '/tool-sessions:acquire':
            return { body: acquired };
          case '/executions/gate-execution:start':
            return {
              body: {
                ...identity,
                executionCallId: 'gate-execution',
                status: { state: 'executing' },
              },
            };
          case '/executions/gate-execution':
            return attempt === 2 && body['reconcile'] === 'true'
              ? reconcile
              : rejection(409, 'runtime_broker_execution_unknown');
          case RELEASE:
            return attempt === 1
              ? rejection(409, 'runtime_session_busy')
              : release;
          default:
            throw new Error(`unexpected ${path}`);
        }
      });
      await expect(rigged.probe()).rejects.toThrow(/was not released/);
      attempt = 2;
      const before = rigged.calls.length;
      return {
        ...rigged,
        // Attempt 2's calls.
        // 試行 2 の呼び出し。
        later: () => rigged.calls.slice(before).map((call) => call.path),
      };
    }
    // 【補足】試行 2 で読める完了レシート（出力あり）。
    const printed = settled(
      '{"kind":"output","stdout":"deploy pending\\n","truncated":false,"durationMs":7}',
    );

    // 【補足】問い合わせの応答が失われた（drop）なら、確定したかどうか分からないので再試行（Held）。
    it('retries when the answer to its ask is lost', async () => {
      const { probe, later } = await laterAttempt('drop', { body: printed });
      await expect(probe()).rejects.toBeInstanceOf(HostedAutomationGateHeld);
      expect(later()).toEqual([
        '/executions:prepare',
        '/executions/gate-execution',
      ]);
    });

    // 【補足】問い合わせで確定したはずのレシートを再読み取りできない（503）場合も再試行。
    it('retries when the receipt its ask settled cannot be read yet', async () => {
      const { probe, later } = await laterAttempt(
        { body: printed },
        rejection(503, 'runtime_store_unavailable'),
      );
      await expect(probe()).rejects.toBeInstanceOf(HostedAutomationGateHeld);
      expect(later()).toEqual([
        '/executions:prepare',
        '/executions/gate-execution',
        '/executions:prepare',
      ]);
    });

    // 【補足】問い合わせ後に確定したレシートを読めれば、それが結果になる。
    it('reads the receipt its ask settled', async () => {
      const { probe } = await laterAttempt(
        { body: printed },
        { body: printed },
      );
      await expect(probe()).resolves.toEqual({
        kind: 'output',
        stdout: 'deploy pending\n',
        truncated: false,
        durationMs: 7,
      });
    });

    // 【補足】Broker が記録を恒久的に UNKNOWN と封鎖した（details.terminal: true）ときに限り unknown と答える。
    it('answers unknown only once the Broker fenced the record for good', async () => {
      const { probe } = await laterAttempt(
        {
          code: 409,
          body: {
            code: 'runtime_broker_execution_unknown',
            message: 'permanently unknown',
            details: { terminal: true },
          },
        },
        { body: printed },
      );
      await expect(probe()).resolves.toEqual({
        kind: 'unknown',
        reason: "the Runtime lost the occurrence's probe before it settled",
      });
    });

    // 【補足】Runtime が答えられないと Broker が明言した場合（証拠なし・矛盾）は unknown と答え、解放を試みる。
    // この解放は 503 で失敗するが、確定的な回答なので結果は unknown のまま返る。
    it.each([
      'runtime_execution_evidence_unavailable',
      'runtime_execution_conflict',
    ])(
      'answers unknown once the Broker says the Runtime cannot answer (%s)',
      async (code) => {
        // A definitive answer, not a lost one: no retry would ever get more.
        // 失われた回答ではなく確定的な回答。何度再試行してもそれ以上の情報は得られない。
        const { probe, later } = await laterAttempt(
          rejection(409, code),
          { body: printed },
          rejection(503, 'runtime_reconciliation_required'),
        );
        await expect(probe()).resolves.toEqual({
          kind: 'unknown',
          reason: "the Runtime lost the occurrence's probe before it settled",
        });
        expect(later()).toEqual([
          '/executions:prepare',
          '/executions/gate-execution',
          RELEASE,
        ]);
      },
    );

    // 【補足】定義が更新されて古くなったリビジョンの解放関数は、解放前にまずプローブについて Runtime に問い合わせる。
    it('lets the release of a revision gone stale ask about the probe first', async () => {
      // No runner comes back for a stale revision: its release asks the
      // Runtime, so the record it settles stops holding the Session.
      // 古くなったリビジョンにはもうランナーが戻ってこない。そこで解放処理が Runtime に問い合わせ、
      // 確定した記録がセッションを保持し続けないようにする。
      const { release, later } = await laterAttempt(
        { body: printed },
        { body: printed },
      );
      await expect(release()).resolves.toBeUndefined();
      expect(later()).toEqual(['/executions/gate-execution', RELEASE]);
    });

    // 【補足】Broker が記録をまだ UNKNOWN のまま保持している（かつ解放も busy）なら再試行し続ける。
    it('keeps retrying while the Broker still holds the record UNKNOWN', async () => {
      const { probe } = await laterAttempt(
        rejection(409, 'runtime_broker_execution_unknown'),
        { body: printed },
        rejection(409, 'runtime_session_busy'),
      );
      await expect(probe()).rejects.toThrow(/was not released/);
    });
  });

  // 【補足】呼び出し ID は `<実行ID>:gate:<リビジョン>` の形式で、リビジョンが変われば Runtime セッション ID も変わる。
  it('derives a Session per definition revision of the occurrence', () => {
    // A revision that changed the gate probes under fresh identities, and
    // the attempt that finds its revision stale names the old Session.
    // ゲートを変更したリビジョンは新しい識別子でプローブし、自分のリビジョンが古いと気づいた試行は古いセッションを指名する。
    expect(CALL_ID).toBe(`${RUN_ID}:gate:${REVISION}`);
    expect(
      hostedRuntimeSessionId(automationGateCallId(RUN_ID, REVISION + 1)),
    ).not.toBe(RUNTIME_SESSION_ID);
  });

  // 【補足】最初の prepare では 404 だったが、セッション取得後の prepare で既存の予約が見つかった場合
  // （Broker 再起動などで最初は知らなかった）も、最初の応答で見つかったのと同じように扱う:
  // 実行中なら再試行（held）、見失った実行なら unknown と答えて解放。
  it.each([
    [
      'an execution still running',
      {
        body: {
          ...identity,
          executionCallId: 'gate-execution',
          status: { state: 'executing' },
        },
      },
      'held',
    ],
    [
      'an execution the Runtime lost',
      rejection(409, 'runtime_broker_execution_unknown'),
      'unknown',
    ],
  ] as const)(
    'reads a reservation found only after acquiring like the first answer: %s',
    async (_what, second, expected) => {
      // A Broker that restarted knew no Session at the first ask; under the
      // acquired Session the key names an earlier attempt's execution. That
      // is not "could not start".
      // 再起動した Broker は最初の問い合わせ時にはセッションを知らなかった。取得したセッションの下では、
      // そのキーは以前の試行の実行を指している。それは「開始できなかった」ではない。
      let prepares = 0;
      const { calls, probe } = await rig((path) => {
        if (path === '/executions:prepare') {
          prepares++;
          return prepares === 1
            ? rejection(404, 'runtime_session_not_found')
            : second;
        }
        if (path === '/tool-sessions:acquire') return { body: acquired };
        if (path === RELEASE) return { body: { ...identity, released: true } };
        throw new Error(`unexpected ${path}`);
      });
      if (expected === 'held') {
        await expect(probe()).rejects.toBeInstanceOf(HostedAutomationGateHeld);
        expect(calls.map((call) => call.path)).toEqual([
          '/executions:prepare',
          '/tool-sessions:acquire',
          '/executions:prepare',
        ]);
      } else {
        await expect(probe()).resolves.toEqual({
          kind: 'unknown',
          reason: "the Runtime lost the occurrence's probe before it settled",
        });
        expect(calls.map((call) => call.path)).toEqual([
          '/executions:prepare',
          '/tool-sessions:acquire',
          '/executions:prepare',
          RELEASE,
        ]);
      }
    },
  );

  // 【補足】開始（start）の応答も状態の読み取りも 503 で失敗し、開始したプローブを見失ったとき、予約を読み直して判断する:
  //   - まだ実行中 → 再試行（取り消しも解放もしない）。
  //   - その間に完了済み → そのレシートを結果にして解放。
  //   - まだ prepared（開始が届いていない）→ 取り消し（cancel）して「開始できなかった」失敗として答え、解放。
  it.each([
    [
      'still executing: a later attempt reads the real receipt',
      {
        body: {
          ...identity,
          executionCallId: 'gate-execution',
          status: { state: 'executing' },
        },
      },
      'held',
    ],
    [
      'settled meanwhile: its receipt is the answer',
      {
        body: settled(
          '{"kind":"output","stdout":"new mail\\n","truncated":false,"durationMs":5}',
        ),
      },
      'output',
    ],
    [
      'still only prepared: the start never arrived',
      {
        body: {
          ...identity,
          executionCallId: 'gate-execution',
          status: { state: 'prepared' },
        },
      },
      'cancelled',
    ],
  ] as const)(
    'reads the reservation again when it loses sight of a started probe: %s',
    async (_what, now, expected) => {
      // A poll that fails once must not cost the occurrence a probe that is
      // running fine; only a reservation that never started is cancelled.
      // 1 回失敗したポーリングのせいで、正常に動いているプローブを発生から失わせてはならない。
      // 取り消すのは一度も開始しなかった予約だけ。
      let prepares = 0;
      const { calls, probe } = await rig((path) => {
        switch (path) {
          case '/executions:prepare':
            prepares++;
            return prepares === 1
              ? rejection(404, 'runtime_session_not_found')
              : prepares === 2
                ? {
                    body: {
                      ...identity,
                      executionCallId: 'gate-execution',
                      status: { state: 'prepared' },
                    },
                  }
                : now;
          case '/tool-sessions:acquire':
            return { body: acquired };
          case '/executions/gate-execution:start':
            return rejection(503, 'runtime_store_unavailable');
          case '/executions/gate-execution':
            return rejection(503, 'runtime_store_unavailable');
          case '/executions/gate-execution:cancel':
            // A prepared reservation settles at once as cancelled.
            // prepared の予約は取り消すと即座に cancelled として確定する。
            return {
              body: {
                ...identity,
                executionCallId: 'gate-execution',
                status: {
                  state: 'settled',
                  result: { executionStatus: 'cancelled', responseParts: [] },
                },
              },
            };
          case RELEASE:
            return { body: { ...identity, released: true } };
          default:
            throw new Error(`unexpected ${path}`);
        }
      });
      const paths = () => calls.map((call) => call.path);
      if (expected === 'held') {
        await expect(probe()).rejects.toBeInstanceOf(HostedAutomationGateHeld);
        expect(paths()).not.toContain('/executions/gate-execution:cancel');
        expect(paths()).not.toContain(RELEASE);
        return;
      }
      if (expected === 'output') {
        await expect(probe()).resolves.toMatchObject({
          kind: 'output',
          stdout: 'new mail\n',
        });
        expect(paths()).not.toContain('/executions/gate-execution:cancel');
      } else {
        await expect(probe()).resolves.toMatchObject({
          kind: 'failed',
          detail: 'could not start: the Runtime never started the probe',
        });
        expect(paths()).toContain('/executions/gate-execution:cancel');
      }
      expect(paths().at(-1)).toBe(RELEASE);
    },
  );

  // 【補足】取り消し（cancel）を送ったが、実は遅れて届いた開始が先に処理されていた場合、取り消しの応答で判断する:
  // 既に完了していればそのレシートが結果、取り消し要求中（まだ実行中）なら再試行して後の試行で結末を読む。
  it.each([
    [
      'settled first: its receipt is the answer',
      {
        body: settled(
          '{"kind":"output","stdout":"late mail\\n","truncated":false,"durationMs":5}',
        ),
      },
      'output',
    ],
    [
      'still running: a later attempt reads how it ended',
      {
        body: {
          ...identity,
          executionCallId: 'gate-execution',
          status: { state: 'cancel_requested' },
        },
      },
      'held',
    ],
  ] as const)(
    'answers by what the cancel finds when a late start landed after all: %s',
    async (_what, cancelled, expected) => {
      let prepares = 0;
      const { calls, probe } = await rig((path) => {
        switch (path) {
          case '/executions:prepare':
            prepares++;
            return prepares === 1
              ? rejection(404, 'runtime_session_not_found')
              : {
                  body: {
                    ...identity,
                    executionCallId: 'gate-execution',
                    status: { state: 'prepared' },
                  },
                };
          case '/tool-sessions:acquire':
            return { body: acquired };
          case '/executions/gate-execution:start':
          case '/executions/gate-execution':
            return rejection(503, 'runtime_store_unavailable');
          case '/executions/gate-execution:cancel':
            return cancelled;
          case RELEASE:
            return { body: { ...identity, released: true } };
          default:
            throw new Error(`unexpected ${path}`);
        }
      });
      if (expected === 'held') {
        await expect(probe()).rejects.toBeInstanceOf(HostedAutomationGateHeld);
        expect(calls.map((call) => call.path)).not.toContain(RELEASE);
      } else {
        await expect(probe()).resolves.toMatchObject({
          kind: 'output',
          stdout: 'late mail\n',
        });
        expect(calls.at(-1)?.path).toBe(RELEASE);
      }
    },
  );

  // 【補足】再実行時の解放で Broker が 503 runtime_reconciliation_required（再起動後で記録上だけ保持）と答えても、
  // セッションを取得し直して解放することはせず、結果をそのまま返す（ワークスペース側の連鎖処理に任せる）。
  it('leaves a Session a restarted Broker holds only on record to the Workspace cascade', async () => {
    // The replay never acquires; a Broker that restarted cannot prove the
    // release of a Session it does not hold in memory. Acquiring it to
    // release it could provision a Runtime: the answer goes out instead.
    // 再実行は取得を行わない。再起動した Broker は、メモリ上に保持していないセッションの解放を証明できない。
    // 解放するために取得すると Runtime をプロビジョニングしてしまいかねないので、代わりに結果を返す。
    const { calls, probe } = await rig((path) =>
      path === RELEASE
        ? rejection(503, 'runtime_reconciliation_required')
        : { body: settled('{"kind":"quiet","durationMs":3}') },
    );
    await expect(probe()).resolves.toEqual({ kind: 'quiet', durationMs: 3 });
    expect(calls.map((call) => call.path)).toEqual([
      '/executions:prepare',
      RELEASE,
    ]);
  });

  // 【補足】開始したプローブの結末が分からない場合（再読み取りで Broker が再起動済み、または取り消しの応答が失われた）は、
  // 答えずに再試行する。解放もしない。
  it.each([
    [
      'the Broker restarted and knows no live Session',
      'reread',
      rejection(404, 'runtime_session_not_found'),
    ],
    [
      "the cancel's answer is lost",
      'cancel',
      rejection(503, 'runtime_store_unavailable'),
    ],
  ] as const)(
    'retries rather than answers when it cannot tell how a started probe ended: %s',
    async (_what, where, failure) => {
      // An answer here could publish unknown or "never started" for a
      // probe whose receipt says output; a later attempt reads it.
      // ここで答えると、レシートでは output になっているプローブについて unknown や「開始しなかった」を
      // 公開してしまうかもしれない。後の試行がレシートを読む。
      let prepares = 0;
      const { calls, probe } = await rig((path) => {
        switch (path) {
          case '/executions:prepare':
            prepares++;
            if (prepares === 1)
              return rejection(404, 'runtime_session_not_found');
            if (prepares === 3 && where === 'reread') return failure;
            return {
              body: {
                ...identity,
                executionCallId: 'gate-execution',
                status: { state: 'prepared' },
              },
            };
          case '/tool-sessions:acquire':
            return { body: acquired };
          case '/executions/gate-execution:start':
          case '/executions/gate-execution':
            return rejection(503, 'runtime_store_unavailable');
          case '/executions/gate-execution:cancel':
            return failure;
          default:
            throw new Error(`unexpected ${path}`);
        }
      });
      await expect(probe()).rejects.toBeInstanceOf(HostedAutomationGateHeld);
      expect(calls.map((call) => call.path)).not.toContain(RELEASE);
    },
  );

  // 【補足】実行中にエラーになったレシート（executionStatus: 'error'）は「開始できなかった」とは区別し、
  // 「Runtime がエラーを報告した: <メッセージ>」という failed として答える。
  it('tells a receipt that ran into an error apart from one that never started', async () => {
    const { probe } = await rig((path) =>
      path === RELEASE
        ? { body: { ...identity, released: true } }
        : {
            body: {
              ...identity,
              executionCallId: 'gate-execution',
              status: {
                state: 'settled',
                result: {
                  executionStatus: 'error',
                  error: { message: 'worker crashed' },
                },
              },
            },
          },
    );
    await expect(probe()).resolves.toMatchObject({
      kind: 'failed',
      detail: 'the Runtime reported an error: worker crashed',
    });
  });

  // 【補足】prepare 自体がワークスペースの拒否（workspace_unavailable）を返した場合は failed と答え、
  // 残っているかもしれないセッションの行を解放する（404 でも解放済み扱い）。
  it('releases the row a Workspace refusal on a joined prepare may leave', async () => {
    // A prepare that joined an acquisition still being provisioned carries
    // the Workspace's refusal; the acquisition's row may already exist.
    // まだプロビジョニング中の取得に合流した prepare は、ワークスペースの拒否を運んでくる。
    // その取得の行（セッションの記録）は既に存在しているかもしれない。
    const { calls, probe } = await rig((path) =>
      path === RELEASE
        ? rejection(404, 'runtime_session_not_found')
        : rejection(409, 'workspace_unavailable'),
    );
    await expect(probe()).resolves.toMatchObject({
      kind: 'failed',
      detail: expect.stringContaining('workspace_unavailable'),
    });
    expect(calls.map((call) => call.path)).toEqual([
      '/executions:prepare',
      RELEASE,
    ]);
  });

  // 【補足】ワークスペースがプローブを受け入れられない（取得が workspace_busy）場合は、理由付きの failed と答える。
  it('answers failed for a Workspace that cannot admit the probe, with the reason', async () => {
    // Busy or unavailable may last (a maintenance hold, a missing cwd): a
    // visible failure per slot, not hours of retries the status never shows.
    // The Broker records the acquisition before the Workspace refuses it:
    // the attempt releases that row, and a row already gone counts.
    // busy や unavailable は長引くことがある（メンテナンスによる保留、cwd の欠落など）。ステータスに現れない
    // 何時間もの再試行ではなく、スロットごとに目に見える失敗にする。Broker はワークスペースが拒否する前に
    // 取得を記録するので、試行はその行を解放する。行が既に無ければそれも解放済みとして数える。
    const { calls, probe } = await rig((path) =>
      path === '/executions:prepare'
        ? rejection(404, 'runtime_session_not_found')
        : path === RELEASE
          ? { body: { ...identity, released: true } }
          : rejection(409, 'workspace_busy'),
    );
    await expect(probe()).resolves.toMatchObject({
      kind: 'failed',
      detail: expect.stringContaining('workspace_busy'),
    });
    expect(calls.map((call) => call.path)).toEqual([
      '/executions:prepare',
      '/tool-sessions:acquire',
      RELEASE,
    ]);
  });

  // 【補足】再起動した Broker が未確認の取得を整理中（reconcile_in_progress）の間は、答えずに再試行し続ける。
  it('keeps retrying while a restarted Broker sorts out an acquisition it did not confirm', async () => {
    // The probe may have run before the restart; until the Broker can say,
    // "could not start" would publish a guess.
    // 再起動前にプローブが実行されたかもしれない。Broker が答えられるようになるまでは、
    // 「開始できなかった」と言うのは推測を公開することになる。
    const { probe } = await rig((path) => {
      if (path === '/executions:prepare')
        return rejection(404, 'runtime_session_not_found');
      if (path === '/tool-sessions:acquire')
        return rejection(503, 'runtime_reconcile_in_progress');
      return rejection(503, 'runtime_reconciliation_required');
    });
    await expect(probe()).rejects.toThrow(/was not released/);
  });

  // 【補足】一度開始したプローブについて、後の試行で「開始できなかった」とは決して言わないことの確認。
  // 試行 1 で開始後に見失い（再試行）、間で解放が行われても、試行 2 ではセッションを取得できないとき
  // 「以前の試行がプローブを開始した」ことを理由に unknown と答える（startedProbes の記憶による）。
  it('never says a probe it started could not start, on a later attempt', async () => {
    // Attempt 1 starts the probe and loses it to a Broker restart; attempt
    // 2 cannot acquire the Session again. The probe may have run.
    // 試行 1 がプローブを開始し、Broker の再起動でそれを見失う。試行 2 はセッションを再取得できない。
    // プローブは実行されたかもしれない。
    let attempt = 1;
    let prepares = 0;
    const { probe, release } = await rig((path) => {
      switch (path) {
        case '/executions:prepare':
          prepares++;
          if (attempt === 1 && prepares === 2)
            return {
              body: {
                ...identity,
                executionCallId: 'gate-execution',
                status: { state: 'prepared' },
              },
            };
          return rejection(404, 'runtime_session_not_found');
        case '/tool-sessions:acquire':
          return attempt === 1
            ? { body: acquired }
            : rejection(409, 'runtime_session_conflict');
        case RELEASE:
          return rejection(404, 'runtime_session_not_found');
        default:
          return rejection(503, 'runtime_store_unavailable');
      }
    });
    await expect(probe()).rejects.toBeInstanceOf(HostedAutomationGateHeld);
    // The Session's owed release in between does not forget the start.
    // その間に行われる、セッションに対する未済の解放も、開始したという事実を忘れさせない。
    await expect(release()).resolves.toBeUndefined();
    attempt = 2;
    await expect(probe()).resolves.toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('an earlier attempt started the probe'),
    });
    // That answer may be lost and the fire driven again: still unknown.
    // その回答が失われて fire が再駆動されても、やはり unknown。
    await expect(probe()).resolves.toMatchObject({ kind: 'unknown' });
  });

  // 【補足】もうプローブされないリビジョンのセッション解放関数のテスト。解放成功・Broker が知らない（404）は成功扱い、
  // busy（409）は失敗として例外にする。解放 API 以外は呼ばれない。
  it.each([
    ['released', { body: { ...identity, released: true } }, true],
    [
      'unknown to the Broker',
      rejection(404, 'runtime_session_not_found'),
      true,
    ],
    ['busy', rejection(409, 'runtime_session_busy'), false],
  ] as const)(
    'releases the Session of a revision no fire probes again (%s)',
    async (_what, answer, ok) => {
      const { calls, release } = await rig((path) =>
        path === RELEASE ? answer : rejection(500, 'unexpected'),
      );
      if (ok) await expect(release()).resolves.toBeUndefined();
      else await expect(release()).rejects.toThrow(/was not released/);
      expect(calls.map((call) => call.path)).toEqual([RELEASE]);
    },
  );

  // 【補足】取得の応答が失われた（drop）後の解放が 404 でも、それを解放済みの証拠とはせず、fire を失敗させて再試行させる。
  it('keeps a not-found release after a lost acquisition from settling the fire', async () => {
    // The Broker may still be admitting the acquisition whose answer was
    // lost: "not found" now proves nothing, so the fire is retried.
    // Broker は、応答が失われた取得をまだ受理処理中かもしれない。今の「見つからない」は何の証明にもならないので、
    // fire は再試行される。
    const { calls, probe } = await rig((path) => {
      switch (path) {
        case '/executions:prepare':
          return rejection(404, 'runtime_session_not_found');
        case '/tool-sessions:acquire':
          return 'drop';
        default:
          return rejection(404, 'runtime_session_not_found');
      }
    });
    await expect(probe()).rejects.toThrow(/Runtime Session was not released/);
    expect(calls.at(-1)?.path).toBe(RELEASE);
  });

  // 【補足】発生の予約が既にある（＝セッションが存在する）のに自分の取得が拒否された場合も、そのセッションを解放してから
  // failed と答える。
  it('releases a Session the Broker already holds even when its own acquire is refused', async () => {
    // A live reservation for the occurrence means the Session exists: a
    // late acquisition from a lost answer, say. A refused acquire must not
    // leave it behind.
    // 発生に対する有効な予約があるということは、セッションが存在するということ（例えば、失われた応答による
    // 遅れた取得）。拒否された取得のせいでそれを置き去りにしてはならない。
    const { calls, probe } = await rig((path) => {
      switch (path) {
        case '/executions:prepare':
          return {
            body: {
              ...identity,
              executionCallId: 'gate-execution',
              status: { state: 'prepared' },
            },
          };
        case '/tool-sessions:acquire':
          return rejection(409, 'runtime_session_not_acquirable');
        case RELEASE:
          return { body: { ...identity, released: true } };
        default:
          throw new Error(`unexpected ${path}`);
      }
    });
    await expect(probe()).resolves.toMatchObject({ kind: 'failed' });
    expect(calls.map((call) => call.path)).toEqual([
      '/executions:prepare',
      '/tool-sessions:acquire',
      RELEASE,
    ]);
  });

  // 【補足】派生セッションを取得できない（not_acquirable）場合は、プローブを一度も開始していないことが確実なので、
  // unknown ではなく「開始できなかった」failed と答える（解放も試みる）。
  it('answers failed, not unknown, when the derived Session cannot be acquired', async () => {
    const { calls, probe } = await rig((path) =>
      path === '/executions:prepare' || path === RELEASE
        ? rejection(404, 'runtime_session_not_found')
        : rejection(409, 'runtime_session_not_acquirable'),
    );
    await expect(probe()).resolves.toEqual({
      kind: 'failed',
      detail:
        'could not start: Runtime Broker returned HTTP 409 (runtime_session_not_acquirable).',
      stderr: '',
      durationMs: 0,
    });
    expect(calls.map((call) => call.path)).toEqual([
      '/executions:prepare',
      '/tool-sessions:acquire',
      RELEASE,
    ]);
  });

  // 【補足】取得が未確認（応答喪失、または Broker 障害）の場合は、答える前に解放する。
  it.each([
    ['its answer is lost', 'drop' as const],
    ['the Broker fails on it', rejection(503, 'runtime_unavailable')],
  ])(
    'releases before answering when an acquisition is unconfirmed: %s',
    async (_what, acquire) => {
      // The acquisition may have committed before the answer was lost: the
      // Session would stay a Workspace execution member with nobody left to
      // release it once the occurrence settles.
      // 応答が失われる前に取得がコミットされていたかもしれない。そうなると、発生が確定した後には
      // 解放する者が誰もおらず、セッションはワークスペースの実行メンバーのまま残ってしまう。
      const { calls, probe } = await rig((path) => {
        switch (path) {
          case '/executions:prepare':
            return rejection(404, 'runtime_session_not_found');
          case '/tool-sessions:acquire':
            return acquire;
          case RELEASE:
            return { body: { ...identity, released: true } };
          default:
            throw new Error(`unexpected ${path}`);
        }
      });
      await expect(probe()).resolves.toMatchObject({ kind: 'failed' });
      expect(calls.map((call) => call.path)).toEqual([
        '/executions:prepare',
        '/tool-sessions:acquire',
        RELEASE,
      ]);
    },
  );

  // 【補足】未確認の取得を解放できなかった場合は、fire を失敗させて再試行させる。
  it('fails the fire when an unconfirmed acquisition cannot be released', async () => {
    const { probe } = await rig((path) => {
      switch (path) {
        case '/executions:prepare':
          return rejection(404, 'runtime_session_not_found');
        case '/tool-sessions:acquire':
          return 'drop';
        default:
          return rejection(503, 'runtime_unavailable');
      }
    });
    await expect(probe()).rejects.toThrow(/Runtime Session was not released/);
  });

  // 【補足】セッションのツールプロファイルが Shell を宣言していなければ、Broker に問い合わせる前に
  // blocked（実行不可）と答える。Broker への呼び出しが 0 件であることも確認する。
  it('blocks a Session whose tool profile declares no Shell before asking the Broker', async () => {
    const { calls, probe } = await rig(() => {
      throw new Error('the Broker must not be asked');
    }, HOSTED_WORKSPACE_FILE_PROFILE);
    await expect(probe()).resolves.toEqual({
      kind: 'blocked',
      reason: "the Session's tool profile declares no Shell",
    });
    expect(calls).toEqual([]);
  });
});
