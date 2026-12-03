/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// バンドル済み CLI を `--acp`（ACP: Agent Client Protocol）モードで子プロセスとして起動し、stdin/stdout 上の
// 改行区切り JSON-RPC で「エディター等の ACP クライアント」のふりをして操作する統合テスト群。
// 初期化・認証・セッション作成・モード/モデル/推論強度の設定、スラッシュコマンド通知、plan モードでの
// 書き込みブロック、ツール実行完了、トークン使用量の通知、旧フラグ --experimental-acp の互換性を検証する。
// 一部のテストは実際のモデル API に、一部は integration-tests/fake-openai-server.ts の偽サーバーに接続する。
// エージェント側の実装は packages/cli/src/acp-integration/ 配下（Session.ts など）。
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import { TestRig } from '../test-helper.js';
import { fakeToolCall, startFakeOpenAIServer } from '../fake-openai-server.js';
import { ACP_HOME_PREFIX, removeScratchDir } from '../scratch-dir.js';

const REQUEST_TIMEOUT_MS = 60_000;
// 【補足】上は通常リクエストの応答待ち上限（60 秒）。
// `session/prompt` is the only request here that waits for a model round trip,
// and the lanes running this file point it at a real endpoint on a shared
// runner pool: a healthy turn measures 15-28s and swings several times that
// night to night, which left the release gate one slow turn away from a red
// nightly (#12880). Stays under the 300s per-attempt `testTimeout` — the other
// requests a test makes are local RPCs that answer in milliseconds — so this
// fixture still reports the reason itself instead of vitest timing out.
//
// 日本語
// `session/prompt` は、ここで唯一モデルとの往復を待つリクエストであり、このファイルを走らせるレーンは
// 共有ランナープール上の実エンドポイントに向けている: 正常なターンでも 15〜28 秒かかり、夜ごとにその数倍まで
// ぶれるため、リリースゲートが「遅いターン 1 回で nightly が赤くなる」状態だった（#12880）。
// 値は試行ごとの `testTimeout`（300 秒）未満に保つ（テストが行う他のリクエストはミリ秒で返るローカル RPC）。
// これにより vitest のタイムアウトではなく、このフィクスチャ自身が失敗理由を報告できる。
const PROMPT_TIMEOUT_MS = 180_000;
const INITIAL_PROMPT = 'Create a quick note (smoke test).';
// 【補足】サンドボックス（docker/podman 等）で実行中ならこのファイルのスイートを skip する判定。
const IS_SANDBOX =
  process.env['QWEN_SANDBOX'] &&
  process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false';

// 【補足】応答待ちリクエストの管理情報。method はエラーメッセージ用、timeout は個別タイマー。
type PendingRequest = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timeout: NodeJS.Timeout;
};

// 【補足】agent_message_chunk の _meta.usage に載るトークン使用量（実装独自の非標準メタデータ）。
// `number | null` はユニオン型で、Java と違い null を許すかどうかを型で明示する。
type UsageMetadata = {
  inputTokens?: number | null;
  promptTokens?: number | null;
  completionTokens?: number | null;
  thoughtsTokens?: number | null;
  totalTokens?: number | null;
  cachedTokens?: number | null;
};

// 【補足】session/update 通知のうち、このファイルのテストが参照するフィールドだけを型にしたもの。
type SessionUpdateNotification = {
  sessionId?: string;
  update?: {
    sessionUpdate?: string;
    availableCommands?: Array<{
      name: string;
      description: string;
      input?: { hint: string } | null;
    }>;
    content?: {
      type: string;
      text?: string;
    };
    modeId?: string;
    currentModeId?: string;
    used?: number;
    size?: number;
    _meta?: {
      usage?: UsageMetadata;
    };
  };
};

// 【補足】エージェント→クライアント方向の権限確認（session/request_permission）の形。
// toolCall.content には差分（oldText/newText）などが入る。
type PermissionRequest = {
  id: number;
  sessionId?: string;
  toolCall?: {
    toolCallId: string;
    title: string;
    kind: string;
    status: string;
    content?: Array<{
      type: string;
      text?: string;
      path?: string;
      oldText?: string;
      newText?: string;
    }>;
  };
  options?: Array<{
    optionId: string;
    name: string;
    kind: string;
  }>;
};

// 【補足】権限確認への応答方針を返す関数の型。選択肢 ID を返すか、キャンセルを返す。
type PermissionHandler = (
  request: PermissionRequest,
) => { optionId: string } | { outcome: 'cancelled' };

/**
 * Sets up an ACP test environment with all necessary utilities.
 *
 * 日本語
 * 必要なユーティリティ一式を備えた ACP テスト環境を用意する。
 *
 * 【補足】戻り値: sendRequest / sendResponse（JSON-RPC 送信）、cleanup（後始末）、stderr、
 * sessionUpdates（受信した session/update）、permissionRequests（受信した権限確認）、agent（子プロセス）。
 * @param useNewFlag - If true, uses --acp; if false, uses --experimental-acp (for backward compatibility testing) （true なら --acp、false なら後方互換テスト用に --experimental-acp を使う）
 */
