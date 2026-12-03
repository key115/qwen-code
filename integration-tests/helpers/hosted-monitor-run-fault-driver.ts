/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// FG8 (issue #14054): the fault-injection driver for the monitor_run and
// background-shell fault gates. Each case boots its own packaged Harness
// against a broker-fronting operation log, drives the real public/WebShell
// SSE streams of the Session, and proves continuity across abort/resume
// while the background capability keeps progressing. JDBC ground truth
// lives behind the IT's probe; this driver reports stream frames, broker
// operations and model calls.
//
// 日本語
// FG8（issue #14054）: monitor_run とバックグラウンドシェルの障害ゲート（fault gate）用のフォールト注入ドライバー。
// 各ケースは、Broker の前段に置いた操作ログ用プロキシに向けて、パッケージ済みの Harness を個別に起動し、
// セッションの実際の公開 SSE / WebShell SSE ストリームを駆動して、バックグラウンド機能が進み続けている間も
// 中断（abort）・再開（resume）をまたいで連続性が保たれることを証明する。JDBC による確定状態（ground truth）は
// IT（統合テスト）のプローブ側にあり、このドライバーはストリームのフレーム、Broker 操作、モデル呼び出しを報告する。
//
// 【補足】このファイルの役割（全体像）:
// - Java 側 packages/managed-agent-server/verification/.../HostedMonitorRunFaultGatesIT.java が
//   `node <このファイル> <config.json>` で起動する。config.letter（fg8a〜fg8g）でゲートの種類を選び、
//   config.cases のケースを 1 つずつ実行して、結果を config.resultFile に書き出す。成功時は letter ごとの
//   センチネル文字列（例: FG8_REPLY_LOSS_OK）を標準出力に出し、Java 側がそれを確認する。
// - ゲートの種類: fg8a=応答喪失、fg8b=Store 障害、fg8c=プロセスクラッシュ、fg8d=キャンセルとドレイン、
//   fg8e=SSE の欠落と再開、fg8f=出力配送（publisher 喪失下）、fg8g=タスクキャンセル。
// - statusGateUrl の `/fg8/<sessionId>/<phase>` は Java 側のプローブで、DB 状態の取得やトリガー（障害）の設定を行う。
// - Broker への通信は本ファイルの brokerProxy を経由させ、応答の破棄・保留（hold）などで障害を作る。
// - バックグラウンドのプロデューサー（node -e で動く小さなスクリプト）は FIFO（名前付きパイプ）の「ゲート」で
//   止めておき、sleep ではなく決定的なタイミングで「実行途中」の状態を作る。

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, readFileSync, readdirSync, statSync } from 'node:fs';
import { open, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';
import { relayUpstream } from './hosted-relay-headers.js';
import { SseObserver, projectEvents } from './hosted-sse-observer.js';
import { quotePosix } from './hosted-shell-quote.js';

const configPath = process.argv[2];
const config = JSON.parse(await readFile(configPath, 'utf8')) as {
  letter: string;
  tenantId: string;
  storeUrl: string;
  brokerUrl: string;
  statusGateUrl: string;
  cases: Array<{
    name: string;
    sessionId: string;
    workspaceId: string;
    directory: string;
  }>;
  resultFile: string;
};

// 【補足】Java 側プローブに phase（例: 'state' で DB 状態の取得）を POST し、JSON 応答を返す。
// `<T>` はジェネリクスで、呼び出し側が応答の型を指定する（実行時の検証は無く、Java の型消去と同様に型は信用のみ）。
async function probe<T>(
  sessionId: string,
  phase: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(
    new URL(`/fg8/${sessionId}/${phase}`, config.statusGateUrl),
    {
      method: 'POST',
      ...(body === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
      signal: AbortSignal.timeout(20_000),
    },
  );
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as T;
}

// One Session per case on the background-capable v3 lane: the captureBytes
// budget is what admits is_background and monitor at all. FG8c's reload
// sends the same body to /load under the new Harness's writer identity.
//
// 日本語
// バックグラウンド対応の v3 レーンで、ケースごとに 1 セッションを作る。captureBytes（出力捕捉の予算）が
// 指定されていることが、is_background（バックグラウンド実行）と monitor を許可する条件そのものである。
// FG8c の再ロードでは、新しい Harness の writer 識別子のもとで同じ本文を /load に送る。
function sessionBody(
  cli: HostedHarnessProcess,
  storeBaseUrl: string,
  leaseDurationMs: number,
) {
  return {
    sessionScope: 'thread',
    toolProfile: 'hosted-workspace-shell/1',
    captureBytes: 64 * 1024 * 1024,
    managedSessionStore: {
      baseUrl: storeBaseUrl,
      tenantId: config.tenantId,
      workspaceId: current.workspaceId,
      writerId: cli.bootId,
      leaseDurationMs,
    },
  };
}

// 【補足】現在のケース用にセッションを作成し、clientId と作成応答を返す。
async function createSession(
  cli: HostedHarnessProcess,
  storeBaseUrl: string,
  leaseDurationMs = 60_000,
): Promise<{ clientId: string; created: Record<string, unknown> }> {
  const created = await cli.request('/session', {
    method: 'POST',
    headers: { ...cli.headers(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId: current.sessionId,
      ...sessionBody(cli, storeBaseUrl, leaseDurationMs),
    }),
  });
  const createdBody = await created.text();
  assert.equal(created.status, 200, createdBody);
  const parsed = JSON.parse(createdBody) as Record<string, unknown>;
  return { clientId: parsed['clientId'] as string, created: parsed };
}

// 【補足】テキスト 1 ブロックの prompt を送り（202 Accepted を期待）、採番した promptId を返す。
async function submitPrompt(
  cli: HostedHarnessProcess,
  clientId: string,
  text: string,
): Promise<string> {
  const prompt = [{ type: 'text', text }];
  const promptId = randomUUID();
  const submitted = await cli.request(`/session/${current.sessionId}/prompt`, {
    method: 'POST',
    headers: { ...cli.headers(clientId), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      promptId,
      prompt,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    }),
  });
  assert.equal(submitted.status, 202, await submitted.text());
  return promptId;
}

// The shared failure dump: the harness's daemon log tail, the store-side
// ground truth, and the case directory's evidence files. Each catch passes
// its case-specific fields in the header.
//
// 日本語
// 共通の失敗時ダンプ: Harness のデーモンログの末尾、Store 側の確定状態、ケースディレクトリの証拠ファイル。
// 各 catch は、ケース固有の情報を header に入れて渡す。
// 【補足】どの情報も取得失敗は無視し（ベストエフォート）、診断出力自体が新たな例外にならないようにしている。
async function diagnose(cli: HostedHarnessProcess, header: string) {
  let daemonLog = '<unavailable>';
  try {
    daemonLog = await readFile(
      path.join(cli.root, 'runtime/debug/daemon/daemon.log'),
      'utf8',
    );
  } catch {
    // best effort — the harness root may already be gone
    // ベストエフォート。Harness のルートディレクトリがすでに消えている可能性がある。
  }
  let finalState = '<unavailable>';
  try {
    finalState = JSON.stringify(await probe(current.sessionId, 'state'))?.slice(
      -3000,
    );
  } catch (stateError) {
    finalState = `<state probe failed: ${stateError}>`;
  }
  let caseFiles = '<unavailable>';
  try {
    caseFiles = readdirSync(current.directory)
      .map(
        (name) =>
          `${name}@${statSync(path.join(current.directory, name)).mtimeMs}`,
      )
      .join(',');
    try {
      caseFiles +=
        ' mon-mark=[' +
        readFileSync(path.join(current.directory, 'mon-mark.txt'), 'utf8')
          .trim()
          .replaceAll('\n', ' ') +
        ']';
    } catch {
      // no monitor timeline on this case
      // このケースにはモニターのタイムライン（mon-mark.txt）が無い。
    }
  } catch {
    // best effort — the case directory may already be gone
    // ベストエフォート。ケースディレクトリがすでに消えている可能性がある。
  }
  console.error(
    `FG8_DIAG ${current.name} ${header}\n` +
      `finalState=${finalState}\n` +
      `caseFiles=${caseFiles}\n` +
      `daemonLogTail=${daemonLog.slice(-3000)}\n` +
      `harness output:\n${cli.output}`,
  );
}

// 【補足】Java 側プローブの 'state' フェーズが返す DB 上の状態（ツール実行・モニター・子実行・出力リソース）。
// カラム名がスネークケースなのは、DB の列名をそのまま返しているため。
type ProbeState = {
  executions: Array<{
    execution_call_id: string;
    execution_state: string;
    execution_status: string | null;
  }>;
  monitors: Array<Record<string, unknown>>;
  childRuns: Array<Record<string, unknown>>;
  resources: Array<{
    resource_id: string;
    kind: string;
    byte_length: number;
    sha256: string;
  }>;
};

// The background producer: announce, hold on a FIFO the driver owns, then
// finish. The gate makes "mid-run" a deterministic state, never a sleep.
//
// 日本語
// バックグラウンドのプロデューサー: 開始を知らせ、ドライバーが持つ FIFO（名前付きパイプ）で待機し、その後終了する。
// このゲートにより「実行途中」を sleep に頼らず決定的な状態として作れる。
// 【補足】FIFO の readFileSync は、書き込み側（ドライバーの releaseFifo()）が開いて書くまでブロックする。
function backgroundProducer(): string {
  return [
    "const fs = require('fs');",
    "fs.writeFileSync('bg-started.txt', String(process.pid));",
    "process.stdout.write('FG8_RUN_STARTED\\n');",
    "fs.readFileSync('run-gate');",
    "process.stdout.write('FG8_RUN_RESUMED\\n');",
  ].join('\n');
}

// The monitor producer: one observation window, a deterministic hold, then
// the second window that reaches max_events and auto-stops the watch. The
// mon-mark timeline makes "where was the producer when the watch idled
// out" readable from the case directory. The producer never exits on its
// own: a natural exit closes the scope and its cancel write races the
// quota settle, flipping the record to stop_requested (seen twice on the
// lane) — so the quota stop's kill is the only way out.
//
// 日本語
// モニター用プロデューサー: 1 つ目の観測ウィンドウ、決定的な待機、そして max_events に達して監視（watch）を
// 自動停止させる 2 つ目のウィンドウ。mon-mark のタイムラインにより、「監視がアイドル終了したときプロデューサーは
// どこにいたか」をケースディレクトリから読み取れる。プロデューサーは自分からは決して終了しない。自然終了すると
// スコープが閉じ、そのキャンセル書き込みがクォータによる決着（quota settle）と競合して、記録が stop_requested に
// 反転してしまう（レーンで 2 回観測された）。そのため、クォータ停止による kill だけが終了手段になっている。
function monitorProducer(): string {
  return [
    "const fs = require('fs');",
    'const sleep = (ms) => new Promise((r) => setTimeout(r, ms));',
    "const mark = (s) => fs.appendFileSync('mon-mark.txt', `${s} ${Date.now()}\\n`);",
    '(async () => {',
    "  mark('start');",
    "  process.stdout.write('FG8_MON_0\\n');",
    "  mark('wrote0');",
    '  await sleep(1600);',
    "  mark('past-sleep');",
    "  fs.writeFileSync('mon-mid.txt', '1');",
    "  mark('at-gate');",
    "  fs.readFileSync('monitor-gate');",
    "  mark('past-gate');",
    "  process.stdout.write('FG8_MON_1\\n');",
    '  await sleep(1600);',
    "  process.stdout.write('FG8_MON_2\\n');",
    "  mark('done');",
    '  await new Promise(() => {});',
    '})();',
  ].join('\n');
}

// FG8f output delivery: the producer writes deterministic one-segment
// blocks — block i repeats its own index line to exactly 1 MiB — so the
// gate-side digest of every committed segment is computable without moving
// the bytes. A progress.txt line lands after the pipe accepts a block,
// which is what makes the pause watermark's reach into the producer
// observable. The two implementations must stay byte-identical to the IT's
// Java-side expectation builder.
//
// 日本語
// FG8f の出力配送: プロデューサーは決定的な 1 セグメント単位のブロックを書く。ブロック i は自分の番号の行を
// ちょうど 1 MiB になるまで繰り返すので、コミットされた各セグメントのダイジェストを、ゲート（Java）側でバイト列を
// 運ばずに計算できる。パイプがブロックを受け取った後に progress.txt へ 1 行書かれるので、一時停止の
// ウォーターマーク（pause watermark）がプロデューサーのどこまで及んだかを観測できる。下の 2 つの実装は、
// IT の Java 側の期待値ビルダーとバイト単位で一致していなければならない。
const SEGMENT_BYTES = 1024 * 1024;

// Finite producer: `blocks` full segments awaited against pipe
// backpressure, then a FIFO hold so the driver sequences the exit
// cascade, then a short tail line.
//
// 日本語
// 有限のプロデューサー: パイプのバックプレッシャー（backpressure。stdout.write が false なら 'drain' を待つ）に
// 従って `blocks` 個の完全なセグメントを書き、その後 FIFO で待機して終了の連鎖をドライバーが順序付けられる
// ようにし、最後に短い末尾行を書く。
function patternProducer(blocks: number, gate: string): string {
  return [
    "const fs = require('fs');",
    "const line = (i) => `FG8B${String(i).padStart(8, '0')};`;",
    'const write = (buf) => new Promise((res) =>',
    "  process.stdout.write(buf) ? res() : process.stdout.once('drain', res));",
    '(async () => {',
    "  fs.writeFileSync('bg-started.txt', String(process.pid));",
    `  for (let i = 0; i < ${blocks}; i++) {`,
    '    await write(Buffer.alloc(1048576, line(i)));',
    "    fs.appendFileSync('progress.txt', `${i}\\n`);",
    '  }',
    `  fs.readFileSync('${gate}');`,
    "  process.stdout.write('FG8_PRODUCER_DONE\\n');",
    '})();',
  ].join('\n');
}

// Kill-case producer: paced full segments forever — the capture is
// mid-append whenever the gate fires, never parked at a boundary.
//
// 日本語
// kill ケース用プロデューサー: 一定間隔で完全なセグメントを永遠に書き続ける。ゲートが発火したとき、捕捉は
// 常に追記の途中にあり、境界で止まっていることはない。
function pacedProducer(): string {
  return [
    "const fs = require('fs');",
    "const line = (i) => `FG8B${String(i).padStart(8, '0')};`;",
    'const write = (buf) => new Promise((res) =>',
    "  process.stdout.write(buf) ? res() : process.stdout.once('drain', res));",
    '(async () => {',
    "  fs.writeFileSync('bg-started.txt', String(process.pid));",
    '  for (let i = 0; ; i++) {',
    '    await write(Buffer.alloc(1048576, line(i)));',
    "    fs.appendFileSync('progress.txt', `${i}\\n`);",
    '    await new Promise((r) => setTimeout(r, 100));',
    '  }',
    '})();',
  ].join('\n');
}

// FG8c's monitor producer: announce its pid, emit one observation, then
// hold on a FIFO the driver never opens — the watch is live and silent, so
// only its idle window can end it.
//
// 日本語
// FG8c のモニター用プロデューサー: pid を知らせ、観測を 1 件出し、ドライバーが決して開かない FIFO で待機する。
// 監視は生きているが無音なので、アイドルウィンドウ（一定時間出力が無いこと）だけがそれを終わらせられる。
function crashMonitorProducer(): string {
  return [
    "const fs = require('fs');",
    "fs.writeFileSync('bg-started.txt', String(process.pid));",
    "process.stdout.write('FG8_MON_0\\n');",
    "fs.readFileSync('monitor-gate');",
  ].join('\n');
}

// 【補足】ケース名から、使うプロデューサーと「monitor ツールで起動するか（true）／バックグラウンドシェルか（false）」を選ぶ。
function producerFor(name: string): { monitor: boolean; script: string } {
  if (name === 'monitor-worker-kill') {
    return { monitor: true, script: crashMonitorProducer() };
  }
  if (name.includes('monitor') || name.startsWith('observation')) {
    return { monitor: true, script: monitorProducer() };
  }
  switch (name) {
    case 'publisher-kill-mid-capture':
    case 'harness-kill-capture':
      return { monitor: false, script: pacedProducer() };
    case 'in-flight-cap':
    case 'receipt-drop-after-watermark':
    case 'capture-commit-reply':
    case 'manifest-commit':
    case 'page-envelope-commit':
    case 'cancel-during-capture':
    case 'cancel-status-unavailable':
    case 'cancel-reply-lost':
    case 'routine-release-refusal':
    case 'drain-release':
      return { monitor: false, script: patternProducer(24, 'run-gate') };
    default:
      return { monitor: false, script: backgroundProducer() };
  }
}

// The step log carries the case-relative clock so a stall's timeline is
// readable straight off the driver log.
//
// 日本語
// ステップログにはケース開始からの相対時刻を載せるので、停滞（stall）のタイムラインをドライバーのログから直接読める。
let caseStart = Date.now();
function step(text: string) {
  console.log(`FG8_STEP ${current.name} ${text} @+${Date.now() - caseStart}ms`);
}

// 【補足】FIFO ゲートに書き込んで、そこで待っているプロデューサーを先へ進める。
// O_NONBLOCK で開くと、読み手がまだ開いていない FIFO は ENXIO で失敗するので、50ms 間隔で再試行する。
async function releaseFifo(directory: string, name: string) {
  // Bounded: a producer that never opens the gate for reading must surface
  // as a named failure (with the case's DIAG), not a silent hang.
  // 上限付き: ゲートを読み取り用に開かないプロデューサーは、無言のハングではなく、（ケースの DIAG 付きの）
  // 名前の付いた失敗として表面化させなければならない。
  const deadline = Date.now() + 90_000;
  let writer;
  for (;;) {
    try {
      writer = await open(
        path.join(directory, name),
        constants.O_WRONLY | constants.O_NONBLOCK,
      );
      break;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENXIO') throw cause;
      if (Date.now() >= deadline) {
        throw new Error(
          `the producer never opened ${name} for reading within 90s`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    await writer.write('go');
  } finally {
    await writer.close();
  }
}

// 【補足】operations: プロキシが転送した Broker 操作名の列（acquire / prepare / start / control / status など）。
const operations: string[] = [];
// op:status log mirrors `operations` for failure evidence — a store/
// dispatch rejection is only visible to the gate through its HTTP status
// (e.g. an FG8b trigger's SQLSTATE surfacing as a 500 on prepare/:start).
//
// 日本語
// 操作名とステータスのログは、失敗時の証拠として `operations` を写したもの。Store / ディスパッチでの拒否は、
// ゲートからは HTTP ステータスでしか見えない（例: FG8b のトリガーによる SQLSTATE が prepare / :start の 500 として現れる）。
const operationsLog: Array<{ op: string; status: number }> = [];
// FG8a's lose-once arms (a dropped reply destroies the client socket AFTER
// the committed upstream response was consumed — the same shape a real
// network loss has to the Harness) and the hold arms FG8d needs to park a
// matched request before it is forwarded. Matching on the control channel
// is by POST body, because every control call shares one path.
//
// 日本語
// FG8a の「一度だけ失う」仕掛け（応答を落とす場合は、コミット済みの上流応答を読み終えた「後で」クライアントの
// ソケットを破棄する。Harness から見て実際のネットワーク喪失と同じ形になる）と、FG8d がマッチした要求を
// 転送前に保留するための仕掛け。制御チャネルの照合は POST 本文で行う。制御呼び出しはすべて同じパスを共有するため。
// 【補足】以下は brokerProxy の挙動を切り替えるフラグ群と、保留中の要求を解放するためのコールバック配列。
// - dropNextStart / dropNextMonitorStop: 次の :start / monitor-stop の応答を 1 回だけ破棄する。
// - holdNextStart: 次の :start を転送前に保留する（releaseHeldStart() で転送または破棄）。
// - pausedBrokerControls: control / status 呼び出しを転送前に保留する（releaseBrokerControls() で解放）。
// - holdCommittedStart: Broker がコミットした :start の応答を Harness に返さず保留する（FG8c）。
const brokerIdentity: {
  harnessSessionId?: string;
  runtimeSessionId?: string;
} = {};
const brokerControlKinds: Array<string> = [];
let proxyFailure: unknown;
let dropNextStart = false;
let dropNextMonitorStop = false;
let brokerDropped = 0;
let brokerStartedForwards = 0;
let brokerMonitorStopForwards = 0;
let brokerStartAttempts = 0;
let brokerStartFailures = 0;
let holdNextStart = false;
let heldStartArrived = false;
let pausedBrokerControls = false;
const heldStartReplies: Array<(destroy: boolean) => void> = [];
const heldControlReplies: Array<() => void> = [];
// What the paused arm actually parked, by method and path: the hold
// witness names the request it holds instead of trusting a count.
//
// 日本語
// 一時停止の仕掛けが実際に保留した要求をメソッドとパスで記録する。保留の証拠は件数を信用するのではなく、
// 保留している要求そのものを名指しする。
const heldControlLog: string[] = [];
// FG8c: every broker answer (op, status, declared code; a release's
// Runtime Session and arm), and the after-commit :start hold.
//
// 日本語
// FG8c: Broker のすべての応答（操作名・ステータス・宣言されたエラーコード。release ならその Runtime Session と
// 指定された腕（drain かどうか））と、コミット後の :start の保留。
const brokerAnswers: Array<{
  op: string;
  status: number;
  code: string;
  kind?: string;
  runtimeSessionId?: string;
  drain?: boolean;
}> = [];
let holdCommittedStart = false;
let committedStartHeld = false;
const heldCommittedStarts: Array<() => void> = [];

// 【補足】以下 3 つは、保留中の要求をまとめて解放する関数。splice(0) で配列を空にしつつ中身を取り出し、
// 各 Promise の resolve を呼んで、brokerProxy 内で await している処理を再開させる。
function releaseCommittedStarts() {
  holdCommittedStart = false;
  for (const resolve of heldCommittedStarts.splice(0)) resolve();
}

function releaseHeldStart(destroy: boolean) {
  holdNextStart = false;
  const pending = heldStartReplies.splice(0);
  console.log(`FG8_PROXY release held :start destroy=${destroy}`);
  for (const resolve of pending) resolve(destroy);
}

function releaseBrokerControls() {
  pausedBrokerControls = false;
  const pending = heldControlReplies.splice(0);
  console.log(`FG8_PROXY release ${pending.length} held control/status calls`);
  for (const resolve of pending) resolve();
}

// 【補足】Broker の前段に置く中継プロキシ。処理の流れ:
// 1. 本文を読み（途中でクライアントが死んだら何もせず終了）、操作名・セッション識別子・control の kind を取り出す。
// 2. 仕掛け（hold / pause）が有効なら、転送前に要求を保留する。
// 3. Broker へ転送し、操作ログ・各種カウンタ・応答（エラーコード含む）を記録する。
// 4. コミット済み :start の保留、応答の破棄（drop）などの仕掛けがあれば適用し、なければ応答をそのまま返す。
const brokerProxy = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    try {
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
    } catch (cause) {
      // A request body fails only with its connection — a client killed
      // mid-request, as FG8c kills the Harness: the request was never
      // forwarded, and the proxy itself has not failed.
      //
      // 日本語
      // 要求本文の読み取りが失敗するのは接続ごと失われたときだけ。FG8c が Harness を殺すように、要求の途中で
      // クライアントが殺された場合である。要求は転送されておらず、プロキシ自体は失敗していない。
      console.log(`FG8_PROXY client went away mid-request: ${cause}`);
      return;
    }
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, config.brokerUrl);
    const operation =
      req.method === 'GET' ? 'status' : url.pathname.split(':').at(-1)!;
    let parsed: Record<string, unknown> | undefined;
    if (req.method === 'POST' && body.length > 0) {
      try {
        parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      } catch {
        parsed = undefined;
      }
    }
    if (parsed) {
      for (const key of ['harnessSessionId', 'runtimeSessionId'] as const) {
        const value = parsed[key];
        if (typeof value === 'string' && value.length > 0)
          brokerIdentity[key] = value;
      }
    }
    const isControl = url.pathname.endsWith('/control');
    let controlKind: string | undefined;
    if (isControl) {
      const nested = parsed?.['operation'];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const kind = (nested as Record<string, unknown>)['kind'];
        if (typeof kind === 'string') {
          controlKind = kind;
          brokerControlKinds.push(kind);
        }
      }
    }
    const isMonitorStop = isControl && controlKind === 'monitor-stop';
    // Holds that park before any upstream byte flows, by case design.
    // ケースの設計上、上流へ 1 バイトも流れる前に要求を保留する仕掛け。
    if (holdNextStart && operation === 'start') {
      heldStartArrived = true;
      console.log('FG8_PROXY holding :start before forward');
      const destroy = await new Promise<boolean>((resolve) =>
        heldStartReplies.push(resolve),
      );
      if (destroy) {
        console.log('FG8_PROXY held :start destroyed, never forwarded');
        req.socket.destroy();
        return;
      }
    }
    if (pausedBrokerControls && (req.method === 'GET' || isControl)) {
      console.log(`FG8_PROXY holding ${req.method} ${operation}`);
      heldControlLog.push(`${req.method} ${url.pathname}`);
      await new Promise<void>((resolve) => heldControlReplies.push(resolve));
    }
    operations.push(operation);
    console.log(`FG8_PROXY ${req.method} ${operation} begin`);
    const upstream = await fetch(url, {
      method: req.method,
      headers: {
        Authorization: 'Bearer hosted-tools-broker-token',
        'Content-Type': 'application/json',
      },
      ...(body.length ? { body } : {}),
      signal: AbortSignal.timeout(120_000),
    });
    operationsLog.push({ op: operation, status: upstream.status });
    if (operation === 'start') {
      brokerStartAttempts++;
      if (upstream.status >= 400) {
        brokerStartFailures++;
      }
    }
    if (operation === 'start' && upstream.status === 200) {
      brokerStartedForwards++;
    }
    if (isMonitorStop) {
      brokerMonitorStopForwards++;
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    console.log(`FG8_PROXY ${req.method} ${operation} -> ${upstream.status}`);
    // FG8c reads every broker answer by its declared code — a crash case's
    // refusals are its evidence — and every release by the Runtime Session
    // it names and the arm it asked for.
    //
    // 日本語
    // FG8c は Broker のすべての応答を宣言されたコードで読む（クラッシュケースでは拒否こそが証拠になる）。
    // また release はすべて、それが指す Runtime Session と、求めた腕（drain の有無）で読む。
    let answerCode = '';
    if (upstream.status >= 400) {
      try {
        answerCode = String(
          (JSON.parse(bytes.toString('utf8')) as Record<string, unknown>)[
            'code'
          ] ?? '',
        );
      } catch {
        // an unparsable refusal keeps the empty code
        // 解析できない拒否応答は、コードを空のままにする。
      }
    }
    const released = /\/tool-sessions\/([^/]+):release$/.exec(url.pathname);
    brokerAnswers.push({
      op: operation,
      status: upstream.status,
      code: answerCode,
      ...(controlKind ? { kind: controlKind } : {}),
      ...(released
        ? {
            runtimeSessionId: decodeURIComponent(released[1]),
            drain: parsed?.['drain'] === true,
          }
        : {}),
    });
    if (
      holdCommittedStart &&
      operation === 'start' &&
      upstream.status === 200
    ) {
      // FG8c harness-kill-dispatch: the broker committed the admission and
      // started the process; the reply never reaches the Harness, which the
      // case kills while this socket is parked.
      //
      // 日本語
      // FG8c の harness-kill-dispatch: Broker は受け入れをコミットしてプロセスを起動したが、その応答は Harness に
      // 届かない。このソケットを保留している間に、ケースが Harness を殺す。
      holdCommittedStart = false;
      committedStartHeld = true;
      console.log('FG8_PROXY holding the committed :start reply');
      await new Promise<void>((resolve) => heldCommittedStarts.push(resolve));
      console.log('FG8_DROPPED broker committed :start reply');
      req.socket.destroy();
      return;
    }
    // 【補足】FG8a: Broker 側は処理を完了（コミット）しているが、応答だけをソケット破棄で失わせる。
    const matchDrop =
      (dropNextStart && operation === 'start') ||
      (dropNextMonitorStop && isMonitorStop);
    if (matchDrop) {
      dropNextStart = false;
      dropNextMonitorStop = false;
      brokerDropped++;
      console.log(
        `FG8_DROPPED broker ${operation}${isMonitorStop ? ' monitor-stop' : ''}`,
      );
      req.socket.destroy();
      return;
    }
    relayUpstream(res, upstream, bytes);
  } catch (cause) {
    proxyFailure = cause;
    console.log(`FG8_PROXY failed: ${cause}`);
    res.destroy();
  }
});
await new Promise<void>((resolve) =>
  brokerProxy.listen(0, '127.0.0.1', resolve),
);
const proxyAddress = brokerProxy.address();
assert(proxyAddress && typeof proxyAddress !== 'string');
const proxyUrl = `http://127.0.0.1:${proxyAddress.port}`;

