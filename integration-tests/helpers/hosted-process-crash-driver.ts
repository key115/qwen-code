/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted 構成で各種プロセスがクラッシュ（SIGKILL / SIGSTOP）したときに、ツール実行が
// 二重実行されず、再起動後のコールドロード（cold load）が安全に復旧ブロック状態になることを検証するドライバー。
// - Java 側 packages/managed-agent-server/verification/.../HostedProcessCrashIT.java が
//   `node <このファイル> <config.json>` で起動する（fault ごとに 1 プロセス）。
// - fault（障害の種類）:
//   * harness-prepare / harness-start / harness-unknown / harness-result: Harness（CLI）プロセスを
//     prepare 直後 / ツール実行中 / ツール実行中（未決のまま）/ tool_result のコミット時に SIGKILL する。
//   * spring-kill: managed-agent-server（Spring、Store と Broker を内包）を SIGKILL して再起動する。
//   * worker-kill / worker-stop: ツールを実行するワーカープロセスを SIGKILL / SIGSTOP する。
//   * recovery-settlement: Spring の公開 REST 経由でターンを流し、復旧ブロック中のキャンセルによる決着と
//     後続ターンの正常完了を検証する（runRecoverySettlement()）。
// - controlUrl の `/<operation>` は Java 側が提供し、障害注入（kill 等）と DB 上の実行状態（evidence）の確認を行う。
// - 本ファイル内のプロキシが Store / Broker（と recovery-settlement では Harness API）への通信を中継し、
//   障害注入のタイミング制御と、全 Broker 操作の記録（report.operations）を行う。
// - ツール実行中の状態は hosted-file-read-gate.mjs の「読み取りゲート」（`proof.txt.read-gate` ファイル）で作り出す。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, readFile, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';
import { relayedHeaders, relayUpstream } from './hosted-relay-headers.js';
import { isLegitimateMountRelease } from './hosted-mount-release.js';

const configPath = process.argv[2];
const config = JSON.parse(await readFile(configPath, 'utf8')) as {
  tenantId: string;
  sessionId: string;
  workspaceId: string;
  directory: string;
  fault: string;
  storeUrl: string;
  brokerUrl: string;
  controlUrl: string;
  harnessProxyPort?: number;
};
const settlement = config.fault === 'recovery-settlement';
// 【補足】Store のトランザクション。recordBytesBase64 は JSONL（1 行 1 レコード）を Base64 にしたもの。
type Transaction = {
  transactionId: string;
  recordBytesBase64: string;
};
// 【補足】Java 側へ返す検証レポート（`<config>.results` に書き出す）。主なフィールド:
// - operations: プロキシが観測した Broker 操作名（acquire / prepare / start / status / cancel など）の列。
// - statusReads: status 読み取りごとの reconcile（Runtime への照会を伴うか）フラグ。
// - signalEvidence: どのプロセスにどのシグナルを送ったかの証跡。
// - restoreTransactions: 再起動後のロードで Store から読み戻したトランザクション。
// - staleWriterConflicts / fencedWriterRenewals: 古い書き込み者（writer）が想定どおりフェンスで弾かれた回数。
// - postFailureLoads / postFailureLoadOrigins: recovery-settlement で障害後に行われた load が
//   「再開しない（non-resuming）」種類だったか、とその判定材料。
// `[] as string[]` は空配列リテラルに要素型を付けるための型アサーション。
const report = {
  fault: config.fault,
  promptId: randomUUID(),
  executionCallId: '',
  idempotencyKey: '',
  modelCalls: 0,
  operations: [] as string[],
  statusReads: [] as Array<{ reconcile: boolean }>,
  signalEvidence: [] as unknown[],
  restoreTransactions: [] as Transaction[],
  staleWriterConflicts: 0,
  fencedWriterRenewals: 0,
  target: undefined as Transaction | undefined,
  cancelAdmissions: 0,
  promptSubmissions: 0,
  continuationsAfterFailure: 0,
  postFailureLoads: [] as boolean[],
  postFailureCancellationLoads: 0,
  // Record non-resuming recovery modes separately from their wire origins.
  // A targeted cancellation proves the replacement; a cleanup load only proves
  // that no resume ran, so the two are counted apart.
  //
  // 日本語
  // 再開しない復旧モードを、通信上の発生元（どのフラグで呼ばれたか）とは別に記録する。
  // 対象を絞ったキャンセル（targeted cancellation）は置き換えが行われたことを証明するが、クリーンアップ用の
  // load は「再開が走らなかった」ことしか証明しないので、両者は分けて数える。
  postFailureLoadOrigins: [] as string[],
  lateCancelReplays: 0,
  originalCancelBody: '',
};
// 【補足】proof.txt: ツール（edit で 'x'→'xx'）の効果を確かめるファイル。'xx' なら 1 回実行済み、'x' なら未実行。
// inFlight: ツール実行中に障害を入れるケースか（harness-prepare / harness-result 以外）。
const proof = path.join(config.directory, 'proof.txt');
const inFlight = !['harness-prepare', 'harness-result'].includes(config.fault);
await writeFile(proof, 'x');
let cli = new HostedHarnessProcess();
let clientId = '';
let restoring = false;
let injected = false;
let serviceKilled = false;
let proxyFailure: unknown;
let originalCancel:
  | { path: string; headers: Record<string, string>; body: Buffer<ArrayBuffer> }
  | undefined;