function setupAcpTest(
  rig: TestRig,
  options?: {
    permissionHandler?: PermissionHandler;
    useNewFlag?: boolean;
    env?: NodeJS.ProcessEnv;
  },
) {
  const pending = new Map<number, PendingRequest>();
  let nextRequestId = 1;
  let disposed = false;
  const sessionUpdates: SessionUpdateNotification[] = [];
  const permissionRequests: PermissionRequest[] = [];
  const stderr: string[] = [];

  // Default permission handler: auto-approve all
  // 既定の権限ハンドラー: すべて自動承認する
  const permissionHandler =
    options?.permissionHandler ?? (() => ({ optionId: 'proceed_once' }));

  // Use --acp by default, but allow testing with --experimental-acp for backward compatibility
  // 既定は --acp だが、後方互換テストのために --experimental-acp も使えるようにする
  const acpFlag =
    options?.useNewFlag !== false ? '--acp' : '--experimental-acp';

  // Isolate this agent's GLOBAL (User-scope) qwen config dir via QWEN_HOME.
  // `globalSetup` does not sandbox HOME, so every integration test shares the
  // real `$HOME/.qwen`, and `vitest.config.ts` runs test files with
  // `fileParallelism: true` (up to 4 at once). The ACP `authenticate` /
  // `setModel` handlers persist `security.auth.selectedType` (and `model.name`)
  // to User scope, so a concurrent test (e.g. `system-control`'s
  // `setModel('qwen3-...')`) can clobber the persisted auth type in the window
  // between this agent's `authenticate({ methodId: 'openai' })` and its
  // `session/new`. When that happens the new session config resolves a
  // non-openai auth, the openai runtime model is never captured, and it drops
  // out of `availableModels` — flaking `expect(openaiModel).toBeDefined()` in
  // the `set_config_option` test (acp-integration.test.ts:516). A per-agent
  // QWEN_HOME redirects `getGlobalQwenDir()` so the authenticate -> session/new
  // round-trip reads back exactly what this agent wrote.
  // The agent keeps writing under QWEN_HOME for a few hundred ms after it
  // exits (measured: memory/projects/usage_record files landing ~300 ms after
  // cleanup() returns), so inside rig.testDir those late writes race the
  // global teardown's recursive rm with ENOTEMPTY.
  //
  // 日本語
  // このエージェントのグローバル（ユーザースコープ）qwen 設定ディレクトリを QWEN_HOME で分離する。
  // `globalSetup` は HOME をサンドボックス化しないため、全統合テストが実際の `$HOME/.qwen` を共有し、
  // さらに `vitest.config.ts` は `fileParallelism: true`（最大 4 ファイル同時）でテストファイルを走らせる。
  // ACP の `authenticate` / `setModel` ハンドラーは `security.auth.selectedType`（と `model.name`）を
  // ユーザースコープへ保存するため、並行するテスト（例: `system-control` の `setModel('qwen3-...')`）が、
  // このエージェントの `authenticate({ methodId: 'openai' })` と `session/new` の間に保存済みの認証種別を
  // 上書きしてしまうことがある。そうなると新しいセッションの設定は openai 以外の認証に解決され、openai の
  // ランタイムモデルが取り込まれず `availableModels` から消え、`set_config_option` テスト
  // （acp-integration.test.ts:516）の `expect(openaiModel).toBeDefined()` が不安定に失敗する。
  // エージェントごとの QWEN_HOME で `getGlobalQwenDir()` の向き先を変えれば、authenticate → session/new の
  // 往復は、このエージェント自身が書いた内容をそのまま読み戻す。
  // エージェントは終了後も数百 ms の間 QWEN_HOME 配下に書き込み続ける（実測: memory/projects/usage_record の
  // ファイルが cleanup() の戻り後 ~300ms で書かれる）ため、rig.testDir の中に置くと、その遅延書き込みが
  // グローバル teardown の再帰削除と競合して ENOTEMPTY になる。そこで OS の一時ディレクトリに作る。
  // 【注意: 実装との差異】上の英語コメントが参照する「acp-integration.test.ts:516」は古い行番号で、
  // 現在 `expect(openaiModel).toBeDefined()` は 'supports session/set_config_option ...' テスト内の別の行にある。
  // また現在のそのテストは modelProviders で決定的なモデルを注入しており、この競合への依存度は下がっている。
  const qwenHome = mkdtempSync(join(tmpdir(), ACP_HOME_PREFIX));

  const agent = spawn(
    'node',
    [rig.bundlePath, acpFlag, '--no-chat-recording'],
    {
      cwd: rig.testDir!,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...options?.env, QWEN_HOME: qwenHome },
    },
  );

  agent.stderr?.on('data', (chunk) => {
    stderr.push(chunk.toString());
  });

  // 【補足】stderr はテスト失敗時の診断用に全部ためておく。
  // A dead agent otherwise manifests as a request timeout: the JSON-RPC reply
  // never arrives, so the caller waits out the whole budget and reports
  // "timed out" while the exit reason sits unread in the log (#12871). Reject
  // the in-flight requests with that reason as soon as the child is gone.
  // `close` rather than `exit` so stderr has finished draining and the tail
  // below is the whole story. `cleanup()` sets `disposed` before killing, so
  // teardown cannot reject a promise nobody awaits — an unhandled rejection is
  // fatal on the github-hosted Linux lane (`dangerouslyIgnoreUnhandledErrors`
  // is off there).
  //
  // 日本語
  // これが無いと、死んだエージェントは「リクエストのタイムアウト」として現れる: JSON-RPC の返事が
  // 永遠に来ないので呼び出し側は予算いっぱい待ってから "timed out" と報告し、終了理由はログに埋もれたままになる
  // （#12871）。子プロセスが消えたら、その理由で処理中のリクエストを即座に reject する。
  // `exit` ではなく `close` を使うのは、stderr の吐き出しが完了しており、下の末尾抜粋が全容になるため。
  // `cleanup()` は kill の前に `disposed` を立てるので、後始末が「誰も await していない Promise」を reject する
  // ことはない — 未処理の reject（unhandled rejection）は github-hosted の Linux レーンでは致命的
  // （そこでは `dangerouslyIgnoreUnhandledErrors` が無効）。
  agent.once('close', (code, signal) => {
    if (disposed) {
      return;
    }
    const stderrTail = stderr.join('').trimEnd().slice(-500);
    pending.forEach(({ method, timeout, reject }, id) => {
      clearTimeout(timeout);
      reject(
        new Error(
          `Request ${id} (${method}) rejected: agent exited (code=${code} signal=${signal})` +
            (stderrTail ? `\nlast agent stderr:\n${stderrTail}` : ''),
        ),
      );
    });
    pending.clear();
  });

  // 【補足】readline で stdout を 1 行ずつ読む（ACP は改行区切り JSON-RPC）。
  const rl = createInterface({ input: agent.stdout });

  const send = (json: unknown) => {
    agent.stdin.write(`${JSON.stringify(json)}\n`);
  };

  const sendResponse = (id: number, result: unknown) => {
    send({ jsonrpc: '2.0', id, result });
  };

  // 【補足】sendRequest: id を採番して送信し、応答を Promise で返す。session/prompt だけはモデル往復を
  // 待つので長い予算（PROMPT_TIMEOUT_MS）、それ以外は REQUEST_TIMEOUT_MS を使う。
  const sendRequest = (method: string, params?: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextRequestId++;
      const budget =
        method === 'session/prompt' ? PROMPT_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Request ${id} (${method}) timed out`));
      }, budget);
      pending.set(id, { method, resolve, reject, timeout });
      send({ jsonrpc: '2.0', id, method, params });
    });

  // 【補足】handleResponse: 応答 id に対応する待機中 Promise を解決する。error 応答は Error に包み、
  // 元の JSON-RPC error を response プロパティに付ける（テストは rejects.toMatchObject({ response }) で検証）。
  const handleResponse = (msg: {
    id: number;
    result?: unknown;
    error?: { message?: string };
  }) => {
    const waiter = pending.get(msg.id);
    if (!waiter) {
      return;
    }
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

  // 【補足】handleMessage: 受信メッセージの振り分け。
  // 1. 応答（id + result/error）→ handleResponse。
  // 2. session/update 通知 → sessionUpdates に記録。
  // 3. session/request_permission → 記録したうえで permissionHandler の判断を返す。
  // 4. fs/read_text_file・fs/write_text_file → クライアント側ファイル操作を実ファイルで代行。
  // 5. 未知のリクエスト → -32601（Method not found）で拒否。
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
      });
      return;
    }

    if (
      msg.method === 'session/request_permission' &&
      typeof msg.id === 'number'
    ) {
      // Track permission request （権限確認を記録する）
      const permRequest: PermissionRequest = {
        id: msg.id,
        sessionId: msg.params?.sessionId,
        toolCall: msg.params?.toolCall,
        options: msg.params?.options,
      };
      permissionRequests.push(permRequest);

      // Use custom handler or default （カスタムハンドラーか既定のものを使う）
      const response = permissionHandler(permRequest);
      // 【補足】`'outcome' in response` で「キャンセル」側のユニオンかを判定する（型ガードとして働く）。
      if ('outcome' in response) {
        sendResponse(msg.id, { outcome: response });
      } else {
        sendResponse(msg.id, {
          outcome: { optionId: response.optionId, outcome: 'selected' },
        });
      }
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

  rl.on('line', (line) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line);
      handleMessage(msg);
    } catch {
      // Ignore non-JSON output from the agent. （エージェントの JSON 以外の出力は無視する）
    }
  });

  const waitForExit = () =>
    new Promise<void>((resolve) => {
      if (agent.exitCode !== null || agent.signalCode) {
        resolve();
        return;
      }
      agent.once('exit', () => resolve());
    });

  // 【補足】cleanup: disposed を立てて close ハンドラーによる reject を抑止し、待機中タイマーを解除、
  // 子プロセスを kill して終了を待ち、分離用の QWEN_HOME を削除する（removeScratchDir は integration-tests/scratch-dir.ts）。
  const cleanup = async () => {
    disposed = true;
    rl.close();
    pending.forEach(({ timeout }) => clearTimeout(timeout));
    pending.clear();
    agent.kill();
    await waitForExit();
    await removeScratchDir(qwenHome);
  };

  return {
    sendRequest,
    sendResponse,
    cleanup,
    stderr,
    sessionUpdates,
    permissionRequests,
    agent,
  };
}

// 【補足】ACP の基本動作を検証するスイート。サンドボックス実行時は skip。
(IS_SANDBOX ? describe.skip : describe)('acp integration', () => {
  // 【補足】スモークテスト: initialize（agentInfo.version を含む）→ authenticate → session/new →
  // session/prompt の一連が実モデル相手に通ることだけを確認する。
  it('basic smoke test', async () => {
    const rig = new TestRig();
    await rig.setup('acp load session');

    const { sendRequest, cleanup, stderr } = setupAcpTest(rig);

    try {
      const initResult = await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
        },
      });
      expect(initResult).toBeDefined();
      // 【補足】下の eslint-disable は any 型を一時的に許可するための特殊コメント。
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((initResult as any).agentInfo.version).toBeDefined();

      await sendRequest('authenticate', { methodId: 'openai' });

      const newSession = (await sendRequest('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      })) as { sessionId: string };
      expect(newSession.sessionId).toBeTruthy();

      const promptResult = await sendRequest('session/prompt', {
        sessionId: newSession.sessionId,
        prompt: [{ type: 'text', text: INITIAL_PROMPT }],
      });
      expect(promptResult).toBeDefined();
    } catch (e) {
      if (stderr.length) {
        console.error('Agent stderr:', stderr.join(''));
      }
      throw e;
    } finally {
      await cleanup();
    }
  });

  // 【補足】initialize が protocolVersion 1 を返し、session/new が利用可能モデルを返し、
  // session/set_mode で承認モード（yolo / auto-edit / default）を切り替えられることを検証する。
  it('initializes and allows setting mode', async () => {
    const rig = new TestRig();
    await rig.setup('acp mode and model');

    const { sendRequest, cleanup, stderr } = setupAcpTest(rig);

    try {
      // Test 1: Initialize and verify modes are returned （テスト 1: 初期化し、モード情報が返ることを確認）
      const initResult = (await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
        },
      })) as { protocolVersion: number };

      expect(initResult).toBeDefined();
      expect(initResult.protocolVersion).toBe(1);

      // Test 2: Authenticate （テスト 2: 認証）
      await sendRequest('authenticate', { methodId: 'openai' });

      // Test 3: Create a new session （テスト 3: 新しいセッションを作成）
      const newSession = (await sendRequest('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      })) as {
        sessionId: string;
        models: {
          availableModels: Array<{ modelId: string }>;
        };
      };
      expect(newSession.sessionId).toBeTruthy();
      expect(newSession.models.availableModels.length).toBeGreaterThan(0);

      // Test 4: Set approval mode to 'yolo' （テスト 4: 承認モードを 'yolo' に設定）
      const setModeResult = (await sendRequest('session/set_mode', {
        sessionId: newSession.sessionId,
        modeId: 'yolo',
      })) as unknown;
      expect(setModeResult).toEqual({});

      // Test 5: Set approval mode to 'auto-edit' （テスト 5: 承認モードを 'auto-edit' に設定）
      const setModeResult2 = (await sendRequest('session/set_mode', {
        sessionId: newSession.sessionId,
        modeId: 'auto-edit',
      })) as unknown;
      expect(setModeResult2).toEqual({});

      // Test 6: Set approval mode back to 'default' （テスト 6: 承認モードを 'default' に戻す）
      const setModeResult3 = (await sendRequest('session/set_mode', {
        sessionId: newSession.sessionId,
        modeId: 'default',
      })) as unknown;
      expect(setModeResult3).toEqual({});
    } catch (e) {
      if (stderr.length) {
        console.error('Agent stderr:', stderr.join(''));
      }
      throw e;
    } finally {
      await cleanup();
    }
  });

  // 【補足】認証が必要なモデルへ切り替えようとしたとき、エラーが JSON-RPC の構造化エラー
  // （code -32603 / 'Internal error' / data.details）として返ることを検証する。
  // baseUrl の 127.0.0.1:9 は接続できないダミー先で、実際の通信は発生させない意図【推測】。
  it('returns internal error details when model auth is required', async () => {
    const rig = new TestRig();
    await rig.setup('acp auth methods in error data', {
      settings: {
        modelProviders: {
          openai: [
            {
              id: 'e2e-authenticated-model',
              name: 'E2E Authenticated Model',
              baseUrl: 'http://127.0.0.1:9/v1',
              envKey: 'E2E_OPENAI_API_KEY',
            },
          ],
        },
        env: { E2E_OPENAI_API_KEY: 'test-key' },
        security: { auth: { selectedType: 'openai' } },
        model: {
          name: 'e2e-authenticated-model',
          baseUrl: 'http://127.0.0.1:9/v1',
        },
      },
    });

    const { sendRequest, cleanup, stderr } = setupAcpTest(rig);

    try {
      await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
        },
      });

      // Create a new session first （まずセッションを作成する）
      const newSession = (await sendRequest('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      })) as {
        sessionId: string;
      };

      // Request the discontinued route directly: non-OAuth sessions no longer
      // advertise it, but the auth error path must still stay structured.
      // 日本語
      // 廃止されたルート（qwen-oauth モデル）を直接要求する: OAuth 以外のセッションではもう選択肢として
      // 広告されないが、認証エラーの経路は引き続き構造化された形を保たなければならない。
      await expect(
        sendRequest('session/set_config_option', {
          sessionId: newSession.sessionId,
          configId: 'model',
          value: 'coder-model(qwen-oauth)',
        }),
      ).rejects.toMatchObject({
        response: {
          code: -32603,
          message: 'Internal error',
          data: {
            details: expect.any(String),
          },
        },
      });
    } catch (e) {
      if (stderr.length) {
        console.error('Agent stderr:', stderr.join(''));
      }
      throw e;
    } finally {
      await cleanup();
    }
  });

  // 【補足】session/set_config_option で mode・model・reasoning_effort（推論強度）を設定できること、
  // モデル切替後に reasoning_effort の選択肢が現れること、不正値が -32602 で拒否されることを検証する。
  it('supports session/set_config_option for mode, model, and reasoning effort', async () => {
    const rig = new TestRig();
    // Inject a deterministic openai provider model so `availableModels` always
    // contains a settable openai entry. The previous version relied on the
    // env-driven OPENAI_MODEL being captured as a runtime-model snapshot and
    // enumerated, which is environment-sensitive and flaked in CI (the openai
    // model could be absent from `availableModels`, failing the assertion
    // below). A registry model configured via `modelProviders` is always
    // enumerated and switchable without inference, making this test
    // deterministic regardless of how the ambient openai credentials resolve.
    // 日本語
    // 決定的な openai プロバイダーモデルを注入し、`availableModels` に設定可能な openai のエントリーが
    // 必ず含まれるようにする。以前の版は、環境変数由来の OPENAI_MODEL がランタイムモデルのスナップショットとして
    // 取り込まれ列挙されることに依存しており、環境に左右されて CI で不安定だった（openai モデルが
    // `availableModels` に無く、下のアサーションが失敗し得た）。`modelProviders` で設定したレジストリモデルは
    // 常に列挙され、推論なしで切り替え可能なので、周囲の openai 認証情報がどう解決されてもこのテストは決定的になる。
    await rig.setup('acp set config option', {
      settings: {
        modelProviders: {
          openai: [
            {
              id: 'e2e-set-config-option-model',
              name: 'E2E Set Config Option Model',
              baseUrl: 'https://api.openai.com/v1',
              envKey: 'OPENAI_API_KEY',
            },
          ],
        },
      },
    });

    const { sendRequest, cleanup, stderr } = setupAcpTest(rig, {
      env: { OPENAI_MODEL: 'qwen3-coder-plus' },
    });

    try {
      // Initialize （初期化する）
      await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
        },
      });

      await sendRequest('authenticate', { methodId: 'openai' });

      // Create a new session （新しいセッションを作成）
      const newSession = (await sendRequest('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      })) as {
        sessionId: string;
        models: {
          availableModels: Array<{ modelId: string }>;
        };
        configOptions: Array<{
          id: string;
          category?: string;
          currentValue: string;
          options: Array<{ value: string; name: string }>;
        }>;
      };
      expect(newSession.sessionId).toBeTruthy();

      // 【補足】初期状態（環境変数由来のモデル）では reasoning_effort の設定項目が無いことを確認する。
      const initialReasoningOption = newSession.configOptions.find(
        (opt) => opt.id === 'reasoning_effort',
      );
      expect(initialReasoningOption).toBeUndefined();

      // Test: Set mode using set_config_option （テスト: set_config_option でモードを設定）
      const setModeResult = (await sendRequest('session/set_config_option', {
        sessionId: newSession.sessionId,
        configId: 'mode',
        value: 'yolo',
      })) as {
        configOptions: Array<{
          id: string;
          currentValue: string;
          options: Array<{ value: string; name: string; description: string }>;
        }>;
      };

      expect(setModeResult).toBeDefined();
      expect(Array.isArray(setModeResult.configOptions)).toBe(true);
      expect(setModeResult.configOptions.length).toBeGreaterThanOrEqual(2);

      // Find mode option （mode の項目を探す）
      const modeOption = setModeResult.configOptions.find(
        (opt) => opt.id === 'mode',
      );
      expect(modeOption).toBeDefined();
      expect(modeOption!.currentValue).toBe('yolo');
      expect(Array.isArray(modeOption!.options)).toBe(true);
      expect(modeOption!.options.some((o) => o.value === 'yolo')).toBe(true);

      // Find model option （model の項目を探す）
      const modelOption = setModeResult.configOptions.find(
        (opt) => opt.id === 'model',
      );
      expect(modelOption).toBeDefined();
      expect(modelOption!.currentValue).toBeTruthy();

      // Test: Set model using set_config_option
      // Target the deterministic openai provider model injected via settings
      // above (avoids auth issues and is always present in `availableModels`).
      // 日本語
      // テスト: set_config_option でモデルを設定する。
      // 上の settings で注入した決定的な openai プロバイダーモデルを対象にする
      // （認証の問題を避けられ、`availableModels` に常に存在する）。
      const openaiModel = newSession.models.availableModels.find((model) =>
        model.modelId.includes('e2e-set-config-option-model'),
      );
      expect(openaiModel).toBeDefined();

      const setModelResult = (await sendRequest('session/set_config_option', {
        sessionId: newSession.sessionId,
        configId: 'model',
        value: openaiModel!.modelId,
      })) as {
        configOptions: Array<{
          id: string;
          currentValue: string;
          options: Array<{ value: string; name: string; description: string }>;
        }>;
      };

      expect(setModelResult).toBeDefined();
      expect(Array.isArray(setModelResult.configOptions)).toBe(true);

      // Verify model was updated （モデルが更新されたことを確認）
      const updatedModelOption = setModelResult.configOptions.find(
        (opt) => opt.id === 'model',
      );
      expect(updatedModelOption).toBeDefined();
      expect(updatedModelOption!.currentValue).toBe(openaiModel!.modelId);
      // 【補足】切替後のモデルでは reasoning_effort（category: thought_level）が現れ、既定値 'default' と
      // 7 段階の選択肢を持つことを確認する。続けて 'xhigh' への変更、'default' への戻し、不正値 'ultra' の拒否を検証する。
      const reasoningOption = setModelResult.configOptions.find(
        (opt) => opt.id === 'reasoning_effort',
      );
      expect(reasoningOption).toMatchObject({
        category: 'thought_level',
        currentValue: 'default',
      });
      expect(reasoningOption?.options.map((option) => option.value)).toEqual([
        'none',
        'default',
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]);

      const setReasoningResult = (await sendRequest(
        'session/set_config_option',
        {
          sessionId: newSession.sessionId,
          configId: 'reasoning_effort',
          value: 'xhigh',
        },
      )) as {
        configOptions: Array<{ id: string; currentValue: string }>;
      };
      expect(
        setReasoningResult.configOptions.find(
          (opt) => opt.id === 'reasoning_effort',
        )?.currentValue,
      ).toBe('xhigh');

      const resetReasoningResult = (await sendRequest(
        'session/set_config_option',
        {
          sessionId: newSession.sessionId,
          configId: 'reasoning_effort',
          value: 'default',
        },
      )) as {
        configOptions: Array<{ id: string; currentValue: string }>;
      };
      expect(
        resetReasoningResult.configOptions.find(
          (opt) => opt.id === 'reasoning_effort',
        )?.currentValue,
      ).toBe('default');

      await expect(
        sendRequest('session/set_config_option', {
          sessionId: newSession.sessionId,
          configId: 'reasoning_effort',
          value: 'ultra',
        }),
      ).rejects.toMatchObject({
        response: {
          code: -32602,
          message:
            'Invalid params: Unknown reasoning effort: ultra. Choose one of: default, none, low, medium, high, xhigh, max',
        },
      });
    } catch (e) {
      if (stderr.length) {
        console.error('Agent stderr:', stderr.join(''));
      }
      throw e;
    } finally {
      await cleanup();
    }
  });

  // 【補足】未対応の configId を指定すると -32602（Invalid params）で拒否されることを検証する。
  it('returns error for invalid configId in set_config_option', async () => {
    const rig = new TestRig();
    await rig.setup('acp set config option error');

    const { sendRequest, cleanup, stderr } = setupAcpTest(rig);

    try {
      // Initialize （初期化する）
      await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
        },
      });

      await sendRequest('authenticate', { methodId: 'openai' });

      // Create a new session （新しいセッションを作成）
      const newSession = (await sendRequest('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      })) as { sessionId: string };
      expect(newSession.sessionId).toBeTruthy();

      // Test: Invalid configId should return error （テスト: 不正な configId はエラーを返すべき）
      await expect(
        sendRequest('session/set_config_option', {
          sessionId: newSession.sessionId,
          configId: 'invalid_config',
          value: 'some_value',
        }),
      ).rejects.toMatchObject({
        response: {
          code: -32602,
          message: 'Invalid params: Unsupported configId: invalid_config',
        },
      });
    } catch (e) {
      if (stderr.length) {
        console.error('Agent stderr:', stderr.join(''));
      }
      throw e;
    } finally {
      await cleanup();
    }
  });

  // 【補足】セッション作成後に available_commands_update 通知でスラッシュコマンド一覧が届き、
  // その中に init コマンドが含まれることを検証する。
  it('receives available_commands_update with slash commands after session creation', async () => {
    const rig = new TestRig();
    await rig.setup('acp slash commands');

    const { sendRequest, cleanup, stderr, sessionUpdates } = setupAcpTest(rig);

    try {
      // Initialize （初期化する）
      await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
        },
      });

      await sendRequest('authenticate', { methodId: 'openai' });

      // Create a new session （新しいセッションを作成）
      const newSession = (await sendRequest('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      })) as { sessionId: string };
      expect(newSession.sessionId).toBeTruthy();

      // 【補足】通知は非同期に届くので、rig.poll で最大 5 秒（100ms 間隔）待つ。
      await rig.poll(
        () =>
          sessionUpdates.some(
            (update) =>
              update.update?.sessionUpdate === 'available_commands_update',
          ),
        5000,
        100,
      );

      // Verify available_commands_update is received （available_commands_update を受け取ったことを確認）
      const commandsUpdate = sessionUpdates.find(
        (update) =>
          update.update?.sessionUpdate === 'available_commands_update',
      );

      expect(commandsUpdate).toBeDefined();
      expect(commandsUpdate?.update?.availableCommands).toBeDefined();
      expect(Array.isArray(commandsUpdate?.update?.availableCommands)).toBe(
        true,
      );

      // Verify that the 'init' command is present (the only allowed built-in command for ACP) （'init' コマンドがあることを確認する（ACP で許可される唯一の組み込みコマンド））
      const initCommand = commandsUpdate?.update?.availableCommands?.find(
        (cmd) => cmd.name === 'init',
      );
      expect(initCommand).toBeDefined();
      expect(initCommand?.description).toBeTruthy();

      // Note: We don't test /init execution here because it triggers a complex
      // multi-step process (listing files, reading up to 10 files, generating QWEN.md)
      // that can take 30-60+ seconds, exceeding the request timeout.
      // The slash command execution path is tested via simpler prompts in other tests.
      // 日本語
      // 注: ここでは /init の実行はテストしない。ファイル一覧取得、最大 10 ファイルの読み込み、QWEN.md の生成という
      // 複雑な多段処理を起動し、30〜60 秒以上かかってリクエストのタイムアウトを超えるため。
      // スラッシュコマンドの実行経路は、他のテストのより単純なプロンプトで検証している。
    } catch (e) {
      if (stderr.length) {
        console.error('Agent stderr:', stderr.join(''));
      }
      throw e;
    } finally {
      await cleanup();
    }
  });

  // 【補足】plan モードで exit_plan_mode ツールが呼ばれたとき、kind: switch_mode の権限確認が届き、
  // proceed_always で承認すると current_mode_update（auto-edit）通知が来ることを検証する。
  // 実モデルの挙動は非決定的なので、ツールが呼ばれなかった場合は構造の検証だけで合格とする。
  it('handles exit plan mode with permission request and mode update notification', async () => {
    const rig = new TestRig();
    await rig.setup('acp exit plan mode');

    // Track which permission requests we've seen （どの権限確認を見たかを記録する）
    const planModeRequests: PermissionRequest[] = [];

    const {
      sendRequest,
      cleanup,
      stderr,
      sessionUpdates,
      permissionRequests,
      agent,
    } = setupAcpTest(rig, {
      permissionHandler: (request) => {
        // Track all permission requests for later verification
        // Auto-approve exit plan mode requests with "proceed_always" to trigger auto-edit mode
        // 日本語
        // 後で検証できるよう全権限確認を記録する。
        // exit plan mode の確認は "proceed_always" で自動承認し、auto-edit モードへの切替を起こす。
        if (request.toolCall?.kind === 'switch_mode') {
          planModeRequests.push(request);
          // Return proceed_always to switch to auto-edit mode （proceed_always を返して auto-edit モードに切り替える）
          return { optionId: 'proceed_always' };
        }
        // Auto-approve all other requests （その他の要求はすべて自動承認）
        return { optionId: 'proceed_once' };
      },
    });

    try {
      // Initialize （初期化する）
      await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
        },
      });

      await sendRequest('authenticate', { methodId: 'openai' });

      // Create a new session （新しいセッションを作成）
      const newSession = (await sendRequest('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      })) as { sessionId: string };
      expect(newSession.sessionId).toBeTruthy();

      // Set mode to 'plan' to enable plan mode （plan モードを有効にするためモードを 'plan' に設定）
      const setModeResult = (await sendRequest('session/set_mode', {
        sessionId: newSession.sessionId,
        modeId: 'plan',
      })) as unknown;
      expect(setModeResult).toEqual({});

      // Send a prompt that should trigger the LLM to call exit_plan_mode.
      // The prompt is designed to trigger planning behavior, but LLM
      // behavior is non-deterministic — it may take too long or never call
      // exit_plan_mode. Catch timeouts so the test can still verify any
      // notifications that were received.
      // 日本語
      // LLM が exit_plan_mode を呼ぶよう促すプロンプトを送る。
      // プランニング動作を引き起こすよう作ってあるが、LLM の挙動は非決定的で、時間がかかりすぎたり
      // exit_plan_mode を一度も呼ばなかったりする。タイムアウトは捕捉し、受け取った通知だけでも検証できるようにする。
      try {
        const promptResult = await sendRequest('session/prompt', {
          sessionId: newSession.sessionId,
          prompt: [
            {
              type: 'text',
              text: 'Create a simple hello world function in Python. Make a brief plan and when ready, use the exit_plan_mode tool to present it for approval.',
            },
          ],
        });
        expect(promptResult).toBeDefined();
      } catch (e) {
        // Only the harness's own `session/prompt` timeout is acceptable — LLM
        // behavior is non-deterministic. JSON-RPC errors (errors with a
        // `response` property) indicate a real problem and must be surfaced.
        // 日本語
        // 許容するのはハーネス自身の `session/prompt` タイムアウトだけ（LLM の挙動は非決定的）。
        // JSON-RPC エラー（`response` プロパティを持つエラー）は本物の問題を示すので表面化させる。
        if (
          !(e instanceof Error) ||
          'response' in e ||
          !/^Request \d+ \(session\/prompt\) timed out$/.test(e.message)
        ) {
          throw e;
        }
        // A dead agent also manifests as a timeout. Surface the crash instead
        // of swallowing it as an acceptable slow-LLM path.
        // 日本語
        // 死んだエージェントもタイムアウトとして現れる。許容可能な「遅い LLM」経路として握りつぶさず、クラッシュを表面化させる。
        if (agent.exitCode !== null || agent.signalCode !== null) {
          throw e;
        }
        console.error(
          'session/prompt did not complete (continuing with partial verification):',
          e,
        );
      }

      // Poll for mode_update notification after switch_mode, bounded at 5 s.
      // A fixed delay races the slow-LLM path: switch_mode can arrive just
      // after the timeout, and mode_update may land after the wait window.
      // 日本語
      // switch_mode の後の mode_update 通知を最大 5 秒ポーリングする。
      // 固定の待機時間だと遅い LLM の経路と競合する: switch_mode がタイムアウト直後に届いたり、
      // mode_update が待機時間の後に届いたりし得る。
      await rig.poll(
        () => {
          const hasSwitchMode = permissionRequests.some(
            (req) => req.toolCall?.kind === 'switch_mode',
          );
          if (!hasSwitchMode) return false;
          return sessionUpdates.some(
            (update) => update.update?.sessionUpdate === 'current_mode_update',
          );
        },
        5000,
        250,
      );

      // Verify: If exit_plan_mode was called, we should have received:
      // 1. A permission request with kind: "switch_mode"
      // 2. A current_mode_update notification after approval
      // 日本語
      // 検証: exit_plan_mode が呼ばれたなら、次を受け取っているはず:
      // 1. kind: "switch_mode" の権限確認
      // 2. 承認後の current_mode_update 通知

      // Check for switch_mode permission requests （switch_mode の権限確認を確認）
      const switchModeRequests = permissionRequests.filter(
        (req) => req.toolCall?.kind === 'switch_mode',
      );

      // Check for current_mode_update notifications （current_mode_update 通知を確認）
      const modeUpdateNotifications = sessionUpdates.filter(
        (update) => update.update?.sessionUpdate === 'current_mode_update',
      );

      // If the LLM called exit_plan_mode, verify the flow （LLM が exit_plan_mode を呼んでいたら、その流れを検証する）
      if (switchModeRequests.length > 0) {
        // Verify permission request structure （権限確認の構造を検証）
        const permReq = switchModeRequests[0];
        expect(permReq.toolCall).toBeDefined();
        expect(permReq.toolCall?.kind).toBe('switch_mode');
        expect(permReq.toolCall?.status).toBe('pending');
        expect(permReq.options).toBeDefined();
        expect(Array.isArray(permReq.options)).toBe(true);

        // Verify options include appropriate choices （選択肢に適切なもの（allow_once / allow_always）が含まれることを確認）
        const optionKinds = permReq.options?.map((opt) => opt.kind) ?? [];
        expect(optionKinds).toContain('allow_once');
        expect(optionKinds).toContain('allow_always');

        // After approval, should have received current_mode_update （承認後、current_mode_update を受け取っているはず）
        expect(modeUpdateNotifications.length).toBeGreaterThan(0);

        // Verify mode update structure （モード更新の構造を検証）
        const modeUpdate = modeUpdateNotifications[0];
        expect(modeUpdate.sessionId).toBe(newSession.sessionId);
        expect(modeUpdate.update?.currentModeId).toBeDefined();
        // Mode should be auto-edit since we approved with proceed_always （proceed_always で承認したのでモードは auto-edit のはず）
        expect(modeUpdate.update?.currentModeId).toBe('auto-edit');
      }

      // Note: If the LLM didn't call exit_plan_mode, that's acceptable
      // since LLM behavior is non-deterministic. The test setup and structure
      // is verified regardless.
      // 日本語
      // 注: LLM が exit_plan_mode を呼ばなかった場合も、LLM の挙動は非決定的なので許容する。
      // テストのセットアップと構造はいずれにせよ検証される。
    } catch (e) {
      if (stderr.length) {
        console.error('Agent stderr:', stderr.join(''));
      }
      throw e;
    } finally {
      await cleanup();
    }
  });

  // 【補足】plan モードでは書き込み系ツール（write_file）が実行前にブロックされることを検証する（issue #1806）。
  // 偽サーバーは 1 回目のストリーミング要求に write_file のツール呼び出しを返し、2 回目以降は 'Done.' を返す。
  // stream=false の要求（関連メモリ選択などの補助呼び出し【推測】）には空の選択結果 JSON を返す。
  it('blocks write tools in plan mode (issue #1806)', async () => {
    const rig = new TestRig();
    await rig.setup('acp plan mode enforcement');
    let streamingRequestIndex = 0;
    const fakeServer = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      if (streamingRequestIndex++ === 0) {
        return {
          toolCalls: [
            fakeToolCall('write_file', {
              file_path: join(rig.testDir!, 'test.txt'),
              content: 'Hello World',
            }),
          ],
        };
      }
      return { content: 'Done.' };
    });

    const toolCallEvents: Array<{
      toolName: string;
      status: string;
      error?: string;
    }> = [];

    // 【補足】偽サーバーへ向けるための環境変数。NO_PROXY は環境のプロキシがローカル通信を横取りしないようにするため。
    const { sendRequest, cleanup, stderr, sessionUpdates } = setupAcpTest(rig, {
      env: {
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: fakeServer.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
    });

    try {
      await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      });
      await sendRequest('authenticate', { methodId: 'openai' });

      const newSession = (await sendRequest('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      })) as { sessionId: string };

      // Set mode to 'plan' （モードを 'plan' に設定）
      const setModeResult = (await sendRequest('session/set_mode', {
        sessionId: newSession.sessionId,
        modeId: 'plan',
      })) as unknown;
      expect(setModeResult).toEqual({});

      // Try to create a file - this should be blocked by plan mode （ファイル作成を試みる — plan モードでブロックされるはず）
      const promptResult = await sendRequest('session/prompt', {
        sessionId: newSession.sessionId,
        prompt: [
          {
            type: 'text',
            text: 'Create a file called test.txt with content "Hello World"',
          },
        ],
      });
      expect(promptResult).toBeDefined();

      // Collect tool call events from session updates （session update からツール呼び出しイベントを集める）
      sessionUpdates.forEach((update) => {
        // 【補足】tool_call_update の _meta.toolName でツール名を、content のテキストでエラー内容を取り出す。
        if (update.update?.sessionUpdate === 'tool_call_update') {
          const toolUpdate = update.update as {
            sessionUpdate: string;
            status?: string;
            content?: Array<{ content?: { text?: string } }>;
            _meta?: { toolName?: string };
          };
          if (toolUpdate._meta?.toolName) {
            toolCallEvents.push({
              toolName: toolUpdate._meta.toolName,
              status: toolUpdate.status ?? 'unknown',
              error: toolUpdate.content
                ?.map(({ content }) => content?.text ?? '')
                .join('\n'),
            });
          }
        }
      });

      const writeFileEvents = toolCallEvents.filter(
        (e) => e.toolName === 'write_file',
      );

      const blockedEvent = writeFileEvents.find(
        (e) => e.status === 'failed' && /plan mode/i.test(e.error ?? ''),
      );
      expect(
        blockedEvent,
        `expected a failed write_file tool_call_update blocked by plan mode; events=${JSON.stringify(toolCallEvents)}`,
      ).toBeDefined();
      // The ACP session gate says "Plan mode is active"; the core scheduler
      // that the unified agent loop goes through says "Tool blocked by plan
      // mode". Either wording proves the guard fired; the file assertion
      // below proves nothing ran.
      // 日本語
      // ACP セッション側のゲートは "Plan mode is active" と言い、統合エージェントループが通る core の
      // スケジューラは "Tool blocked by plan mode" と言う。どちらの文言でもガードが働いた証拠になり、
      // 下のファイルのアサーションが「何も実行されなかった」ことを証明する。
      expect(blockedEvent?.error).toMatch(/plan mode/i);

      // Verify the file was NOT created （ファイルが作られていないことを確認）
      const fs = await import('fs');
      const path = await import('path');
      const testFilePath = path.join(rig.testDir!, 'test.txt');
      const fileExists = fs.existsSync(testFilePath);
      expect(fileExists).toBe(false);
    } catch (e) {
      if (stderr.length) console.error('Agent stderr:', stderr.join(''));
      throw e;
    } finally {
      await cleanup();
      await fakeServer.close();
    }
  });

  // 【補足】通常モードでは write_file のツール呼び出しが ACP 経由で最後まで実行されることを検証する:
  // (1) tool_call_update に 'completed' が出る、(2) 実ファイルに内容が書かれる、
  // (3) ツール結果（role: tool, 同じ tool_call_id）が次のモデル要求に含まれて送り返される。
  it('runs a write_file tool call to completion over ACP', async () => {
    const rig = new TestRig();
    await rig.setup('acp tool call completion');
    const targetPath = join(rig.testDir!, 'acp-tool.txt');
    const toolCallId = 'call_acp_write_file';
    let streamingRequestIndex = 0;
    const fakeServer = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      if (streamingRequestIndex++ === 0) {
        return {
          toolCalls: [
            fakeToolCall(
              'write_file',
              { file_path: targetPath, content: 'written over ACP' },
              toolCallId,
            ),
          ],
        };
      }
      return { content: 'Done.' };
    });

    const { sendRequest, cleanup, stderr, sessionUpdates } = setupAcpTest(rig, {
      env: {
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: fakeServer.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
    });

    try {
      await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      });
      await sendRequest('authenticate', { methodId: 'openai' });

      const newSession = (await sendRequest('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      })) as { sessionId: string };

      const promptResult = await sendRequest('session/prompt', {
        sessionId: newSession.sessionId,
        prompt: [
          {
            type: 'text',
            text: 'Write "written over ACP" to acp-tool.txt',
          },
        ],
      });
      expect(promptResult).toBeDefined();

      const writeFileStatuses: Array<string | undefined> = [];
      sessionUpdates.forEach((update) => {
        if (update.update?.sessionUpdate !== 'tool_call_update') {
          return;
        }
        const toolUpdate = update.update as {
          status?: string;
          _meta?: { toolName?: string };
        };
        if (toolUpdate._meta?.toolName === 'write_file') {
          writeFileStatuses.push(toolUpdate.status);
        }
      });
      expect(
        writeFileStatuses,
        'expected a tool_call_update that reports the write_file call completed',
      ).toContain('completed');

      // The terminal status alone would also hold if the tool reported success
      // without touching the disk, so assert the write itself.
      // 日本語
      // 終了ステータスだけでは、ツールがディスクに触れずに成功を報告した場合でも成立してしまうので、書き込み自体を検証する。
      expect(readFileSync(targetPath, 'utf8')).toBe('written over ACP');

      // 【補足】偽サーバーが受けた要求の中から、ツール結果メッセージを含むものを探す（モデルへ結果が返されたかの確認）。
      const resultRequest = fakeServer.requests.find(({ body }) =>
        Array.isArray(body['messages'])
          ? (body['messages'] as Array<Record<string, unknown>>).some(
              (message) =>
                message['role'] === 'tool' &&
                message['tool_call_id'] === toolCallId,
            )
          : false,
      );
      expect(
        resultRequest,
        'expected the write_file result to be sent back to the model',
      ).toBeDefined();
    } catch (e) {
      if (stderr.length) console.error('Agent stderr:', stderr.join(''));
      throw e;
    } finally {
      await cleanup();
      await fakeServer.close();
    }
  });

  // 【補足】トークン使用量が 2 系統で通知されることを検証する:
  // - 独自の _meta.usage（agent_message_chunk に付く）
  // - 標準 ACP の usage_update（used = 入力トークン数 321、size = コンテキストウィンドウ 128_000）
  // さらに両者の入力トークン数が一致することを確認する。
  it('receives private usage metadata and standard ACP usage updates', async () => {
    const fakeServer = await startFakeOpenAIServer(() => ({
      content: 'hello',
      usage: {
        prompt_tokens: 321,
        completion_tokens: 1,
        total_tokens: 322,
      },
    }));
    const rig = new TestRig();
    await rig.setup('acp usage metadata', {
      settings: {
        model: {
          generationConfig: { contextWindowSize: 128_000 },
        },
      },
    });

    const { sendRequest, cleanup, stderr, sessionUpdates } = setupAcpTest(rig, {
      env: {
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: fakeServer.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
    });

    try {
      await sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
      });
      await sendRequest('authenticate', { methodId: 'openai' });

      const newSession = (await sendRequest('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      })) as { sessionId: string };

      await sendRequest('session/prompt', {
        sessionId: newSession.sessionId,
        prompt: [{ type: 'text', text: 'Say "hello".' }],
      });

      // 【補足】通知の到着を少し待つ（usage_update はプロンプト応答の後に届き得るため【推測】）。
      await delay(500);

      // Find updates with usage metadata （使用量メタデータ付きの更新を探す）
      const updatesWithUsage = sessionUpdates.filter(
        (u) =>
          u.update?.sessionUpdate === 'agent_message_chunk' &&
          u.update?._meta?.usage,
      );

      expect(updatesWithUsage.length).toBeGreaterThan(0);

      const usage = updatesWithUsage[0].update?._meta?.usage;
      expect(usage).toBeDefined();
      expect(
        typeof usage?.inputTokens === 'number' ||
          typeof usage?.promptTokens === 'number' ||
          typeof usage?.totalTokens === 'number',
      ).toBe(true);

      const standardUsageUpdates = sessionUpdates.filter(
        (u) => u.update?.sessionUpdate === 'usage_update',
      );
      expect(standardUsageUpdates.length).toBeGreaterThan(0);

      const standardUsage = standardUsageUpdates.at(-1)?.update;
      expect(standardUsage).toMatchObject({ used: 321, size: 128_000 });

      const privateInputTokens = usage?.inputTokens ?? usage?.promptTokens;
      if (typeof privateInputTokens === 'number') {
        expect(standardUsage?.used).toBe(privateInputTokens);
      }
    } catch (e) {
      if (stderr.length) console.error('Agent stderr:', stderr.join(''));
      throw e;
    } finally {
      await cleanup();
      await fakeServer.close();
    }
  });
});

// 【補足】--acp と旧フラグ --experimental-acp の後方互換性を検証するスイート。
(IS_SANDBOX ? describe.skip : describe)(
  'acp flag backward compatibility',
  () => {
    // 【補足】旧フラグでも動作し、stderr に非推奨警告が出ることを検証する。
    it('should work with deprecated --experimental-acp flag and show warning', async () => {
      const rig = new TestRig();
      await rig.setup('acp backward compatibility');

      const { sendRequest, cleanup, stderr } = setupAcpTest(rig, {
        useNewFlag: false,
      });

      try {
        const initResult = await sendRequest('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
          },
        });
        expect(initResult).toBeDefined();

        // Verify deprecation warning is shown （非推奨警告が表示されることを確認）
        const stderrOutput = stderr.join('');
        expect(stderrOutput).toContain('--experimental-acp is deprecated');
        expect(stderrOutput).toContain('Please use --acp instead');

        await sendRequest('authenticate', { methodId: 'openai' });

        const newSession = (await sendRequest('session/new', {
          cwd: rig.testDir!,
          mcpServers: [],
        })) as { sessionId: string };
        expect(newSession.sessionId).toBeTruthy();

        // Verify functionality still works （機能が引き続き動くことを確認）
        const promptResult = await sendRequest('session/prompt', {
          sessionId: newSession.sessionId,
          prompt: [{ type: 'text', text: 'Say hello.' }],
        });
        expect(promptResult).toBeDefined();
      } catch (e) {
        if (stderr.length) {
          console.error('Agent stderr:', stderr.join(''));
        }
        throw e;
      } finally {
        await cleanup();
      }
    });

    // 【補足】新フラグ --acp では非推奨警告が出ず、通常どおり動くことを検証する。
    it('should work with new --acp flag without warnings', async () => {
      const rig = new TestRig();
      await rig.setup('acp new flag');

      const { sendRequest, cleanup, stderr } = setupAcpTest(rig, {
        useNewFlag: true,
      });

      try {
        const initResult = await sendRequest('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
          },
        });
        expect(initResult).toBeDefined();

        // Verify no deprecation warning is shown （非推奨警告が表示されないことを確認）
        const stderrOutput = stderr.join('');
        expect(stderrOutput).not.toContain('--experimental-acp is deprecated');

        await sendRequest('authenticate', { methodId: 'openai' });

        const newSession = (await sendRequest('session/new', {
          cwd: rig.testDir!,
          mcpServers: [],
        })) as { sessionId: string };
        expect(newSession.sessionId).toBeTruthy();

        // Verify functionality works （機能が動くことを確認）
        const promptResult = await sendRequest('session/prompt', {
          sessionId: newSession.sessionId,
          prompt: [{ type: 'text', text: 'Say hello.' }],
        });
        expect(promptResult).toBeDefined();
      } catch (e) {
        if (stderr.length) {
          console.error('Agent stderr:', stderr.join(''));
        }
        throw e;
      } finally {
        await cleanup();
      }
    });
  },
);
