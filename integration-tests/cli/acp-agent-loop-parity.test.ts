/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * An ACP session runs each scripted scenario three times: with
 * `QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP` unset, set, and set together with
 * `QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP`. The runs must send the model the
 * same requests, send the client the same `session/update` notifications and
 * end each prompt the same way, and the third must run each of the session's
 * rounds on the event-bus kernel. Differences the shared loop makes on
 * purpose are asserted separately below.
 *
 * 日本語
 * ACP セッションで、台本化した各シナリオを 3 回実行する。
 * `QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP` 未設定（既存ループ）、設定あり（共有ループ）、
 * さらに `QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP` も設定（イベントバス・カーネル上の共有ループ）の 3 通り。
 * 3 回とも、モデルへ送るリクエスト、クライアントへ送る `session/update` 通知、
 * 各プロンプトの終わり方（stop reason）が同一でなければならず、3 回目はセッションの各ラウンドを
 * イベントバス・カーネル上で実行していなければならない。共有ループが意図的に変えている差分は、
 * 下の個別テストで別途検証する。
 */

// 【補足】このファイルの役割:
// ACP（Agent Client Protocol）モードの CLI（`node <bundle> --acp`）を子プロセスとして起動し、
// stdin/stdout 上の JSON-RPC で initialize → authenticate → session/new → session/prompt を送る
// 結合テスト。モデルは fake-openai-server.ts の偽 OpenAI 互換サーバーで台本どおり応答させる。
// 「既存ループ / 共有ループ（runAgentLoop）/ イベントバス・カーネル」の 3 アームで結果が一致する
// こと（パリティ）を確認し、エージェントループ移行時の回帰を検出するのが目的。
// 被テスト側の主な実装: packages/cli/src/acp-integration/session/Session.ts（ラウンドごとに
// 「round in its own runAgentLoop call」をデバッグログに出す）と
// packages/core/src/event-bus/adapter.ts（「runAgentLoopOnBus started」を出す）。
// 同種の非 ACP（ヘッドレス）版は integration-tests/cli/agent-loop-parity.test.ts。

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  readDebugLogs,
  TestRig,
} from '../test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIResponse,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import { ACP_HOME_PREFIX, removeScratchDir } from '../scratch-dir.js';
import { approveProjectHooks } from '../project-hook-approval.js';

// The agent trusts a client that presents the capability it was started with.
// エージェントは、起動時に渡されたケーパビリティ（capability）と同じ値を提示したクライアントを信頼する。
// 【補足】親プロセス（チャネルブリッジ等）だけが知る秘密値を環境変数で子に渡し、initialize の
// `_meta` で同じ値を示したクライアントだけを「信頼された親」として扱う仕組み。trustedParent シナリオで使う。
const PRIVATE_ACP_CAPABILITY_ENV = 'QWEN_CODE_PRIVATE_ACP_CAPABILITY';
const PARENT_CAPABILITY = 'acp-agent-loop-parity-parent';

type JsonObject = Record<string, unknown>;
// 【補足】Record<string, unknown> は Java の Map<String, Object> に近い「任意キーのオブジェクト」型。
// JSON-RPC メッセージを型を決めずに扱うための別名。

// 【補足】Scenario は 1 つのテストケースの台本。prompts を順に送り、reply が偽モデルの返答を決める。
// `?:` 付きのプロパティは省略可能（Java の Optional に近いが、未指定なら undefined になる）。
interface Scenario {
  name: string;
  prompts: string[];
  prepare?: (rig: TestRig) => void;
  settings?: JsonObject;
  /** Answers each `session/request_permission`; allows once by default. （各 `session/request_permission` への応答を返す。既定では「今回だけ許可」。） */
  permission?: (request: JsonObject) => JsonObject;
  /** The `_meta` each prompt is sent with, by index. （各プロンプトに添える `_meta`。インデックス＝プロンプトの順番。） */
  promptMeta?: Array<JsonObject | undefined>;
  /**
   * The client holds the private parent capability, as the channel bridges
   * do, so the agent keeps trusted prompt metadata such as a channel mark.
   *
   * 日本語
   * クライアントがチャネルブリッジと同様に非公開の親ケーパビリティを持つ。そのためエージェントは
   * チャネル印（channel mark）などの信頼済みプロンプトメタデータを捨てずに保持する。
   */
  trustedParent?: boolean;
  /**
   * Records the session, which a Goal needs, and waits after the prompts for
   * this many Goal turns to end.
   *
   * 日本語
   * Goal（目標）機能が必要とするためセッションを記録（chat recording）し、プロンプト送信後に
   * この回数の Goal ターンが終わるまで待つ。
   */
  goalTurns?: number;
  /** Waits after the prompts for this many background-notification turns to end. （プロンプト送信後、この回数のバックグラウンド通知ターンが終わるまで待つ。） */
  backgroundTurns?: number;
  /** The model's reply to a request that does not stream, such as a verifier's. （ストリーミングでないリクエスト（検証役 verifier の呼び出しなど）へのモデル応答。） */
  sideReply?: (body: JsonObject) => FakeOpenAIResponse;
  /** Sends `session/cancel` once this file exists in the test directory. （テストディレクトリにこのファイルが現れたら `session/cancel` を送る。） */
  cancelOnFile?: string;
  /**
   * The calls run concurrently on the shared loop, so their updates are
   * compared per call.
   *
   * 日本語
   * 共有ループでは複数のツール呼び出しが並行実行されるので、更新通知は呼び出しごとに分けて比較する
   * （全体の到着順は一致しないため）。
   */
  concurrent?: boolean;
  /**
   * The client's loop guard stops the last response as it streams, so on
   * the shared loop that request ends interrupted and reports no usage.
   *
   * 日本語
   * クライアントのループガード（1 ターンのツール呼び出し上限）が最後の応答をストリーミング中に止める。
   * そのため共有ループではそのリクエストが「中断（interrupted）」で終わり、使用量（usage）を報告しない。
   */
  cutByLoopGuard?: boolean;
  /**
   * The model's reply to a streaming request, from its message history;
   * `index` counts this run's streaming requests, retries included.
   *
   * 日本語
   * ストリーミングリクエストに対するモデルの返答を、メッセージ履歴から決める関数。
   * `index` はこの実行内のストリーミングリクエストの通し番号で、リトライも数に含む。
   */
  reply: (
    messages: JsonObject[],
    dir: string,
    index: number,
  ) => FakeOpenAIResponse;
}

interface Run {
  // 【補足】Run は 1 アーム（1 回の CLI 実行）で観測した結果。アーム間でこれらを比較する。
  requests: unknown[];
  /** Streaming requests that carry the client's date reminder. （クライアントの日付リマインダーを含むストリーミングリクエストの数。） */
  dateReminders: number;
  updates: unknown[];
  /** Each prompt's stop reason, or the error it failed with. （各プロンプトの stop reason、または失敗時のエラー。） */
  stopReasons: unknown[];
  permissions: unknown[];
  /** How many updates had arrived when each permission request did. （各権限リクエストが届いた時点で到着済みだった更新通知の数。） */
  permissionsAt: number[];
  /** The stop reason of each Goal turn, in order. （各 Goal ターンの stop reason（順番どおり）。） */
  goalTurnEnds: unknown[];
  /** The stop reason of each background-notification turn, in order. （各バックグラウンド通知ターンの stop reason（順番どおり）。） */
  backgroundTurnEnds: unknown[];
  /** The session's rounds that ran in a `runAgentLoop` call of their own. （セッションのラウンドのうち、独立した `runAgentLoop` 呼び出しで実行されたものの数。） */
  sharedRounds: number;
  /** Those of them the event-bus kernel ran. （そのうちイベントバス・カーネルが実行したものの数。） */
  kernelRounds: number;
}