// 【補足】recovery-settlement で後続ターンのモデル応答を止めておくためのゲート。releaseFollowupModel() を呼ぶと
// Promise が解決し、偽モデルが応答を返す。`!:` は「後で必ず代入される」ことを TypeScript に伝える確定代入アサーション。
let releaseFollowupModel!: () => void;
const followupModel = new Promise<void>((resolve) => {
  releaseFollowupModel = resolve;
});
// 【補足】sealedWriters: Store に封印（seal）された writer 権限（`writerId:writerGeneration`）の集合。
const sealedWriters = new Set<string>();
// Writer identities (bootIds) of Harness processes this driver has SIGKILLed.
// このドライバーが SIGKILL した Harness プロセスの writer 識別子（bootId）。
const killedWriters = new Set<string>();

// 【補足】トランザクションのレコード（JSONL）を復号し、managed_session_event_v1 のイベント本体だけを取り出す。
function events(transaction: Transaction) {
  return Buffer.from(transaction.recordBytesBase64, 'base64')
    .toString()
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line))
    .filter((record) => record.subtype === 'managed_session_event_v1')
    .map((record) => record.managedSession);
}

// 【補足】Java 側の制御サーバーに操作（'evidence' で DB 上の実行状態取得、fault 名で障害注入など）を依頼する。
async function control(operation: string) {
  const response = await fetch(`${config.controlUrl}/${operation}`, {
    method: 'POST',
    signal: AbortSignal.timeout(60_000),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text);
}

// 【補足】現在の Harness（CLI）プロセスを SIGKILL し、終了コード null・シグナル SIGKILL で終わったことを確認する。
// 殺した writer の bootId は killedWriters に入れ、後でその writer からの遅延要求が 409 になっても許容する。
async function killHarness() {
  assert(cli.child?.pid);
  const pid = cli.child.pid;
  killedWriters.add(cli.bootId);
  const exited = once(cli.child, 'exit');
  assert(cli.child.kill('SIGKILL'));
  const [code, signal] = await exited;
  assert.equal(code, null);
  assert.equal(signal, 'SIGKILL');
  report.signalEvidence.push({ process: 'harness', pid, signal });
  killedWriters.add(cli.bootId);
}

// 【補足】ツール（edit）がファイル読み取りゲートで止まった（`.read-entered` が作られた）ことを待ち、
// その時点で proof.txt が未変更（'x'）かつ DB 上の実行が EXECUTING・dispatchGeneration=1 であることを確認する。
async function enteredTool() {
  await waitUntil(() => existsSync(`${proof}.read-entered`));
  assert((await lstat(proof)).isFile());
  assert.equal(await readFile(proof, 'utf8'), 'x');
  const evidence = await control('evidence');
  assert.equal(evidence.executionState, 'EXECUTING');
  assert.equal(evidence.dispatchGeneration, 1);
}

// 【補足】中継プロキシ。経路は 3 種類:
// A. recovery-settlement 時の Harness API（Spring → Harness）: 最初のイベント SSE 購読をツール実行中に 400 で拒否して
//    障害を起こし、その後の prompt / continue / load / cancel を記録・分類する。
// B. Store（/internal/managed-session-store/）: harness-result では tool_result のコミット時に Harness を殺す。
// C. Broker（/internal/runtime-broker/）: 操作を記録し、prepare 直後・start 直後に各 fault の障害を注入する。
// 応答ステータスは基本 200 を要求するが、殺した writer のフェンス 409 や正当な release-mount 応答などは許容する。
const proxy = createServer(async (req, res) => {
  try {
    const store = req.url!.startsWith('/internal/managed-session-store/');
    const url = new URL(req.url!, store ? config.storeUrl : config.brokerUrl);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const fields = body.length
      ? JSON.parse(body.toString())
      : Object.fromEntries(url.searchParams);
    if (
      settlement &&
      !store &&
      !req.url!.startsWith('/internal/runtime-broker/')
    ) {
      const target = new URL(req.url!, cli.baseUrl);
      // 【補足】最初のイベント購読: ツールが読み取りゲートで止まるのを待ってから 400 を返し、障害を発生させる。
      if (
        req.method === 'GET' &&
        target.pathname.endsWith('/events') &&
        !injected
      ) {
        await enteredTool();
        injected = true;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'fixture_event_stream_rejected' }));
        return;
      }
      if (
        req.method === 'POST' &&
        target.pathname === `/session/${config.sessionId}/prompt`
      ) {
        report.promptSubmissions++;
        if (!injected) report.promptId = fields.promptId;
      }
      if (
        injected &&
        req.method === 'POST' &&
        target.pathname ===
          `/session/${config.sessionId}/managed-runtime/continue`
      )
        report.continuationsAfterFailure++;
      let postFailureLoadIndex: number | undefined;
      let postFailureCancellationLoad = false;
      // 【補足】障害後の load 要求を分類する。キャンセル専用の引き継ぎ（cancellationOnly）か、クリーンアップ専用
      // （cleanupOnly）で、かつ復旧を駆動しない（nonDriving）なら「再開しない load」として true を記録する。
      if (injected && target.pathname.endsWith('/load')) {
        const cancellationOnly =
          fields.cancellationTakeover === true &&
          fields.passiveManagedRuntimeRecovery === true &&
          typeof fields.cancellationPromptId === 'string' &&
          fields.cancellationPromptId === report.promptId &&
          fields.recoveryCleanupPromptId === undefined;
        // Cleanup does not carry the client prompt id, and both cleanup
        // branches return before any resume, so a targeted cleanup load is
        // non-resuming whatever prompt it names.
        //
        // 日本語
        // クリーンアップはクライアントの prompt id を運ばず、クリーンアップの両分岐とも再開の前に return するので、
        // 対象を絞ったクリーンアップ load は、どの prompt を指定していても再開しない。
        const cleanupOnly =
          typeof fields.recoveryCleanupPromptId === 'string' &&
          fields.cancellationTakeover !== true &&
          fields.passiveManagedRuntimeRecovery !== true &&
          fields.cancellationPromptId === undefined;
        const nonDriving =
          fields.driveRuntimeRecovery !== true &&
          fields.mcpManagementOnly !== true &&
          fields.lifecycleAuthority === undefined;
        postFailureLoadIndex = report.postFailureLoads.length;
        report.postFailureLoads.push(
          nonDriving && (cancellationOnly || cleanupOnly),
        );
        postFailureCancellationLoad = nonDriving && cancellationOnly;
        report.postFailureLoadOrigins.push(
          [
            `takeover=${fields.cancellationTakeover === true}`,
            `passive=${fields.passiveManagedRuntimeRecovery === true}`,
            `drive=${fields.driveRuntimeRecovery === true}`,
            `mcpOnly=${fields.mcpManagementOnly === true}`,
            `promptId=${typeof fields.cancellationPromptId === 'string'}`,
            `promptMatches=${fields.cancellationPromptId === report.promptId}`,
            `cleanup=${typeof fields.recoveryCleanupPromptId === 'string'}`,
            `cleanupMatches=${fields.recoveryCleanupPromptId === report.promptId}`,
            `lifecycle=${fields.lifecycleAuthority !== undefined}`,
          ].join(' '),
        );
      }
      const headers = Object.fromEntries(
        Object.entries(req.headers)
          .filter(
            ([key]) => !['host', 'content-length', 'connection'].includes(key),
          )
          .map(([key, value]) => [
            key,
            Array.isArray(value) ? value.join(',') : value!,
          ]),
      );
      // 【補足】最初のキャンセル要求を丸ごと保存しておき、後で「遅れて届いた古いキャンセル」として再送する。
      if (
        req.method === 'POST' &&
        target.pathname === `/session/${config.sessionId}/cancel` &&
        !originalCancel
      ) {
        originalCancel = { path: target.pathname, headers, body };
        report.originalCancelBody = body.toString();
      }
      const upstream = await fetch(target, {
        method: req.method,
        headers,
        ...(body.length ? { body } : {}),
      });
      if (postFailureLoadIndex !== undefined) {
        report.postFailureLoadOrigins[postFailureLoadIndex] +=
          ` status=${upstream.status}`;
        if (postFailureCancellationLoad && upstream.ok)
          report.postFailureCancellationLoads++;
      }
      // 【補足】SSE はバッファせずにチャンク単位でそのまま流す。クライアント切断時は上流の読み取りも中止する。
      if (target.pathname.endsWith('/events') && upstream.body) {
        res.writeHead(upstream.status, relayedHeaders(upstream.headers));
        const reader = upstream.body.getReader();
        res.once('close', () => {
          void reader.cancel().catch(() => {});
        });
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          res.write(next.value);
        }
        res.end();
        return;
      }
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (
        (target.pathname === '/session' ||
          target.pathname === `/session/${config.sessionId}/load`) &&
        upstream.ok
      )
        clientId = JSON.parse(bytes.toString()).clientId;
      // 【補足】最初のキャンセルが受理された時点で、まだプロンプトがアクティブなことを確認してから Spring を SIGKILL・再起動させる。
      if (target.pathname.endsWith('/cancel') && upstream.ok) {
        report.cancelAdmissions++;
        if (report.cancelAdmissions === 1) {
          assert.equal(
            (await json(`/session/${config.sessionId}/status`)).hasActivePrompt,
            true,
          );
          serviceKilled = true;
          const signal = await control('recovery-settlement');
          report.signalEvidence.push({ process: 'spring', ...signal });
          assert.notEqual(signal.pid, signal.newPid);
        }
      }
      relayUpstream(res, upstream, bytes);
      return;
    }
    // 【補足】harness-result: tool_result メッセージを含むコミットが来たら（ツールは SETTLED/success 済み）、
    // そのコミットを Store に届けずに Harness を殺す。結果の記録が永続化される直前のクラッシュを再現する。
    const commit = store && url.pathname.endsWith('/transactions:commit');
    if (
      commit &&
      !restoring &&
      config.fault === 'harness-result' &&
      events(fields).some(
        (event) =>
          event.kind === 'message.committed' &&
          event.payload.role === 'tool_result',
      )
    ) {
      assert.equal(injected, false);
      report.target = fields;
      const evidence = await control('evidence');
      assert.equal(evidence.executionState, 'SETTLED');
      assert.equal(evidence.executionStatus, 'success');
      await killHarness();
      injected = true;
      res.destroy();
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers))
      if (value && !['host', 'connection', 'content-length'].includes(name))
        headers.set(name, Array.isArray(value) ? value.join(',') : value);
    // 【補足】操作名は URL 末尾の `:xxx`（例: executions/<id>:start → 'start'）。GET は status とみなす。
    const operation =
      req.method === 'GET' ? 'status' : url.pathname.split(':').at(-1)!;
    // 【補足】Broker 要求の共通検証: セッション ID の一致、runtimeSessionId（=promptId。Harness 単位の操作では無し）、
    // 決着前の release 禁止（実行中の所有者を手放さない）、executionId の一致。
    // start のときはツール実行中ケースなら読み取りゲートを作り、ツールを読み取り中で止める。
    if (!store) {
      const harnessScoped =
        req.method === 'POST' &&
        [
          '/internal/runtime-broker/v1/runtimes:warm',
          '/internal/runtime-broker/v1/runtimes:capabilities',
          '/internal/runtime-broker/v1/tool-sessions:active-holds',
        ].includes(url.pathname);
      assert.equal(fields.harnessSessionId, config.sessionId);
      assert.equal(
        fields.runtimeSessionId,
        harnessScoped ? undefined : report.promptId,
      );
      if (!settlement)
        assert.notEqual(
          operation,
          'release',
          'Unsettled execution must retain its owner',
        );
      if (!(harnessScoped && operation === 'active-holds'))
        report.operations.push(operation);
      if (req.method === 'GET')
        report.statusReads.push({
          reconcile: url.searchParams.get('reconcile') === 'true',
        });
      const executionId = url.pathname.match(/\/executions\/([^/:]+)/)?.[1];
      if (executionId) assert.equal(executionId, report.executionCallId);
      if (operation === 'start' && inFlight)
        await writeFile(`${proof}.read-gate`, '');
    }
    const upstream = await fetch(url, {
      method: req.method,
      headers,
      ...(body.length ? { body } : {}),
      signal: AbortSignal.timeout(40_000),
    });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    const responseJson = upstream.headers
      .get('content-type')
      ?.includes('application/json')
      ? JSON.parse(bytes.toString())
      : undefined;
    // 【補足】ここから応答ステータスの許容判定。Spring を殺した後（serviceKilled）は接続断などがあり得るため判定しない。
    const writerGrant = `${fields.writerId}:${fields.writerGeneration}`;
    if (
      store &&
      url.pathname.endsWith('/writers:seal') &&
      upstream.status === 200
    )
      sealedWriters.add(writerGrant);
    if (!serviceKilled) {
      if (
        upstream.status === 409 &&
        store &&
        url.pathname.endsWith('/writers:renew') &&
        (sealedWriters.has(writerGrant) ||
          (killedWriters.has(fields.writerId) &&
            fields.writerId !== cli.bootId))
      ) {
        // A renewal already in flight may reach the Store after its writer
        // sealed, or after the driver SIGKILLed the harness holding it. The
        // current boot's grant is never tolerated: catching that conflict is
        // the whole reason the fence exists.
        //
        // 日本語
        // すでに送信中だったリース更新（renewal）は、その writer が封印された後、あるいはドライバーが
        // それを保持する Harness を SIGKILL した後に Store へ届くことがある。現在の起動（boot）の権限については
        // 決して許容しない。その競合を捕まえることこそがフェンス（fence）が存在する理由だからである。
        assert.equal(
          responseJson.error.code,
          'managed_session_writer_conflict',
          `${url}: ${bytes}`,
        );
        report.fencedWriterRenewals++;
      } else if (
        upstream.status === 409 &&
        store &&
        killedWriters.has(fields.writerId)
      ) {
        // A write the killed Harness sent before SIGKILL can be answered only
        // after the cold load's acquire bumped the writer generation; the
        // writer fence rejecting it is the designed outcome, not a failure.
        //
        // 日本語
        // 殺された Harness が SIGKILL 前に送った書き込みは、コールドロードの acquire が writer 世代（generation）を
        // 進めた後にようやく応答されることがある。writer フェンスがそれを拒否するのは設計どおりの結果で、失敗ではない。
        assert.equal(
          responseJson?.error?.code,
          'managed_session_writer_conflict',
          `${url}: ${bytes}`,
        );
        report.staleWriterConflicts++;
      } else if (url.pathname.endsWith(':release-mount')) {
        assert(
          isLegitimateMountRelease(upstream.status, responseJson.code),
          `${upstream.status} ${url}: ${bytes}`,
        );
      } else if (upstream.status === 409) {
        // 【補足】worker-* ケースでは、障害後の status / cancel に対し Broker が「実行の状態が不明」と 409 を返すのが正しい。
        assert(
          injected &&
            !store &&
            ['status', 'cancel'].includes(operation) &&
            config.fault.startsWith('worker-'),
          `${url}: ${bytes}`,
        );
        assert.equal(responseJson.code, 'runtime_broker_execution_unknown');
      } else assert.equal(upstream.status, 200, `${url}: ${bytes}`);
    }
    if (restoring && store && url.pathname.endsWith('/transactions'))
      report.restoreTransactions.push(...responseJson.transactions);
    // 【補足】prepare の応答から executionCallId と冪等キーを記録する。harness-prepare ならこの時点
    // （PREPARED、まだ dispatch されていない）で Harness を殺し、応答も返さない。
    if (!store && operation === 'prepare') {
      assert.equal(report.executionCallId, '');
      report.executionCallId = responseJson.executionCallId;
      report.idempotencyKey = fields.idempotencyKey;
      if (config.fault === 'harness-prepare') {
        assert.equal(responseJson.status.state, 'prepared');
        const evidence = await control('evidence');
        assert.equal(evidence.executionState, 'PREPARED');
        assert.equal(evidence.dispatchGeneration, 0);
        await killHarness();
        injected = true;
        res.destroy();
        return;
      }
    }
    // 【補足】start の応答時点（ツールは読み取りゲートで停止中）で障害を注入する。
    // harness-start / harness-unknown は Harness を殺す。それ以外（spring-kill / worker-kill / worker-stop）は
    // Java 側に障害注入を依頼し、spring-kill では再起動後の新しい Store / Broker URL に切り替える。
    if (!store && operation === 'start' && inFlight && !settlement) {
      assert.equal(injected, false);
      assert.equal(responseJson.status.state, 'executing');
      await enteredTool();
      if (
        config.fault === 'harness-start' ||
        config.fault === 'harness-unknown'
      ) {
        await killHarness();
        // harness-start lets the tool settle before the takeover. The unknown
        // case keeps it in flight so the cancellation load must ask the
        // Runtime for evidence instead of re-dispatching it.
        //
        // 日本語
        // harness-start では、引き継ぎ（takeover）の前にツールを決着させる。unknown のケースではツールを実行中のまま
        // 保つので、キャンセル用の load は再ディスパッチするのではなく、Runtime に証拠（実行状態）を問い合わせる必要がある。
        if (config.fault === 'harness-start')
          await unlink(`${proof}.read-gate`);
        injected = true;
        res.destroy();
        return;
      }
      serviceKilled = config.fault === 'spring-kill';
      const signal = await control(config.fault);
      report.signalEvidence.push({ process: config.fault, ...signal });
      if (serviceKilled) {
        assert.notEqual(signal.pid, signal.newPid);
        config.storeUrl = signal.storeUrl;
        config.brokerUrl = signal.brokerUrl;
      }
      injected = true;
    }
    relayUpstream(res, upstream, bytes);
  } catch (cause) {
    // 【補足】Spring 停止後の fetch 失敗（TypeError）は想定内なので記録しない。それ以外はテスト失敗として保持する。
    if (!serviceKilled || !(cause instanceof TypeError)) proxyFailure = cause;
    res.destroy();
  }
});
await new Promise<void>((resolve) =>
  proxy.listen(config.harnessProxyPort ?? 0, '127.0.0.1', resolve),
);
const address = proxy.address();
assert(address && typeof address !== 'string');
const proxyUrl = `http://127.0.0.1:${address.port}`;
// 【補足】偽モデル: 1 回目は edit ツール（proof.txt の 'x' を 'xx' に）を呼ばせる。2 回目以降は、recovery-settlement なら
// 後続ターン用にゲート解除を待って 'FOLLOW_UP_OK'、それ以外は本来呼ばれてはならない継続なので目印の文字列を返す。
const model = await startFakeOpenAIServer(async () => {
  report.modelCalls++;
  if (report.modelCalls > 1) {
    if (settlement) await followupModel;
    return { content: settlement ? 'FOLLOW_UP_OK' : 'UNEXPECTED_CONTINUATION' };
  }
  return {
    toolCalls: [
      fakeToolCall(
        'edit',
        {
          file_path: 'proof.txt',
          old_string: 'x',
          new_string: 'xx',
          replace_all: true,
        },
        'effect',
      ),
    ],
  };
});

