/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ACP integration tests for in-session cron/loop scheduling.
 *
 * These verify that cron jobs created during an ACP session fire correctly
 * and stream results back to the client via sessionUpdate notifications,
 * even after the originating prompt has already returned.
 *
 * Uses fake-openai-server for deterministic model responses, eliminating
 * model output variance as a failure source. The QWEN_CODE_TEST_CRON_FAST
 * test seam auto-fires cron jobs after a short delay instead of waiting
 * for the wall-clock minute boundary.
 *
 * 日本語
 * ACP セッション内の cron/loop スケジューリングに関する ACP 統合テスト。
 *
 * ACP セッション中に作成した cron ジョブが正しく発火し、元のプロンプト（session/prompt）が
 * すでに返った後でも、結果が sessionUpdate 通知でクライアントへストリーミングされることを検証する。
 *
 * モデル応答を決定的（deterministic）にするため fake-openai-server を使い、モデル出力の
 * ばらつきによる失敗を排除する。テスト用の差し込み口（test seam）QWEN_CODE_TEST_CRON_FAST を
 * 有効にすると、cron ジョブは実時間の「分の境目」を待たず、短い遅延の後に自動で発火する。
 *
 * 【補足】このファイルの役割:
 * - バンドル済み CLI（rig.bundlePath）を `--acp` で子プロセスとして起動し、stdin/stdout 上の
 *   JSON-RPC（1 行 1 メッセージ）で ACP クライアントのふりをして操作する E2E テスト。
 * - 関連: integration-tests/fake-openai-server.ts（偽 OpenAI 互換サーバー）、
 *   packages/core/src/services/cronScheduler.ts（QWEN_CODE_TEST_CRON_FAST を読むスケジューラ）、
 *   packages/cli/src/acp-integration/session/Session.ts（cron 発火時に _meta.source='cron' を付けて通知）。
 */

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it, expect } from 'vitest';
import { TestRig } from '../test-helper.js';
import {
  startFakeOpenAIServer,
  fakeToolCall,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

// 【補足】ACP リクエスト 1 件あたりの応答待ちタイムアウト（ミリ秒）。`60_000` の `_` は数値区切り（Java と同様）。
const REQUEST_TIMEOUT_MS = 60_000;
// 【補足】QWEN_SANDBOX が設定され 'false' 以外ならサンドボックス実行中。その場合はこのスイートを skip する。

const IS_SANDBOX =
  process.env['QWEN_SANDBOX'] &&
  process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false';

// 【補足】pending マップの値。送ったリクエストの Promise を応答受信時に解決／失敗させるための関数とタイマー。
type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timeout: NodeJS.Timeout;
};

// 【補足】ACP の session/update 通知の形（テストで参照する部分だけ）。`?` はオプショナルなプロパティ。
// `[key: string]: unknown` はインデックスシグネチャで、未知のキーも許す（Java の Map 的な拡張）。
type SessionUpdateNotification = {
  sessionId?: string;
  update?: {
    sessionUpdate?: string;
    content?: {
      type: string;
      text?: string;
    };
    title?: string;
    toolCallId?: string;
    status?: string;
    _meta?: Record<string, unknown>;
    [key: string]: unknown;
  };
};

// 【補足】エージェント→クライアント方向の session/request_permission リクエストの形。
type PermissionRequest = {
  id: number;
  sessionId?: string;
  toolCall?: {
    toolCallId: string;
    title: string;
    kind: string;
    status: string;
  };
  options?: Array<{
    optionId: string;
    name: string;
    kind: string;
  }>;
};

// 【補足】偽モデルが「cron_create を呼ぶべきリクエスト」かを見分けるための目印文字列（Part 1 のプロンプトに含まれる）。
const CRON_CREATE_INSTRUCTION = 'Call cron_create with cron expression';

// 【補足】偽サーバーが受けたリクエスト本文の最後のメッセージが、目印を含む user メッセージかを判定する。
// `messages.at(-1)` は配列の末尾要素。`'role' in latestMessage` は TypeScript の型の絞り込み（narrowing）にも働く。
function isCronCreateRequest(body: Record<string, unknown>): boolean {
  const messages = body['messages'];
  const latestMessage = Array.isArray(messages) ? messages.at(-1) : undefined;
  return (
    typeof latestMessage === 'object' &&
    latestMessage !== null &&
    'role' in latestMessage &&
    latestMessage.role === 'user' &&
    JSON.stringify(latestMessage)?.includes(CRON_CREATE_INSTRUCTION) === true
  );
}