const PROMPT_TIMEOUT_MS = 60_000;

/** What the session logs for each round it runs in a `runAgentLoop` call. （セッションが `runAgentLoop` 呼び出しで各ラウンドを実行するたびに出すログ。） */
const SHARED_ROUND_LOG =
  /round in its own runAgentLoop call \(prompt ([^)]+)\)/g;

/**
 * The session's rounds the event-bus adapter ran, matched to the session's
 * own by prompt ID. A subagent's rounds, which run on the kernel too, have
 * prompt IDs of their own.
 *
 * 日本語
 * イベントバス・アダプターが実行したラウンドのうち、プロンプト ID でセッション自身のラウンドと
 * 対応づけられるものを数える。サブエージェントのラウンドもカーネル上で動くが、
 * サブエージェントは独自のプロンプト ID を持つので数に入らない。
 * 【補足】手順: (1) SHARED_ROUND_LOG に一致した行からセッションのプロンプト ID 集合を作る。
 * (2) `[EVENT_BUS] ... runAgentLoopOnBus started ... (prompt X)` 行のうち X が集合に含まれるものを数える。
 */
function countKernelRounds(debugLog: string): number {
  const promptIds = new Set(
    Array.from(debugLog.matchAll(SHARED_ROUND_LOG), ([, promptId]) => promptId),
  );
  return Array.from(
    debugLog.matchAll(
      /\[EVENT_BUS\][^\n]* runAgentLoopOnBus started \S+ \(prompt ([^)]+)\)/g,
    ),
  ).filter(([, promptId]) => promptIds.has(promptId)).length;
}

/** The debug logs a run wrote under its runtime directory. （ある実行がランタイムディレクトリ配下に書いたデバッグログ。） */
function readDebugLog(runtimeDir: string): string {
  return readDebugLogs(runtimeDir);
}

/** How long the debug log must stop growing before its writes have landed. （デバッグログの書き込みが出揃ったとみなすまでに、ログの伸びが止まっている必要がある時間。） */
const DEBUG_LOG_QUIET_MS = 250;

/**
 * The CLI runs ACP behind a relaunch supervisor, so the process this test
 * signals is not the agent: the supervised child sees its input close and
 * spends its shutdown writing the debug log. Its lines are appended
 * fire-and-forget, and a round's marker can still be in flight when the
 * supervisor exits. Read the log once it has stopped growing.
 *
 * 日本語
 * CLI は ACP を再起動スーパーバイザー（relaunch supervisor）の配下で動かすため、このテストが
 * シグナルを送るプロセスはエージェント本体ではない。監視下の子プロセスは入力が閉じたことを検知し、
 * 終了処理の間にデバッグログを書く。ログ行は書きっぱなし（fire-and-forget）で追記されるので、
 * スーパーバイザーが終了した時点でもラウンドの印（marker）がまだ書き込み途中のことがある。
 * そのため、ログの伸びが止まってから読む。
 * 【補足】50ms ごとにポーリングし、DEBUG_LOG_QUIET_MS 変化が無ければ確定。最大 5 秒で打ち切る。
 */
async function readSettledDebugLog(runtimeDir: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  let quietSince = Date.now();
  let log = readDebugLog(runtimeDir);
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const next = readDebugLog(runtimeDir);
    if (next !== log) {
      log = next;
      quietSince = Date.now();
    } else if (Date.now() - quietSince >= DEBUG_LOG_QUIET_MS) {
      break;
    }
  }
  return log;
}

// A Goal's id and the record ids it cites are random in each run.
// Goal の ID と、それが引用するレコード ID は実行ごとにランダム。
// 【補足】比較前に UUID 形式の文字列を <ID> に置き換えるための正規表現（/g は全件置換）。
const RANDOM_ID =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

// A background task's id, its process and the run's own home directory.
// バックグラウンドタスクの ID、そのプロセス ID、実行ごとのホームディレクトリ。
const BACKGROUND_TASK_ID = /bg_[0-9a-f]{8}/g;
const PROCESS_ID = /(pid>|pid: |pid )\d+/g;
const RUN_HOME = new RegExp(`${ACP_HOME_PREFIX}[A-Za-z0-9]+`, 'g');

// Fields that differ between two runs of the same scenario.
// 同じシナリオでも実行ごとに値が変わるフィールド（比較前に取り除く）。
const VOLATILE_KEYS = new Set([
  'sessionId',
  'timestamp',
  'durationMs',
  'duration_ms',
  'startedAt',
  'endedAt',
  'executionId',
  'executionDurationMs',
  'apiTimeMs',
  'createdAt',
  'updatedAt',
  'activeTimeMs',
  'setAt',
  // Holds only the plan's random id.
  // プランのランダム ID しか持たないフィールド。
  'qwenTodoPlan',
]);