async function json(route: string, body?: unknown, expected = 200) {
  if (proxyFailure) throw proxyFailure;
  const response = await cli.request(route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...cli.headers(clientId),
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text + cli.output);
  if (proxyFailure) throw proxyFailure;
  return text ? JSON.parse(text) : undefined;
}

// 【補足】セッション作成・ロード時に渡す接続設定。Store はプロキシ経由、writer リースは 5 秒と短くして、
// Harness 再起動後にリース切れを待てるようにしている。
function connection() {
  return {
    managedSessionStore: {
      baseUrl: proxyUrl,
      tenantId: config.tenantId,
      workspaceId: config.workspaceId,
      writerId: cli.bootId,
      leaseDurationMs: 5_000,
    },
    toolProfile: 'hosted-workspace-files/1',
  };
}

// 【補足】Harness を起動する。Broker URL はプロキシに向ける。Harness 側の作業ディレクトリにはおとりの proof.txt
// （'decoy'）を置き、ツールが誤って Harness 側のファイルを編集しないことを確認できるようにする。
async function start() {
  await cli.start(model.baseUrl, {
    extraArgs: [
      '--managed-runtime-broker-url',
      proxyUrl,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  await writeFile(path.join(cli.root, 'proof.txt'), 'decoy');
}

// 【補足】ツールの効果を確認する。ツールが決着まで進むケース（harness-start / harness-result / harness-unknown）は
// 'xx'、それ以外は 'x'（未実行のまま）。おとりは常に 'decoy' のまま。
async function assertEffect() {
  assert((await lstat(proof)).isFile());
  assert.equal(
    await readFile(proof, 'utf8'),
    ['harness-start', 'harness-result', 'harness-unknown'].includes(
      config.fault,
    )
      ? 'xx'
      : 'x',
  );
  assert.equal(
    await readFile(path.join(cli.root, 'proof.txt'), 'utf8'),
    'decoy',
  );
}

// 【補足】recovery-settlement 以外の fault の本体。手順:
// 1. セッション作成と prompt 送信。プロキシが障害を注入する（injected=true）まで待つ。
// 2. Harness 以外の障害では、ターン終了後に recoveryBlocked=true でトランスクリプトに turn_* イベントが無いことを確認し、
//    Harness を殺す（spring-kill では再起動直後のトランスクリプト取得が 503 になり得る）。
// 3. モデル呼び出し 1 回・acquire / prepare / start が各 1 回（harness-prepare は start 0 回）であることを確認。
// 4. writer リース（5 秒）切れを待ってから新しい Harness を起動し、コールドロードする。
//    - harness-unknown: passiveManagedRuntimeRecovery で load し、Runtime から 'executing' の証拠を得る。
//      ゲートを外してツールを決着させ、start が再送されていないことを確認する。
//    - それ以外: load は 409 hosted_turn_recovery_required で拒否され、Store から読み戻した記録に
//      input.accepted が 1 件、turn.settled と tool_result が 0 件であること、Broker 操作が増えていないことを確認する。
// 5. モデルが再度呼ばれていないこと、ツール効果が期待どおりであることを確認してレポートを書き出す。
async function runExistingCase() {
  const boot = cli.bootId;
  const route = `/session/${config.sessionId}`;
  const created = await json('/session', {
    ...connection(),
    sessionId: config.sessionId,
    sessionScope: 'thread',
  });
  clientId = created.clientId;
  const prompt = [{ type: 'text', text: config.fault }];
  await json(
    `${route}/prompt`,
    {
      promptId: report.promptId,
      prompt,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    },
    202,
  );
  await waitUntil(() => {
    if (proxyFailure) throw proxyFailure;
    return injected;
  }, 60_000);
  if (config.fault === 'harness-start')
    await waitUntil(
      async () => (await control('evidence')).executionState === 'SETTLED',
    );
  if (!config.fault.startsWith('harness-')) {
    await waitUntil(
      async () => !(await json(`${route}/status`)).hasActivePrompt,
      90_000,
    );
    assert.equal((await json(`${route}/status`)).recoveryBlocked, true);
    let cursor = '0';
    while (true) {
      const response = await cli.request(
        `${route}/transcript?cursor=${cursor}&limit=256`,
        { headers: cli.headers(clientId) },
      );
      const text = await response.text();
      if (proxyFailure) throw proxyFailure;
      if (response.status === 503) {
        assert.equal(config.fault, 'spring-kill', text);
        assert.equal(JSON.parse(text).error, 'managed_transcript_unavailable');
        console.log(
          'FG6C spring-kill: live transcript unavailable after restart',
        );
        break;
      }
      assert.equal(response.status, 200, text + cli.output);
      const page = JSON.parse(text);
      assert.equal(
        page.events.filter((event: { type: string }) =>
          event.type.startsWith('turn_'),
        ).length,
        0,
      );
      if (!page.hasMore) break;
      cursor = page.nextCursor;
    }
    await killHarness();
  }
  // harness-unknown holds the tool at its read gate until the cancellation
  // load has asked the Runtime; its effect is asserted after that release.
  //
  // 日本語
  // harness-unknown では、キャンセル用 load が Runtime に問い合わせるまでツールを読み取りゲートで止めておく。
  // その効果は、ゲートを解放した後で確認する。
  if (config.fault !== 'harness-unknown') await assertEffect();
  assert.equal(report.modelCalls, 1);
  for (const [operation, count] of [
    ['acquire', 1],
    ['prepare', 1],
    ['start', config.fault === 'harness-prepare' ? 0 : 1],
  ] as const)
    assert.equal(
      report.operations.filter((value) => value === operation).length,
      count,
    );
  // 【補足】writer リース（leaseDurationMs: 5_000）が切れるまで待ってから新しい Harness を起動する。
  // 新しいプロセスは別の bootId（＝別の writer）になる。
  await cli.close();
  const leaseDeadline = Date.now() + 5_100;
  await waitUntil(() => Date.now() >= leaseDeadline);
  cli = new HostedHarnessProcess();
  await start();
  assert.notEqual(cli.bootId, boot);
  restoring = true;
  const unknown = config.fault === 'harness-unknown';
  const operations = report.operations.length;
  // A plain load refuses a Turn whose file history is still pending; the
  // takeover flag routes it through the cancellation recovery load, where
  // decision 9 asks the Broker for evidence.
  //
  // 日本語
  // 通常の load は、ファイル履歴がまだ保留中のターンを拒否する。引き継ぎフラグを付けるとキャンセル用の
  // 復旧 load を経由し、そこで「決定 9」（設計上の判断番号）に従って Broker に証拠を問い合わせる。
  const loaded = await json(
    `${route}/load`,
    unknown
      ? { ...connection(), passiveManagedRuntimeRecovery: true }
      : connection(),
    unknown ? 200 : 409,
  );
  if (unknown) {
    const executions =
      loaded._meta['qwen.daemon.managedRuntimeRecovery'].executions;
    assert.equal(executions.length, 1);
    assert.equal(executions[0].outcome, 'known');
    assert.equal(executions[0].status.state, 'executing');
  } else {
    assert.equal(loaded.error, 'hosted_turn_recovery_required');
    assert(report.restoreTransactions.length > 0);
    const restored = report.restoreTransactions.flatMap(events);
    assert.equal(
      restored.filter(
        (event) =>
          event.kind === 'input.accepted' &&
          event.payload.turnId === report.promptId,
      ).length,
      1,
    );
    assert.equal(
      restored.filter((event) => event.kind === 'turn.settled').length,
      0,
    );
    assert.equal(
      restored.filter(
        (event) =>
          event.kind === 'message.committed' &&
          event.payload.role === 'tool_result',
      ).length,
      0,
    );
  }
  if (unknown) {
    // Re-attaching and reading status are not dispatches; a parked tool must
    // never be started a second time.
    //
    // 日本語
    // 再アタッチや status の読み取りはディスパッチではない。待機中（parked）のツールを 2 回目に start してはならない。
    assert.equal(
      report.operations.filter((value) => value === 'start').length,
      config.fault === 'harness-prepare' ? 0 : 1,
      'Cold load must not re-dispatch the parked tool',
    );
    assert(
      report.statusReads.some((read) => read.reconcile),
      'the cancellation load asks the Runtime about the parked execution once',
    );
    await unlink(`${proof}.read-gate`);
    await waitUntil(
      async () => (await control('evidence')).executionState === 'SETTLED',
      60_000,
    );
  } else {
    assert.equal(
      report.operations.length,
      operations,
      'Cold load must not execute Broker operations',
    );
  }
  assert.equal(report.modelCalls, 1, 'Cold load must not call the model');
  await assertEffect();
  if (proxyFailure) throw proxyFailure;
  await writeFile(`${configPath}.results`, JSON.stringify(report));
  console.log(
    `FG6C ${config.fault}: execution=${report.executionCallId}, signals=${JSON.stringify(report.signalEvidence)}, cold=blocked, statusReads=${JSON.stringify(report.statusReads)}`,
  );
  console.log('HOSTED_PROCESS_CRASH_OK');
}

// 【補足】recovery-settlement の本体。Spring の公開 REST（/v1/agents/sessions/...）を使う。手順:
// 1. 入力メッセージを送ってターンを開始。プロキシが SSE 拒否で障害を起こし、キャンセル受理後に Spring を再起動させる。
// 2. recovery/recheck を要求し、2 回目のキャンセル受理まで待つ。プロンプトはまだアクティブ（ツールはゲートで停止中）。
// 3. 障害後の load がすべて「再開しない」種類で、少なくとも 1 回はキャンセル引き継ぎ load だったことを確認する。
// 4. ゲートを外してツールを終わらせ、ターンが cancelled、次ターン許可（nextTurnAllowed）になるまで待つ。
//    元のモデル会話が継続されていない（modelCalls=1）ことも確認する。
// 5. 後続ターンを送り、モデル応答をゲートで止めている間に、保存しておいた元のキャンセルを遅れて再送する。
//    204 が返っても後続ターンはキャンセルされず completed になることを確認する（古いキャンセルの誤適用防止）。
// 6. start / prepare がそれぞれ 1 回だけ（ツールの二重実行なし）であることを確認する。
async function runRecoverySettlement() {
  // 【補足】Spring の公開 REST を呼ぶヘルパー。allowProjectionPending=true なら、メッセージ投影（projection）が
  // まだ追いついていない 503 を null として返し、呼び出し側でポーリングを続けられるようにする。
  async function api(
    route: string,
    body?: object,
    expected = 200,
    allowProjectionPending = false,
  ) {
    if (proxyFailure) throw proxyFailure;
    const response = await fetch(config.storeUrl + route, {
      method: body ? 'POST' : 'GET',
      headers: {
        'Content-Type': 'application/json',
        'X-Qwen-Tenant-Id': config.tenantId,
        'X-Qwen-Actor-Id': 'actor',
        'Idempotency-Key': randomUUID(),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    if (
      allowProjectionPending &&
      response.status === 503 &&
      JSON.parse(text)?.error?.code === 'message_projection_pending'
    ) {
      return null;
    }
    assert.equal(response.status, expected, `${route}: ${text}`);
    return text ? JSON.parse(text) : {};
  }
  const route = `/v1/agents/sessions/${config.sessionId}`;
  const turn = await api(
    `${route}/events`,
    {
      type: 'agent.session.input.message',
      input: [{ type: 'input_text', text: 'RECOVERY_SETTLEMENT' }],
    },
    202,
  );
  await waitUntil(() => {
    if (proxyFailure) throw proxyFailure;
    return report.signalEvidence.length === 1;
  }, 60_000);
  await api(`${route}/recovery/recheck`, { turnId: turn.turn_id }, 202);
  await waitUntil(() => report.cancelAdmissions >= 2, 30_000);
  assert.equal(
    (await json(`/session/${config.sessionId}/status`)).hasActivePrompt,
    true,
  );
  await control('recovery-pending');
  assert.equal(report.modelCalls, 1);
  assert.equal(report.promptSubmissions, 1);
  assert.equal(report.continuationsAfterFailure, 0);
  assert(
    report.postFailureLoads.length > 0,
    `no post-failure loads were recorded at all: ${JSON.stringify(report.postFailureLoadOrigins)}`,
  );
  assert(
    report.postFailureCancellationLoads > 0,
    'replacement must use a targeted cancellation takeover load',
  );
  assert(
    report.postFailureLoads.every(Boolean),
    `replacement must use targeted cancellation or cleanup-only loads: ${report.postFailureLoadOrigins.join(' | ')}`,
  );
  await unlink(`${proof}.read-gate`);
  await waitUntil(async () => {
    await api(`${route}/recovery/recheck`, { turnId: turn.turn_id }, 202);
    return (await api(`${route}/turns/${turn.turn_id}`)).status === 'cancelled';
  }, 60_000);
  await waitUntil(
    async () => (await api(`${route}/recovery`)).nextTurnAllowed === true,
    30_000,
  );
  assert.equal(
    report.modelCalls,
    1,
    'settling cancellation must not continue the original model',
  );
  assert.equal(report.promptSubmissions, 1);
  const followup = await api(
    `${route}/events`,
    {
      type: 'agent.session.input.message',
      input: [{ type: 'input_text', text: 'FOLLOW_UP' }],
    },
    202,
  );
  await waitUntil(() => report.modelCalls === 2);
  assert.equal(
    (await json(`/session/${config.sessionId}/status`)).hasActivePrompt,
    true,
  );
  assert(
    originalCancel,
    'the original input cancellation must have been captured',
  );
  const delayedCancel = await fetch(new URL(originalCancel.path, cli.baseUrl), {
    method: 'POST',
    headers: originalCancel.headers,
    body: originalCancel.body,
  });
  assert.equal(delayedCancel.status, 204, await delayedCancel.text());
  report.lateCancelReplays++;
  releaseFollowupModel();
  await waitUntil(async () => {
    const status = (await api(`${route}/turns/${followup.turn_id}`)).status;
    assert.notEqual(
      status,
      'cancelled',
      'a late original-input cancellation must not cancel the follow-up Turn',
    );
    return status === 'completed';
  }, 30_000);
  assert.equal(report.modelCalls, 2);
  assert.equal(report.promptSubmissions, 2);
  assert.equal(
    JSON.parse(report.originalCancelBody || '{}').promptId,
    report.promptId,
  );
  await waitUntil(async () =>
    JSON.stringify(
      await api(`${route}/items?limit=100`, undefined, 200, true),
    ).includes('FOLLOW_UP_OK'),
  );
  assert.equal(
    report.operations.filter((operation) => operation === 'start').length,
    1,
  );
  assert.equal(
    report.operations.filter((operation) => operation === 'prepare').length,
    1,
  );
  if (proxyFailure) throw proxyFailure;
  await writeFile(`${configPath}.results`, JSON.stringify(report));
  console.log(
    `FG6C recovery-settlement: execution=${report.executionCallId}, signals=${JSON.stringify(report.signalEvidence)}, cancellations=${report.cancelAdmissions}, submissions=${report.promptSubmissions}, models=${report.modelCalls}, continuations=${report.continuationsAfterFailure}`,
  );
  console.log(
    'HOSTED_PROCESS_CRASH_OK recovery-settlement marker=durable native=running restart=cancel-only toolStarts=1 followup=completed staleCancel=ignored',
  );
}

try {
  await start();
  if (settlement) await runRecoverySettlement();
  else await runExistingCase();
} catch (cause) {
  console.error(`FG6C ${config.fault}`, JSON.stringify(report), cli.output);
  throw cause;
} finally {
  releaseFollowupModel();
  // The parent owns worker cleanup; do not unblock an uncertain Edit.
  // ワーカーの後始末は親（Java 側）が担当する。状態が不確かな Edit のゲートをここで解除してはならない。
  await cli.close();
  await model.close();
  proxy.closeAllConnections();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
}
