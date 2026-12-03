/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ワークスペースのツールターン総合ゲートのドライバースクリプト（最も広範なシナリオ）。
// HostedWorkspaceToolTurnIT.packagedHarnessUsesSavedWorkspacesThroughRealBrokerWorkerAndSqlStore()（Java）が
// runDriver(["alpha","beta","shell","storage-failure","raw-reply-loss","cancel"], "workspace-tool-turn") で起動する。
// sessions の index 0・1 はファイル系プロファイル（hosted-workspace-files/1）、index 2〜5 はシェル付きプロファイル
// （hosted-workspace-shell/1）で、それぞれ次を検証する:
// - index 0/1: ランタイム予熱（warm）と推論の並行、write_file/read_file/edit の実行と再生、シェル拒否、Java 側からの
//   コールドロード、不正な絶対パスの拒否と修正、同一ワークスペースの 2 つ目のセッション、ファイル履歴（スナップショット）
//   と rewind（巻き戻し）の衝突検出・冪等性。index 1 では Broker の状態応答を失わせた「結果不明の書き込み」で回復待ちになること。
// - index 2: 100 MiB のシェル出力（プレビューは切り詰め、全量は保存）、Java コールドロード、封印（seal）破損時の拒否、
//   Harness プロセス再起動後の復元、start 応答喪失。
// - index 3: 出力コンテンツ保存の失敗（storage）、index 4: 出力パブリッシャーへの書き込み応答喪失（raw）、
//   index 5: 実行中シェルのキャンセル。いずれも副作用（shell-once.txt への追記）は 1 回だけ。
// 構成: daemon →（Broker 用 proxy / ストア用 storeProxy / シェル出力パブリッシャー用 publisherRelay）→ Spring。
// 最後に、保持されたシェル出力の期待値を config.resultFile に書き、Java 側が hosted-shell-result-reader.ts で読み直して照合する。
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile, access } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIHandler,
} from '../fake-openai-server.js';
import { HostedHarnessProcess, waitUntil } from './hosted-harness-process.js';
import { relayUpstream } from './hosted-relay-headers.js';
import { quotePosix } from './hosted-shell-quote.js';