// FG8f's store-fronting proxy: an output-delivery case creates its Session
// with managedSessionStore.baseUrl pointing here, so the case can hold
// full segment commits (the pause watermark must then reach the producer)
// or drop one journal-commit reply after it landed (the re-drive must
// resolve by the original capture identity). Everything else relays
// verbatim.
//
// 日本語
// FG8f の Store 前段プロキシ: 出力配送のケースは managedSessionStore.baseUrl をここに向けてセッションを作る。
// これにより、ケースは完全なセグメントのコミットを保留したり（その場合、一時停止のウォーターマークが
// プロデューサーまで及ぶはず）、ジャーナルのコミットが反映された後でその応答を 1 回落としたり（再駆動は元の
// 捕捉 ID で解決されるはず）できる。それ以外はそのまま中継する。
let storeProxyFailure: unknown;
let holdSegments = false;
let heldSegments = 0;
let segmentReleaseBudget = 0;
const heldReplies: Array<() => void> = [];
let droppedCommits = 0;
let droppedOps = 0;
const commitLog: Array<{
  op: string;
  commandId?: string;
  kind?: string;
  // The shell child_run record a commitChildRunRecord carries, when its
  // stop fields are what tells one revision from another.
  // commitChildRunRecord が運ぶシェルの child_run 記録（停止フィールドでリビジョンを見分ける場合）。
  stopRequested?: boolean;
  stopReason?: string | null;
  status: number | 'dropped';
}> = [];
// FG8a's discriminated arms: a dropped PAGE publish reply (capture commit)
// and a dropped journal commit filtered by operation name (observation
// advance). Filters live in a Set — drop each op once. FG8d's
// cancel-reply-lost arm is keyed by content instead: commitChildRunRecord
// names every shell revision (admit, dispatch, attach, each output advance,
// the settle), so only the revision that sets stopRequested may fall.
//
// 日本語
// FG8a の識別された仕掛け: PAGE 公開の応答（捕捉コミット）を落とすものと、操作名で絞ったジャーナルコミット
// （観測の前進）を落とすもの。フィルターは Set に入れ、各操作を 1 回ずつ落とす。FG8d の cancel-reply-lost は
// 内容で照合する。commitChildRunRecord はシェルのすべてのリビジョン（受け入れ・ディスパッチ・アタッチ・
// 各出力の前進・決着）を名指しするので、落としてよいのは stopRequested を立てるリビジョンだけである。
let dropNextPagePublish = false;
let droppedPagePublishes = 0;
const dropCommitOps = new Set<string>();
let dropNextStopRevision = false;