/**
 * Sets up an ACP test environment with cron support enabled, backed by
 * a fake-openai-server for deterministic model responses.
 *
 * 日本語
 * cron サポートを有効にした ACP テスト環境を用意する。モデル応答は決定的な fake-openai-server が返す。
 *
 * 【補足】戻り値は sendRequest（JSON-RPC リクエスト送信）、cleanup（プロセスと一時 HOME の後始末）、
 * stderr、sessionUpdates（受信した通知の記録）、waitForSessionUpdate（条件に合う通知の待機）。
 */
function setupAcpCronTest(rig: TestRig, fakeServer: FakeOpenAIServer) {
  const pending = new Map<number, PendingRequest>();
  let nextRequestId = 1;
  const sessionUpdates: (SessionUpdateNotification & {
    receivedAt: number;
  })[] = [];
  const stderr: string[] = [];

  // Keep the global config dir outside the agent's workspace cwd so workspace
  // scans (memory discovery, file tooling) never see it.
  // 日本語
  // グローバル設定ディレクトリ（QWEN_HOME）はエージェントのワークスペース cwd の外に置き、
  // ワークスペース走査（メモリ探索やファイル系ツール）から見えないようにする。
  const qwenHome = join(
    dirname(rig.testDir!),
    `${basename(rig.testDir!)}-home`,
  );
  rmSync(qwenHome, { recursive: true, force: true });
  mkdirSync(qwenHome, { recursive: true });

  const agent = spawn(
    'node',
    [rig.bundlePath, '--acp', '--no-chat-recording'],
    {
      cwd: rig.testDir!,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Run the CLI in its own process group so cleanup can signal the
      // whole tree. Grandchildren spawned by the CLI (MCP helpers, cron
      // internals) otherwise survive `agent.kill()` and keep writing
      // into QWEN_HOME while rmSync is deleting it (ENOTEMPTY flakes).
      // 日本語
      // CLI を独立したプロセスグループで動かし、後始末でツリー全体にシグナルを送れるようにする。
      // そうしないと CLI が起動した孫プロセス（MCP ヘルパーや cron の内部処理）が `agent.kill()` 後も
      // 生き残り、rmSync が削除中の QWEN_HOME に書き込み続ける（ENOTEMPTY による不安定化）。
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        QWEN_HOME: qwenHome,
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: fakeServer.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
        // Defends against an ambient proxy intercepting the local fake server. （ローカル偽サーバーへの通信が環境のプロキシに横取りされるのを防ぐ）
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
        // Enable the CronScheduler test seam: newly created session-only
        // jobs auto-fire after 5s instead of waiting for the wall-clock
        // minute boundary (see cron-interactive.test.ts).
        // 日本語
        // CronScheduler のテスト用差し込み口を有効化: 新規作成されたセッション限定ジョブは、
        // 実時間の分の境目を待たず 5 秒後に自動発火する（cron-interactive.test.ts を参照）。
        QWEN_CODE_TEST_CRON_FAST: '1',
        QWEN_CODE_TEST_CRON_DELAY_MS: '5000',
      },
    },
  );

  // The group kill in cleanup() only works if the CLI actually leads its
  // own process group (detached above). Pin that precondition here: if it
  // ever stops holding, fail fast instead of silently degrading to the
  // pre-fix direct-child-only teardown and resurrecting the ENOTEMPTY flake.
  // 日本語
  // cleanup() のグループ kill は、CLI が自分のプロセスグループのリーダーである（上の detached）場合にだけ効く。
  // その前提をここで固定する: 崩れたら、修正前の「直接の子だけ終了する」後始末へ黙って退化して
  // ENOTEMPTY の不安定化が再発するのではなく、即座に失敗させる。
  // 【補足】process.kill(pid, 0) はシグナルを送らず存在確認だけを行う。負の pid はプロセスグループを指す。
  if (process.platform !== 'win32') {
    expect(() => process.kill(-agent.pid!, 0)).not.toThrow();
  }

  agent.stderr?.on('data', (chunk: Buffer) => {
    stderr.push(chunk.toString());
  });

  // 【補足】readline で stdout を 1 行ずつ読む。ACP は改行区切りの JSON-RPC（NDJSON）でやり取りする。
  const rl = createInterface({ input: agent.stdout });

  const send = (json: unknown) => {
    agent.stdin.write(`${JSON.stringify(json)}\n`);
  };

  const sendResponse = (id: number, result: unknown) => {
    send({ jsonrpc: '2.0', id, result });
  };

  // 【補足】sendRequest: id を採番して JSON-RPC リクエストを送り、応答を Promise で返す。
  // REQUEST_TIMEOUT_MS 内に応答が無ければ pending から外して reject する（テストが永久に待たないように）。
  const sendRequest = (method: string, params?: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextRequestId++;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Request ${id} (${method}) timed out`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timeout });
      send({ jsonrpc: '2.0', id, method, params });
    });

  // 【補足】handleResponse: 応答の id から pending を引き、タイマーを解除して resolve/reject する。
  // error 応答は Error に包み、元の error オブジェクトを response プロパティに保持する。
  const handleResponse = (msg: {
    id: number;
    result?: unknown;
    error?: { message?: string };
  }) => {
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    clearTimeout(waiter.timeout);
    pending.delete(msg.id);
    if (msg.error) {
      const error = new Error(msg.error.message ?? 'Unknown error');
      (error as Error & { response?: unknown }).response = msg.error;
      waiter.reject(error);
    } else {
      waiter.resolve(msg.result);
    }
  };

  // 【補足】handleMessage: 受信メッセージを種類で振り分ける。
  // 1. id と result/error を持つ → 自分が送ったリクエストへの応答。
  // 2. session/update 通知 → 受信時刻付きで sessionUpdates に記録。
  // 3. session/request_permission → 常に「今回だけ許可（proceed_once）」で応答（権限確認で止まらないように）。
  // 4. fs/read_text_file・fs/write_text_file → クライアント側ファイル操作を実ファイルで代行。
  // 5. それ以外の未知リクエスト → -32601 で拒否。
  const handleMessage = (msg: {
    id?: number;
    method?: string;
    params?: SessionUpdateNotification & {
      path?: string;
      content?: string;
      sessionId?: string;
      toolCall?: PermissionRequest['toolCall'];
      options?: PermissionRequest['options'];
    };
    result?: unknown;
    error?: { message?: string };
  }) => {
    if (typeof msg.id !== 'undefined' && ('result' in msg || 'error' in msg)) {
      handleResponse(
        msg as {
          id: number;
          result?: unknown;
          error?: { message?: string };
        },
      );
      return;
    }

    if (msg.method === 'session/update') {
      sessionUpdates.push({
        sessionId: msg.params?.sessionId,
        update: msg.params?.update,
        receivedAt: Date.now(),
      });
      return;
    }

    if (
      msg.method === 'session/request_permission' &&
      typeof msg.id === 'number'
    ) {
      sendResponse(msg.id, {
        outcome: { optionId: 'proceed_once', outcome: 'selected' },
      });
      return;
    }

    if (msg.method === 'fs/read_text_file' && typeof msg.id === 'number') {
      try {
        const content = readFileSync(msg.params?.path ?? '', 'utf8');
        sendResponse(msg.id, { content });
      } catch (e) {
        sendResponse(msg.id, { content: `ERROR: ${(e as Error).message}` });
      }
      return;
    }

    if (msg.method === 'fs/write_text_file' && typeof msg.id === 'number') {
      try {
        writeFileSync(
          msg.params?.path ?? '',
          msg.params?.content ?? '',
          'utf8',
        );
        sendResponse(msg.id, null);
      } catch (e) {
        sendResponse(msg.id, { message: (e as Error).message });
      }
      return;
    }

    // JSON-RPC requires every request to get a response. Reject unknown
    // agent->client requests (e.g. optional extension methods like
    // craft/drainMidTurnQueue) with -32601 so the agent fails fast instead
    // of awaiting a reply that never comes.
    // 日本語
    // JSON-RPC ではすべてのリクエストに応答が必要。未知のエージェント→クライアント要求
    // （例: craft/drainMidTurnQueue のような任意の拡張メソッド）は -32601 で拒否し、
    // 来ない返事をエージェントが待ち続けるのではなく即座に失敗させる。
    if (typeof msg.id === 'number' && typeof msg.method === 'string') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'Method not found' },
      });
    }
  };

  rl.on('line', (line: string) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line);
      handleMessage(msg);
    } catch {
      // Ignore non-JSON output （JSON 以外の出力は無視する）
    }
  });

  /**
   * Polls sessionUpdates until a notification matching the predicate appears,
   * or the timeout expires.
   *
   * 日本語
   * 述語（predicate）に一致する通知が現れるまで、またはタイムアウトするまで sessionUpdates をポーリングする。
   * 【補足】500ms 間隔で確認する。タイムアウト時は、それまでに受け取った通知の種類一覧をエラーに含め、原因調査を容易にする。
   */
  const waitForSessionUpdate = async (
    predicate: (
      update: SessionUpdateNotification & { receivedAt: number },
    ) => boolean,
    description: string,
    timeoutMs: number,
  ): Promise<SessionUpdateNotification & { receivedAt: number }> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const match = sessionUpdates.find(predicate);
      if (match) return match;
      await delay(500);
    }
    throw new Error(
      `Timed out waiting for sessionUpdate: ${description} (after ${timeoutMs}ms, ` +
        `saw ${sessionUpdates.length} updates: ` +
        `[${sessionUpdates.map((u) => u.update?.sessionUpdate).join(', ')}])`,
    );
  };

  // 【補足】子プロセスの終了を待つ。すでに終了済み（exitCode か signalCode がある）なら即座に解決する。
  const waitForExit = () =>
    new Promise<void>((resolve) => {
      if (agent.exitCode !== null || agent.signalCode) {
        resolve();
        return;
      }
      agent.once('exit', () => resolve());
    });

  // 【補足】cleanup: readline と待機中タイマーを片付け、子プロセスツリーを止め、一時 HOME を削除する。
  const cleanup = async () => {
    rl.close();
    pending.forEach(({ timeout }) => clearTimeout(timeout));
    pending.clear();
    // Signal the entire process group, not just the direct child: the CLI
    // spawns helpers that keep running after the parent dies and can drop
    // fresh files into the fake HOME while the final rmSync walks it.
    // 日本語
    // 直接の子だけでなくプロセスグループ全体にシグナルを送る: CLI は親の終了後も動き続ける
    // ヘルパーを起動し、最後の rmSync が走査中の偽 HOME に新しいファイルを作ることがある。
    if (process.platform === 'win32') {
      // No POSIX process groups: taskkill /T walks the child tree instead.
      // Absolute System32 path per the #5873 hardening: a bare name resolves
      // via the CreateProcess search order, where CWD (rig.testDir here)
      // precedes System32. The sync form also means a launch failure cannot
      // escape as an unhandled 'error' event; agent.kill() below stays as
      // the fallback either way. taskkill /T /F terminates the root too.
      // 日本語
      // POSIX のプロセスグループが無いので、taskkill /T で子プロセスツリーをたどる。
      // #5873 の堅牢化に従い System32 の絶対パスを使う: 素の名前は CreateProcess の探索順で解決され、
      // そこでは CWD（ここでは rig.testDir）が System32 より先に来るため。同期版を使うことで、起動失敗が
      // 未処理の 'error' イベントとして漏れることもない。いずれにせよ下の agent.kill() が予備として残る。
      // taskkill /T /F はルートプロセス自身も終了させる。
      try {
        spawnSync(
          join(
            process.env['SystemRoot'] ?? 'C:\\Windows',
            'System32',
            'taskkill.exe',
          ),
          ['/t', '/f', '/pid', String(agent.pid)],
          { windowsHide: true },
        );
      } catch {
        // taskkill failed to launch — fall through to the direct kill below. （taskkill の起動に失敗 — 下の直接 kill にフォールスルー）
      }
      agent.kill();
    } else {
      try {
        process.kill(-agent.pid!, 'SIGTERM');
      } catch (e) {
        // Only a vanished process group is benign; anything else must
        // surface instead of silently degrading to a partial teardown.
        // 日本語
        // プロセスグループが既に消えている（ESRCH）場合だけが無害。それ以外は、部分的な後始末へ
        // 黙って退化させず表面化させる。
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
      }
      agent.kill('SIGTERM');
    }
    await waitForExit();
    // The cron job is recurring and, under QWEN_CODE_TEST_CRON_FAST, re-fires
    // every ~5s. A second fire can race cleanup and drop a fresh file into the
    // fake HOME after the recursive walk has drained it, making the final
    // rmdir fail with ENOTEMPTY. rmSync's built-in retries only repeat the
    // failing rmdir and never re-walk for entries created mid-walk, so each
    // attempt below starts a fresh walk instead.
    // 日本語
    // cron ジョブは繰り返し実行で、QWEN_CODE_TEST_CRON_FAST の下では約 5 秒ごとに再発火する。
    // 2 回目の発火が後始末と競合し、再帰走査が中身を空にした後の偽 HOME に新しいファイルを作ると、
    // 最後の rmdir が ENOTEMPTY で失敗する。rmSync 組み込みのリトライは失敗した rmdir を繰り返すだけで、
    // 走査中に作られたエントリーを再走査しないため、下の各試行では走査を最初からやり直す。
    const RM_ATTEMPTS = 5;
    const RM_RETRY_DELAY_MS = 200;
    for (let attempt = 0; attempt < RM_ATTEMPTS; attempt++) {
      try {
        rmSync(qwenHome, { recursive: true, force: true });
        return;
      } catch (e) {
        if (
          (e as NodeJS.ErrnoException).code !== 'ENOTEMPTY' ||
          attempt === RM_ATTEMPTS - 1
        ) {
          throw e;
        }
        await delay(RM_RETRY_DELAY_MS);
      }
    }
  };

  return {
    sendRequest,
    cleanup,
    stderr,
    sessionUpdates,
    waitForSessionUpdate,
  };
}

// 【補足】initialize（ファイル読み書き能力を申告）→ authenticate（openai 方式）→ session/new の順に送り、
// 作成されたセッション ID を返す。
/** Standard ACP init + auth + new session sequence. （標準的な ACP の初期化 + 認証 + 新規セッション作成の手順） */
async function initSession(
  sendRequest: (method: string, params?: unknown) => Promise<unknown>,
  testDir: string,
): Promise<string> {
  await sendRequest('initialize', {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
    },
  });

  await sendRequest('authenticate', { methodId: 'openai' });

  const newSession = (await sendRequest('session/new', {
    cwd: testDir,
    mcpServers: [],
  })) as { sessionId: string };

  return newSession.sessionId;
}

// 【補足】`(cond ? describe.skip : describe)(...)` は、条件に応じてスイート全体を skip する vitest の書き方。
(IS_SANDBOX ? describe.skip : describe)('acp cron integration', () => {
  // 【補足】このテストは 1 本で次を順に検証する:
  // 1. プロンプトで cron_create ツールを呼ばせ、毎分実行の繰り返しジョブを作る。
  // 2. cron が保留中でもセッションが通常のプロンプトに応答できる。
  // 3. cron が発火すると、元のプロンプトが返った後でも user_message_chunk（cron 由来）と
  //    それに続く agent_message_chunk が session/update で届く。
  it(
    'cron job fires and streams results via sessionUpdate after prompt returns',
    async () => {
      const rig = new TestRig();
      await rig.setup('acp-cron-e2e');

      // 【補足】偽モデルのハンドラー: cron_create を指示するリクエストにはツール呼び出しを返し、
      // それ以外（ツール結果後の続き、cron 発火時のプロンプト等）には 'Done.' を返す。
      const fakeServer = await startFakeOpenAIServer(({ body }) => {
        if (isCronCreateRequest(body)) {
          return {
            toolCalls: [
              fakeToolCall('cron_create', {
                cron: '*/1 * * * *',
                prompt: 'Say CRONFIRE7742 and nothing else',
                recurring: true,
              }),
            ],
          };
        }
        return { content: 'Done.' };
      });

      try {
        const { sendRequest, cleanup, stderr, waitForSessionUpdate } =
          setupAcpCronTest(rig, fakeServer);

        try {
          const sessionId = await initSession(sendRequest, rig.testDir!);

          // --- Part 1: Create a cron job that fires every minute --- （Part 1: 毎分発火する cron ジョブを作成）
          const createResult = (await sendRequest('session/prompt', {
            sessionId,
            prompt: [
              {
                type: 'text',
                text: 'Call cron_create with cron expression "*/1 * * * *" and prompt "Say CRONFIRE7742 and nothing else" and recurring true. Confirm briefly.',
              },
            ],
          })) as { stopReason: string };
          expect(createResult.stopReason).toBe('end_turn');

          // Fail fast instead of surfacing a missing tool call as an opaque
          // 75s timeout in Part 3a.
          // 日本語
          // ツール呼び出しが無かったことを Part 3a の分かりにくい 75 秒タイムアウトとして表面化させず、即座に失敗させる。
          expect(
            fakeServer.requests.some(({ body }) => isCronCreateRequest(body)),
            'fake server did not receive the cron_create prompt',
          ).toBe(true);

          // --- Part 2: Session stays responsive while cron is pending --- （Part 2: cron 保留中もセッションが応答し続ける）
          const interactiveResult = (await sendRequest('session/prompt', {
            sessionId,
            prompt: [
              {
                type: 'text',
                text: 'Say INTERACTIVE8899 and nothing else.',
              },
            ],
          })) as { stopReason: string };
          expect(interactiveResult.stopReason).toBe('end_turn');

          // --- Part 3: Wait for cron-fired notification --- （Part 3: cron 発火による通知を待つ）
          // With QWEN_CODE_TEST_CRON_FAST the job auto-fires ~5s after
          // creation. The model response should stream back as
          // sessionUpdate notifications after the originating prompt has
          // already returned.
          // 日本語
          // QWEN_CODE_TEST_CRON_FAST により、ジョブは作成から約 5 秒後に自動発火する。
          // モデル応答は、元のプロンプトがすでに返った後に sessionUpdate 通知としてストリーミングされるはず。

          // 3a: Check for the user_message_chunk echoing the cron prompt.
          // Select it by _meta.source === 'cron' rather than a wall-clock
          // comparison: the Part 1 prompt text also contains CRONFIRE7742,
          // and the cron notification races the Part 1 RPC response over the
          // same stdout pipe, so a timestamp guard can non-deterministically
          // exclude the one fast fire. The cron-sourced echo is the only
          // user_message_chunk carrying _meta.source === 'cron'
          // (see Session.#executeCronPromptInner).
          // 日本語
          // 3a: cron プロンプトをエコーする user_message_chunk を確認する。
          // 時刻比較ではなく _meta.source === 'cron' で選ぶ: Part 1 のプロンプト本文にも CRONFIRE7742 が
          // 含まれ、cron 通知は同じ stdout パイプ上で Part 1 の RPC 応答と競合するため、時刻による条件では
          // 1 回の高速発火を非決定的に除外してしまう可能性がある。cron 由来のエコーは、_meta.source === 'cron' を
          // 持つ唯一の user_message_chunk である（Session.#executeCronPromptInner を参照）。
          const cronUserMsg = await waitForSessionUpdate(
            (u) =>
              u.update?.sessionUpdate === 'user_message_chunk' &&
              u.update?._meta?.source === 'cron',
            "cron-sourced user_message_chunk (_meta.source === 'cron')",
            75_000,
          );
          expect(cronUserMsg.update?.content?.text).toContain('CRONFIRE7742');

          // 3b: Check for agent_message_chunk after the cron user message
          // (the model's response to the cron prompt). The predicate matches
          // any agent_message_chunk after cronUserMsg; ordering is safe
          // because the fast fire lands ~5s in, well after Part 2 completes.
          // 日本語
          // 3b: cron の user メッセージの後に agent_message_chunk（cron プロンプトへのモデル応答）が来ることを確認する。
          // 述語は cronUserMsg より後の任意の agent_message_chunk に一致する。高速発火は約 5 秒後で、
          // Part 2 の完了よりずっと後なので、この順序判定は安全。
          await waitForSessionUpdate(
            (u) =>
              u.update?.sessionUpdate === 'agent_message_chunk' &&
              u.receivedAt > cronUserMsg.receivedAt,
            'agent_message_chunk after cron fire',
            15_000, // should already be here by now （この時点で既に届いているはず）
          );
        } catch (e) {
          // 【補足】失敗時は診断のため、エージェントの stderr と偽サーバーが受けたリクエスト（先頭 300 文字）を出力して再 throw する。
          if (stderr.length) console.error('Agent stderr:', stderr.join(''));
          console.error(
            'Fake server requests:',
            fakeServer.requests.map((r, i) => ({
              index: i,
              model: r.body['model'],
              messages: JSON.stringify(r.body['messages']).slice(0, 300),
            })),
          );
          throw e;
        } finally {
          await cleanup();
        }
      } finally {
        await fakeServer.close();
      }
    },
    { timeout: 120_000, retry: 0 },
  );
});