const config = JSON.parse(await readFile(process.argv[2], 'utf8')) as {
  tenantId: string;
  storeUrl: string;
  brokerUrl: string;
  resultFile: string;
  coldLoadUrl: string;
  secondarySessionId: string;
  sessions: Array<{
    sessionId: string;
    workspaceId: string;
    directory: string;
    toolProfile: string;
  }>;
};
// 【補足】ドライバー全体の状態:
// - starts: Broker の :start 要求 URL ごとの回数（実行がそれぞれ 1 回だけ開始されたことの確認。最終的に 21 件）。
// - warmGate/releaseWarm/warmPending: 最初の runtimes:warm 要求を止めておくための Promise（手動で resolve する）。
//   推論（TEXT_ONLY）が warm の完了を待たずに進むこと＝並行に行われることを確認する。
// - loseStatus: true なら :start と GET（状態取得）に 409 runtime_broker_execution_unknown を返す（結果不明を作る）。
// - droppedStart: 最初の :start の応答を捨てたか（start 応答喪失の再試行を検証）。
// - shellFault: シェルのケース別障害（storage = 出力コンテンツ公開を 503 にする、raw = パブリッシャー書き込み応答を捨てる）。
// - publisherTarget / rawWrites / rawReplyDropped: パブリッシャー中継の本来の宛先、書き込み（ID:ストリーム:オフセット）ごとの回数、応答を捨てたか。
// - durableReceipts: コミットされた tool.receipt イベント（推論より前に永続化されたかの確認用）。
// - shellExpected: Java 側のリーダーに渡すシェル出力の期待値。captureDiagnostics: 出力マニフェストの要約（失敗時の診断用）。
const starts = new Map<string, number>();
let releaseWarm!: () => void;
const warmGate = new Promise<void>((resolve) => {
  releaseWarm = resolve;
});
let warmPending = false;
let loseStatus = false;
let droppedStart = false;
let shellProfile = false;
let shellFault: 'storage' | 'raw' | undefined;
let publisherTarget = '';
let rawReplyDropped = false;
const rawWrites = new Map<string, number>();
const durableReceipts: Array<Record<string, unknown>> = [];
const shellExpected: Array<Record<string, unknown>> = [];
const captureDiagnostics: unknown[] = [];
async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}
async function bytes(req: import('node:http').IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}
// 【補足】シェル出力パブリッシャー（Broker のワーカーが出力を書き込む先）の中継。raw ケースで、Broker への
// :publisher 登録時に URL をこの中継に差し替える。最初に成功した write 操作の応答だけを捨て（接続切断）、
// ワーカーの再試行が同じオフセットを二重に書かない（rawWrites が全て 1）ことを後で確認する。
const publisherRelay = createServer(async (req, res) => {
  try {
    const payload = await bytes(req);
    const body = JSON.parse(payload.toString());
    const response = await fetch(publisherTarget, {
      method: 'POST',
      headers: {
        Authorization: req.headers.authorization!,
        'Content-Type': 'application/json',
      },
      body: payload,
      signal: AbortSignal.timeout(30000),
    });
    const output = await response.text();
    if (body.operation === 'write') {
      const key = `${body.executionCallId}:${body.stream}:${body.offset}`;
      rawWrites.set(key, (rawWrites.get(key) ?? 0) + 1);
      if (!rawReplyDropped && response.ok) {
        rawReplyDropped = true;
        res.destroy();
        return;
      }
    }
    res.writeHead(response.status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(output);
  } catch (cause) {
    res.writeHead(503);
    res.end(String(cause));
  }
});
const publisherRelayUrl = await listen(publisherRelay);
// 【補足】ストア用プロキシ。storage ケースでは出力コンテンツ（managed-tool-result-content）の公開を 503 で失敗させる。
// それ以外は必要なヘッダー（テナント・ライタートークン・読み取り可能なストレージ版数）だけを付けて転送し、
// マニフェスト公開の要約と、コミットに含まれる tool.receipt を記録する。
const storeProxy = createServer(async (req, res) => {
  try {
    const payload = await bytes(req);
    const body = payload.length ? JSON.parse(payload.toString()) : undefined;
    if (
      shellFault === 'storage' &&
      req.url?.endsWith('/tool-results:publish') &&
      body.kind === 'managed-tool-result-content'
    ) {
      res.writeHead(503, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          error: {
            code: 'injected_storage_failure',
            message: 'injected failure',
          },
        }),
      );
      return;
    }
    const response = await fetch(new URL(req.url!, config.storeUrl), {
      method: req.method,
      headers: {
        'Content-Type': 'application/json',
        'X-Qwen-Tenant-Id': String(req.headers['x-qwen-tenant-id']),
        'X-Qwen-Managed-Writer-Token': String(
          req.headers['x-qwen-managed-writer-token'],
        ),
        ...(req.headers['x-qwen-managed-max-readable-storage-version']
          ? {
              'X-Qwen-Managed-Max-Readable-Storage-Version': String(
                req.headers['x-qwen-managed-max-readable-storage-version'],
              ),
            }
          : {}),
      },
      ...(payload.length ? { body: payload } : {}),
      signal: AbortSignal.timeout(30000),
    });
    const output = Buffer.from(await response.arrayBuffer());
    if (
      response.ok &&
      req.url?.endsWith('/tool-results:publish') &&
      body.kind === 'managed-tool-result-manifest'
    ) {
      const manifest = JSON.parse(
        Buffer.from(body.bytesBase64, 'base64').toString(),
      );
      captureDiagnostics.push({
        sessionId: manifest.sessionId,
        executionStatus: manifest.executionStatus,
        captureStatus: manifest.captureStatus,
        captureReason: manifest.captureReason,
        contents: manifest.contents.map(
          (stream: {
            streamId: string;
            byteLength: number;
            state: string;
          }) => ({
            streamId: stream.streamId,
            byteLength: stream.byteLength,
            state: stream.state,
          }),
        ),
      });
    }
    if (
      response.ok &&
      (req.url?.endsWith('/transactions:commit') ||
        req.url?.endsWith('/transactions:commit-v2'))
    ) {
      for (const line of Buffer.from(body.recordBytesBase64, 'base64')
        .toString()
        .trim()
        .split('\n')) {
        const record = JSON.parse(line);
        if (record.managedSession?.kind === 'tool.receipt')
          durableReceipts.push(record.managedSession);
      }
    }
    relayUpstream(res, response, output);
  } catch (cause) {
    res.writeHead(503);
    res.end(String(cause));
  }
});
const storeProxyUrl = await listen(storeProxy);
// 【補足】Broker 用プロキシ。warm は warmGate で止め、raw ケースでは :publisher 登録の URL を差し替え、:start の回数を数える。
// 最初の :start（droppedStart が false の間）は転送後に応答を捨てる（Broker 側では開始済み＝応答喪失）。
// loseStatus 中は start/状態取得に「実行不明」の 409 を返す。
const proxy = createServer(async (req, res) => {
  try {
    if (req.url?.endsWith('/runtimes:warm')) {
      warmPending = true;
      await warmGate;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    let body = Buffer.concat(chunks);
    if (shellFault === 'raw' && req.url?.endsWith(':publisher')) {
      const registration = JSON.parse(body.toString());
      publisherTarget = registration.publisher.url;
      registration.publisher.url =
        publisherRelayUrl + '/internal/hosted-shell-publisher/v1';
      body = Buffer.from(JSON.stringify(registration));
    }
    const isStart = req.url?.endsWith(':start');
    if (isStart) starts.set(req.url!, (starts.get(req.url!) ?? 0) + 1);
    const response = await fetch(new URL(req.url!, config.brokerUrl), {
      method: req.method,
      headers: {
        Authorization: 'Bearer hosted-tools-broker-token',
        'Content-Type': 'application/json',
      },
      ...(body.length ? { body } : {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok)
      console.error(`Broker ${req.url}: ${response.status} ${text}`);
    if (isStart && !droppedStart) {
      droppedStart = true;
      res.destroy();
      return;
    }
    if (loseStatus && (isStart || req.method === 'GET')) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'runtime_broker_execution_unknown' }));
    } else {
      res.writeHead(response.status, { 'Content-Type': 'application/json' });
      res.end(text);
    }
  } catch (cause) {
    res.writeHead(503);
    res.end(String(cause));
  }
});
await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
const address = proxy.address();
assert(address && typeof address !== 'string');
// 【補足】current は現在のプロンプト文字列（＝シナリオ名）。フェイクモデルはこれで応答を切り替える。
let current = 'TEXT_ONLY';
let modelCalls = 0;
const modelReply: FakeOpenAIHandler = ({ body }) => {
  modelCalls++;
  const tools = body['tools'] as Array<{ function: { name: string } }>;
  // Since H4b, a depth-0 Shell-lane Session whose child kind gate is on
  // advertises the Agent tool beside the Shell vocabulary, since H4d-b the
  // parent form of send_message beside it, since the H4e-b1 enablement
  // the lead's team tools with them, since H4e-b3a their shutdown
  // request, and since #13803 (K4) the Workflow tool — its own kind
  // reader gates the advertisement, so a child Session still hides it.
  //
  // 日本語
  // H4b 以降、子種別ゲートが有効な深さ 0 のシェル系 Session は、シェル系ツール群の横に Agent ツールを公開する。
  // H4d-b 以降はその横に親側の send_message、H4e-b1 の有効化以降はリーダーのチーム系ツール、H4e-b3a 以降はその
  // シャットダウン要求、#13803（K4）以降は Workflow ツールも公開する — Workflow は独自の種別リーダーが公開を制御するので、
  // 子 Session では依然として隠される。
  // 【補足】毎回のモデル要求で、プロファイルに応じた公開ツール一覧が期待どおりであることを確認している。
  assert.deepEqual(
    tools.map((tool) => tool.function.name).sort(),
    [
      ...(shellProfile ? ['agent'] : []),
      'ask_user_question',
      'edit',
      'glob',
      'read_file',
      ...(shellProfile
        ? [
            'request_shutdown',
            'run_shell_command',
            'send_message',
            'task_create',
            'task_list',
            'task_update',
            'team_create',
            'team_delete',
            'todo_write',
            'workflow',
          ]
        : []),
      'web_fetch',
      'write_file',
    ].sort(),
  );
  const messages = body['messages'] as Array<{
    role: string;
    content: unknown;
    tool_call_id?: string;
    tool_calls?: Array<{
      id: string;
      function: { name: string; arguments: string };
    }>;
  }>;
  // 【補足】現在のシナリオ名を含む最後の user メッセージ以降の tool メッセージ（ツール結果）を数え、
  // ターン内のどの段階か（初回 / ツール結果受領後）を判定する。以下、シナリオ別の応答:
  // - SHELL_*（SHELL_REFUSAL 以外）: 初回は Node スクリプトを実行する run_shell_command。SHELL_LARGE は 100 MiB の
  //   stdout と末尾マーカー、SHELL_CANCEL は無限に出力し続ける、*RELOADED/RESTARTED は shell-reloaded.txt に追記。
  //   結果受領後は、続きの推論が許されるのは成功ケースだけで、tool.receipt が推論より前に永続化されていること、
  //   大きな出力はプレビューが切り詰められ 64 KiB 未満であること（「全文を保存した」等の案内を含まない）を確認する。
  // - HISTORY_FILES: write_file 2 つ → edit 1 つ（ファイル履歴の対象を作る）。
  // - RUN_TOOLS_*: write_file → read_file + edit。結果の順序・内容と、edit 呼び出しの引数が履歴上で変わらないことを確認。
  //   reasoning（思考内容）を返し、それが session_update に漏れないことを呼び出し側で確認する。
  // - INVALID_FILE_PATH: 絶対パスの read_file（拒否される）と兄弟の write_file（未実行になる）→ 修正版の write_file。
  //   拒否メッセージがモデル提供の絶対パスをそのまま返さないことも確認する。
  // - HISTORY_AFTER_INVALID / HISTORY_CHECK: reload 後の履歴で、ツール呼び出しと結果が対になっていることを確認する。
  // - SECOND_SESSION_FILE: 同じワークスペースの別セッションから corrected.txt が読めること。
  // - SHELL_REFUSAL: ファイル系プロファイルでのシェル要求（拒否されてターンがエラーになる）。
  // - UNKNOWN_WRITE: loseStatus 中の write_file（結果不明でブロックされる）。
  const lastPrompt = messages.findLastIndex(
    (message) =>
      message.role === 'user' &&
      JSON.stringify(message.content).includes(current),
  );
  assert(lastPrompt >= 0);
  const receipts = messages
    .slice(lastPrompt + 1)
    .filter((message) => message.role === 'tool');
  if (current.startsWith('SHELL_') && current !== 'SHELL_REFUSAL') {
    const reloaded =
      current === 'SHELL_RELOADED' || current === 'SHELL_RESTARTED';
    const callId =
      current === 'SHELL_RESTARTED'
        ? 'shell-restarted-proof'
        : reloaded
          ? 'shell-reloaded-proof'
          : 'shell-proof';
    if (!receipts.length) {
      const producer = reloaded
        ? "require('fs').appendFileSync('shell-reloaded.txt','x'); console.log('RELOADED_OK');"
        : current === 'SHELL_CANCEL'
          ? "require('fs').appendFileSync('shell-once.txt','x'); setInterval(()=>process.stdout.write('running\\n'),20);"
          : "require('fs').appendFileSync('shell-once.txt','x'); (async()=>{await new Promise(r=>process.stdout.write(process.cwd()+'\\n',r)); const b=Buffer.alloc(1024*1024,0x91); for(let i=0;i<100;i++) await new Promise(r=>process.stdout.write(b,r)); await new Promise(r=>process.stdout.write('stdout-tail\\0',r)); process.stderr.write('stderr-tail\\0');})().catch(e=>{console.error(e);process.exitCode=1});";
      return {
        toolCalls: [
          fakeToolCall(
            'run_shell_command',
            {
              command: `${quotePosix(process.execPath)} -e ${quotePosix(producer)}`,
              timeout: 180000,
            },
            callId,
          ),
        ],
      };
    }
    assert(
      current === 'SHELL_LARGE' || reloaded,
      'A failed/cancelled Shell started another inference',
    );
    assert.equal(receipts.length, 1);
    assert(
      durableReceipts.some(
        (receipt) =>
          (receipt['sessionKey'] as { sessionId: string }).sessionId ===
            sessionId &&
          !!(receipt['payload'] as Record<string, unknown>)['resultRef'],
      ),
      'Inference preceded durable admission',
    );
    assert.equal(receipts[0].tool_call_id, callId);
    if (reloaded) {
      assert.match(JSON.stringify(receipts[0].content), /RELOADED_OK/);
      return { content: 'SHELL_DONE' };
    }
    assert.match(
      JSON.stringify(receipts[0].content),
      /Shell execution: success.*Output preview is truncated/s,
    );
    assert.doesNotMatch(
      JSON.stringify(receipts[0].content),
      /full output has been saved to|use the read_file tool with the absolute file path/,
    );
    assert(Buffer.byteLength(JSON.stringify(receipts[0].content)) < 64 * 1024);
    return { content: 'SHELL_DONE' };
  }
  if (current === 'HISTORY_FILES') {
    if (!receipts.length)
      return {
        toolCalls: [
          fakeToolCall(
            'write_file',
            { file_path: 'history-existing.txt', content: 'middle' },
            'history-existing',
          ),
          fakeToolCall(
            'write_file',
            { file_path: 'history-new.txt', content: 'created' },
            'history-new',
          ),
        ],
      };
    if (receipts.length === 2)
      return {
        toolCalls: [
          fakeToolCall(
            'edit',
            {
              file_path: 'history-existing.txt',
              old_string: 'middle',
              new_string: 'final',
            },
            'history-edit',
          ),
        ],
      };
    assert.equal(receipts.length, 3);
    return { content: 'HISTORY_FILES_DONE' };
  }
  if (current.startsWith('RUN_TOOLS')) {
    if (!receipts.length)
      return {
        content: 'Preparing the Workspace file.',
        toolCalls: [
          fakeToolCall(
            'write_file',
            { file_path: 'proof.txt', content: 'before' },
            'write-proof',
          ),
        ],
      };
    if (receipts.length === 1)
      return {
        toolCalls: [
          fakeToolCall('read_file', { file_path: 'proof.txt' }, 'read-proof'),
          fakeToolCall(
            'edit',
            {
              file_path: 'proof.txt',
              old_string: 'before',
              new_string: 'after',
            },
            'edit-proof',
          ),
        ],
      };
    assert.deepEqual(
      receipts.map((message) => message.tool_call_id),
      ['write-proof', 'read-proof', 'edit-proof'],
    );
    assert.match(JSON.stringify(receipts[0].content), /Successfully created/);
    assert.match(JSON.stringify(receipts[1].content), /before/);
    assert.match(JSON.stringify(receipts[2].content), /has been updated\./);
    const editCalls = messages
      .slice(lastPrompt + 1)
      .filter((message) => message.role === 'assistant')
      .flatMap((message) => message.tool_calls ?? [])
      .filter((call) => call.id === 'edit-proof');
    assert.equal(editCalls.length, 1);
    assert.equal(editCalls[0].function.name, 'edit');
    assert.deepEqual(JSON.parse(editCalls[0].function.arguments), {
      file_path: 'proof.txt',
      old_string: 'before',
      new_string: 'after',
    });
    return { content: 'TOOLS_DONE', reasoning: 'PRIVATE_REASONING_MARKER' };
  }
  if (current === 'INVALID_FILE_PATH') {
    if (!receipts.length)
      return {
        toolCalls: [
          fakeToolCall(
            'read_file',
            { file_path: path.join(config.sessions[0].directory, 'proof.txt') },
            'invalid-read',
          ),
          fakeToolCall(
            'write_file',
            { file_path: 'skipped.txt', content: 'must not run' },
            'skipped-write',
          ),
        ],
      };
    if (receipts.length === 2) {
      assert.deepEqual(
        receipts.map((message) => message.tool_call_id),
        ['invalid-read', 'skipped-write'],
      );
      assert.match(JSON.stringify(receipts[0].content), /file_path/);
      assert.doesNotMatch(JSON.stringify(receipts[0].content), /cwdRelative/);
      assert(
        !JSON.stringify(receipts[0].content).includes(
          config.sessions[0].directory,
        ),
        'The refusal echoed the model-provided absolute path',
      );
      assert.match(JSON.stringify(receipts[1].content), /not executed/);
      assert(
        !existsSync(path.join(config.sessions[0].directory, 'skipped.txt')),
        'The valid sibling ran before the model could correct the batch',
      );
      return {
        toolCalls: [
          fakeToolCall(
            'write_file',
            { file_path: 'corrected.txt', content: 'once' },
            'corrected-write',
          ),
        ],
      };
    }
    assert.deepEqual(
      receipts.map((message) => message.tool_call_id),
      ['invalid-read', 'skipped-write', 'corrected-write'],
    );
    assert.match(JSON.stringify(receipts[2].content), /Successfully created/);
    return { content: 'CORRECTED_OK' };
  }
  if (current === 'HISTORY_AFTER_INVALID') {
    const previousCalls = messages.flatMap((message) =>
      (message.tool_calls ?? []).map((call) => call.id),
    );
    const previousReceipts = messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.tool_call_id);
    assert.deepEqual(previousCalls.slice(-3), [
      'invalid-read',
      'skipped-write',
      'corrected-write',
    ]);
    assert.deepEqual(previousReceipts.slice(-3), previousCalls.slice(-3));
    return { content: 'HISTORY_OK' };
  }
  if (current === 'SECOND_SESSION_FILE') {
    if (!receipts.length)
      return {
        toolCalls: [
          fakeToolCall(
            'read_file',
            { file_path: 'corrected.txt' },
            'second-read',
          ),
        ],
      };
    assert.equal(receipts[0].tool_call_id, 'second-read');
    assert.match(JSON.stringify(receipts[0].content), /once/);
    return { content: 'SECOND_SESSION_OK' };
  }
  if (current === 'SHELL_REFUSAL')
    return {
      toolCalls: [
        fakeToolCall('run_shell_command', { command: 'touch refused-shell' }),
      ],
    };
  if (current === 'UNKNOWN_WRITE')
    return {
      toolCalls: [
        fakeToolCall('write_file', {
          file_path: 'unknown.txt',
          content: 'one effect',
        }),
      ],
    };
  if (current === 'HISTORY_CHECK') {
    const previousCalls = messages
      .flatMap((message) => message.tool_calls ?? [])
      .map((call) => call.id);
    const previousReceipts = messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.tool_call_id);
    assert.deepEqual(previousReceipts, previousCalls);
    assert.equal(previousReceipts.length, 3);
  }
  return { content: 'TEXT_DONE' };
};
const model = await startFakeOpenAIServer((request) => {
  try {
    return modelReply(request);
  } catch (cause) {
    console.error('Hosted fake-model assertion:', cause);
    throw cause;
  }
});
let cli = new HostedHarnessProcess();
let sessionId = '';
let clientId = '';
// 【補足】javaLoad: Java 側（coldLoadUrl）に、Spring 経由でこの Harness へセッションをコールドロードさせる
// （ツールプロファイルを指定しないロード）。damageSeal: 指定したマニフェストリソースの封印を Java 側で
// 壊す / 元に戻す（damage=false）。
async function javaLoad(expected = 200) {
  const response = await fetch(config.coldLoadUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId,
      harnessUrl: cli.baseUrl,
      storeUrl: storeProxyUrl,
    }),
  });
  const body = await response.text();
  assert.equal(response.status, expected, body);
  return JSON.parse(body) as { clientId: string; code?: string };
}