// The shell child_run record a journal commit carries. The journal event
// names it only by recordRef; the record body rides the same commit as a
// staged `managed-child_run` resource in the `resources` array — undefined
// when the commit carries none.
//
// 日本語
// ジャーナルコミットが運ぶシェルの child_run 記録を取り出す。ジャーナルイベントは recordRef で参照するだけで、
// 記録本体は同じコミットの `resources` 配列に、ステージ済みの `managed-child_run` リソースとして載っている。
// コミットに含まれなければ undefined を返す。
// 【補足】リソースは bytesBase64（Base64 化した JSON）なので、復号して kind === 'shell' のものだけを見る。
function shellRunOf(
  parsed: Record<string, unknown> | undefined,
): { stopRequested: boolean; stopReason: string | null } | undefined {
  const resources = parsed?.['resources'];
  if (!Array.isArray(resources)) return undefined;
  for (const resource of resources) {
    if (typeof resource !== 'object' || resource === null) continue;
    const fields = resource as Record<string, unknown>;
    if (
      fields['kind'] !== 'managed-child_run' ||
      typeof fields['bytesBase64'] !== 'string'
    )
      continue;
    let run: Record<string, unknown>;
    try {
      run = JSON.parse(
        Buffer.from(fields['bytesBase64'], 'base64').toString('utf8'),
      ) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (run['kind'] !== 'shell' || typeof run['stopRequested'] !== 'boolean')
      continue;
    return {
      stopRequested: run['stopRequested'],
      stopReason: (run['stopReason'] as string | null | undefined) ?? null,
    };
  }
  return undefined;
}
// 【補足】Session Store の前段プロキシ本体。処理の流れ:
// 1. holdSegments 中は、1 MiB の出力セグメント公開（/tool-results:publish）を、許可数（segmentReleaseBudget）を
//    超えた分だけ Store へ届ける前に保留する。
// 2. Store へ転送し、コミット系の要求なら操作名・ページ封筒（page envelope）の有無・シェル停止リビジョンかを判定する。
// 3. 落とす対象のコミットで Store が受理していれば、ログに 'dropped' と記録してソケットを破棄する（応答喪失）。
// 4. それ以外はコミットログに記録してそのまま応答を返す。
const storeProxy = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, config.storeUrl);
    let parsed: Record<string, unknown> | undefined;
    if (req.method === 'POST' && body.length > 0) {
      try {
        parsed = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
      } catch {
        parsed = undefined;
      }
    }
    if (
      holdSegments &&
      req.method === 'POST' &&
      url.pathname.endsWith('/tool-results:publish') &&
      parsed?.['kind'] === 'managed-tool-result-content' &&
      parsed?.['byteLength'] === SEGMENT_BYTES
    ) {
      if (segmentReleaseBudget > 0) {
        segmentReleaseBudget--;
      } else {
        heldSegments++;
        console.log(`FG8_STORE_PROXY hold segment ${heldSegments}`);
        // Held BEFORE the commit reaches the store: the committed prefix
        // freezes while the producer's pipe backs up to the pause watermark.
        // コミットが Store に届く「前に」保留する。コミット済みの先頭部分は固定されたまま、プロデューサーの
        // パイプは一時停止のウォーターマークまで詰まっていく。
        await new Promise<void>((resolve) => heldReplies.push(resolve));
      }
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (['host', 'connection', 'content-length'].includes(key)) continue;
      if (typeof value === 'string') headers[key] = value;
    }
    const upstream = await fetch(url, {
      method: req.method,
      headers,
      ...(body.length ? { body } : {}),
      signal: AbortSignal.timeout(120_000),
    });
    const bytes = Buffer.from(await upstream.arrayBuffer());
    const isCommit =
      req.method === 'POST' &&
      (/:commit(?:-v2)?$/.test(url.pathname) ||
        url.pathname.endsWith('/receipts/commit'));
    // Content segments are the only resource kind with its own POST
    // (`/tool-results:publish`); pages and manifests are staged locally
    // and ride fused inside journal commits in their `resources` array
    // (http-managed-session-store.ts commitResources → commitBody).
    //
    // 日本語
    // 専用の POST（`/tool-results:publish`）を持つリソース種別はコンテンツセグメントだけである。ページと
    // マニフェストはローカルでステージされ、ジャーナルコミットの `resources` 配列に融合されて運ばれる
    // （http-managed-session-store.ts の commitResources → commitBody）。
    const commitOp = String(parsed?.['operation']);
    const resources = parsed?.['resources'];
    const carriesPageEnvelope =
      Array.isArray(resources) &&
      resources.some(
        (resource) =>
          typeof resource === 'object' &&
          resource !== null &&
          (resource as Record<string, unknown>)['kind'] ===
            'managed-tool-result-page',
      );
    const shellRun =
      commitOp === 'commitChildRunRecord' ? shellRunOf(parsed) : undefined;
    // The revision requestStop commits: the first to carry the stop mark,
    // before the settle names its stop reason.
    // requestStop がコミットするリビジョン。停止マークを持つ最初のリビジョンで、決着時に停止理由が付く前のもの。
    const isStopRevision =
      shellRun?.stopRequested === true && shellRun.stopReason === null;
    const entry = {
      op: commitOp,
      ...(typeof parsed?.['commandId'] === 'string'
        ? { commandId: parsed['commandId'] }
        : {}),
      ...(carriesPageEnvelope ? { kind: 'managed-tool-result-page' } : {}),
      ...(shellRun ?? {}),
    };
    // The op-filtered Set arms FG8f's settle manifest-commit and FG8a's
    // monitor observation advance, each keyed to fire on the named
    // operation only. FG8a's capture-commit arm drops the first journal
    // commit carrying a page envelope — the capture-page commit whose reply
    // is the loss — and FG8d's stop arm the first commit of the stop
    // revision. Only a commit the store accepted may lose its reply: a
    // refused one never landed, so it relays and the arm stays armed.
    //
    // 日本語
    // 操作名で絞る Set は、FG8f の決着時マニフェストコミットと FG8a のモニター観測の前進を仕掛け、それぞれ指定した
    // 操作でだけ発火する。FG8a の capture-commit はページ封筒を運ぶ最初のジャーナルコミット（応答喪失の対象となる
    // 捕捉ページのコミット）を、FG8d の停止の仕掛けは停止リビジョンの最初のコミットを落とす。応答を失ってよいのは
    // Store が受理したコミットだけ。拒否されたものは反映されていないので、そのまま中継し、仕掛けは有効なまま残す。
    const pageEnvelopeFell = dropNextPagePublish && carriesPageEnvelope;
    const stopRevisionFell = dropNextStopRevision && isStopRevision;
    if (
      isCommit &&
      upstream.ok &&
      (dropCommitOps.has(commitOp) || pageEnvelopeFell || stopRevisionFell)
    ) {
      dropCommitOps.delete(commitOp);
      if (stopRevisionFell) dropNextStopRevision = false;
      if (pageEnvelopeFell) {
        dropNextPagePublish = false;
        droppedPagePublishes++;
      } else {
        droppedCommits++;
        droppedOps++;
      }
      // The commit landed; the reply never does. A socket destroy is the
      // loss — no HTTP status the harness could mistake for a refusal.
      // コミットは反映されたが、応答は届かない。ソケットの破棄が喪失そのもので、Harness が拒否と取り違えうる
      // HTTP ステータスは返さない。
      commitLog.push({ ...entry, status: 'dropped' });
      console.log(
        pageEnvelopeFell
          ? `FG8_DROPPED page-envelope commit ${commitOp}`
          : `FG8_DROPPED commit ${commitOp} ${entry.commandId ?? ''}`,
      );
      req.socket.destroy();
      return;
    }
    if (isCommit) {
      commitLog.push({ ...entry, status: upstream.status });
      console.log(
        `FG8_STORE_PROXY commit op=${commitOp} ${entry.commandId ?? ''}` +
          (shellRun
            ? ` stopRequested=${shellRun.stopRequested} stopReason=${shellRun.stopReason}`
            : '') +
          ` -> ${upstream.status}`,
      );
    }
    relayUpstream(res, upstream, bytes);
  } catch (cause) {
    storeProxyFailure = cause;
    console.log(`FG8_STORE_PROXY failed: ${cause}`);
    res.destroy();
  }
});
await new Promise<void>((resolve) =>
  storeProxy.listen(0, '127.0.0.1', resolve),
);
const storeProxyAddress = storeProxy.address();
assert(storeProxyAddress && typeof storeProxyAddress !== 'string');
const storeProxyUrl = `http://127.0.0.1:${storeProxyAddress.port}`;

// 【補足】保留中のセグメントを count 個解放する。count 省略（無限大）なら保留をやめて全部解放する。
// 有限の count なら保留は続け、まだ届いていない分は segmentReleaseBudget として後から通す。
function releaseHeldSegments(count = Number.POSITIVE_INFINITY) {
  holdSegments = Number.isFinite(count);
  const pending = heldReplies.splice(0, count);
  segmentReleaseBudget = holdSegments ? count - pending.length : 0;
  console.log(`FG8_STORE_PROXY release ${pending.length} held segments`);
  for (const resolve of pending) resolve();
}

function checkStoreProxy() {
  if (storeProxyFailure) throw storeProxyFailure;
}

// 【補足】current: 実行中のケース。modelCalls: 偽モデルの呼び出し回数（ケースごとにリセットされる）。
let current = config.cases[0];
let modelCalls = 0;
// FG8c generation-remint: the post-crash prompt's first model call asks for
// a foreground Shell, so the turn awaits the Runtime warm every turn issues
// and its refusal lands among that prompt's broker answers (the Shell
// itself never runs).
//
// 日本語
// FG8c の generation-remint: クラッシュ後の prompt の最初のモデル呼び出しはフォアグラウンドのシェルを要求する。
// そのためターンは毎ターン発行されるランタイムの warm を待ち、その拒否がその prompt の Broker 応答の中に現れる
// （シェル自体は実行されない）。
let foregroundNext = false;
// 【補足】偽モデル: foregroundNext ならフォアグラウンドのシェル、1 回目はプロデューサーを monitor または
// バックグラウンドシェル（is_background）で起動させ、それ以降はテキストだけを返す。
const model = await startFakeOpenAIServer(() => {
  modelCalls++;
  const producer = producerFor(current.name);
  if (foregroundNext) {
    foregroundNext = false;
    return {
      toolCalls: [
        fakeToolCall(
          'run_shell_command',
          {
            command: 'echo FG8_FOREGROUND',
            description: `fg8 ${current.name} foreground`,
          },
          'foreground-shell',
        ),
      ],
    };
  }
  if (modelCalls === 1) {
    return {
      toolCalls: [
        producer.monitor
          ? fakeToolCall(
              'monitor',
              {
                command: `${quotePosix(process.execPath)} -e ${quotePosix(producer.script)}`,
                max_events: 2,
                // The fixture's 60 s events poll/heartbeat can hold a
                // WebShell resume for a full poll cycle; the watch's idle
                // window must outlive that, or it idle-kills the gated
                // producer mid-gap and the gate never reopens.
                // FG8c's monitor-worker-kill wants the idle stop inside
                // the case, after the worker is gone: the window runs from
                // the watch's last flush (its one observation), and a loaded
                // lane was seen to take ~25 s from there to the kill, so
                // 60 s keeps the order.
                //
                // 日本語
                // フィクスチャのイベントのポーリング / ハートビートは 60 秒なので、WebShell の再開を 1 ポーリング周期
                // まるごと保留しうる。監視のアイドルウィンドウはそれより長くなければならない。さもないと、ゲートで
                // 止めたプロデューサーを欠落の途中でアイドル kill してしまい、ゲートが二度と開かない。
                // FG8c の monitor-worker-kill では、ワーカーが消えた後、ケースの中でアイドル停止させたい。
                // ウィンドウは監視の最後のフラッシュ（唯一の観測）から数えられ、負荷の高いレーンではそこから kill まで
                // 約 25 秒かかったことがあるので、60 秒にすれば順序が保たれる。
                idle_timeout_ms:
                  current.name === 'monitor-worker-kill' ? 60_000 : 180_000,
                description: `fg8 ${current.name}`,
              },
              'monitor-watch',
            )
          : fakeToolCall(
              'run_shell_command',
              {
                command: `${quotePosix(process.execPath)} -e ${quotePosix(producer.script)}`,
                is_background: true,
                timeout: 120_000,
                description: `fg8 ${current.name}`,
              },
              'background-shell',
            ),
      ],
    };
  }
  return { content: `FG8 ${current.name} turn ${modelCalls}.` };
});

function checkProxy() {
  if (proxyFailure) throw proxyFailure;
}