// The current loop runs a Stop-hook or Todo Stop Guard continuation under a
// prompt id of its own; the shared loop's client keeps the turn's.
// 既存ループは Stop フックや Todo Stop Guard による継続ターンを独自のプロンプト ID で実行するが、
// 共有ループのクライアントはそのターン本来の ID を保つ。
// 【補足】そのため `_stop_hook_N` 等の接尾辞を削って両者を同じ形に正規化する。
const CONTINUATION_PROMPT_ID =
  /(########\d+)_(?:stop_hook|todo_stop_guard)_\d+/g;

// 【補足】クライアント（CLI 側）がユーザーメッセージに差し込む日付リマインダーの先頭部分。
// 比較対象からは除外し、件数だけ dateReminders で別に確認する。
const DATE_REMINDER =
  /^<system-reminder>\n(?:Today's date is |The date has changed since earlier in this conversation\. )/;

// 【補足】履歴中の tool ロールのメッセージ数＝これまでに返したツール結果の数。
// 偽モデルは「何回目のツール結果か」で次の返答を切り替えるのに使う。
const toolResults = (messages: JsonObject[]) =>
  messages.filter((message) => message['role'] === 'tool').length;

// 【補足】system-reminder を含まない user メッセージの数＝実際のユーザーターン数。
const userTurns = (messages: JsonObject[]) =>
  messages.filter(
    (message) =>
      message['role'] === 'user' &&
      !JSON.stringify(message['content']).includes('<system-reminder>'),
  ).length;

const isDateReminder = (part: unknown) =>
  typeof (part as JsonObject)?.['text'] === 'string' &&
  DATE_REMINDER.test((part as JsonObject)['text'] as string);

/** Removes the date reminder the client adds when the date changed. （日付が変わったときにクライアントが加える日付リマインダーを取り除く。） */
function withoutDateReminder(content: unknown): unknown {
  return Array.isArray(content)
    ? content.filter((part) => !isDateReminder(part))
    : content;
}

// 【補足】実行ごとに異なる値（テストディレクトリのパス、セッション ID、UUID、PID など）を
// プレースホルダーに置き換え、VOLATILE_KEYS のキーを再帰的に削除して、アーム間で
// toEqual 比較できる形にする。JSON 文字列化して置換し、再パースする手法を取っている。
function normalize(value: unknown, dir: string, sessionId = ''): unknown {
  let text = JSON.stringify(value ?? null)
    .split(dir)
    .join('<DIR>')
    .replace(CONTINUATION_PROMPT_ID, '$1');
  if (sessionId) text = text.split(sessionId).join('<SESSION>');
  const replaced = JSON.parse(
    text
      .replace(RANDOM_ID, '<ID>')
      .replace(BACKGROUND_TASK_ID, 'bg_<ID>')
      .replace(PROCESS_ID, '$1<PID>')
      .replace(RUN_HOME, '<HOME>'),
  );
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (node && typeof node === 'object') {
      return Object.fromEntries(
        Object.entries(node as JsonObject)
          .filter(([key]) => !VOLATILE_KEYS.has(key))
          .map(([key, child]) => [key, strip(child)]),
      );
    }
    return node;
  };
  return strip(replaced);
}

// 【補足】偽サーバーが受けたリクエストのうちストリーミング（本来のモデル呼び出し）だけの messages。
// 非ストリーミング（記憶選択・検証役など）の副次リクエストは除外する。
const streamingMessages = (server: FakeOpenAIServer) =>
  server.requests
    .filter((request) => request.body['stream'] === true)
    .map((request) => (request.body['messages'] ?? []) as JsonObject[]);

// 【補足】モデルへ送られた各リクエストを比較用に整形する。system メッセージ（環境依存の情報を含む）と
// 日付リマインダーを除き、role/content/tool_calls/tool_call_id だけを残して正規化する。
function modelRequests(server: FakeOpenAIServer, dir: string): unknown[] {
  return streamingMessages(server).map((messages) =>
    messages
      .filter((message) => message['role'] !== 'system')
      .map(
        (message): JsonObject => ({
          ...message,
          content: withoutDateReminder(message['content']),
        }),
      )
      .filter(
        (message) =>
          !Array.isArray(message['content']) || message['content'].length > 0,
      )
      .map((message) =>
        normalize(
          {
            role: message['role'],
            content: message['content'],
            tool_calls: message['tool_calls'],
            tool_call_id: message['tool_call_id'],
          },
          dir,
        ),
      ),
  );
}

/** Leaves out scheduled command updates and loop-specific Hook diagnostics. （定期的なコマンド一覧の更新と、ループ固有のフック診断情報は除外する。） */
const isPromptUpdate = (update: unknown) => {
  const frame = update as JsonObject | undefined;
  const meta = frame?.['_meta'] as JsonObject | undefined;
  return (
    frame?.['sessionUpdate'] !== 'available_commands_update' &&
    meta?.['hookLifecycle'] === undefined
  );
};

/** The usage and the request end a finished response reports. （応答の完了時に報告される使用量（usage）とリクエスト終了通知かどうか。） */
const isResponseEnd = (update: unknown) => {
  const meta = (update as JsonObject)?.['_meta'] as JsonObject | undefined;
  return (
    meta?.['usage'] !== undefined ||
    (meta?.['executionLifecycle'] as JsonObject | undefined)?.['phase'] ===
      'ended'
  );
};

/** Each call's updates in order, and the updates of no call in order. （ツール呼び出しごとの更新（順序どおり）と、どの呼び出しにも属さない更新（順序どおり）。） */
function byToolCall(updates: unknown[]) {
  const calls: Record<string, unknown[]> = {};
  const others: unknown[] = [];
  for (const update of updates) {
    const id = (update as JsonObject)?.['toolCallId'];
    if (typeof id === 'string') (calls[id] ??= []).push(update);
    else others.push(update);
  }
  return { calls, others };
}

// 【補足】既定の権限応答: ACP の request_permission に「今回だけ許可（proceed_once）」で答える。
const allowOnce = () => ({
  outcome: { outcome: 'selected', optionId: 'proceed_once' },
});

// 【補足】コンテナサンドボックス（docker/podman）では子 CLI をホスト側から直接起動する
// この方式が使えないため、describe.skip で丸ごとスキップする。
(IS_CONTAINER_SANDBOX ? describe.skip : describe)(
  'ACP agent loop parity (experimental.unifiedAgentLoop)',
  () => {
    let rig: TestRig | undefined;
    let server: FakeOpenAIServer | undefined;

    afterEach(async () => {
      await server?.close();
      server = undefined;
      await rig?.cleanup();
      rig = undefined;
    });

    // 【補足】run(): 1 シナリオを 1 アームで実行し、観測結果（Run）を返す。
    // shared=true で共有ループ、kernel=true でイベントバス・カーネルを有効化する。
    // 手順: (1) TestRig で作業ディレクトリを準備 (2) 偽 OpenAI サーバー起動
    // (3) 環境変数を組み立てて `--acp` の子プロセスを spawn (4) JSON-RPC で各プロンプトを送信
    // (5) Goal/バックグラウンドのターン終了を待ち、デバッグログを読む (6) 子を kill して後始末。
    async function run(
      scenario: Scenario,
      shared: boolean,
      kernel = false,
    ): Promise<Run> {
      await server?.close();
      await rig?.cleanup();
      rig = new TestRig();
      await rig.setup(`acp-agent-loop-parity ${scenario.name}`, {
        // The follow-up suggestion request runs after the prompt returns and
        // may or may not land before the agent stops, so leave it out.
        // 追加提案（follow-up suggestion）のリクエストはプロンプトが返った後に走り、エージェント停止前に
        // 届くかどうかが不定なので、無効化して比較対象から外す。
        settings: {
          ...scenario.settings,
          ui: { enableFollowupSuggestions: false },
        },
      });
      const dir = rig.testDir!;
      scenario.prepare?.(rig);
      // Snapshot the fixture's home writes before the child can touch it.
      // 子プロセスが触る前に、フィクスチャのホームディレクトリの中身をスナップショットしておく。
      // 【補足】最後に同じ一覧と比較し、ランタイムの一時ファイルがワークスペースへ漏れていないか確認する。
      const homeBefore = readdirSync(join(dir, '.qwen-home')).sort();
      // 【補足】偽サーバーのハンドラー: stream=true（本来のモデル呼び出し）はシナリオの reply に、
      // それ以外（副次リクエスト）は sideReply か、既定の「選択された記憶なし」JSON に振り分ける。
      let streamingIndex = 0;
      server = await startFakeOpenAIServer(
        ({ body }) =>
          body['stream'] === true
            ? scenario.reply(
                (body['messages'] ?? []) as JsonObject[],
                dir,
                streamingIndex++,
              )
            : (scenario.sideReply?.(body) ?? {
                content: '{"selected_memories":[]}',
              }),
        fakeServerHostOptions(),
      );
      const noProxy = IS_CONTAINER_SANDBOX
        ? CONTAINER_SANDBOX_NO_PROXY
        : '127.0.0.1,localhost';
      const qwenHome = mkdtempSync(join(tmpdir(), ACP_HOME_PREFIX));
      // Project hooks need both authorities available: enable the trust
      // feature (the inherited rig trust store grants the workspace; no
      // trust-store file here because the request snapshot encodes this
      // directory's tree) and record the approval an interactive user
      // would give for scenarios that declare hooks.
      // プロジェクトフックを使うには 2 つの許可が必要: 信頼（trust）機能を有効にする（ワークスペースは
      // 継承した TestRig の信頼ストアが許可済み。リクエストのスナップショットがこのディレクトリの
      // ツリーを含むため、ここには信頼ストアのファイルを置かない）ことと、フックを宣言するシナリオでは
      // 対話ユーザーが与えるはずの承認を記録しておくこと（approveProjectHooks）。
      writeFileSync(
        join(qwenHome, 'settings.json'),
        JSON.stringify({ security: { folderTrust: { enabled: true } } }),
      );
      if (scenario.settings?.['hooks']) approveProjectHooks(qwenHome, dir);
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        OPENAI_API_KEY: 'fake-key',
        OPENAI_BASE_URL: server.baseUrl,
        OPENAI_MODEL: 'fake-model',
        QWEN_MODEL: 'fake-model',
        NO_PROXY: noProxy,
        no_proxy: noProxy,
        QWEN_HOME: qwenHome,
        // TestRig keeps QWEN_RUNTIME_DIR inside the workspace; leaving it
        // there lets the session runtime write `tmp/<hash>` into the directory
        // each run's request snapshot encodes, so give each run its own
        // scratch runtime outside the workspace.
        // TestRig は QWEN_RUNTIME_DIR をワークスペース内に置く。そのままだとセッションランタイムが
        // 各実行のリクエストスナップショットに含まれるディレクトリへ `tmp/<hash>` を書いてしまうので、
        // 実行ごとにワークスペース外の専用ランタイムを与える。
        QWEN_RUNTIME_DIR: qwenHome,
        // The debug log records the rounds each loop ran.
        // デバッグログに各ループが実行したラウンドが記録される。
        QWEN_DEBUG_LOG_FILE: '1',
      };
      // Force both directions explicitly so an off arm stays off even after a
      // future surface-default flip, and each arm forces every surface together
      // (whole-value env) so the process-wide round count is a valid identity.
      // オン/オフの両方向を明示的に強制する。将来、画面（surface）ごとの既定値が変わってもオフのアームが
      // オフのままになるように。また各アームは全 surface を一括で強制する（値全体を指定する環境変数）ので、
      // プロセス全体のラウンド数がアームの識別として有効になる。
      env['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP'] = shared ? '1' : '0';
      env['QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP'] = kernel ? '1' : '0';
      delete env[PRIVATE_ACP_CAPABILITY_ENV];
      if (scenario.trustedParent) {
        env[PRIVATE_ACP_CAPABILITY_ENV] = PARENT_CAPABILITY;
      }
      // 【補足】`--acp` で ACP サーバーとして起動。Goal は記録済みセッションが必要なので、
      // goalTurns がある場合だけ `--no-chat-recording` を付けない。
      const agent = spawn(
        'node',
        [
          rig.bundlePath,
          '--acp',
          ...(scenario.goalTurns ? [] : ['--no-chat-recording']),
        ],
        {
          cwd: dir,
          stdio: ['pipe', 'pipe', 'pipe'],
          env,
        },
      );
      let stderr = '';
      agent.stderr.on('data', (chunk: Buffer) => (stderr += chunk));

      const updates: unknown[] = [];
      const goalTurnEnds: unknown[] = [];
      const backgroundTurnEnds: unknown[] = [];
      const permissions: unknown[] = [];
      const permissionsAt: number[] = [];
      // 【補足】pending: 送信した JSON-RPC リクエストの id → 応答待ちの Promise の resolve/reject。
      // Java の CompletableFuture をマップで管理するのに近い。応答行が来たら id で取り出して完了させる。
      const pending = new Map<
        number,
        { resolve: (value: unknown) => void; reject: (error: Error) => void }
      >();
      let nextId = 1;
      const send = (message: JsonObject) =>
        agent.stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`,
        );
      // 【補足】request(): JSON-RPC リクエストを送り、応答を Promise で返す。PROMPT_TIMEOUT_MS で
      // タイムアウトさせ、エラーには stderr の末尾を添えて原因を追いやすくしている。
      const request = (method: string, params: unknown) =>
        new Promise<unknown>((resolve, reject) => {
          const id = nextId++;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(
              new Error(`${method} timed out\n${stderr.trimEnd().slice(-800)}`),
            );
          }, PROMPT_TIMEOUT_MS);
          pending.set(id, {
            resolve: (value) => {
              clearTimeout(timer);
              resolve(value);
            },
            reject: (error) => {
              clearTimeout(timer);
              reject(error);
            },
          });
          send({ id, method, params });
        });
      // 【補足】子プロセスが終了したら、応答待ちのリクエストをすべて reject する（テストが永久に待たないように）。
      agent.once('close', (code) => {
        for (const waiter of pending.values()) {
          waiter.reject(
            new Error(
              `agent exited with ${code}\n${stderr.trimEnd().slice(-800)}`,
            ),
          );
        }
        pending.clear();
      });
      // 【補足】stdout を 1 行ずつ JSON-RPC メッセージとして読む。分岐は次のとおり:
      // - id があり method が無い → こちらが送ったリクエストへの応答
      // - session/update → 更新通知を記録
      // - _qwencode/end_turn（goal / background_notification）→ 自発ターンの終了を記録
      // - id と method がある → エージェントからクライアントへのリクエスト（権限確認、ファイル読み書き、
      //   Todo Stop Guard の継続確認、途中キューの取得）に応答する。未対応は -32601（Method not found）。
      createInterface({ input: agent.stdout }).on('line', (line) => {
        if (!line.trim().startsWith('{')) return;
        const message = JSON.parse(line) as JsonObject;
        const id = message['id'];
        const method = message['method'];
        const params = message['params'] as JsonObject | undefined;
        if (typeof id === 'number' && method === undefined) {
          const waiter = pending.get(id);
          pending.delete(id);
          if (message['error']) {
            waiter?.reject(new Error(JSON.stringify(message['error'])));
          } else {
            waiter?.resolve(message['result']);
          }
          return;
        }
        if (method === 'session/update') {
          updates.push(params?.['update']);
          return;
        }
        if (method === '_qwencode/end_turn' && params?.['source'] === 'goal') {
          goalTurnEnds.push(params['reason']);
          return;
        }
        if (
          method === '_qwencode/end_turn' &&
          params?.['source'] === 'background_notification'
        ) {
          backgroundTurnEnds.push(params['reason']);
          return;
        }
        if (typeof id !== 'number' || typeof method !== 'string') return;
        if (method === 'session/request_permission') {
          permissions.push(params?.['toolCall']);
          permissionsAt.push(updates.filter(isPromptUpdate).length);
          send({
            id,
            result: (scenario.permission ?? allowOnce)(params ?? {}),
          });
        } else if (method === 'fs/read_text_file') {
          try {
            send({
              id,
              result: {
                content: readFileSync(String(params?.['path']), 'utf8'),
              },
            });
          } catch (error) {
            send({ id, error: { code: -32000, message: String(error) } });
          }
        } else if (method === 'craft/claimTodoStopGuardContinuation') {
          send({ id, result: { claimed: true, hasQueuedPrompt: false } });
        } else if (method === 'craft/drainMidTurnQueue') {
          send({ id, result: { messages: [], hasQueuedPrompt: false } });
        } else if (method === 'fs/write_text_file') {
          writeFileSync(
            String(params?.['path']),
            String(params?.['content'] ?? ''),
            'utf8',
          );
          send({ id, result: null });
        } else {
          send({ id, error: { code: -32601, message: 'Method not found' } });
        }
      });

      const stopReasons: unknown[] = [];
      let sessionId = '';
      let debugLog = '';
      // 【補足】ACP のハンドシェイク: initialize（ファイル読み書き能力を申告、必要なら親ケーパビリティを
      // `_meta` で提示）→ authenticate（openai 方式）→ session/new でセッション ID を得る。
      // `...(cond && {...})` は条件が真のときだけプロパティを展開するスプレッド構文の慣用句。
      try {
        await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
          },
          ...(scenario.trustedParent && {
            _meta: {
              'qwen-code/private-parent-capability': PARENT_CAPABILITY,
            },
          }),
        });
        await request('authenticate', { methodId: 'openai' });
        ({ sessionId } = (await request('session/new', {
          cwd: dir,
          mcpServers: [],
        })) as { sessionId: string });
        for (const [promptIndex, text] of scenario.prompts.entries()) {
          let settled = false;
          const cancelFile = scenario.cancelOnFile;
          // 【補足】cancelOnFile が指定されたシナリオでは、ファイル出現を監視する非同期ループを
          // 投げっぱなし（void）で起動し、プロンプト処理中に session/cancel を送る。
          if (cancelFile) {
            void (async () => {
              while (!settled && !existsSync(join(dir, cancelFile))) {
                await new Promise((resolve) => setTimeout(resolve, 50));
              }
              if (!settled)
                send({ method: 'session/cancel', params: { sessionId } });
            })();
          }
          try {
            const result = (await request('session/prompt', {
              sessionId,
              prompt: [{ type: 'text', text }],
              ...(scenario.promptMeta?.[promptIndex] && {
                _meta: scenario.promptMeta[promptIndex],
              }),
            })) as JsonObject;
            stopReasons.push(result['stopReason']);
          } catch (error) {
            stopReasons.push({ error: (error as Error).message });
          } finally {
            settled = true;
          }
        }
        // 【補足】自発的に始まる Goal ターン／バックグラウンド通知ターンが規定数終わるまでポーリングで待つ。
        const goalDeadline = Date.now() + PROMPT_TIMEOUT_MS;
        while (
          (goalTurnEnds.length < (scenario.goalTurns ?? 0) ||
            backgroundTurnEnds.length < (scenario.backgroundTurns ?? 0)) &&
          Date.now() < goalDeadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        // Every round has logged its marker; let those writes land first.
        // すべてのラウンドが印をログに出した後なので、その書き込みが出揃うのを待ってから読む。
        debugLog = await readSettledDebugLog(qwenHome);
      } finally {
        agent.kill();
        await new Promise((resolve) => {
          if (agent.exitCode !== null || agent.signalCode) resolve(undefined);
          else agent.once('exit', resolve);
        });
        // Keep the runtime state for post-mortem whenever TestRig.cleanup()
        // keeps the test directory, which it decides by truthiness.
        // TestRig.cleanup() がテストディレクトリを残す場合（KEEP_OUTPUT の真偽で判断）には、事後調査用に
        // ランタイム状態も残す。
        if (!process.env['KEEP_OUTPUT']) {
          await removeScratchDir(qwenHome);
        }
      }
      // The scratch runtime keeps the session runtime's `tmp/<hash>` and
      // `usage/` out of the workspace. Comparing against the pre-run listing
      // avoids copying TestRig's seeded names, and a leak fails here directly
      // rather than only when the request equality loses a race.
      // 専用ランタイムにより、セッションランタイムの `tmp/<hash>` と `usage/` はワークスペースの外に出る。
      // 実行前の一覧と比較すれば TestRig が事前に作る名前を書き写さずに済み、漏れがあればリクエスト比較が
      // 競合で偶然失敗するのを待たずに、ここで直接失敗する。
      expect(readdirSync(join(dir, '.qwen-home')).sort()).toEqual(homeBefore);
      return {
        requests: modelRequests(server, dir),
        dateReminders: streamingMessages(server).filter((messages) =>
          messages.some(
            (message) =>
              Array.isArray(message['content']) &&
              message['content'].some(isDateReminder),
          ),
        ).length,
        updates: updates
          .filter(isPromptUpdate)
          .map((update) => normalize(update, dir, sessionId)),
        stopReasons: stopReasons.map((reason) =>
          normalize(reason, dir, sessionId),
        ),
        permissions: permissions.map((call) => normalize(call, dir, sessionId)),
        permissionsAt,
        goalTurnEnds,
        backgroundTurnEnds,
        sharedRounds: (debugLog.match(SHARED_ROUND_LOG) ?? []).length,
        kernelRounds: countKernelRounds(debugLog),
      };
    }

    /** The current loop, the shared loop, and the shared loop on the kernel. （既存ループ、共有ループ、カーネル上の共有ループの 3 アームを実行する。） */
    // 【補足】ACP_PARITY_DUMP にディレクトリを指定すると各アームの結果を JSON で書き出す（差分調査用）。
    // 後半の expect はアームの識別を検証する: 既存ループでは共有/カーネルのラウンドが 0、
    // 共有ループではカーネルが 0、カーネル版では全ラウンドがカーネル上で実行されたこと。
    async function arms(scenario: Scenario) {
      const current = await run(scenario, false);
      const shared = await run(scenario, true);
      const kernel = await run(scenario, true, true);
      const dump = process.env['ACP_PARITY_DUMP'];
      if (dump) {
        const slug = scenario.name.replace(/[^a-z0-9]+/gi, '-');
        for (const [arm, result] of Object.entries({
          current,
          shared,
          kernel,
        })) {
          writeFileSync(
            join(dump, `${slug}.${arm}.json`),
            JSON.stringify(result, null, 1),
          );
        }
      }
      expect(current.sharedRounds + current.kernelRounds).toBe(0);
      expect(shared.kernelRounds).toBe(0);
      // Each of the session's rounds runs in its own `runAgentLoop` call,
      // which the kernel runs when it is on.
      // セッションの各ラウンドは独立した `runAgentLoop` 呼び出しで実行され、カーネルが有効なら
      // カーネルがそれを実行する。
      expect(shared.sharedRounds).toBeGreaterThan(0);
      expect(kernel.sharedRounds).toBe(shared.sharedRounds);
      expect(kernel.kernelRounds).toBe(kernel.sharedRounds);
      return { current, shared, kernel };
    }

    // 【補足】偽モデルの返答で使うツール呼び出し・フック設定を作る小さなヘルパー。
    // hooks() は settings.json の hooks 設定（全ツールにマッチし、node でスクリプトを実行）を作る。
    const read = (file: string, id: string) =>
      fakeToolCall('read_file', { file_path: file }, id);
    const write = (file: string, content: string, id: string) =>
      fakeToolCall('write_file', { file_path: file, content }, id);
    const hooks = (event: string, script: string) => ({
      [event]: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: `node ${script}` }],
        },
      ],
    });

    // 【補足】パリティ検証用のシナリオ一覧。テキストのみ、思考（reasoning）付きストリーミング、
    // 単一/並行ツール、ツール呼び出し上限、権限の許可/拒否、出力上限で切れた編集、ストリーム切断の
    // リトライ、複数プロンプト、モデルエラー後のリトライ、チャネル経由、Goal、バックグラウンドシェル、
    // UserPromptSubmit/Stop フック、Todo Stop Guard など、ループの分岐を網羅するように並べている。
    const scenarios: Scenario[] = [
      {
        name: 'plain text',
        prompts: ['Say hello.'],
        reply: () => ({ content: 'Hello there.' }),
      },
      {
        name: 'streamed text and a thought',
        prompts: ['Think, then answer.'],
        reply: () => ({
          reasoningChunks: ['Weighing ', 'the options.'],
          contentChunks: ['Hel', 'lo ', 'there.'],
          usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 },
        }),
      },
      {
        name: 'one tool',
        prompts: ['Read the readme.'],
        prepare: (r) => r.createFile('readme.txt', 'readme body\n'),
        reply: (messages, dir) =>
          toolResults(messages) === 0
            ? { toolCalls: [read(join(dir, 'readme.txt'), 'call_read')] }
            : { content: 'It says readme body.' },
      },
      {
        name: 'two reads in one response',
        prompts: ['Read both files.'],
        concurrent: true,
        prepare: (r) => {
          r.createFile('a.txt', 'alpha\n');
          r.createFile('b.txt', 'beta\n');
        },
        reply: (messages, dir) =>
          toolResults(messages) === 0
            ? {
                toolCalls: [
                  read(join(dir, 'a.txt'), 'call_a'),
                  read(join(dir, 'b.txt'), 'call_b'),
                ],
              }
            : { content: 'Both read.' },
      },
      {
        name: 'reads past the per-turn tool-call cap',
        prompts: ['Read the files one by one.'],
        cutByLoopGuard: true,
        settings: { model: { maxToolCallsPerTurn: 2 } },
        prepare: (r) => {
          r.createFile('a.txt', 'alpha\n');
          r.createFile('b.txt', 'beta\n');
          r.createFile('c.txt', 'gamma\n');
        },
        reply: (messages, dir) => {
          const done = toolResults(messages);
          return done < 3
            ? {
                toolCalls: [
                  read(join(dir, `${'abc'[done]}.txt`), `call_${done}`),
                ],
              }
            : { content: 'All read.' };
        },
      },
      {
        name: 'an approved write between reads',
        prompts: ['Read, write, read.'],
        settings: { tools: { approvalMode: 'default' } },
        prepare: (r) => r.createFile('in.txt', 'input\n'),
        reply: (messages, dir) =>
          toolResults(messages) === 0
            ? {
                toolCalls: [
                  read(join(dir, 'in.txt'), 'call_in'),
                  write(join(dir, 'out.txt'), 'written\n', 'call_write'),
                  read(join(dir, 'out.txt'), 'call_out'),
                ],
              }
            : { content: 'Done.' },
      },
      {
        name: 'a denied write',
        prompts: ['Write the file.'],
        settings: { tools: { approvalMode: 'default' } },
        permission: () => ({ outcome: { outcome: 'cancelled' } }),
        reply: (messages, dir) =>
          toolResults(messages) === 0
            ? { toolCalls: [write(join(dir, 'out.txt'), 'no\n', 'call_no')] }
            : { content: 'Understood.' },
      },
      {
        name: 'an edit cut off by the output limit',
        prompts: ['Write the notes.'],
        reply: (messages, dir) =>
          toolResults(messages) === 0
            ? {
                toolCalls: [
                  {
                    id: 'call_cut',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: `{"file_path":${JSON.stringify(join(dir, 'notes.txt'))},"content":"line one\\nline thr`,
                    },
                  },
                ],
                finishReason: 'length',
              }
            : { content: 'Understood.' },
      },
      {
        name: 'a stream that drops and is retried',
        prompts: ['Tell me a story.'],
        reply: (_messages, _dir, index) =>
          index === 0
            ? {
                contentChunks: ['Once ', 'upon'],
                disconnectAfterContentChunks: 1,
              }
            : { contentChunks: ['Once ', 'upon a time.'] },
      },
      {
        name: 'two prompts in one session',
        prompts: ['First question.', 'Second question.'],
        reply: (messages) => ({ content: `Answer ${userTurns(messages)}.` }),
      },
      {
        name: 'a retry after a model error',
        prompts: ['Answer, please.', 'Answer, please.'],
        // The client retries the prompt the error ended.
        // クライアントは、エラーで終わったプロンプトを再試行する。
        promptMeta: [undefined, { 'qwen.daemon.retry': true }],
        reply: (_messages, _dir, index) =>
          index === 0
            ? { errorContent: 'upstream exploded' }
            : { content: 'Here is the answer.' },
      },
      {
        name: 'a retry that fails again',
        prompts: ['Answer, please.', 'Answer, please.', 'Answer, please.'],
        // The second error comes after the retry's request reached history.
        // 2 回目のエラーは、再試行のリクエストが履歴に入った後に起きる。
        promptMeta: [
          undefined,
          { 'qwen.daemon.retry': true },
          { 'qwen.daemon.retry': true },
        ],
        reply: (_messages, _dir, index) =>
          index < 2
            ? { errorContent: 'upstream exploded' }
            : { content: 'Here is the answer.' },
      },
      {
        name: 'a channel prompt that reads a file',
        prompts: ['Read the readme.'],
        promptMeta: [{ 'qwen.channel.prompt': true }],
        trustedParent: true,
        prepare: (r) => r.createFile('readme.txt', 'readme body\n'),
        reply: (messages, dir) =>
          toolResults(messages) === 0
            ? { toolCalls: [read(join(dir, 'readme.txt'), 'call_read')] }
            : { content: 'It says readme body.' },
      },
      {
        name: 'a Goal its second continuation completes',
        prompts: ['/goal Report the weather.'],
        goalTurns: 2,
        // The first continuation stops on its own; the second proposes that
        // the Goal is complete, which ends its turn for the verifier.
        // 1 回目の継続ターンは自然に止まり、2 回目は Goal 完了を提案する。これにより検証役（verifier）の
        // 判定のためにそのターンが終わる。
        reply: (_messages, _dir, index) =>
          index === 0
            ? { content: 'Checking the forecast.' }
            : {
                toolCalls: [
                  fakeToolCall(
                    'update_goal',
                    { status: 'complete', reason: 'The forecast is sunny.' },
                    'call_goal',
                  ),
                ],
              },
        sideReply: () => ({
          content: '{"decision":"accept","reason":"The forecast was given."}',
        }),
      },
      {
        name: 'a background shell whose result starts a notification turn',
        prompts: ['Run the job in the background.'],
        backgroundTurns: 1,
        // The job outlasts the prompt, so its result starts a turn of its
        // own on both loops.
        // ジョブはプロンプトより長く続くので、その結果はどちらのループでも独立したターンを開始する。
        reply: (_messages, _dir, index) =>
          index === 0
            ? {
                toolCalls: [
                  fakeToolCall(
                    'run_shell_command',
                    {
                      command: 'sleep 2; echo job done',
                      description: 'Run the job',
                      is_background: true,
                    },
                    'call_job',
                  ),
                ],
              }
            : index === 1
              ? { content: 'The job is running.' }
              : { content: 'The job is done.' },
      },
      {
        name: 'a model error',
        prompts: ['Fail please.'],
        reply: () => ({ errorContent: 'upstream exploded' }),
      },
      {
        name: 'a UserPromptSubmit hook that blocks',
        prompts: ['Do the blocked thing.'],
        settings: { hooks: hooks('UserPromptSubmit', 'block-prompt.mjs') },
        prepare: (r) =>
          r.createFile(
            'block-prompt.mjs',
            "process.stdout.write(JSON.stringify({ decision: 'block', reason: 'not today' }));\n",
          ),
        reply: () => ({ content: 'Should not be asked.' }),
      },
      {
        name: 'a Stop hook that blocks once',
        prompts: ['Answer, then keep going once.'],
        settings: { hooks: hooks('Stop', 'stop-once.mjs') },
        prepare: (r) =>
          r.createFile(
            'stop-once.mjs',
            [
              "import { existsSync, writeFileSync } from 'node:fs';",
              "const marker = 'stop-hook-fired';",
              'if (existsSync(marker)) process.stdout.write("{}");',
              'else {',
              "  writeFileSync(marker, '');",
              "  process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Add a closing line.' }));",
              '}',
              '',
            ].join('\n'),
          ),
        reply: (messages) => ({ content: `Reply ${userTurns(messages)}.` }),
      },
      {
        name: 'the Todo Stop Guard continuing past unfinished todos',
        prompts: ['Plan it, then stop.'],
        settings: {
          experimental: { todoStopGuard: true },
          tools: { todoWrite: { enabled: true } },
        },
        reply: (messages) =>
          toolResults(messages) === 0
            ? {
                toolCalls: [
                  fakeToolCall(
                    'todo_write',
                    {
                      todos: [
                        {
                          id: '1',
                          content: 'finish the task',
                          status: 'pending',
                        },
                      ],
                    },
                    'call_todo',
                  ),
                ],
              }
            : { content: `Reply ${userTurns(messages)}.` },
      },
      {
        name: 'a Stop hook that blocks up to the cap',
        prompts: ['Answer, then keep going.'],
        settings: {
          hooks: hooks('Stop', 'stop-always.mjs'),
          stopHookBlockingCap: 2,
        },
        prepare: (r) =>
          r.createFile(
            'stop-always.mjs',
            "process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Keep going.' }));\n",
          ),
        reply: (messages) => ({ content: `Reply ${userTurns(messages)}.` }),
      },
    ];

    // 【補足】it.each: シナリオごとに 3 アームを実行し、stop reason、モデルへのリクエスト、Goal/
    // バックグラウンドのターン終了、更新通知、権限リクエストが既存ループと一致することを検証する。
    // concurrent なシナリオは呼び出しごとに比較し、cutByLoopGuard のシナリオは応答終了通知を除いて比較した上で、
    // 共有ループ側の最後の応答が interrupted で終わることを別途確認する。
    it.each(scenarios.map((scenario) => [scenario.name, scenario] as const))(
      '%s: same requests, updates and stop reasons',
      async (_name, scenario) => {
        const { current, shared, kernel } = await arms(scenario);

        expect(current.backgroundTurnEnds).toHaveLength(
          scenario.backgroundTurns ?? 0,
        );
        if (scenario.goalTurns) {
          expect(current.goalTurnEnds).toHaveLength(scenario.goalTurns);
        }
        const updates = (run: Run) =>
          scenario.cutByLoopGuard
            ? run.updates.filter((update) => !isResponseEnd(update))
            : run.updates;
        for (const arm of [shared, kernel]) {
          expect(arm.stopReasons).toEqual(current.stopReasons);
          expect(arm.requests).toEqual(current.requests);
          expect(arm.goalTurnEnds).toEqual(current.goalTurnEnds);
          expect(arm.backgroundTurnEnds).toEqual(current.backgroundTurnEnds);
          if (scenario.concurrent) {
            expect(byToolCall(updates(arm))).toEqual(
              byToolCall(updates(current)),
            );
          } else {
            expect(updates(arm)).toEqual(updates(current));
          }
          if (scenario.cutByLoopGuard) {
            const lastEnd = arm.updates.findLast(isResponseEnd) as JsonObject;
            expect(
              (
                (lastEnd['_meta'] as JsonObject)[
                  'executionLifecycle'
                ] as JsonObject
              )['outcome'],
            ).toBe('interrupted');
          }
          expect(arm.permissions).toEqual(current.permissions);
        }
      },
      120_000,
    );

    // 【補足】意図的な差分の検証: 共有ループはバッチ内の全承認を先に求めてから実行する（他の画面と同じ）。
    // 既存ループは 1 件目の読み込み開始後に書き込みの承認を求める。permissionsAt と in_progress 更新の
    // 位置関係で順序を確認する。
    it('asks for every approval of a batch before running any of its calls, as other surfaces do', async () => {
      const { current, shared, kernel } = await arms(
        scenarios.find(
          ({ name }) => name === 'an approved write between reads',
        )!,
      );
      const started = (run: Run, id: string) =>
        run.updates.findIndex(
          (update) =>
            (update as JsonObject)['toolCallId'] === id &&
            (update as JsonObject)['status'] === 'in_progress',
        );

      // The current loop asks when it reaches the write, after the first read.
      // 既存ループは、1 件目の読み込みの後、書き込みに到達した時点で承認を求める。
      expect(current.permissionsAt[0]).toBeGreaterThan(
        started(current, 'call_in'),
      );
      for (const arm of [shared, kernel]) {
        expect(arm.permissionsAt[0]).toBeLessThanOrEqual(
          started(arm, 'call_in'),
        );
      }
    }, 120_000);

    // 【補足】UserPromptSubmit フックは新しいユーザーメッセージごとに 1 回だけ動き、ツール結果を返すだけの
    // 追加リクエストでは動かないことを検証する。フックスクリプトがログファイルに 1 文字追記し、
    // 偽モデルが各リクエスト時点の文字数を記録する（3 アーム × 3 リクエスト＋2 プロンプト目で 12 件）。
    it('runs UserPromptSubmit once per new message across tool-result requests', async () => {
      const submitCalls: number[] = [];
      const postCalls: number[] = [];
      const results: number[] = [];
      const scenario: Scenario = {
        name: 'UserPromptSubmit on new messages',
        prompts: ['Read the two files.', 'Summarize them.'],
        settings: {
          hooks: {
            ...hooks('UserPromptSubmit', 'count-prompts.mjs'),
            ...hooks('PostToolUse', 'count-tools.mjs'),
          },
        },
        prepare: (r) => {
          r.createFile('first.txt', 'first body\n');
          r.createFile('second.txt', 'second body\n');
          for (const name of ['prompts', 'tools']) {
            r.createFile(`${name}.log`, '');
            r.createFile(
              `count-${name}.mjs`,
              [
                "import { appendFileSync } from 'node:fs';",
                `appendFileSync('${name}.log', 'x');`,
                'process.stdout.write("{}");',
                '',
              ].join('\n'),
            );
          }
        },
        reply: (messages, dir, index) => {
          submitCalls.push(
            readFileSync(join(dir, 'prompts.log'), 'utf8').length,
          );
          postCalls.push(readFileSync(join(dir, 'tools.log'), 'utf8').length);
          results.push(toolResults(messages));
          if (index === 0)
            return { toolCalls: [read(join(dir, 'first.txt'), 'call_first')] };
          if (index === 1)
            return {
              toolCalls: [read(join(dir, 'second.txt'), 'call_second')],
            };
          return { content: 'Both files were read.' };
        },
      };

      const { current, shared, kernel } = await arms(scenario);

      expect(shared.updates).toEqual(current.updates);
      expect(kernel.updates).toEqual(current.updates);
      expect(submitCalls).toEqual([1, 1, 1, 2, 1, 1, 1, 2, 1, 1, 1, 2]);
      expect(postCalls).toEqual([0, 1, 2, 2, 0, 1, 2, 2, 0, 1, 2, 2]);
      expect(results).toEqual(postCalls);
    }, 120_000);

    // 【補足】UserPromptSubmit フックの実行中（45 秒待つ）に session/cancel を送ると、モデルに
    // リクエストを送らずに cancelled で即座に終わることを、3 アームそれぞれで検証する。
    it('cancels a fresh request whose UserPromptSubmit hook is still running', async () => {
      const scenario: Scenario = {
        name: 'cancel during user prompt admission',
        prompts: ['Read the readme.'],
        settings: { hooks: hooks('UserPromptSubmit', 'slow-hook.mjs') },
        cancelOnFile: 'hook-waiting',
        prepare: (r) => {
          r.createFile(
            'slow-hook.mjs',
            [
              "import { writeFileSync } from 'node:fs';",
              "writeFileSync('hook-waiting', '');",
              'await new Promise((resolve) => setTimeout(resolve, 45_000));',
              'process.stdout.write("{}");',
              '',
            ].join('\n'),
          );
        },
        reply: () => ({ content: 'Model request was not expected.' }),
      };

      for (const [shared, kernel] of [
        [false, false],
        [true, false],
        [true, true],
      ]) {
        const started = Date.now();
        const arm = await run(scenario, shared, kernel);
        expect(arm.stopReasons).toEqual(['cancelled']);
        expect(arm.requests).toHaveLength(0);
        expect(arm.sharedRounds).toBe(0);
        expect(Date.now() - started).toBeLessThan(30_000);
      }
    }, 120_000);

    // 【補足】意図的な差分の検証: plan モードでの書き込みは、両ループとも実行前にブロックされ
    // 承認も求めないが、モデルとクライアントに見える通知文だけが異なる（共有ループはスケジューラーの文言）。
    // 通知文をプレースホルダーに置き換えればリクエストと更新が一致することを確かめる。
    it("blocks a write in plan mode with the scheduler's notice, as other surfaces do", async () => {
      const written: boolean[] = [];
      const { current, shared, kernel } = await arms({
        name: 'a write in plan mode',
        prompts: ['Write the file.'],
        settings: { tools: { approvalMode: 'plan' } },
        reply: (messages, dir) => {
          if (toolResults(messages) === 0)
            return {
              toolCalls: [write(join(dir, 'out.txt'), 'no\n', 'call_no')],
            };
          // The batch has settled by the time its results are sent back.
          // 結果をモデルに返す時点では、バッチは確定している。
          written.push(existsSync(join(dir, 'out.txt')));
          return { content: 'Understood.' };
        },
      });
      // The notice is the text of the blocked call's failed update.
      // 通知文は、ブロックされた呼び出しの failed 更新に含まれるテキスト。
      const notice = (run: Run) => {
        const failed = run.updates.filter(
          (update) =>
            (update as JsonObject)['toolCallId'] === 'call_no' &&
            (update as JsonObject)['status'] === 'failed',
        ) as JsonObject[];
        expect(failed).toHaveLength(1);
        const content = failed[0]['content'] as JsonObject[];
        expect(content).toHaveLength(1);
        return (content[0]['content'] as JsonObject)['text'] as string;
      };
      /** Puts a placeholder wherever a string value is the notice. （文字列値が通知文と一致する箇所をプレースホルダーに置き換える。） */
      const withoutNotice = (value: unknown, text: string): unknown =>
        JSON.parse(JSON.stringify(value), (_key, child: unknown) =>
          child === text ? '<PLAN MODE NOTICE>' : child,
        );
      const currentNotice = notice(current);
      const sharedNotice = notice(shared);

      expect(currentNotice).toMatch(
        /^Plan mode is active\. The tool "write_file" cannot be executed because it modifies the system\. .*exit_plan_mode/,
      );
      expect(sharedNotice).toMatch(
        /^Tool blocked by plan mode: "write_file" is not a read-only tool\. .*call exit_plan_mode/,
      );
      expect(shared.stopReasons).toEqual(current.stopReasons);
      // Both loops block the write before it runs and ask nothing; only the
      // notice the model and the client see differs.
      // どちらのループも書き込みを実行前にブロックし、何も尋ねない。違うのはモデルとクライアントに
      // 見える通知文だけ。
      expect(current.permissions).toEqual([]);
      expect(shared.permissions).toEqual([]);
      expect(current.requests).toHaveLength(2);
      expect(withoutNotice(shared.requests, sharedNotice)).toEqual(
        withoutNotice(current.requests, currentNotice),
      );
      expect(withoutNotice(shared.updates, sharedNotice)).toEqual(
        withoutNotice(current.updates, currentNotice),
      );
      // The model gets the notice as the call's result on each loop.
      // どちらのループでも、モデルは通知文をその呼び出しの結果として受け取る。
      expect(JSON.stringify(current.requests[1])).toContain(
        JSON.stringify(currentNotice),
      );
      expect(JSON.stringify(shared.requests[1])).toContain(
        JSON.stringify(sharedNotice),
      );
      // The kernel runs as the shared loop does.
      // カーネルは共有ループと同じように動く。
      expect(kernel.stopReasons).toEqual(shared.stopReasons);
      expect(kernel.permissions).toEqual([]);
      expect(kernel.requests).toEqual(shared.requests);
      expect(kernel.updates).toEqual(shared.updates);
      // One reading per run, current first, and none wrote the file.
      // 実行ごとに 1 回ずつ（既存ループが先）記録され、どの実行もファイルを書いていない。
      expect(written).toEqual([false, false, false]);
    }, 120_000);

    // 【補足】最初のプロンプトには日付リマインダーを付けないこと（他の画面と同じ）を 3 アームで検証する。
    it('adds no date reminder to a first prompt, as other surfaces do', async () => {
      // The startup context already carries today's date; the client adds a
      // reminder only once the date changes.
      // 起動時のコンテキストに既に今日の日付が含まれているので、クライアントは日付が変わったときだけ
      // リマインダーを追加する。
      const { current, shared, kernel } = await arms({
        name: 'date reminder',
        prompts: ['Say hello.'],
        reply: () => ({ content: 'Hello there.' }),
      });

      expect(current.dateReminders).toBe(0);
      expect(shared.dateReminders).toBe(0);
      expect(kernel.dateReminders).toBe(0);
    }, 120_000);
  },
);