async function damageSeal(manifestResourceId: string, damage: boolean) {
  const response = await fetch(config.coldLoadUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, manifestResourceId, damage }),
  });
  assert.equal(response.status, 200, await response.text());
}

async function json(
  route: string,
  body?: unknown,
  expected = 200,
  method = body === undefined ? 'GET' : 'POST',
) {
  const response = await cli.request(route, {
    method,
    headers: { ...cli.headers(clientId), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  assert.equal(response.status, expected, text);
  return text ? JSON.parse(text) : undefined;
}
// 【補足】1 ターン実行してトランスクリプト全件を返す。expectedState は期待する結果:
// 'end_turn' 等（turn_complete の stopReason）、'error'（turn_error）、'cancelled'、'blocked'（終端イベント無しで
// recoveryBlocked=true）。SHELL_CANCEL ではシェルの副作用ファイルができた時点で /cancel を送る。
async function prompt(text: string, expectedState = 'end_turn') {
  current = text;
  const blocks = [{ type: 'text', text }];
  const promptId = randomUUID();
  await json(
    `/session/${sessionId}/prompt`,
    {
      promptId,
      prompt: blocks,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(blocks)).digest('hex')}`,
    },
    202,
  );
  if (text === 'SHELL_CANCEL') {
    const session = config.sessions.find(
      (entry) => entry.sessionId === sessionId,
    )!;
    await waitUntil(async () =>
      access(path.join(session.directory, 'shell-once.txt')).then(
        () => true,
        () => false,
      ),
    );
    await json(`/session/${sessionId}/cancel`, {}, 204);
  }
  await waitUntil(
    async () => !(await json(`/session/${sessionId}/status`)).hasActivePrompt,
    shellProfile ? 180000 : 30000,
  );
  const status = await json(`/session/${sessionId}/status`);
  assert.equal(
    status.recoveryBlocked,
    expectedState === 'blocked',
    JSON.stringify(captureDiagnostics) + '\n' + cli.output,
  );
  const events: Array<{
    type: string;
    promptId?: string;
    data: {
      stopReason?: string;
      record?: {
        message?: {
          parts?: Array<{
            functionCall?: { id?: string };
            functionResponse?: { id?: string };
          }>;
        };
      };
    };
  }> = [];
  let cursor = '0';
  while (true) {
    const page = await json(
      `/session/${sessionId}/transcript?cursor=${cursor}&limit=256`,
    );
    events.push(...page.events);
    if (!page.hasMore) break;
    cursor = page.nextCursor;
  }
  const terminal = events.filter(
    (event) => event.promptId === promptId && event.type.startsWith('turn_'),
  );
  if (expectedState === 'blocked') assert.equal(terminal.length, 0);
  else {
    assert.equal(terminal.length, 1, JSON.stringify(events) + cli.output);
    assert.equal(
      terminal[0].type,
      expectedState === 'error' ? 'turn_error' : 'turn_complete',
      cli.output,
    );
    if (expectedState !== 'error')
      assert.equal(terminal[0].data.stopReason, expectedState);
  }
  return events;
}
try {
  await cli.start(model.baseUrl, {
    extraArgs: [
      '--managed-runtime-broker-url',
      `http://127.0.0.1:${address.port}`,
      '--managed-runtime-broker-token',
      'hosted-tools-broker-token',
    ],
  });
  await writeFile(path.join(cli.root, 'proof.txt'), 'decoy');
  // 【補足】daemon のルートに decoy を置き、ツールが誤ってワークスペース外（daemon の cwd）で実行されないことを確認する。
  // 以下、セッション（ケース）ごとのループ。シェル系（index 2〜5）は if (shellProfile) ブロックで処理して continue する。
  for (const [index, session] of config.sessions.entries()) {
    sessionId = session.sessionId;
    shellProfile = session.toolProfile === 'hosted-workspace-shell/1';
    const connection = {
      baseUrl: storeProxyUrl,
      tenantId: config.tenantId,
      workspaceId: session.workspaceId,
      writerId: cli.bootId,
      leaseDurationMs: 60_000,
    };
    const created = await json('/session', {
      sessionId,
      sessionScope: 'thread',
      managedSessionStore: connection,
      toolProfile: session.toolProfile,
    });
    clientId = created.clientId;
    if (shellProfile) {
      loseStatus = false;
      if (index === 2) {
        await prompt('TEXT_BEFORE_SHELL_RELOAD');
        await json(`/session/${sessionId}/detach`, {}, 204);
        const loaded = await json(`/session/${sessionId}/load`, {
          managedSessionStore: connection,
          toolProfile: session.toolProfile,
        });
        clientId = loaded.clientId;
      }
      // 【補足】index 2: 大出力（成功）、3: 保存失敗（blocked）、4: パブリッシャー応答喪失（blocked）、5: キャンセル。
      const scenario =
        index === 2
          ? 'SHELL_LARGE'
          : index === 3
            ? 'SHELL_STORAGE'
            : index === 4
              ? 'SHELL_RAW'
              : 'SHELL_CANCEL';
      shellFault = index === 3 ? 'storage' : index === 4 ? 'raw' : undefined;
      if (index === 2) droppedStart = false;
      const before = modelCalls;
      const shellEvents = await prompt(
        scenario,
        index === 2 ? 'end_turn' : index === 5 ? 'cancelled' : 'blocked',
      );
      assert.equal(
        await readFile(path.join(session.directory, 'shell-once.txt'), 'utf8'),
        'x',
      );
      await assert.rejects(access(path.join(cli.root, 'shell-once.txt')));
      assert.equal(modelCalls, before + (index === 2 ? 2 : 1));
      if (index === 2) {
        assert.match(
          JSON.stringify(shellEvents),
          /"deliveryStatus":"committed"/,
        );
        const receipt = durableReceipts.find(
          (receipt) =>
            (receipt['sessionKey'] as { sessionId: string }).sessionId ===
            sessionId,
        )!;
        // 【補足】保持されたシェル出力の期待値を作る: stdout = cwd + 改行 + 0x91 × 100 MiB + 'stdout-tail\0'、
        // stderr = 'stderr-tail\0'。マニフェスト参照・実行呼び出し ID・ターン ID と一緒に shellExpected に積み、
        // 最後に resultFile へ書く（hosted-shell-result-reader.ts が読み直して照合する）。
        const expected = createHash('sha256').update(session.directory + '\n');
        const unit = Buffer.alloc(1024 * 1024, 0x91);
        for (let n = 0; n < 100; n++) expected.update(unit);
        expected.update('stdout-tail\0');
        shellExpected.push({
          sessionKey: {
            tenantId: config.tenantId,
            workspaceId: session.workspaceId,
            sessionId,
          },
          executionCallId: (receipt['payload'] as Record<string, unknown>)[
            'executionCallId'
          ],
          turnId: shellEvents.findLast(
            (event) => event.type === 'turn_complete',
          )?.promptId,
          manifestRef: (receipt['payload'] as Record<string, unknown>)[
            'resultRef'
          ],
          stdoutBytes:
            Buffer.byteLength(session.directory + '\n') +
            100 * 1024 * 1024 +
            12,
          stdoutDigest: expected.digest('hex'),
          stderrDigest: createHash('sha256')
            .update('stderr-tail\0')
            .digest('hex'),
        });
        await json(`/session/${sessionId}/title`, {
          title: 'Restored Shell Workspace',
        });
        await json(`/session/${sessionId}/detach`, {}, 204);
        const loaded = await javaLoad();
        clientId = loaded.clientId;
        await prompt('SHELL_RELOADED');
        assert.equal(
          await readFile(
            path.join(session.directory, 'shell-reloaded.txt'),
            'utf8',
          ),
          'x',
        );
        // 【補足】封印破損の検証: 最新の receipt のマニフェストを壊すと Java コールドロードが 409（回復が必要）になり、
        // 実行もモデル呼び出しも増えないこと。元に戻した後、Harness プロセスを再起動（新しい bootId）して再ロードし、
        // 次のシェルターン（SHELL_RESTARTED）で開始 1 回・モデル 2 回・副作用 1 回だけ増えることを確認する。
        if (index === 2) {
          const receipt = durableReceipts.findLast(
            (entry) =>
              (entry.sessionKey as { sessionId: string }).sessionId ===
              sessionId,
          )!;
          const manifest = (
            receipt.payload as { resultRef: { resourceId: string } }
          ).resultRef;
          await json(`/session/${sessionId}/detach`, {}, 204);
          const before = starts.size;
          const beforeModel = modelCalls;
          await damageSeal(manifest.resourceId, true);
          try {
            assert.equal(
              (await javaLoad(409)).code,
              'hosted_turn_recovery_required',
            );
            assert.equal(starts.size, before);
            assert.equal(modelCalls, beforeModel);
          } finally {
            await damageSeal(manifest.resourceId, false);
          }
          const previousBoot = cli.bootId;
          await cli.close();
          cli = new HostedHarnessProcess();
          await cli.start(model.baseUrl, {
            extraArgs: [
              '--managed-runtime-broker-url',
              `http://127.0.0.1:${address.port}`,
              '--managed-runtime-broker-token',
              'hosted-tools-broker-token',
            ],
          });
          assert.notEqual(cli.bootId, previousBoot);
          connection.writerId = cli.bootId;
          clientId = (await javaLoad()).clientId;
          assert.equal(starts.size, before);
          assert.equal(modelCalls, beforeModel);
          assert.equal(
            await readFile(
              path.join(session.directory, 'shell-reloaded.txt'),
              'utf8',
            ),
            'x',
          );
          await prompt('SHELL_RESTARTED');
          assert.equal(starts.size, before + 1);
          assert.equal(modelCalls, beforeModel + 2);
          assert.equal(
            await readFile(
              path.join(session.directory, 'shell-reloaded.txt'),
              'utf8',
            ),
            'xx',
          );
          await assert.rejects(
            access(path.join(cli.root, 'shell-reloaded.txt')),
          );
        }
        await prompt('TEXT_AFTER_SHELL_RELOAD');
      }
      if (index === 4) {
        assert(rawReplyDropped);
        assert([...rawWrites.values()].every((count) => count === 1));
      }
      if (index === 5) await prompt('TEXT_AFTER_CANCEL');
      await json(`/session/${sessionId}/detach`, {}, 204);
      shellFault = undefined;
      continue;
    }
    // 【補足】ファイル系（index 0/1）の流れ: (index 0 のみ) warm を止めたままテキストだけのターンが完了すること
    // → RUN_TOOLS → シェル拒否 → タイトル設定 → detach → Java コールドロード → HISTORY_CHECK
    // → (index 0 のみ) 不正パスの拒否と修正・reload・2 つ目のセッション → ファイル履歴と rewind の検証
    // → (index 1 のみ) 結果不明の書き込みでブロックされ、新規プロンプトもロードも 409 になること。
    if (index === 0) {
      await prompt('TEXT_ONLY');
      assert(warmPending, 'Warmup was not started alongside inference');
      assert.equal(starts.size, 0);
      releaseWarm();
    }
    const toolEvents = await prompt(`RUN_TOOLS_${index}`);
    const replayParts = toolEvents.flatMap(
      (event) => event.data.record?.message?.parts ?? [],
    );
    const replayCalls = replayParts.flatMap((part) =>
      part.functionCall ? [part.functionCall.id] : [],
    );
    assert.deepEqual(replayCalls, ['write-proof', 'read-proof', 'edit-proof']);
    assert.deepEqual(
      replayParts.flatMap((part) =>
        part.functionResponse ? [part.functionResponse.id] : [],
      ),
      replayCalls,
    );
    assert(
      !JSON.stringify(
        toolEvents.filter((event) => event.type === 'session_update'),
      ).includes('PRIVATE_REASONING_MARKER'),
    );
    assert.equal(
      await readFile(path.join(session.directory, 'proof.txt'), 'utf8'),
      'after',
    );
    assert.equal(
      await readFile(path.join(cli.root, 'proof.txt'), 'utf8'),
      'decoy',
    );
    await prompt('SHELL_REFUSAL', 'error');
    await json(`/session/${sessionId}/title`, {
      title: 'Restored File Workspace',
    });
    await json(`/session/${sessionId}/detach`, {}, 204);
    const loaded = await javaLoad();
    clientId = loaded.clientId;
    await prompt('HISTORY_CHECK');
    if (index === 0) {
      const before = starts.size;
      const refusedEvents = await prompt('INVALID_FILE_PATH');
      const refusedParts = refusedEvents.flatMap(
        (event) => event.data.record?.message?.parts ?? [],
      );
      const callIds = refusedParts.flatMap((part) =>
        part.functionCall ? [part.functionCall.id] : [],
      );
      assert.deepEqual(callIds.slice(-3), [
        'invalid-read',
        'skipped-write',
        'corrected-write',
      ]);
      assert.deepEqual(
        refusedParts
          .flatMap((part) =>
            part.functionResponse ? [part.functionResponse.id] : [],
          )
          .slice(-3),
        callIds.slice(-3),
      );
      assert.equal(starts.size, before + 1);
      assert.equal(
        await readFile(path.join(session.directory, 'corrected.txt'), 'utf8'),
        'once',
      );
      await assert.rejects(access(path.join(session.directory, 'skipped.txt')));
      await json(`/session/${sessionId}/detach`, {}, 204);
      const reloaded = await json(`/session/${sessionId}/load`, {
        managedSessionStore: connection,
        toolProfile: session.toolProfile,
      });
      clientId = reloaded.clientId;
      await prompt('HISTORY_AFTER_INVALID');

      const originalSessionId = sessionId;
      const originalClientId = clientId;
      sessionId = config.secondarySessionId;
      const secondary = await json('/session', {
        sessionId,
        sessionScope: 'thread',
        managedSessionStore: connection,
        toolProfile: session.toolProfile,
      });
      clientId = secondary.clientId;
      await prompt('SECOND_SESSION_FILE');
      await json(`/session/${sessionId}/detach`, {}, 204);
      sessionId = originalSessionId;
      clientId = originalClientId;
    }
    // 【補足】ファイル履歴と rewind（ターン単位の巻き戻し）の検証:
    // 1. 既存ファイルを 'original' にしてから HISTORY_FILES ターン（既存を middle→final に、新規ファイルを作成）。
    // 2. 履歴に保留ターンが無く、そのターンのスナップショットが 1 つあること。reload 後も履歴が同一であること。
    // 3. 外部からファイルを書き換えた状態で rewind すると 409 conflict（何も変更しない）。
    // 4. 元に戻して rewind すると既存ファイルは 'original'、新規ファイルは削除される。
    // 5. 同じ requestId での再要求は同じ結果を返し（冪等）、新しい requestId での再 rewind は何も変更しない。
    await writeFile(
      path.join(session.directory, 'history-existing.txt'),
      'original',
    );
    const historyEvents = await prompt('HISTORY_FILES');
    const targetPrompt = historyEvents
      .filter((event) => event.type === 'turn_complete')
      .at(-1)!.promptId;
    assert.equal(
      await readFile(
        path.join(session.directory, 'history-existing.txt'),
        'utf8',
      ),
      'final',
    );
    const history = await json(`/session/${sessionId}/files/history`);
    assert.equal(history.history.pendingTurn, null);
    assert.equal(
      history.history.state.snapshots.filter(
        (snapshot: { promptId: string }) => snapshot.promptId === targetPrompt,
      ).length,
      1,
    );
    await json(`/session/${sessionId}/detach`, {}, 204);
    clientId = (
      await json(`/session/${sessionId}/load`, {
        managedSessionStore: connection,
        toolProfile: session.toolProfile,
      })
    ).clientId;
    assert.deepEqual(
      (await json(`/session/${sessionId}/files/history`)).history,
      history.history,
    );
    await writeFile(
      path.join(session.directory, 'history-existing.txt'),
      'external',
    );
    const conflictRequest = { promptId: targetPrompt, requestId: randomUUID() };
    const conflict = await json(
      `/session/${sessionId}/files/rewind`,
      conflictRequest,
      409,
    );
    assert.equal(conflict.conflict, true);
    assert.equal(
      await readFile(path.join(session.directory, 'history-new.txt'), 'utf8'),
      'created',
    );
    await writeFile(
      path.join(session.directory, 'history-existing.txt'),
      'final',
    );
    const undoRequest = { promptId: targetPrompt, requestId: randomUUID() };
    const undone = await json(
      `/session/${sessionId}/files/rewind`,
      undoRequest,
    );
    assert.equal(undone.conflict, false);
    assert.equal(
      await readFile(
        path.join(session.directory, 'history-existing.txt'),
        'utf8',
      ),
      'original',
    );
    await assert.rejects(
      access(path.join(session.directory, 'history-new.txt')),
    );
    assert.deepEqual(
      await json(`/session/${sessionId}/files/rewind`, undoRequest),
      undone,
    );
    assert.deepEqual(
      await json(`/session/${sessionId}/files/rewind`, conflictRequest, 409),
      conflict,
    );
    const repeatedUndo = await json(`/session/${sessionId}/files/rewind`, {
      promptId: targetPrompt,
      requestId: randomUUID(),
    });
    assert.deepEqual(repeatedUndo.filesChanged, []);
    assert.deepEqual(
      await json(`/session/${sessionId}/files/rewind`, undoRequest),
      undone,
    );
    assert.equal(
      await readFile(path.join(cli.root, 'proof.txt'), 'utf8'),
      'decoy',
    );
    if (index === 1) {
      loseStatus = true;
      const before = modelCalls;
      await prompt('UNKNOWN_WRITE', 'blocked');
      assert.equal(modelCalls, before + 1);
      const blocks = [{ type: 'text', text: 'must stay blocked' }];
      await json(
        `/session/${sessionId}/prompt`,
        {
          promptId: randomUUID(),
          prompt: blocks,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(blocks)).digest('hex')}`,
        },
        409,
      );
      await json(`/session/${sessionId}/detach`, {}, 204);
      await json(
        `/session/${sessionId}/load`,
        {
          managedSessionStore: connection,
          toolProfile: session.toolProfile,
        },
        409,
      );
    } else await json(`/session/${sessionId}/detach`, {}, 204);
  }
  // 【補足】全体の最終確認: start 応答喪失が起きたこと、開始された実行が計 21 件で、どれも 1 回だけ開始されたこと。
  assert(droppedStart);
  assert.equal(starts.size, 21);
  assert.equal(shellExpected.length, 1);
  await writeFile(
    config.resultFile,
    JSON.stringify({ storeUrl: config.storeUrl, outputs: shellExpected }),
  );
  assert([...starts.values()].every((count) => count === 1));
  console.log(
    'HOSTED_WORKSPACE_TOOLS_OK: six Workspaces, correctable file_path refusal, same-Workspace second Session, parallel warmup, file replay, durable backups, reload/undo/conflict checks, 100 MiB Shell, Java cold load without profile, Harness process restart, damaged durable empty Shell seal refusal, Shell after text/Shell reload, lost start ACK, publication faults, cancellation, at-most-once effects',
  );
} catch (cause) {
  console.error(cli.output);
  throw cause;
} finally {
  releaseWarm();
  await cli.close();
  await model.close();
  for (const server of [storeProxy, publisherRelay]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  proxy.closeAllConnections();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
}