// 【補足】FG8e（SSE の欠落と再開）のケース本体。surface は購読する SSE の種類（公開 API か WebShell か）。
// SseObserver（hosted-sse-observer.ts）でストリームを観測し、途中で中断→再開しても、イベントが欠落・重複せず
// バックグラウンド処理の進行が連続して見えることを検証する。
async function runStreamCase(surface: 'public' | 'web') {
  const monitor = current.name.includes('monitor');
  const observer = new SseObserver({
    surface,
    sessionId: current.sessionId,
    storeUrl: config.storeUrl,
    tenantId: config.tenantId,
    timeoutMs: 300_000,
  });
  // Hoisted so the DIAG catch can dump both halves of the stream.
  // DIAG の catch でストリームの前半・後半の両方をダンプできるよう、外側のスコープで宣言しておく。
  let resumed: SseObserver | undefined;
  const cli = new HostedHarnessProcess();
  step('harness boot');
  await cli.start(model.baseUrl, {
    extraArgs: [
      '--managed-runtime-broker-url',
      proxyUrl,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  try {
    // 【補足】手順: FIFO ゲート作成 → セッション作成 → Java 側（HostedMonitorRunProbe）に relay-start を依頼
    // （Harness のイベントストリームを Store の公開射影へ中継するループを開始）→ SSE 購読開始 → 起動用 prompt 送信。
    execFileSync('mkfifo', [
      path.join(current.directory, monitor ? 'monitor-gate' : 'run-gate'),
    ]);
    const { clientId, created } = await createSession(cli, config.storeUrl);
    await probe(current.sessionId, 'relay-start', {
      created,
      baseUrl: cli.baseUrl,
      bootId: cli.bootId,
    });
    step('relay started');
    await observer.start();
    const promptId = await submitPrompt(
      cli,
      clientId,
      `fg8 ${current.name} launch`,
    );
    step('prompt admitted');
    // The launch turn settles while the capability keeps running: the
    // background process holds its gate, the monitor holds between windows.
    // 起動ターンは、機能（バックグラウンド処理）が動き続けている間に決着する。バックグラウンドプロセスは
    // ゲートで待機し、モニターはウィンドウの間で待機する。
    await waitUntil(async () => {
      checkProxy();
      if (observer.failure) throw observer.failure;
      const state = await probe<ProbeState>(current.sessionId, 'state');
      const launchSettled = observer.frames.some(
        (frame) =>
          frame.data['terminal'] === true &&
          observer.turnIdOf(frame) === promptId,
      );
      if (!launchSettled) return false;
      if (monitor) {
        const watch = state.monitors[0] as
          | { observationSequence?: number }
          | undefined;
        return (watch?.observationSequence ?? 0) >= 1;
      }
      const processes = state.executions.filter((row) =>
        row.execution_call_id.endsWith(':process'),
      );
      return (
        processes.length === 1 && processes[0].execution_state === 'PREPARED'
      );
    }, 120_000);
    step('launch settled, capability live');
    assert(
      observer.frames.length >= 2,
      'the launch turn streamed events before the abort',
    );
    // 【補足】ここで SSE 購読を中断（AbortController.abort()）し、最後に受け取ったイベント ID を再開位置にする。
    observer.controller.abort();
    await observer.task;
    if (observer.failure) throw observer.failure;
    const cursor = observer.frames.at(-1)!.id;
    step(`stream aborted at ${cursor}`);
    // Advance the capability while disconnected so the resume replays a
    // real backlog — a resume opened against an empty backlog passes
    // vacuously on a history-dropping endpoint.
    //
    // 日本語
    // 切断中に機能を進めておき、再開時に実際の未読分（backlog）が再生されるようにする。空の backlog に対して
    // 再開すると、履歴を捨てるエンドポイントでも検証が形式的に通ってしまう。
    await releaseFifo(current.directory, monitor ? 'monitor-gate' : 'run-gate');
    step('gate released');
    if (!monitor) {
      // A background shell's exit notification input is silent on the
      // stream until a turn consumes it — this topology runs no scheduler,
      // so the backlog is a second, ordinary prompt after the run provably
      // settled. A monitor observation instead wakes a real turn
      // (monitorWakeKick is wired), so its stream carries the mid-gap
      // traffic itself.
      //
      // 日本語
      // バックグラウンドシェルの終了通知入力は、ターンがそれを消費するまでストリーム上では無音である。この構成では
      // スケジューラーを動かしていないので、実行が確実に決着した後に、2 回目の通常の prompt を送って backlog を作る。
      // 一方モニターの観測は実際のターンを起こす（monitorWakeKick が配線済み）ので、そのストリーム自体が欠落中の
      // 通信を運ぶ。
      await waitUntil(async () => {
        checkProxy();
        const state = await probe<ProbeState>(current.sessionId, 'state');
        const child = state.childRuns[0] as
          | { run?: { state?: string }; stopReason?: string | null }
          | undefined;
        return child?.run?.state === 'settled';
      }, 120_000);
      await submitPrompt(cli, clientId, `fg8 ${current.name} post-gap`);
    }
    // JDBC proof of a committed event beyond cursor, then reconnect.
    // cursor より後のイベントがコミットされたことを JDBC で確認してから再接続する。
    await waitUntil(async () => {
      checkProxy();
      const ledger = await probe<Array<Record<string, unknown>>>(
        current.sessionId,
        'ledger',
      );
      return ledger.length > cursor;
    }, 120_000);
    step(`backlog committed beyond ${cursor}`);
    resumed = new SseObserver({
      surface,
      sessionId: current.sessionId,
      storeUrl: config.storeUrl,
      tenantId: config.tenantId,
      timeoutMs: 300_000,
    });
    await resumed.start(cursor);
    step('stream resumed');
    await resumed.terminalOfOtherTurn(promptId);
    await waitUntil(async () => {
      checkProxy();
      const state = await probe<ProbeState>(current.sessionId, 'state');
      if (monitor) {
        const watch = state.monitors[0] as
          | { stopReason?: string | null }
          | undefined;
        return watch?.stopReason != null;
      }
      const child = state.childRuns[0] as
        | { run?: { state?: string } }
        | undefined;
      return child?.run?.state === 'settled';
    }, 120_000);
    await probe(current.sessionId, 'relay-stop');
    const ledger = await probe<Array<Record<string, unknown>>>(
      current.sessionId,
      'ledger',
    );
    // The fixture's 60 s events poll bounds the resumed observer's
    // catch-up: rows committed between its replay read and the relay stop
    // arrive a poll cycle late, so the window must outlive two cycles.
    //
    // 日本語
    // フィクスチャのイベントポーリング（60 秒）が、再開した観測者の追いつきを制約する。再生の読み取りと中継停止の
    // 間にコミットされた行は 1 ポーリング周期遅れて届くので、待機時間は 2 周期より長くなければならない。
    await waitUntil(() => {
      if (resumed!.failure) throw resumed!.failure;
      return resumed!.frames.some((frame) => frame.id === ledger.length);
    }, 120_000);
    await resumed!.close();
    // 【補足】最終検証: 中断前と再開後のフレームを連結すると、ID が 1 から連番で欠落・重複が無く、内容が DB 台帳
    // （ledger）を SSE 用に投影したもの（projectEvents）と完全に一致すること。
    const frames = [...observer.frames, ...resumed!.frames];
    const ids = frames.map((frame) => frame.id);
    assert.deepEqual(
      ids,
      ids.map((_, index) => index + 1),
      'the resumed stream has no gaps and no duplicates',
    );
    assert.deepEqual(
      frames.map((frame) => frame.data),
      projectEvents(ledger, surface),
      `${surface} frames are the exact SQL projection`,
    );
    return {
      case: current.name,
      surface,
      promptId,
      frames: ids,
      operations: [...operations],
      modelCalls,
    };
  } catch (cause) {
    const lastMessages = (
      model.requests.at(-1)?.body as
        | { messages?: Array<Record<string, unknown>> }
        | undefined
    )?.messages?.slice(-2);
    await diagnose(
      cli,
      `modelCalls=${modelCalls} operations=${operations.join(',')}\n` +
        // Both halves of the stream — the resumed observer's frames are
        // what a continuity failure actually needs.
        // ストリームの前半と後半の両方。連続性の失敗の調査に本当に必要なのは、再開後の観測者のフレームである。
        `frames=${JSON.stringify([...observer.frames, ...(resumed?.frames ?? [])].map((frame) => [frame.id, frame.event, frame.data]))}\n` +
        `lastModelMessages=${JSON.stringify(lastMessages)?.slice(-1500)}`,
    );
    throw cause;
  } finally {
    await cli.close();
  }
}

// 【補足】DB 状態からちょうど 1 MiB の出力セグメント（コミット済み）だけを取り出す。
const fullSegments = (state: ProbeState) =>
  state.resources.filter(
    (row) =>
      row.kind === 'managed-tool-result-content' &&
      Number(row.byte_length) === SEGMENT_BYTES,
  );

// 【補足】最初の child_run 記録（シェル実行の状態）を、必要なフィールドの型付きで取り出す。
const childRunOf = (state: ProbeState) =>
  state.childRuns[0] as
    | {
        run?: { state?: string };
        stopReason?: string | null;
        stopRequested?: boolean;
        outputRef?: { resourceId?: string } | null;
      }
    | undefined;

// 【補足】プロデューサーが書いた progress.txt の行数（＝パイプに受け取られたブロック数）。ファイルが無ければ 0。
function progressLines(): number {
  try {
    const text = readFileSync(
      path.join(current.directory, 'progress.txt'),
      'utf8',
    );
    return text.trim() === '' ? 0 : text.trimEnd().split('\n').length;
  } catch {
    return 0;
  }
}

// FG8f: kill the Harness (the background lane's publisher lives there)
// while the paced producer keeps appending. Mid-capture is a state, not a
// sleep: three full segments committed and more in flight.
//
// 日本語
// FG8f: 一定間隔のプロデューサーが追記を続けている間に Harness（バックグラウンドレーンの publisher はそこにいる）を
// 殺す。「捕捉の途中」は sleep ではなく状態で表す。完全なセグメントが 3 つコミット済みで、さらに送信中のものがある状態。
async function killMidCapture(cli: HostedHarnessProcess) {
  await waitUntil(async () => {
    checkStoreProxy();
    const state = await probe<ProbeState>(current.sessionId, 'state');
    return fullSegments(state).length >= 3;
  }, 60_000);
  step('killing the harness mid-capture');
  cli.child!.kill('SIGKILL');
  await waitUntil(
    () => cli.child!.exitCode !== null || cli.child!.signalCode !== null,
    10_000,
  );
  const state = await probe<ProbeState>(current.sessionId, 'state');
  return {
    case: current.name,
    committedSegments: fullSegments(state).length,
    recordState: childRunOf(state)?.run?.state ?? null,
  };
}

// The stall detector shared by the two watermark cases: the proxy holds
// segment commits, and the pause watermark must reach the producer — the
// pipe-accepted block count freezes. Detection stays far inside the
// publisher rpc's 30 s budget.
//
// 日本語
// 2 つのウォーターマークケースが共有する停滞検出。プロキシがセグメントのコミットを保留し、一時停止の
// ウォーターマークがプロデューサーまで及ぶはずなので、パイプが受け取ったブロック数が止まる。検出は publisher の
// RPC の 30 秒予算の十分内側で行う。
// 【補足】判定: 1 件以上保留中かつ 15 ブロック以上進んだ状態で、ブロック数が 10 回連続して変わらなければ停滞とみなす。
async function awaitProducerStall(): Promise<number> {
  let last = -1;
  let still = 0;
  await waitUntil(() => {
    checkStoreProxy();
    const count = progressLines();
    if (heldSegments >= 1 && count >= 15 && count === last) still++;
    else still = 0;
    last = count;
    return still >= 10;
  }, 30_000);
  return last;
}

// 【補足】FG8f in-flight-cap: 送信中データの上限（ウォーターマーク）で、プロデューサーが一時停止・再開することを検証する。
// 停滞を確認 → 一部（13 個）だけ解放してプロデューサーが再び進むことを確認 → 全解放してゲートを開け、決着まで待つ。
async function inFlightCap() {
  const stallBlocks = await awaitProducerStall();
  step(
    `stalled at ${stallBlocks} blocks with ${heldSegments} segment commits held`,
  );
  // Leave at least 3 MiB held, allowing for a pipe chunk beyond the
  // 16 MiB pause threshold. The late JDBC sample cannot race the drain,
  // and a resume-at-empty regression cannot advance the producer.
  //
  // 日本語
  // 16 MiB の一時停止しきい値を超えるパイプのチャンク分を見込んで、少なくとも 3 MiB は保留したままにする。
  // これにより、遅れて取る JDBC のサンプルが排出（drain）と競合せず、「空になってから再開する」という退行が
  // あってもプロデューサーを進められない（＝検出できる）。
  releaseHeldSegments(13);
  let committedAtResume = -1;
  await waitUntil(async () => {
    checkStoreProxy();
    if (progressLines() <= stallBlocks) return false;
    const state = await probe<ProbeState>(current.sessionId, 'state');
    committedAtResume = fullSegments(state).length;
    return true;
  }, 30_000);
  releaseHeldSegments();
  await releaseFifo(current.directory, 'run-gate');
  await waitUntil(async () => {
    checkProxy();
    checkStoreProxy();
    const state = await probe<ProbeState>(current.sessionId, 'state');
    return childRunOf(state)?.run?.state === 'settled';
  }, 120_000);
  const state = await probe<ProbeState>(current.sessionId, 'state');
  return {
    case: current.name,
    stallBlocks,
    committedAtResume,
    committedSegments: fullSegments(state).length,
  };
}

// 【補足】FG8f receipt-drop-after-watermark: ウォーターマークでの一時停止・再開を経た後、シェル記録のコミット
// （commitChildRunRecord）の応答を 1 回落とし、再駆動が元の ID で解決されて writer が詰まらないことを検証する。
async function receiptDrop(cli: HostedHarnessProcess, clientId: string) {
  // Cross the watermarks first: the drop lands after a real pause/resume.
  // まずウォーターマークを越えさせる。応答の破棄は、実際の一時停止・再開の後に起こるようにする。
  await awaitProducerStall();
  releaseHeldSegments();
  await waitUntil(() => {
    checkStoreProxy();
    return progressLines() >= 24;
  }, 60_000);
  // The producer parks on its gate, so the shell record is quiet: its next
  // commit after the arm is the settle cascade's manifest-commit. The arm
  // is keyed to that operation, not to "the next commit": the Session's
  // activation renewal commits on its own clock and took a bare next-commit
  // drop on the 0.75 Linux rig (droppedOp renewActivation).
  //
  // 日本語
  // プロデューサーはゲートで待機しているので、シェル記録は静かである。仕掛けた後の次のコミットは、決着の連鎖に
  // おけるマニフェストコミットになる。仕掛けは「次のコミット」ではなくその操作名に結び付けている。セッションの
  // アクティベーション更新は独自の周期でコミットするため、単に「次のコミット」を落とす方式だと 0.75 の Linux 環境で
  // それを落としてしまったことがある（droppedOp が renewActivation になった）。
  dropCommitOps.add('commitChildRunRecord');
  await releaseFifo(current.directory, 'run-gate');
  await waitUntil(async () => {
    checkProxy();
    checkStoreProxy();
    const state = await probe<ProbeState>(current.sessionId, 'state');
    return childRunOf(state)?.run?.state === 'settled';
  }, 120_000);
  assert.equal(droppedCommits, 1, 'the drop arm fired exactly once');
  // The re-drive's real proof is that the Session's writer still commits:
  // a post-drop turn must run to its settleTurn commit. A re-drive minting
  // a fresh identity would wedge the writer against the landed original —
  // every later commit would conflict and this turn would never settle.
  //
  // 日本語
  // 再駆動が正しいことの本当の証明は、セッションの writer がまだコミットできることである。破棄後のターンは
  // settleTurn のコミットまで進まなければならない。再駆動が新しい ID を発行してしまうと、すでに反映された元の
  // コミットと衝突して writer が詰まり、以降のコミットはすべて競合し、このターンは決着しなくなる。
  const dropIndex = commitLog.findIndex((entry) => entry.status === 'dropped');
  assert(dropIndex >= 0);
  await submitPrompt(cli, clientId, `fg8 ${current.name} post-drop`);
  await waitUntil(() => {
    checkProxy();
    checkStoreProxy();
    return commitLog
      .slice(dropIndex + 1)
      .some((entry) => entry.op === 'settleTurn' && entry.status === 200);
  }, 120_000);
  const state = await probe<ProbeState>(current.sessionId, 'state');
  return {
    case: current.name,
    droppedCommits,
    // Report the observation, not the conclusion: the IT re-reads which
    // commit the drop actually hit off this log, so a positional misdrop
    // goes red instead of passing on a count alone.
    //
    // 日本語
    // 結論ではなく観測を報告する。IT はこのログから破棄が実際にどのコミットに当たったかを読み直すので、位置ずれの
    // 誤った破棄は件数だけで合格になることなく失敗として検出される。
    droppedOp: commitLog[dropIndex].op,
    committedSegments: fullSegments(state).length,
    postDropSettled: commitLog
      .slice(dropIndex + 1)
      .some((entry) => entry.op === 'settleTurn' && entry.status === 200),
  };
}

// FG8f: one output-delivery case — a background run whose capture publishes
// through the store-fronting proxy, the case fault, then probe ground
// truth. No stream observers: this letter pins the output chain, FG8e
// pinned the streams.
//
// 日本語
// FG8f: 出力配送の 1 ケース。捕捉を Store 前段プロキシ経由で公開するバックグラウンド実行を起動し、ケースの障害を
// 入れてから、プローブで確定状態を確認する。ストリームの観測者は使わない。このレター（fg8f）は出力の連鎖を固定し、
// ストリームは FG8e が固定済みである。
async function runPublishCase() {
  const cli = new HostedHarnessProcess();
  step('harness boot');
  await cli.start(model.baseUrl, {
    extraArgs: [
      '--managed-runtime-broker-url',
      proxyUrl,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  try {
    if (current.name !== 'publisher-kill-mid-capture') {
      execFileSync('mkfifo', [path.join(current.directory, 'run-gate')]);
      holdSegments = true;
    }
    const { clientId } = await createSession(cli, storeProxyUrl);
    await submitPrompt(cli, clientId, `fg8 ${current.name} launch`);
    step('prompt admitted');
    // The run is genuinely in flight: its supervised process exists.
    // 実行は本当に進行中である。監視下のプロセス（`:process` の実行記録）が存在する。
    await waitUntil(async () => {
      checkProxy();
      checkStoreProxy();
      const state = await probe<ProbeState>(current.sessionId, 'state');
      return state.executions.some(
        (row) =>
          row.execution_call_id.endsWith(':process') &&
          row.execution_state === 'PREPARED',
      );
    }, 120_000);
    if (current.name === 'publisher-kill-mid-capture') {
      return await killMidCapture(cli);
    }
    if (current.name === 'in-flight-cap') {
      return await inFlightCap();
    }
    return await receiptDrop(cli, clientId);
  } catch (cause) {
    await diagnose(
      cli,
      `modelCalls=${modelCalls} operations=${operations.join(',')} heldSegments=${heldSegments} droppedCommits=${droppedCommits}\n` +
        `progress=${progressLines()}`,
    );
    throw cause;
  } finally {
    releaseHeldSegments();
    await cli.close();
  }
}

// FG8a/FG8b/FG8d letters: per-case choreography below; the IT asserts
// wire/JDBC truth off the results file and the operation log.
//
// 日本語
// FG8a / FG8b / FG8d の各レター: ケースごとの段取りは以下のとおり。IT は結果ファイルと操作ログから、通信上と
// JDBC 上の確定事実を検証する。
// 【補足】runReplyLossCase() は FG8a（応答喪失）。ケース名に応じて仕掛けを設定し、機能が動き出したら
// 対象の応答を 1 回落とし、それでも実行（またはモニター）が決着することを確認する。
// - dispatch-reply: :start の応答を破棄。 monitor-stop-reply: モニター停止の応答を破棄。
// - observation-advance-reply: モニター観測の前進コミット（commitMonitorRun）の応答を破棄。
// - capture-commit-reply: 捕捉ページ封筒を運ぶコミットの応答を破棄。
async function runReplyLossCase() {
  const cli = await bootHarness();
  try {
    const name = current.name;
    const monitor = name.includes('monitor') || name.startsWith('observation');
    if (name === 'dispatch-reply') dropNextStart = true;
    if (name === 'capture-commit-reply') dropNextPagePublish = true;
    execFileSync('mkfifo', [
      path.join(current.directory, monitor ? 'monitor-gate' : 'run-gate'),
    ]);
    const { clientId } = await createSession(cli, storeProxyUrl);
    await submitPrompt(cli, clientId, `fg8a ${name} launch`);
    step('prompt admitted');
    await waitUntil(async () => {
      checkProxy();
      checkStoreProxy();
      if (monitor) {
        const watch = (await probe<ProbeState>(current.sessionId, 'state'))
          .monitors[0] as { observationSequence?: number } | undefined;
        return (watch?.observationSequence ?? 0) >= 1;
      }
      const rows = (await probe<ProbeState>(current.sessionId, 'state'))
        .executions;
      return rows.some(
        (row) =>
          row.execution_call_id.endsWith(':process') &&
          (row.execution_state === 'PREPARED' ||
            // A cgroup-less runtime settles the row terminal not-started
            // in one beat post-#14277 — no PREPARED flicker to catch.
            // #14277 以降、cgroup の無いランタイムは記録を一度に「未開始」で終端決着させるので、
            // PREPARED の一瞬の状態を捕まえる機会は無い。
            (row.execution_state === 'SETTLED' &&
              row.execution_status === 'not_started')),
      );
    }, 120_000);
    step('capability live');
    if (name === 'dispatch-reply') {
      await waitUntil(() => brokerDropped >= 1, 60_000);
      step('dispatch reply dropped once');
      // The proxy consumed the upstream :start reply before destroying
      // the client socket, so on a cgroup host the physical process is
      // already running and its producer is parked on the run-gate —
      // the run can never settle until the gate opens. A cgroup-less
      // runtime never starts, so there is nothing to open. One look at
      // the marker decides neither: the Broker answers :start once
      // beginDispatch committed, and the worker may write the marker
      // after that — wait until the run either started or settled as
      // never started.
      //
      // 日本語
      // プロキシはクライアントのソケットを破棄する前に上流の :start 応答を読み終えているので、cgroup のあるホストでは
      // 物理プロセスはすでに動いており、プロデューサーは run-gate で待機している。ゲートを開けるまで実行は決着しない。
      // cgroup の無いランタイムでは起動しないので、開けるものは何も無い。目印ファイル（bg-started.txt）を一度見る
      // だけではどちらとも決められない。Broker は beginDispatch のコミット後に :start に応答し、ワーカーはその後で
      // 目印を書くかもしれないからだ。そこで、実行が起動するか「未開始」として決着するまで待つ。
      await waitUntil(async () => {
        checkProxy();
        if (bgStartedFile()) return true;
        const state = await probe<ProbeState>(current.sessionId, 'state');
        const runState = childRunOf(state)?.run?.state;
        return (
          runState === 'failed' ||
          state.executions.some(
            (row) =>
              row.execution_call_id.endsWith(':process') &&
              row.execution_state === 'SETTLED',
          )
        );
      }, 60_000);
      if (bgStartedFile()) {
        await releaseFifo(current.directory, 'run-gate');
        step('run-gate released for the started producer');
      } else {
        step('the dispatch settled as never started');
      }
    } else if (name === 'monitor-stop-reply') {
      dropNextMonitorStop = true;
      await releaseFifo(current.directory, 'monitor-gate');
      step('gate released with monitor-stop arm set');
      await waitUntil(() => brokerDropped >= 1, 180_000);
      step('monitor-stop reply dropped once');
    } else if (name === 'observation-advance-reply') {
      dropCommitOps.add('commitMonitorRun');
      await releaseFifo(current.directory, 'monitor-gate');
      step('gate released with observation-commit arm set');
      await waitUntil(() => droppedOps >= 1, 120_000);
      step('observation advance reply dropped once');
    } else if (name === 'capture-commit-reply') {
      // The page envelope has no POST of its own: staged locally, it
      // joins the settle cascade's first journal commit (`resources`
      // array), which exists only once the fixture's 24 blocks have
      // flushed at finish. Withhold the witness until that commit exists
      // instead of deadlocking on it before the release.
      //
      // 日本語
      // ページ封筒には専用の POST が無い。ローカルでステージされ、決着の連鎖における最初のジャーナルコミット
      // （`resources` 配列）に加わる。そのコミットは、フィクスチャの 24 ブロックが終了時にフラッシュされて初めて
      // 存在する。ゲート解放前にそれを待ってデッドロックするのではなく、そのコミットが存在するようになるまで
      // 証拠の確認を後回しにする。
      await waitUntil(() => {
        checkStoreProxy();
        return progressLines() >= 24;
      }, 180_000);
      await releaseFifo(current.directory, 'run-gate');
      step('gate released');
      await waitUntil(() => droppedPagePublishes >= 1, 180_000);
      step('page-envelope commit reply dropped once');
    }
    await waitUntil(async () => {
      checkProxy();
      checkStoreProxy();
      const state = await probe<ProbeState>(current.sessionId, 'state');
      if (monitor) {
        const watch = state.monitors[0] as
          | { stopReason?: string | null }
          | undefined;
        return watch?.stopReason != null;
      }
      const runState = childRunOf(state)?.run?.state;
      return runState === 'settled' || runState === 'failed';
    }, 180_000);
    step('settled after the lost reply');
    return {
      case: name,
      brokerDropped,
      brokerStartedForwards,
      brokerMonitorStopForwards,
      droppedPagePublishes,
      droppedOps,
      droppedCommitOps: commitLog
        .filter((entry) => entry.status === 'dropped')
        .map((entry) => entry.op),
      operations: [...operations],
      record: childRunOf(await probe<ProbeState>(current.sessionId, 'state')),
      monitor: (await probe<ProbeState>(current.sessionId, 'state'))
        .monitors[0],
      committedSegments: fullSegments(
        await probe<ProbeState>(current.sessionId, 'state'),
      ).length,
    };
  } catch (cause) {
    await diagnose(
      cli,
      `modelCalls=${modelCalls} operations=${operations.join(',')} ` +
        `brokerDropped=${brokerDropped} droppedOps=${droppedOps} ` +
        `droppedPagePublishes=${droppedPagePublishes}\n` +
        `progress=${progressLines()}`,
    );
    throw cause;
  } finally {
    await cli.close();
  }
}

// 【補足】FG8b（Store 障害）のケース本体。Java 側が MySQL にトリガーを仕掛け、特定のコミットを拒否させる。
// - invocation-commit / process-ledger-commit: 受け入れ時のコミット（prepare / :start）が拒否される。
//   2 つ目の実行 ID が発行されないことを、10 秒の安定待ちで観測可能にする。
// - manifest-commit / page-envelope-commit: 決着に必要なコミットが拒否され続け、実行は決着しないままになる。
async function runStoreFailureCase() {
  const cli = await bootHarness();
  try {
    const name = current.name;
    execFileSync('mkfifo', [path.join(current.directory, 'run-gate')]);
    const { clientId } = await createSession(cli, storeProxyUrl);
    await submitPrompt(cli, clientId, `fg8b ${name} launch`);
    step('prompt admitted');
    const blockedCommit =
      name === 'invocation-commit' || name === 'process-ledger-commit';
    if (blockedCommit) {
      // The trigger rejects the admission commit inside a real
      // transaction: the turn wedges recovery-blocked and renews, never
      // minting a second execution identity. The rejected op in the
      // proxy log is the observable consequence; JDBC owns the rest of
      // the gate.
      //
      // 日本語
      // トリガーが実際のトランザクション内で受け入れコミットを拒否する。ターンは復旧ブロック状態で止まって更新を続け、
      // 2 つ目の実行 ID を発行することはない。プロキシのログに残る拒否された操作が観測可能な結果で、ゲートの残りは
      // JDBC 側が担う。
      const rejectOp = name === 'invocation-commit' ? 'prepare' : 'start';
      await waitUntil(
        () =>
          operationsLog.some(
            (entry) => entry.op === rejectOp && entry.status >= 400,
          ),
        120_000,
      );
      step(`the rejected ${rejectOp} reached the commit surface`);
      // The bounded uncertain retry may surface as an identical second
      // rejection or nothing at all: the stable window is what makes
      // "no second identity ever minted" observable.
      //
      // 日本語
      // 回数制限付きの不確定時リトライは、同一の 2 回目の拒否として現れることも、何も現れないこともある。
      // 安定待ちの時間を設けることで、「2 つ目の ID が一度も発行されない」ことが観測可能になる。
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    } else {
      // manifest/page-envelope-commit: the trigger keeps refusing the
      // target commit kind for the rest of the case.
      // manifest / page-envelope-commit: トリガーはケースの終わりまで対象の種類のコミットを拒否し続ける。
      await waitUntil(async () => {
        checkProxy();
        checkStoreProxy();
        const rows = (await probe<ProbeState>(current.sessionId, 'state'))
          .executions;
        return rows.some(
          (row) =>
            row.execution_call_id.endsWith(':process') &&
            row.execution_state === 'PREPARED',
        );
      }, 120_000);
      step('run live');
      await waitUntil(() => {
        checkStoreProxy();
        return progressLines() >= 24;
      }, 180_000);
      await releaseFifo(current.directory, 'run-gate');
      step('gate released');
      // Both arms block the settle. A 24-block capture fills no page
      // before finish (a page holds 512 segments): its only page envelope
      // is staged when the stream seals and rides the next output-advance
      // commitChildRunRecord, and the finalize's success manifest rides
      // the advance after it — the settle needs both first. Refusing the
      // page refuses the first advance and, since every later manifest
      // still names the staged page, every retry; refusing the manifest
      // refuses the second. Either way the run never settles — the
      // issue's "blocks the run" cell made literal. The witness is the
      // refused advance itself (for the page arm, one that carried the
      // page envelope); the stable window after it is what makes "never
      // settles" observable without hanging the fork (run 38868090681:
      // three commitChildRunRecord 500s, then silence, then a drain
      // release that changed nothing).
      //
      // 日本語
      // どちらの仕掛けも決着を妨げる。24 ブロックの捕捉は終了前にページを満たさない（1 ページは 512 セグメント）。
      // その唯一のページ封筒はストリームが封印されたときにステージされ、次の出力前進の commitChildRunRecord に乗る。
      // そして終了処理（finalize）の成功マニフェストはその次の前進に乗る。決着にはまず両方が必要である。
      // ページを拒否すると最初の前進が拒否され、以降のマニフェストもすべてステージ済みのページを指すので、すべての
      // 再試行も拒否される。マニフェストを拒否すると 2 つ目の前進が拒否される。いずれにせよ実行は決着せず、issue の
      // 「実行をブロックする」という項目がそのまま現実になる。証拠は拒否された前進そのもの（ページの仕掛けでは
      // ページ封筒を運んだもの）で、その後の安定待ちによって、フォークをハングさせずに「決着しない」ことを
      // 観測可能にしている（実行 38868090681 では commitChildRunRecord が 3 回 500 になり、その後無音、その後の
      // ドレイン解放でも何も変わらなかった）。
      await waitUntil(() => {
        checkStoreProxy();
        return commitLog.some(
          (entry) =>
            entry.op === 'commitChildRunRecord' &&
            entry.status === 500 &&
            (name === 'manifest-commit' ||
              entry.kind === 'managed-tool-result-page'),
        );
      }, 180_000);
      step('the settle commit was refused');
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      step('still blocked after the stable window');
      const state = await probe<ProbeState>(current.sessionId, 'state');
      return {
        case: name,
        recovered: false,
        bgStarted: bgStartedFile(),
        brokerStartAttempts,
        brokerStartFailures,
        operations: [...operations],
        refusedSettleCommits: commitLog.filter(
          (entry) =>
            entry.op === 'commitChildRunRecord' && entry.status === 500,
        ).length,
        committedSegments: fullSegments(state).length,
        record: childRunOf(state),
      };
    }
    return {
      case: name,
      bgStarted: bgStartedFile(),
      executions: (await probe<ProbeState>(current.sessionId, 'state'))
        .executions,
      brokerStartAttempts,
      brokerStartFailures,
      operations: [...operations],
      record: childRunOf(await probe<ProbeState>(current.sessionId, 'state')),
    };
  } catch (cause) {
    await diagnose(
      cli,
      `modelCalls=${modelCalls} operations=${operations.join(',')} ` +
        `brokerStartAttempts=${brokerStartAttempts} ` +
        `brokerStartFailures=${brokerStartFailures}\n` +
        `progress=${progressLines()}`,
    );
    throw cause;
  } finally {
    await cli.close();
  }
}

// FG8d's six cases share one tenant, and the fixture admits four active
// captures (`active-captures=4`). A capture a case leaves OPEN keeps the
// expiry its last grant renewal set (the writer lease or the activation,
// whichever ends first), and grant renewals stop once the tool call that
// launched the run returns, so under the default 60 s lease the capture
// holds its slot for up to a minute after its case moves on. On a fast
// host drain-release found all four slots held and its reservation was
// refused (the store's "Publication capacity exhausted", which the Harness
// logged as "The request is invalid."), so the run never started. Under a
// 10 s lease a capture stops counting within ten seconds of its last
// renewal. FG8d's one store arm matches a single stop-revision commit, so
// the extra writer and activation renewals a shorter lease brings never
// trip it.
//
// 日本語
// FG8d の 6 ケースは 1 つのテナントを共有し、フィクスチャは同時に 4 つの捕捉しか認めない（`active-captures=4`）。
// ケースが OPEN のまま残した捕捉は、最後の権限更新が設定した有効期限（writer リースかアクティベーションの早い方）を
// 保持し、権限更新は実行を起動したツール呼び出しが戻ると止まる。そのため既定の 60 秒リースでは、ケースが次へ
// 進んだ後も最大 1 分間その捕捉が枠を占有する。高速なホストでは drain-release が 4 枠すべて占有済みの状態に当たり、
// 予約が拒否され（Store の "Publication capacity exhausted"。Harness は "The request is invalid." とログに出した）、
// 実行が始まらなかった。10 秒リースなら、捕捉は最後の更新から 10 秒以内に数えられなくなる。FG8d の Store 側の
// 仕掛けは単一の停止リビジョンのコミットにだけ一致するので、短いリースで増える writer やアクティベーションの更新が
// それを誤って発火させることはない。
const CANCEL_DRAIN_LEASE_MS = 10_000;

// 【補足】FG8d（キャンセルとドレイン）のケース本体。ケース:
// - cancel-before-start: :start を転送前に保留し、その間にキャンセル → 保留した :start は転送せず破棄。
//   プロセスが一度も起動せずに全実行記録が SETTLED になることを確認する。
// - cancel-during-capture: 捕捉途中でドレイン解放（drain: true の release）＝キャンセルを行う。
// - cancel-status-unavailable: Broker の status / control を保留（保守経路の停止を模擬）した状態でドレイン解放し、
//   その間に終端状態が捏造されないこと、復旧後に保留した status 読み取りが正常応答することを確認する。
// - cancel-reply-lost: 停止リビジョンのコミット応答を落としても、停止が 1 回だけ記録されることを確認する。
// - routine-release-refusal: 通常（drain 無し）の release は 409 runtime_session_held で拒否され、何も止めない。
// - drain-release: ドレイン付き release が 200 released=true で成功する。
async function runCancelDrainCase() {
  const cli = await bootHarness();
  try {
    const name = current.name;
    if (name === 'cancel-before-start') holdNextStart = true;
    execFileSync('mkfifo', [path.join(current.directory, 'run-gate')]);
    const { clientId } = await createSession(
      cli,
      storeProxyUrl,
      CANCEL_DRAIN_LEASE_MS,
    );
    const promptId = await submitPrompt(cli, clientId, `fg8d ${name} launch`);
    step('prompt admitted');
    if (name === 'cancel-before-start') {
      // The dispatch is parked before forwarding; the tool's reservation
      // committed, so the broker already owns a row that a cancel can
      // settle — zero OS effects is provable after the cancel lands.
      //
      // 日本語
      // ディスパッチは転送前に保留されている。ツールの予約はコミット済みなので、Broker はキャンセルで決着できる
      // 記録をすでに持っている。キャンセルが反映された後に、OS 上の副作用がゼロであることを証明できる。
      await waitUntil(() => heldStartArrived, 60_000);
      step(':start held before forward');
      const cancel = await cli.request(`/session/${current.sessionId}/cancel`, {
        method: 'POST',
        headers: cli.headers(clientId),
      });
      assert.equal(cancel.status, 204, await cancel.text());
      step('daemon cancel answered 204');
      await waitUntil(() => operations.includes('cancel'), 60_000);
      step('broker saw the :cancel');
      releaseHeldStart(true);
      step('held :start destroyed, never forwarded');
      // Never-started settles only after the cancel batch lands: wait for
      // every invocation row to reach a terminal state. A :process row
      // must never exist here (the ITS JDBC assertion owns "zero OS
      // effects", and would fail if one appeared by now).
      //
      // 日本語
      // 「未開始」の決着はキャンセルのバッチが反映された後にのみ起こる。すべての実行記録が終端状態になるまで待つ。
      // ここで :process の記録が存在してはならない（「OS 上の副作用ゼロ」は IT の JDBC アサーションが担当し、
      // この時点までに現れていれば失敗する）。
      await waitUntil(async () => {
        checkProxy();
        const rows = (await probe<ProbeState>(current.sessionId, 'state'))
          .executions;
        return (
          rows.length > 0 &&
          rows.every((row) => row.execution_state === 'SETTLED')
        );
      }, 120_000);
      step('cancelled invocation settled without a process row');
    } else {
      await waitUntil(async () => {
        checkProxy();
        checkStoreProxy();
        const rows = (await probe<ProbeState>(current.sessionId, 'state'))
          .executions;
        return rows.some(
          (row) =>
            row.execution_call_id.endsWith(':process') &&
            row.execution_state === 'PREPARED',
        );
      }, 120_000);
      step('run live');
      if (name === 'cancel-during-capture') {
        await waitUntil(async () => {
          checkStoreProxy();
          const state = await probe<ProbeState>(current.sessionId, 'state');
          return fullSegments(state).length >= 3;
        }, 120_000);
        step('mid-capture (3 full segments)');
        // `children/operations` encodes the child-agent cancel family and
        // rejects shell records; the only stop surface a shell child_run
        // answers is the broker's drain release. The drain arm IS this
        // case's cancel: stopRequested commits with the stop evidence,
        // and the record settles cancelled, never exited.
        //
        // 日本語
        // `children/operations` は子エージェント用のキャンセル系を表し、シェルの記録は拒否する。シェルの child_run が
        // 応じる唯一の停止手段は Broker のドレイン解放である。このドレインの腕こそがこのケースのキャンセルであり、
        // stopRequested が停止の証拠とともにコミットされ、記録は exited ではなく cancelled として決着する。
        await awaitTurnHandback();
        const canceled = await brokerRelease(true);
        step(`drain cancel mid-capture -> ${canceled.status}`);
        assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
        await waitUntil(async () => {
          const record = childRunOf(
            await probe<ProbeState>(current.sessionId, 'state'),
          );
          return record?.stopRequested === true;
        }, 60_000);
        step('stopRequested committed by the drain arm');
      } else if (name === 'cancel-status-unavailable') {
        await waitUntil(async () => {
          checkStoreProxy();
          const state = await probe<ProbeState>(current.sessionId, 'state');
          return fullSegments(state).length >= 1;
        }, 120_000);
        step('mid-capture');
        const processRow = (
          await probe<ProbeState>(current.sessionId, 'state')
        ).executions.find((row) => row.execution_call_id.endsWith(':process'));
        assert(processRow, 'the mid-capture run has its :process row');
        const processCallId = processRow.execution_call_id;
        await awaitTurnHandback();
        pausedBrokerControls = true;
        step('maintenance route held');
        // Positive hold witness: a status read must actually be parked in
        // the proxy, otherwise the held arm was never armed and the outage
        // is fiction. A quiet Harness issues no status reads of its own on
        // this lane, so the driver issues the one it would: the Harness's
        // backgroundProcessStatus read (GET /executions/<call>:process,
        // the Broker's real route) through the same proxy. It parks only
        // if the arm truly swallows the call, and after the restore it
        // must come back answered, not refused.
        //
        // 日本語
        // 保留の肯定的な証拠: status 読み取りが実際にプロキシで保留されていなければならない。そうでなければ保留の
        // 仕掛けは有効になっておらず、障害（停止）は作り話になる。このレーンでは静かな Harness は自分から status を
        // 読まないので、Harness が行うはずの読み取り（backgroundProcessStatus。Broker の実際の経路
        // GET /executions/<call>:process）をドライバーが同じプロキシ経由で発行する。仕掛けが本当に呼び出しを
        // 飲み込む場合にのみ保留され、復旧後は拒否ではなく応答が返らなければならない。
        const statusUrl = new URL(
          `/internal/runtime-broker/v1/executions/${encodeURIComponent(processCallId)}`,
          proxyUrl,
        );
        for (const [key, value] of Object.entries({
          protocolVersion: '1',
          requestId: randomUUID(),
          harnessSessionId:
            brokerIdentity.harnessSessionId ?? current.sessionId,
          runtimeSessionId: brokerIdentity.runtimeSessionId!,
        }))
          statusUrl.searchParams.set(key, value);
        const captiveStatus: Promise<{
          status: number;
          body: Record<string, unknown>;
        }> = fetch(statusUrl, {
          headers: { Authorization: 'Bearer hosted-tools-broker-token' },
          signal: AbortSignal.timeout(120_000),
        }).then(
          async (response) => {
            // Settles, never rejects: the read is awaited only after the
            // restore, and an early failure must not surface as an
            // unhandled rejection before then.
            //
            // 日本語
            // 必ず解決し、拒否（reject）はしない。この読み取りは復旧後にのみ await されるので、それより前の早期失敗が
            // 未処理の拒否（unhandled rejection）として表面化してはならない。
            // 【補足】そのため then の第 2 引数で失敗を { status: 0 } に変換している。
            const text = await response.text().catch(() => '');
            let body: Record<string, unknown> = { text };
            try {
              body = JSON.parse(text) as Record<string, unknown>;
            } catch {
              // a non-JSON answer keeps its text for the assertion message
              // JSON でない応答は、アサーションのメッセージ用にテキストのまま保持する。
            }
            return { status: response.status, body };
          },
          (cause: unknown) => ({ status: 0, body: { error: String(cause) } }),
        );
        await waitUntil(
          () =>
            heldControlLog.includes(`GET ${statusUrl.pathname}`) &&
            heldControlReplies.length >= 1,
          60_000,
        );
        step('the status read is really held');
        const unFabricated = childRunOf(
          await probe<ProbeState>(current.sessionId, 'state'),
        );
        assert.equal(unFabricated?.run?.state, 'running');
        assert.ok(unFabricated?.stopReason == null);
        step('no fabricated terminal while status is unreachable');
        const outletDrain = await brokerRelease(true);
        step(`drain release under the outage -> ${outletDrain.status}`);
        assert.equal(outletDrain.status, 200, JSON.stringify(outletDrain.body));
        releaseBrokerControls();
        step('maintenance route restored');
        const restored = await captiveStatus;
        assert.equal(restored.status, 200, JSON.stringify(restored.body));
        assert.equal(restored.body['executionCallId'], processCallId);
        step('the held status read was answered after the restore');
      } else if (name === 'cancel-reply-lost') {
        await waitUntil(async () => {
          checkStoreProxy();
          const state = await probe<ProbeState>(current.sessionId, 'state');
          return fullSegments(state).length >= 1;
        }, 120_000);
        step('mid-capture');
        await awaitTurnHandback();
        dropNextStopRevision = true;
        // Same drain surface: the stopRequested write's commit reply is
        // what gets dropped after it committed — the arm matches that
        // revision by content, not by the operation name every shell
        // revision shares; the committed record must never mint a second
        // stop revision.
        //
        // 日本語
        // 同じドレインの経路。stopRequested を書くコミットの応答が、コミット後に落とされる。仕掛けはそのリビジョンを、
        // シェルの全リビジョンが共有する操作名ではなく内容で照合する。コミット済みの記録が 2 つ目の停止リビジョンを
        // 作ってはならない。
        const canceled = await brokerRelease(true);
        step(`drain cancel with armed reply drop -> ${canceled.status}`);
        assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
        await waitUntil(() => {
          checkStoreProxy();
          return commitLog.some(
            (entry) =>
              entry.status === 'dropped' &&
              entry.stopRequested === true &&
              entry.stopReason === null,
          );
        }, 60_000);
        step('stopRequested commit reply dropped once');
        await waitUntil(async () => {
          const record = childRunOf(
            await probe<ProbeState>(current.sessionId, 'state'),
          );
          return record?.stopRequested === true;
        }, 60_000);
        step('stopRequested committed despite the lost reply');
      } else if (name === 'routine-release-refusal') {
        await awaitTurnHandback();
        const progressBefore = progressLines();
        const refusal = await brokerRequest(
          `/tool-sessions/${encodeURIComponent(brokerIdentity.runtimeSessionId!)}:release`,
          {},
        );
        step(
          `routine release -> ${refusal.status} ${refusal.code} at progress ${progressBefore}`,
        );
        assert.equal(refusal.status, 409, JSON.stringify(refusal.body));
        assert.equal(refusal.code, 'runtime_session_held');
        assert.ok(
          !brokerControlKinds.some(
            (kind) => kind === 'shell-terminate' || kind === 'monitor-stop',
          ),
          `the routine arm must stop nothing, saw ${brokerControlKinds.join(',')}`,
        );
        // The producer may already be parked on its gate by now; what the
        // refusal must not do is cut it short: it still reaches its full
        // 24 blocks, and once the gate opens it exits on its own — the IT
        // pins that natural exit (settled / exited / 0).
        //
        // 日本語
        // この時点でプロデューサーはすでにゲートで待機しているかもしれない。拒否がしてはならないのは、それを途中で
        // 打ち切ることである。プロデューサーは 24 ブロックすべてを書き終え、ゲートが開けば自分で終了する。IT はその
        // 自然終了（settled / exited / 0）を固定する。
        await waitUntil(() => progressLines() >= 24, 120_000);
        step('producer completed its blocks past the refusal');
        await releaseFifo(current.directory, 'run-gate');
        step('gate released for the natural exit');
      } else if (name === 'drain-release') {
        await awaitTurnHandback();
        const drained = await brokerRequest(
          `/tool-sessions/${encodeURIComponent(brokerIdentity.runtimeSessionId!)}:release`,
          { drain: true },
        );
        step(`drain release -> ${drained.status}`);
        assert.equal(drained.status, 200, JSON.stringify(drained.body));
        assert.equal(drained.body['released'], true);
      } else {
        throw new Error(`unknown FG8d case ${name}`);
      }
    }
    if (name !== 'cancel-before-start') {
      // "Settled" is the whole terminal family here: drain-driven cancels
      // land cancelled, natural exits land settled, quoted proofs land
      // failed — the IT's per-case assertions pin the exact wording.
      //
      // 日本語
      // ここでの「決着」は終端状態の総称である。ドレインによるキャンセルは cancelled、自然終了は settled、引用された
      // 証拠は failed になる。正確な値は IT のケースごとのアサーションが固定する。
      await waitUntil(async () => {
        checkProxy();
        checkStoreProxy();
        const record = childRunOf(
          await probe<ProbeState>(current.sessionId, 'state'),
        );
        return (
          record?.run?.state !== undefined && record.run.state !== 'running'
        );
      }, 180_000);
      step('run reached a terminal record');
    }
    const terminal = await probe<ProbeState>(current.sessionId, 'state');
    return {
      case: name,
      promptId,
      bgStarted: bgStartedFile(),
      executions: terminal.executions,
      controlKinds: [...brokerControlKinds],
      droppedCancelReply: commitLog.some(
        (entry) =>
          entry.status === 'dropped' &&
          entry.stopRequested === true &&
          entry.stopReason === null,
      ),
      // Every journal command that set the stop mark, dropped or answered:
      // a re-drive of the lost reply resends the same command, a second
      // stop revision would add another.
      //
      // 日本語
      // 停止マークを設定したすべてのジャーナルコマンド（破棄されたものも応答されたものも）。失われた応答の再駆動は
      // 同じコマンドを再送するが、2 つ目の停止リビジョンがあれば別のコマンドが増える。
      stopRevisionCommandIds: [
        ...new Set(
          commitLog
            .filter(
              (entry) =>
                entry.stopRequested === true && entry.stopReason === null,
            )
            .map((entry) => entry.commandId ?? '<none>'),
        ),
      ],
      operations: [...operations],
      record: childRunOf(terminal),
    };
  } catch (cause) {
    await diagnose(
      cli,
      `modelCalls=${modelCalls} operations=${operations.join(',')} ` +
        `controlKinds=${brokerControlKinds.join(',')}\n` +
        `progress=${progressLines()}`,
    );
    throw cause;
  } finally {
    await cli.close();
  }
}

// 【補足】Broker URL をプロキシに向けて Harness（CLI）を起動する共通ヘルパー。
async function bootHarness() {
  const cli = new HostedHarnessProcess();
  step('harness boot');
  await cli.start(model.baseUrl, {
    extraArgs: [
      '--managed-runtime-broker-url',
      proxyUrl,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  return cli;
}

// FG8d's driver-issued broker calls re-run through the broker proxy so
// the operation log keeps them too; the identity tuple is whatever the
// in-flight dispatch traffic captured from the Harness's own calls.
//
// 日本語
// FG8d でドライバー自身が発行する Broker 呼び出しも Broker プロキシを経由させ、操作ログに残るようにする。
// 識別子の組（harnessSessionId / runtimeSessionId）は、Harness 自身の呼び出しから進行中のディスパッチ通信で
// 取得したもの（brokerIdentity）を使う。
async function brokerRequest(
  pathSuffix: string,
  fields: Record<string, unknown>,
  timeoutMs = 30_000,
): Promise<{ status: number; code: string; body: Record<string, unknown> }> {
  const runtimeSessionId = brokerIdentity.runtimeSessionId;
  assert(
    runtimeSessionId,
    'a dispatch must expose the runtime session identity before any release',
  );
  const response = await fetch(
    new URL(`/internal/runtime-broker/v1${pathSuffix}`, proxyUrl),
    {
      method: 'POST',
      headers: {
        Authorization: 'Bearer hosted-tools-broker-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        protocolVersion: 1,
        requestId: randomUUID(),
        harnessSessionId: brokerIdentity.harnessSessionId ?? current.sessionId,
        runtimeSessionId,
        ...fields,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Refusals are asserted on status+code; a body that does not parse
    // keeps the empty default.
    // 拒否はステータスとコードで検証する。解析できない本文は空の既定値のままにする。
  }
  return {
    status: response.status,
    code: String(parsed['code'] ?? ''),
    body: parsed,
  };
}

// A driver release answers for the background hold only once the
// dispatching turn is done with the Runtime Session. While a foreground
// execution is still active the Broker answers runtime_session_busy ahead
// of the hold (releaseSessionAfterSweep). And the Harness hands the
// Runtime Session back with its own routine release when the turn ends; a
// release that lands while that attempt is in flight joins it and gets its
// answer (runtime_session_held, even for a drain — 0.75 rig, baseline
// cancel-status-unavailable). Neither is the cell these cases gate, so wait
// until every invocation row settled with the background `:process` row
// still live, and the Harness's own release was answered.
//
// 日本語
// ドライバーの release がバックグラウンドの保持（hold）について答えるのは、ディスパッチしたターンが Runtime Session を
// 使い終えた後だけである。フォアグラウンドの実行がまだアクティブな間は、Broker は保持より先に runtime_session_busy を
// 返す（releaseSessionAfterSweep）。また Harness はターン終了時に自身の通常の release で Runtime Session を返却する。
// その試行の最中に届いた release はそれに合流し、同じ応答を受け取る（drain であっても runtime_session_held。
// 0.75 環境、ベースラインの cancel-status-unavailable で観測）。どちらもこれらのケースが検査したい項目ではないので、
// バックグラウンドの `:process` 記録がまだ生きたまま他の実行記録がすべて決着し、かつ Harness 自身の release に
// 応答が返るまで待つ。
async function awaitTurnHandback() {
  await waitUntil(async () => {
    checkProxy();
    checkStoreProxy();
    if (!operationsLog.some((entry) => entry.op === 'release')) return false;
    const rows = (await probe<ProbeState>(current.sessionId, 'state'))
      .executions;
    return (
      rows.some(
        (row) =>
          row.execution_call_id.endsWith(':process') &&
          row.execution_state === 'PREPARED',
      ) &&
      rows
        .filter((row) => !row.execution_call_id.endsWith(':process'))
        .every((row) => row.execution_state === 'SETTLED')
    );
  }, 120_000);
  step('turn handed the Runtime Session back with the background run live');
}

// 【補足】現在の Runtime Session の release を Broker に要求する。drain=true でドレイン（バックグラウンド処理の停止を伴う解放）。
async function brokerRelease(drain: boolean, timeoutMs?: number) {
  return brokerRequest(
    `/tool-sessions/${encodeURIComponent(brokerIdentity.runtimeSessionId!)}:release`,
    drain ? { drain: true } : {},
    timeoutMs,
  );
}

// 【補足】プロデューサーが起動時に書く bg-started.txt が存在するか（＝バックグラウンドプロセスが実際に起動したか）。
function bgStartedFile(): boolean {
  try {
    readFileSync(path.join(current.directory, 'bg-started.txt'), 'utf8');
    return true;
  } catch {
    return false;
  }
}

// FG8g (H4f-c): the public task cancel of a live background Shell or
// Monitor watch. The process holds on its gate, so only the cancel can end
// it: the operation completes from the committed record, the record
// settles cancelled by stop_requested, and the retained key replays.
//
// 日本語
// FG8g（H4f-c）: 実行中のバックグラウンドシェルまたはモニター監視に対する、公開 API のタスクキャンセル。
// プロセスはゲートで待機しているので、終わらせられるのはキャンセルだけである。操作はコミットされた記録から完了し、
// 記録は stop_requested により cancelled として決着し、保持された冪等キーで再送すると同じ結果が再生（replay）される。
// 【補足】api() は Spring の公開 REST（storeUrl）を呼ぶ小さなヘルパー。key を渡すと Idempotency-Key ヘッダーを付ける。
async function api(
  route: string,
  init: { method?: string; key?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(new URL(route, config.storeUrl), {
    method: init.method ?? 'GET',
    headers: {
      'X-Qwen-Tenant-Id': config.tenantId,
      ...(init.key ? { 'Idempotency-Key': init.key } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}

// 【補足】FG8g のケース本体。手順:
// 1. バックグラウンドシェル（またはモニター）を起動し、公開 API の /tasks にその種類のタスクが現れるまで待つ。
// 2. /tasks/<id>/cancel を Idempotency-Key 付きで POST（202 task_cancel）し、操作が completed になるまで待つ。
// 3. DB 記録が cancelled / stop_requested、タスクが cancelled でアクション無しになったことを確認する。
// 4. 同じキーで再送すると、同じ操作 ID・completed・replayed=true が返ることを確認する。
async function runCancelCase() {
  const monitor = current.name.includes('monitor');
  const cli = await bootHarness();
  try {
    execFileSync('mkfifo', [
      path.join(current.directory, monitor ? 'monitor-gate' : 'run-gate'),
    ]);
    const { clientId } = await createSession(cli, config.storeUrl);
    await submitPrompt(cli, clientId, `fg8 ${current.name} launch`);
    step('prompt admitted');
    const sessionRoute = `/v1/agents/sessions/${current.sessionId}`;
    const kind = monitor ? 'monitor' : 'background_shell';
    let task: Record<string, unknown> | undefined;
    await waitUntil(async () => {
      checkProxy();
      const state = await probe<ProbeState>(current.sessionId, 'state');
      const live = monitor
        ? ((state.monitors[0] as { observationSequence?: number })
            ?.observationSequence ?? 0) >= 1
        : state.executions.some(
            (row) =>
              row.execution_call_id.endsWith(':process') &&
              row.execution_state === 'PREPARED',
          );
      if (!live) return false;
      const tasks = await api(`${sessionRoute}/tasks`);
      assert.equal(tasks.status, 200, JSON.stringify(tasks.body));
      task = (tasks.body['data'] as Array<Record<string, unknown>>).find(
        (candidate) => candidate['kind'] === kind,
      );
      return task !== undefined;
    }, 120_000);
    assert.deepEqual(task!['action_capabilities'], ['cancel']);
    step(`${kind} live as ${task!['id']}`);
    const cancelRoute = `${sessionRoute}/tasks/${task!['id']}/cancel`;
    const admitted = await api(cancelRoute, {
      method: 'POST',
      key: `fg8g-${current.name}`,
    });
    assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
    assert.equal(admitted.body['type'], 'task_cancel');
    const operationId = admitted.body['id'] as string;
    let operation: Record<string, unknown> = admitted.body;
    await waitUntil(async () => {
      operation = (await api(`${sessionRoute}/operations/${operationId}`)).body;
      return operation['status'] === 'completed';
    }, 120_000);
    step('cancel completed');
    const state = await probe<ProbeState>(current.sessionId, 'state');
    const record = (monitor ? state.monitors[0] : state.childRuns[0]) as {
      stopReason?: string | null;
      stopRequested?: boolean;
      run?: { state?: string };
    };
    assert.equal(record.run?.state, 'cancelled');
    assert.equal(record.stopReason, 'stop_requested');
    if (!monitor) assert.equal(record.stopRequested, true);
    const settledTask = (await api(`${sessionRoute}/tasks/${task!['id']}`))
      .body;
    assert.equal(settledTask['state'], 'cancelled');
    assert.deepEqual(settledTask['action_capabilities'], []);
    const replay = await api(cancelRoute, {
      method: 'POST',
      key: `fg8g-${current.name}`,
    });
    assert.equal(replay.body['id'], operationId);
    assert.equal(replay.body['status'], 'completed');
    assert.equal(replay.body['replayed'], true);
    return {
      case: current.name,
      taskId: task!['id'],
      operation,
      operations: [...operations],
    };
  } catch (cause) {
    await diagnose(cli, `operations=${operations.join(',')}`);
    throw cause;
  } finally {
    await cli.close();
  }
}

// FG8c — process crashes. The Harness, the managed worker, and the
// background process itself are killed (or stopped) for real, one at a
// time, under a live background run; a Harness restart reloads the Session
// cold from the store under a new writer identity. Crash Sessions run a
// 10 s writer lease: a reload outlives the killed writer without a minute's
// wait, the capture a crashed or closed Session leaves OPEN expires within
// seconds — the fixture tenant admits four active captures, and seven cases
// in a row under a 60 s lease exhausted it on the seventh — and a renewal,
// due at half the lease, still has 5 s of slack on a loaded lane. Crash
// Sessions talk to the store directly: a Harness killed mid-upload must not
// leave the store proxy holding an aborted request.
//
// 日本語
// FG8c — プロセスクラッシュ。Harness、管理対象ワーカー、バックグラウンドプロセス自体を、実行中のバックグラウンド
// 処理のもとで 1 つずつ実際に kill（または停止）する。Harness を再起動すると、新しい writer 識別子のもとで Store から
// セッションをコールドロードする。クラッシュ用セッションは 10 秒の writer リースを使う。これにより、再ロードは
// 1 分待たずに殺された writer のリースを越えられ、クラッシュまたはクローズしたセッションが OPEN のまま残した捕捉も
// 数秒で期限切れになる（フィクスチャのテナントは同時に 4 つの捕捉しか認めず、60 秒リースで 7 ケース連続実行すると
// 7 件目で枯渇した）。また、リースの半分の時点で行う更新にも、負荷の高いレーンで 5 秒の余裕が残る。クラッシュ用
// セッションは Store と直接通信する。アップロード途中で殺された Harness が、中断された要求を Store プロキシに
// 抱えさせたままにしてはならないためである。
const CRASH_LEASE_MS = 10_000;

// 【補足】Java 側プローブの 'runtime' フェーズが返すランタイム関連の DB 状態（バインディング・スロット・
// Runtime Session・実行記録）。loss_evidence / stop_evidence は MySQL の真偽値が数値（0/1）で返ることもあるため
// `number | boolean` になっている。
type RuntimeProbe = {
  bindings: Array<{
    binding_id: string;
    binding_state: string;
    runtime_generation: number;
    loss_evidence: number | boolean;
    stop_evidence: number | boolean;
  }>;
  slots: Array<{ last_generation: number; active_binding_id: string | null }>;
  runtimeSessions: Array<{ runtime_session_id: string; session_state: string }>;
  executions: Array<{
    execution_call_id: string;
    execution_state: string;
    execution_status: string | null;
    runtime_generation: number;
    runtime_session_id: string;
    loss_evidence_id: string | null;
    abandoned: number | boolean;
    result_json: string | null;
  }>;
};

// 【補足】Linux の /proc/<pid>/stat からプロセス状態の 1 文字（R/S/T/Z など）を読む。プロセス名に ')' や空白が
// 含まれうるので、最後の ')' の 2 文字後を状態として取り出す。存在しなければ undefined。
function procState(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(')') + 2];
  } catch {
    return undefined;
  }
}

// 【補足】ゾンビ（Z）や終了済み（X）を除いて、プロセスが生きているかを判定する。
const pidAlive = (pid: number) => {
  const state = procState(pid);
  return state !== undefined && state !== 'Z' && state !== 'X';
};

// 【補足】bg-started.txt に書かれたバックグラウンドプロセスの pid を読み、正の整数であることを確認する。
function bgPid(): number {
  const pid = Number(
    readFileSync(path.join(current.directory, 'bg-started.txt'), 'utf8'),
  );
  assert(Number.isSafeInteger(pid) && pid > 0, `bg pid ${pid}`);
  return pid;
}

// 【補足】クラッシュケースの診断用に、現在の DB 状態（記録・モニター・ランタイム情報）を 1 行の JSON でログ出力して返す。
async function crashSnapshot(label: string) {
  const state = await probe<ProbeState>(current.sessionId, 'state');
  const runtime = await probe<RuntimeProbe>(current.sessionId, 'runtime');
  const snapshot = {
    label,
    record: childRunOf(state) ?? null,
    monitor: state.monitors[0] ?? null,
    bindings: runtime.bindings,
    slots: runtime.slots,
    runtimeSessions: runtime.runtimeSessions,
    executions: runtime.executions,
    fullSegments: fullSegments(state).length,
  };
  console.log(`FG8_CRASH_STATE ${current.name} ${JSON.stringify(snapshot)}`);
  return snapshot;
}

// 【補足】Harness の HTTP API を呼び、ステータスと（解析できれば）JSON 本文を返す。例外は投げず、検証は呼び出し側で行う。
async function harnessJson(
  cli: HostedHarnessProcess,
  method: string,
  route: string,
  clientId?: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await cli.request(route, {
    method,
    headers: {
      ...cli.headers(clientId),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { text };
  }
  return { status: response.status, body: parsed };
}

// 【補足】Harness を SIGKILL し、exit イベントで終了コード null・シグナル SIGKILL を確認して、シグナルの証跡を返す。
async function sigkillHarness(cli: HostedHarnessProcess) {
  const child = cli.child!;
  const pid = child.pid!;
  const exited = new Promise<[number | null, string | null]>((resolve) =>
    child.once('exit', (code, signal) => resolve([code, signal])),
  );
  assert(child.kill('SIGKILL'));
  const [code, signal] = await exited;
  assert.equal(code, null);
  assert.equal(signal, 'SIGKILL');
  step(`harness ${pid} SIGKILLed`);
  return { process: 'harness', pid, signal };
}

// The case's own worker: the JVM's worker children diffed around the
// case's first dispatch — exactly one is new.
// ケース自身のワーカー。ケースの最初のディスパッチの前後で JVM のワーカー子プロセスの差分を取ると、新しいものは
// ちょうど 1 つである。
async function caseWorker(before: number[]): Promise<number> {
  const after = await probe<number[]>(current.sessionId, 'workers');
  const fresh = after.filter((pid) => !before.includes(pid));
  assert.equal(fresh.length, 1, `one new worker: ${before} -> ${after}`);
  return fresh[0];
}

// The case's Session status as the Harness reports it.
// Harness が報告する、ケースのセッション状態。
async function sessionStatus(cli: HostedHarnessProcess, clientId: string) {
  const status = await harnessJson(
    cli,
    'GET',
    `/session/${current.sessionId}/status`,
    clientId,
  );
  assert.equal(status.status, 200, JSON.stringify(status.body));
  return status.body;
}

// Create the Session on a booted Harness and launch the case's background
// run through a launch turn that settles while the run keeps its hold
// (unless the case parks the :start reply, when `settle` is false). The run
// is live once its supervised process announced itself and the `:process`
// row is PREPARED; the turn has settled once the Session reports no active
// prompt.
//
// 日本語
// 起動済みの Harness 上にセッションを作り、起動ターンでケースのバックグラウンド実行を開始する。起動ターンは、
// 実行が保持（hold）を続けている間に決着する（ケースが :start の応答を保留する場合は settle が false で、決着を待たない）。
// 監視下のプロセスが自分の存在を知らせ、`:process` の記録が PREPARED になれば実行は生きている。セッションが
// アクティブな prompt 無しと報告すれば、ターンは決着している。
async function launchCrashRun(cli: HostedHarnessProcess, settle: boolean) {
  const workersBefore = await probe<number[]>(current.sessionId, 'workers');
  const monitor = current.name === 'monitor-worker-kill';
  if (current.name !== 'harness-kill-capture') {
    execFileSync('mkfifo', [
      path.join(current.directory, monitor ? 'monitor-gate' : 'run-gate'),
    ]);
  }
  const { clientId } = await createSession(
    cli,
    config.storeUrl,
    CRASH_LEASE_MS,
  );
  const promptId = await submitPrompt(
    cli,
    clientId,
    `fg8c ${current.name} launch`,
  );
  step('prompt admitted');
  await waitUntil(async () => {
    checkProxy();
    checkStoreProxy();
    if (!bgStartedFile()) return false;
    const state = await probe<ProbeState>(current.sessionId, 'state');
    return state.executions.some(
      (row) =>
        row.execution_call_id.endsWith(':process') &&
        row.execution_state === 'PREPARED',
    );
  }, 120_000);
  step('run live');
  if (settle) {
    await waitUntil(async () => {
      checkProxy();
      if ((await sessionStatus(cli, clientId))['hasActivePrompt'] !== false)
        return false;
      if (!monitor) return true;
      // The watch committed its observation before the case faults it.
      // ケースが障害を入れる前に、監視が観測をコミットしていること。
      const watch = (await probe<ProbeState>(current.sessionId, 'state'))
        .monitors[0] as { observationSequence?: number } | undefined;
      return (watch?.observationSequence ?? 0) >= 1;
    }, 120_000);
    step('launch turn settled, run still live');
  }
  const worker = await caseWorker(workersBefore);
  return { clientId, promptId, worker };
}

// The cold reload on a fresh Harness, under its own writer identity. The
// killed writer's lease runs from its last renewal, which the store can
// commit just after the kill, so the one 409 that heals on its own — the
// writer conflict — is retried until the lease lapses; any other answer is
// the reload's.
//
// 日本語
// 新しい Harness 上で、自身の writer 識別子のもとで行うコールド再ロード。殺された writer のリースは最後の更新から
// 数えられ、その更新は kill の直後に Store でコミットされることもある。そのため、時間経過で自然に解消する唯一の
// 409（writer の競合）はリースが切れるまで再試行する。それ以外の応答は再ロードの結果としてそのまま返す。
async function reloadSession(cli: HostedHarnessProcess) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const loaded = await harnessJson(
      cli,
      'POST',
      `/session/${current.sessionId}/load`,
      undefined,
      sessionBody(cli, config.storeUrl, CRASH_LEASE_MS),
    );
    step(`reload -> ${loaded.status} ${JSON.stringify(loaded.body)}`);
    if (
      loaded.status !== 409 ||
      loaded.body['code'] !== 'managed_session_writer_conflict' ||
      Date.now() >= deadline
    ) {
      return loaded;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

// DELETE /session — the close whose drain arm releases every hold the
// Session knows of, live or restored.
//
// 日本語
// DELETE /session — ドレイン付きのクローズで、セッションが知っているすべての保持（実行中のものも復元されたものも）を
// 解放する。
// 【補足】クローズ中に Broker へ送られた release の一覧（対象 Runtime Session・drain 指定・応答）も返す。
async function closeCrashSession(cli: HostedHarnessProcess, clientId: string) {
  const at = brokerAnswers.length;
  const closed = await harnessJson(
    cli,
    'DELETE',
    `/session/${current.sessionId}`,
    clientId,
  );
  step(`close -> ${closed.status}`);
  return {
    status: closed.status,
    releases: brokerAnswers
      .slice(at)
      .filter((answer) => answer.op === 'release')
      .map(({ runtimeSessionId, drain, status, code }) => ({
        runtimeSessionId,
        drain,
        status,
        code,
      })),
  };
}

// 【補足】ワーカープロセスを SIGKILL し、消えるまで待ってシグナルの証跡を追加する。
async function sigkillWorker(worker: number, signals: unknown[]) {
  process.kill(worker, 'SIGKILL');
  await waitUntil(() => !pidAlive(worker), 10_000);
  signals.push({ process: 'worker', pid: worker, signal: 'SIGKILL' });
  step(`worker ${worker} SIGKILLed`);
}

// 【補足】FG8c（プロセスクラッシュ）のケース本体。結果は report に集め、Java 側が DB と照合する。
// - harness-kill-dispatch: Broker がコミットした :start の応答を保留したまま Harness を殺す。
// - harness-kill-capture: 捕捉の途中（3 セグメントコミット済み）で Harness を殺す。
//   どちらもリース切れを待って新しい Harness で再ロードし、成功すればクローズ（ドレイン）でバックグラウンドを止める。
// - worker-kill / generation-remint: ワーカーを殺す。generation-remint ではその後 2 回の prompt でランタイムを
//   要求し、1 回目は死んだワーカー、2 回目は失われた世代（generation）に当たることを Broker 応答で記録する。
// - worker-stop: ワーカーを SIGSTOP し、停止中の通常 release の応答と状態を記録してから SIGCONT で再開する。
// - process-kill: バックグラウンドプロセス自体を殺し、実行が決着することを確認する。
// - monitor-worker-kill: モニター監視中にワーカーを殺し、アイドル停止が recovery_blocked で止まることを確認する。
async function runCrashCase() {
  const name = current.name;
  const report: Record<string, unknown> = { case: name };
  const signals: Array<Record<string, unknown>> = [];
  report['signals'] = signals;
  const harnesses: HostedHarnessProcess[] = [];
  let bg: number | undefined;
  let stoppedWorker: number | undefined;
  try {
    // harness-kill-dispatch parks the committed :start reply, so its launch
    // turn never learns the run started and never settles.
    // harness-kill-dispatch はコミット済みの :start 応答を保留するので、起動ターンは実行が始まったことを知らず、決着しない。
    if (name === 'harness-kill-dispatch') holdCommittedStart = true;
    const first = await bootHarness();
    harnesses.push(first);
    const launched = {
      cli: first,
      ...(await launchCrashRun(first, name !== 'harness-kill-dispatch')),
    };
    bg = bgPid();
    report['promptId'] = launched.promptId;
    if (name === 'harness-kill-dispatch' || name === 'harness-kill-capture') {
      if (name === 'harness-kill-dispatch') {
        // The broker writes the row and starts the process before it
        // answers, so the parked reply can trail the live run.
        // Broker は応答する前に記録を書いてプロセスを起動するので、保留された応答は実行の開始より後になりうる。
        await waitUntil(() => committedStartHeld, 30_000);
      } else {
        // Mid-capture is a state: three full segments committed, the paced
        // producer still appending.
        // 「捕捉の途中」は状態で表す。完全なセグメントが 3 つコミット済みで、一定間隔のプロデューサーがまだ追記中。
        await waitUntil(async () => {
          const state = await probe<ProbeState>(current.sessionId, 'state');
          return fullSegments(state).length >= 3;
        }, 60_000);
      }
      signals.push(await sigkillHarness(launched.cli));
      releaseCommittedStarts();
      report['committedStartDropped'] = committedStartHeld;
      // The killed writer's lease must lapse before another writer may
      // open (the reload retries a writer conflict until it has).
      // 別の writer が開けるようになる前に、殺された writer のリースが切れなければならない（再ロードは、切れるまで
      // writer の競合を再試行する）。
      await new Promise((resolve) => setTimeout(resolve, CRASH_LEASE_MS + 200));
      const at = brokerAnswers.length;
      const cli = await bootHarness();
      harnesses.push(cli);
      const loaded = await reloadSession(cli);
      // Once another writer opened, the dead one is fenced: any commit it
      // still had in flight has landed or been refused, so this count is
      // the capture's last.
      // 別の writer が開いた時点で、死んだ writer はフェンスされる。送信中だったコミットはすべて反映済みか拒否済みなので、
      // この数が捕捉の最終値になる。
      report['segmentsAtReload'] = (
        await crashSnapshot('after-reload')
      ).fullSegments;
      report['reload'] = {
        status: loaded.status,
        code: loaded.body['code'] ?? null,
        reason: loaded.body['reason'] ?? null,
      };
      report['reloadOps'] = brokerAnswers
        .slice(at)
        .map(({ op, status, code }) => ({ op, status, code }));
      report['bgAliveAfterReload'] = pidAlive(bg);
      if (loaded.status === 200) {
        report['close'] = await closeCrashSession(
          cli,
          loaded.body['clientId'] as string,
        );
        // The restored drain's stop is the only thing that may end the run.
        // 実行を終わらせてよいのは、復元されたドレインによる停止だけである。
        await waitUntil(() => !pidAlive(bg!), 30_000).catch(() => undefined);
        report['bgAliveAfterClose'] = pidAlive(bg);
      }
    } else if (name === 'worker-kill' || name === 'generation-remint') {
      await sigkillWorker(launched.worker, signals);
      await crashSnapshot('after-kill');
      if (name === 'generation-remint') {
        // Two ordinary prompts after the loss, each reaching for the
        // Runtime with a foreground Shell: the first finds the dead worker,
        // the second the lost generation.
        // 喪失後に通常の prompt を 2 回送り、それぞれフォアグラウンドのシェルでランタイムを要求する。1 回目は死んだ
        // ワーカーに、2 回目は失われた世代に当たる。
        const attempts = [];
        for (const attempt of [1, 2]) {
          const at = brokerAnswers.length;
          foregroundNext = true;
          await submitPrompt(
            launched.cli,
            launched.clientId,
            `fg8c ${name} post-crash ${attempt}`,
          );
          await waitUntil(
            async () =>
              (await sessionStatus(launched.cli, launched.clientId))[
                'hasActivePrompt'
              ] === false,
            120_000,
          );
          attempts.push(
            brokerAnswers
              .slice(at)
              .map(({ op, status, code }) => ({ op, status, code })),
          );
        }
        report['postCrash'] = attempts;
      }
      report['close'] = await closeCrashSession(
        launched.cli,
        launched.clientId,
      );
    } else if (name === 'worker-stop') {
      process.kill(launched.worker, 'SIGSTOP');
      stoppedWorker = launched.worker;
      await waitUntil(() => procState(launched.worker) === 'T', 5_000);
      signals.push({
        process: 'worker',
        pid: launched.worker,
        signal: 'SIGSTOP',
      });
      step('worker SIGSTOPped');
      // The uncertainty window: a release sweep's status read against the
      // stopped worker runs into the broker's 30 s worker-request bound.
      // 不確定な時間帯: release の掃き出し（sweep）が停止中のワーカーに status を読みに行くと、Broker の
      // ワーカー要求の上限（30 秒）に達する。
      const started = Date.now();
      const held = await brokerRelease(false, 90_000);
      report['stoppedRelease'] = {
        status: held.status,
        code: held.code,
        elapsedMs: Date.now() - started,
      };
      step(`routine release while stopped -> ${held.status} ${held.code}`);
      const during = await crashSnapshot('while-stopped');
      report['whileStopped'] = {
        recordState: during.record?.run?.state ?? null,
        stopReason: during.record?.stopReason ?? null,
        processRow: during.executions.find((row) =>
          row.execution_call_id.endsWith(':process'),
        )?.execution_state,
        bindingStates: during.bindings.map((row) => row.binding_state),
      };
      process.kill(launched.worker, 'SIGCONT');
      await waitUntil(() => procState(launched.worker) !== 'T', 5_000);
      stoppedWorker = undefined;
      signals.push({
        process: 'worker',
        pid: launched.worker,
        signal: 'SIGCONT',
      });
      step('worker SIGCONTed');
      await releaseFifo(current.directory, 'run-gate');
      await waitUntil(async () => {
        checkStoreProxy();
        const record = childRunOf(
          await probe<ProbeState>(current.sessionId, 'state'),
        );
        return record?.run?.state === 'settled';
      }, 120_000);
      step('resumed run settled');
      report['close'] = await closeCrashSession(
        launched.cli,
        launched.clientId,
      );
    } else if (name === 'process-kill') {
      process.kill(bg, 'SIGKILL');
      await waitUntil(() => !pidAlive(bg!), 10_000);
      signals.push({ process: 'background', pid: bg, signal: 'SIGKILL' });
      step('background process SIGKILLed');
      await waitUntil(async () => {
        checkStoreProxy();
        const record = childRunOf(
          await probe<ProbeState>(current.sessionId, 'state'),
        );
        return record?.run?.state === 'settled';
      }, 120_000);
      step('killed run settled');
      report['close'] = await closeCrashSession(
        launched.cli,
        launched.clientId,
      );
    } else {
      assert.equal(name, 'monitor-worker-kill');
      // The idle window must still be open at the kill, or the stop would
      // meet a live worker and settle honestly — a case that never faulted.
      // kill の時点でアイドルウィンドウはまだ開いていなければならない。そうでないと停止は生きたワーカーに当たって
      // 正常に決着してしまい、障害が一度も入らなかったケースになる。
      const watch = (await probe<ProbeState>(current.sessionId, 'state'))
        .monitors[0] as
        | { run?: { state?: string }; stopReason?: string | null }
        | undefined;
      assert.equal(
        watch?.run?.state,
        'running',
        'the watch is live at the kill',
      );
      assert.equal(watch?.stopReason, null);
      await sigkillWorker(launched.worker, signals);
      // The watch is silent past its observation, so its idle window ends
      // it — and that auto-stop must ask the worker the Runtime lost.
      // 監視は観測の後は無音なので、アイドルウィンドウがそれを終わらせる。その自動停止は、ランタイムが失った
      // ワーカーに問い合わせなければならない（その結果、記録は recovery_blocked で止まる）。
      await waitUntil(async () => {
        const watch = (await probe<ProbeState>(current.sessionId, 'state'))
          .monitors[0] as { run?: { state?: string } } | undefined;
        return watch?.run?.state === 'recovery_blocked';
      }, 120_000).catch((cause) => {
        throw new Error(
          'the watch never parked after its idle stop met the lost worker',
          { cause },
        );
      });
      step('watch parked');
      report['close'] = await closeCrashSession(
        launched.cli,
        launched.clientId,
      );
    }
    report['monitorStops'] = brokerAnswers
      .filter((answer) => answer.kind === 'monitor-stop')
      .map(({ status, code }) => ({ status, code }));
    report['starts'] = brokerAnswers.filter(
      (answer) => answer.op === 'start',
    ).length;
    report['modelCalls'] = modelCalls;
    checkProxy();
    checkStoreProxy();
    return report;
  } catch (cause) {
    await diagnose(
      harnesses.at(-1) ?? new HostedHarnessProcess(),
      `modelCalls=${modelCalls} signals=${JSON.stringify(signals)}\n` +
        `answers=${JSON.stringify(brokerAnswers)}`,
    );
    throw cause;
  } finally {
    releaseCommittedStarts();
    if (stoppedWorker !== undefined) {
      try {
        process.kill(stoppedWorker, 'SIGCONT');
      } catch {
        // already gone
        // すでに存在しない。
      }
    }
    for (const cli of harnesses) await cli.close();
    // The case owns its physical leftovers: a refused reload or a killed
    // worker leaves the background process running, and nothing in
    // production reaps it in this topology.
    // ケースは自分が残した物理的な後始末に責任を持つ。再ロードが拒否されたりワーカーが殺されたりすると、
    // バックグラウンドプロセスは動き続け、この構成では本番のどの仕組みもそれを回収しない。
    if (bg === undefined && bgStartedFile()) bg = bgPid();
    if (bg !== undefined && pidAlive(bg)) {
      try {
        process.kill(bg, 'SIGKILL');
      } catch {
        // already gone
        // すでに存在しない。
      }
    }
  }
}

// 【補足】メイン処理: ケースを 1 つずつ実行する。各ケースの前に、すべての仕掛け・カウンタ・ログをリセットして
// 前のケースの状態が混ざらないようにし、config.letter に応じたケース関数を呼ぶ。最後に結果ファイルを書き、
// レターごとのセンチネル文字列を出力する。
try {
  const reports = [];
  for (current of config.cases) {
    caseStart = Date.now();
    modelCalls = 0;
    operations.length = 0;
    operationsLog.length = 0;
    holdSegments = false;
    heldSegments = 0;
    segmentReleaseBudget = 0;
    droppedCommits = 0;
    droppedOps = 0;
    dropNextStart = false;
    dropNextMonitorStop = false;
    brokerDropped = 0;
    brokerStartedForwards = 0;
    brokerMonitorStopForwards = 0;
    brokerStartAttempts = 0;
    brokerStartFailures = 0;
    holdNextStart = false;
    heldStartArrived = false;
    pausedBrokerControls = false;
    brokerControlKinds.length = 0;
    brokerIdentity.harnessSessionId = undefined;
    brokerIdentity.runtimeSessionId = undefined;
    dropNextPagePublish = false;
    droppedPagePublishes = 0;
    dropCommitOps.clear();
    dropNextStopRevision = false;
    // Per-case like every arm above: a drop the previous case witnessed
    // must not read as this case's (FG8a's capture-commit drop would
    // otherwise surface in observation-advance-reply's droppedCommitOps).
    // 上の各仕掛けと同様にケースごとにリセットする。前のケースで観測した破棄を、このケースのものと読んではならない
    // （さもないと FG8a の capture-commit の破棄が、observation-advance-reply の droppedCommitOps に現れてしまう）。
    commitLog.length = 0;
    heldControlLog.length = 0;
    brokerAnswers.length = 0;
    holdCommittedStart = false;
    committedStartHeld = false;
    foregroundNext = false;
    if (config.letter === 'fg8a') {
      reports.push(await runReplyLossCase());
    } else if (config.letter === 'fg8b') {
      reports.push(await runStoreFailureCase());
    } else if (config.letter === 'fg8d') {
      reports.push(await runCancelDrainCase());
    } else if (config.letter === 'fg8c') {
      reports.push(await runCrashCase());
    } else if (config.letter === 'fg8f') {
      reports.push(await runPublishCase());
    } else if (config.letter === 'fg8g') {
      reports.push(await runCancelCase());
    } else {
      const surface = current.name.startsWith('public') ? 'public' : 'web';
      reports.push(await runStreamCase(surface));
    }
    console.log(`FG8_CASE_OK ${current.name}`);
  }
  checkProxy();
  checkStoreProxy();
  await writeFile(config.resultFile, JSON.stringify(reports));
  console.log(
    config.letter === 'fg8f'
      ? 'FG8_OUTPUT_DELIVERY_OK'
      : config.letter === 'fg8a'
        ? 'FG8_REPLY_LOSS_OK'
        : config.letter === 'fg8b'
          ? 'FG8_STORE_FAILURE_OK'
          : config.letter === 'fg8d'
            ? 'FG8_CANCEL_DRAIN_OK'
            : config.letter === 'fg8g'
              ? 'FG8_TASK_CANCEL_OK'
              : config.letter === 'fg8c'
                ? 'FG8_PROCESS_CRASH_OK'
                : 'FG8_STREAM_GAPS_OK',
  );
} catch (cause) {
  console.error('FG8 failed at', current?.name, cause);
  throw cause;
} finally {
  await model.close();
  brokerProxy.closeAllConnections();
  storeProxy.closeAllConnections();
  await new Promise<void>((resolve) => brokerProxy.close(() => resolve()));
  await new Promise<void>((resolve) => storeProxy.close(() => resolve()));
}
