/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Headless runs each scripted scenario twice, with
 * `experimental.unifiedAgentLoop` off and on, and the two runs must send the
 * model the same requests and print the same stream-json frames. Differences
 * the shared loop makes on purpose are asserted separately below.
 *
 * 日本語
 * ヘッドレス実行で、台本化した各シナリオを `experimental.unifiedAgentLoop` を off と on の 2 通りで走らせ、
 * 両者がモデルへ同じ要求を送り、同じ stream-json フレームを出力しなければならない。
 * 共有ループが意図的に変えている差分は、下で別途アサートする。
 *
 * 【補足】このファイルの役割:
 * 実際には 3 アーム（current: 旧来ループ、shared: 統合ループ、kernel: 統合ループをイベントバス上のカーネルで実行）を比較する。
 * 偽 OpenAI サーバー（integration-tests/fake-openai-server.ts）がシナリオの reply() に従って応答し、
 * 子 CLI のデバッグログ（QWEN_DEBUG_LOG_FILE=1）の行数を数えて、どのループで何ラウンド動いたかも検証する。
 * ACP 版の同種テストは integration-tests/cli/acp-agent-loop-parity.test.ts。
 */

import { spawn } from 'node:child_process';
import { cpSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

type JsonObject = Record<string, unknown>;

// 【補足】Scenario は 1 テストケースの台本。prompt か messages（stream-json 入力）でユーザー入力を与え、
// reply() が偽モデルの応答を決める。期待するラウンド数などの検証値もここに持つ。
interface Scenario {
  name: string;
  prompt?: string;
  /** stream-json user messages, each sent after the previous result. （stream-json の user メッセージ。それぞれ直前の result の後に送る） */
  messages?: string[];
  args?: string[];
  prepare?: (rig: TestRig) => void;
  settings?: JsonObject;
  /**
   * Run in the default approval mode, which asks for every edit, and allow
   * every stream-json `can_use_tool` request.
   *
   * 日本語
   * すべての編集で確認を求める既定の承認モードで実行し、stream-json の `can_use_tool` 要求をすべて許可する。
   */
  approve?: boolean;
  /** The exit code both runs must end with; defaults to 0. （両方の実行が終わるべき終了コード。既定は 0） */
  exitCode?: number;
  /**
   * The main session's model rounds; defaults to one per main-session
   * request. A round that resends its request counts once.
   *
   * 日本語
   * メインセッションのモデルラウンド数。既定はメインセッションの要求 1 件につき 1。要求を再送したラウンドは 1 回と数える。
   */
  mainRounds?: number;
  /**
   * The model's reply to a streaming request, from its message history.
   * `subagentRequest` is the one-based request number for the subagent,
   * including continuations.
   *
   * 日本語
   * ストリーミング要求に対するモデルの応答を、メッセージ履歴から決める。
   * `subagentRequest` はサブエージェントの要求番号（1 始まり、継続要求を含む）。サブエージェント以外の要求では undefined。
   */
  reply: (
    messages: JsonObject[],
    dir: string,
    subagentRequest: number | undefined,
  ) => FakeOpenAIResponse;
  /**
   * The model rounds the scenario's subagents send; with the setting on each
   * goes out on the shared loop's round, which the debug log records.
   *
   * 日本語
   * シナリオのサブエージェントが送るモデルラウンド数。設定 on では各ラウンドが共有ループのラウンドとして送られ、デバッグログに記録される。
   */
  subagentRounds?: number;
  /** The tool batches the subagents run on the shared loop with it on. （設定 on のとき、サブエージェントが共有ループで実行するツールバッチ数） */
  subagentBatches?: number;
  // 【補足】subagentRecovery: サブエージェントのストリーム切断→再試行を検証するとき、期待する要求数と最終的な回答。
  subagentRecovery?: { requests: number; answer: string };
}

// 【補足】Run は 1 アーム（1 回の CLI 実行）で観測した結果。アーム間でこれらを比較する。
interface Run {
  exitCode: number | null;
  requests: unknown[];
  frames: unknown[];
  stderr: string;
  /** The `tool_use_id` of each `can_use_tool` request, in order. （各 `can_use_tool` 要求の `tool_use_id`（順序どおり）） */
  approvals: string[];
  /** Subagent model rounds sent on the shared agent loop. （共有エージェントループで送られたサブエージェントのモデルラウンド数） */
  sharedSubagentRounds: number;
  /** Subagent tool batches run on the shared agent loop. （共有エージェントループで実行されたサブエージェントのツールバッチ数） */
  sharedSubagentBatches: number;
  /** Subagent rounds run on the shared loop's event-bus kernel. （共有ループのイベントバス・カーネル上で実行されたサブエージェントのラウンド数） */
  kernelSubagentRounds: number;
  /** Main-session rounds run on the shared loop's event-bus kernel. （共有ループのイベントバス・カーネル上で実行されたメインセッションのラウンド数） */
  kernelMainRounds: number;
  subagentRequests: number;
}

/** The debug-log line of a subagent round on the shared agent loop. （共有エージェントループ上のサブエージェントのラウンドを示すデバッグログ行） */
const SHARED_SUBAGENT_ROUND =
  /subagent \S+ round \d+ on the shared agent loop/g;

// 【補足】この行は SHARED_SUBAGENT_ROUND にも一致するため、kernel アームでは両方のカウントに現れる。
/** The debug-log line of a subagent round on the event-bus kernel. （イベントバス・カーネル上のサブエージェントのラウンドを示すデバッグログ行） */
const KERNEL_SUBAGENT_ROUND =
  /subagent \S+ round \d+ on the shared agent loop on the event bus/g;

/** The debug-log line of each `runAgentLoop` call on the event-bus kernel. （イベントバス・カーネル上の各 `runAgentLoop` 呼び出しを示すデバッグログ行） */
const KERNEL_RUN = /runAgentLoopOnBus started/g;

/** The debug-log line of a subagent tool batch on the shared agent loop. （共有エージェントループ上のサブエージェントのツールバッチを示すデバッグログ行） */
const SHARED_SUBAGENT_BATCH =
  /subagent \S+ round \d+ tool batch on the shared loop/g;

/** The system prompt of the scenarios' subagent. （シナリオで使うサブエージェントのシステムプロンプト（目印）） */
const SUBAGENT_MARKER = 'PARITY_SUBAGENT_PROMPT';

/** Whether a request comes from the scenarios' subagent. （要求がシナリオのサブエージェントから来たものかどうか） */
const fromSubagent = (messages: JsonObject[]) =>
  messages.some(
    (message) =>
      message['role'] === 'system' &&
      JSON.stringify(message['content']).includes(SUBAGENT_MARKER),
  );

// 【補足】.qwen/agents/parity-reader.md に YAML フロントマター付きのエージェント定義を書く（read_file のみ許可）。
/** A project subagent that may read files, with an optional turn limit. （ファイルを読めるプロジェクトのサブエージェント。ターン上限は任意） */
function createSubagent(rig: TestRig, maxTurns?: number) {
  rig.mkdir('.qwen/agents');
  rig.createFile(
    '.qwen/agents/parity-reader.md',
    `---
name: parity-reader
description: Reads files for the agent loop parity suite
${maxTurns !== undefined ? `maxTurns: ${maxTurns}\n` : ''}tools:
  - read_file
---
${SUBAGENT_MARKER}
`,
  );
}

/** The main session's call of the parity subagent. （メインセッションがパリティ用サブエージェントを呼び出すツール呼び出し） */
const runSubagent = (id: string) =>
  fakeToolCall(
    'agent',
    {
      description: 'Read the notes',
      prompt: 'Read notes.txt and report what it says.',
      subagent_type: 'parity-reader',
      run_in_background: false,
    },
    id,
  );

function debugLog(runtimeDir: string): string {
  return readDebugLogs(runtimeDir);
}

// 【補足】履歴中の tool ロールのメッセージ数＝これまでに返したツール結果の数。偽モデルが「何段目か」を判定するのに使う。
const toolResults = (messages: JsonObject[]) =>
  messages.filter((message) => message['role'] === 'tool').length;

// 【補足】履歴中の user メッセージ数＝ユーザーターン数。
const userTurns = (messages: JsonObject[]) =>
  messages.filter((message) => message['role'] === 'user').length;

// The startup context's date, in `formatDateForContext`'s format. Runs that
// straddle midnight render it a day apart.
//
// 日本語
// 起動時コンテキストに入る日付（`formatDateForContext` の形式）。日付をまたいだ実行では 1 日ずれて描画される。
// 【補足】そのため比較前に <DATE> へ置き換える。
const CONTEXT_DATE =
  /\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}\b/g;

// 【補足】実行ごとに異なるテストディレクトリのパスを <DIR> に、日付を <DATE> に置き換え、アーム間で比較可能にする。
function normalize(value: unknown, dir: string): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null)
      .split(dir)
      .join('<DIR>')
      .replace(CONTEXT_DATE, '<DATE>'),
  );
}

// 【補足】偽サーバーが受けたストリーミング要求（本来のモデル呼び出し）の messages を、system を除いて比較用に整形する。
function modelRequests(server: FakeOpenAIServer, dir: string): unknown[] {
  return server.requests
    .filter((request) => request.body['stream'] === true)
    .map((request) =>
      ((request.body['messages'] ?? []) as JsonObject[])
        .filter((message) => message['role'] !== 'system')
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

// 【補足】stream-json の content ブロックから、比較に使うフィールドだけを残す（種類ごとに必要な項目が異なる）。
function block(item: JsonObject): JsonObject {
  switch (item['type']) {
    case 'text':
      return { type: 'text', text: item['text'] };
    case 'tool_use':
      return {
        type: 'tool_use',
        id: item['id'],
        name: item['name'],
        input: item['input'],
      };
    case 'tool_result':
      return {
        type: 'tool_result',
        tool_use_id: item['tool_use_id'],
        is_error: item['is_error'],
        content: item['content'],
      };
    default:
      return { type: item['type'] };
  }
}

// 【補足】CLI の stdout（1 行 1 JSON の stream-json）をパースし、assistant/user/result のフレームを比較用に整形する。
// それ以外の種類（system など）は type と subtype だけを残す。
function streamFrames(stdout: string, dir: string): unknown[] {
  return stdout
    .split('\n')
    .filter((line) => line.trim().startsWith('{'))
    .map((line) => JSON.parse(line) as JsonObject)
    .map((frame) => {
      const message = frame['message'] as { content?: JsonObject[] };
      switch (frame['type']) {
        case 'assistant':
        case 'user':
          return normalize(
            {
              type: frame['type'],
              content: (message?.content ?? []).map(block),
            },
            dir,
          );
        case 'result':
          return normalize(
            {
              type: 'result',
              subtype: frame['subtype'],
              is_error: frame['is_error'],
              result: frame['result'],
              num_turns: frame['num_turns'],
            },
            dir,
          );
        default:
          return { type: frame['type'], subtype: frame['subtype'] };
      }
    });
}

describe('agent loop parity (experimental.unifiedAgentLoop)', () => {
  let rig: TestRig;
  let server: FakeOpenAIServer | undefined;

  // 【補足】各テスト前に NO_PROXY を設定し、ループ選択を上書きする環境変数を未設定にして、settings だけでアームを決める。
  beforeEach(() => {
    const noProxy = IS_CONTAINER_SANDBOX
      ? CONTAINER_SANDBOX_NO_PROXY
      : '127.0.0.1,localhost';
    vi.stubEnv('NO_PROXY', noProxy);
    vi.stubEnv('no_proxy', noProxy);
    vi.stubEnv('QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP', undefined);
    // The kernel leg of the nightly matrix sets this in the ambient env;
    // without the stub it would override the per-arm kernel setting and the
    // suite would compare a different pair than on the other legs.
    // 日本語
    // nightly マトリクスの kernel レーンは周囲の環境変数にこれを設定する。スタブしないとアームごとの kernel 設定を上書きしてしまい、
    // 他のレーンとは異なる組み合わせを比較することになる。
    vi.stubEnv('QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP', undefined);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
    vi.unstubAllEnvs();
    await rig?.cleanup();
  });

  // 【補足】run(): 1 シナリオを 1 アームで実行し、観測結果（Run）を返す。手順:
  // 1. アームに応じた experimental 設定で rig を作り、シナリオの prepare を実行する。
  // 2. 偽サーバーを起動し、ワークスペース外の runtimeDir を HOME として子 CLI をヘッドレス（stream-json 出力）で起動する。
  // 3. stdout を行単位で解析し、result が来たら次の入力を送り、can_use_tool 要求には allow で応答する。
  // 4. 終了後、.qwen-home が汚れていないことを確認し、デバッグログからラウンド数などを数える。
  async function run(
    scenario: Scenario,
    shared: boolean,
    kernel = false,
  ): Promise<Run> {
    await server?.close();
    rig = new TestRig();
    await rig.setup(`agent-loop-parity ${scenario.name}`, {
      settings: {
        ...scenario.settings,
        experimental: { unifiedAgentLoop: shared, eventBusAgentLoop: kernel },
      },
    });
    const dir = rig.testDir!;
    scenario.prepare?.(rig);
    // Snapshot the fixture's home writes before the child can touch it. （子プロセスが触れる前に、フィクスチャの home 内容をスナップショットしておく）
    const homeBefore = readdirSync(join(dir, '.qwen-home')).sort();
    let subagentRequests = 0;
    // 【補足】stream=false の要求（関連メモリ選択などの補助呼び出し）には空の選択結果を返し、比較対象外とする。
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true)
        return { content: '{"selected_memories":[]}' };
      const messages = (body['messages'] ?? []) as JsonObject[];
      const subagentRequest = fromSubagent(messages)
        ? ++subagentRequests
        : undefined;
      return scenario.reply(messages, dir, subagentRequest);
    }, fakeServerHostOptions());
    // Outside the project, so the folder structure in the requests does not
    // list the session's debug log or background housekeeping markers in
    // QWEN_HOME (#16710).
    // 日本語
    // プロジェクトの外に置くことで、要求に含まれるフォルダー構造に、QWEN_HOME 内のセッションのデバッグログや
    // バックグラウンドの後処理用マーカーが列挙されないようにする（#16710）。
    const runtimeDir = `${dir}-runtime`;
    rmSync(runtimeDir, { recursive: true, force: true });
    cpSync(join(dir, '.qwen-home'), runtimeDir, { recursive: true });
    const args = [
      rig.bundlePath,
      '--no-chat-recording',
      ...(scenario.approve ? ['--approval-mode', 'default'] : ['--yolo']),
      ...(scenario.prompt !== undefined ? ['--prompt', scenario.prompt] : []),
      '--output-format',
      'stream-json',
      '--auth-type',
      'openai',
      '--model',
      'fake-model',
      '--openai-base-url',
      server.baseUrl,
      '--openai-api-key',
      'fake-key',
      ...(scenario.args ?? []),
    ];
    const child = spawn('node', args, {
      cwd: dir,
      stdio: 'pipe',
      env: {
        ...process.env,
        QWEN_DEBUG_LOG_FILE: '1',
        QWEN_HOME: runtimeDir,
        QWEN_RUNTIME_DIR: runtimeDir,
      },
    });
    const messages = [...(scenario.messages ?? [])];
    // 【補足】sendNext: 次の stream-json メッセージを stdin に書く。残りが無ければ stdin を閉じ、CLI に入力終了を知らせる。
    const sendNext = () => {
      const next = messages.shift();
      if (next !== undefined) child.stdin.write(`${next}\n`);
      else if (!child.stdin.writableEnded) child.stdin.end();
    };
    let stdout = '';
    let lines = 0;
    const approvals: string[] = [];
    // 【補足】stdout はチャンク単位で届くので、改行で区切られた完結行だけを処理し、lines で処理済みの行数を覚えておく。
    child.stdout.on('data', (data: Buffer) => {
      stdout += data;
      const complete = stdout.split('\n').slice(0, -1);
      for (; lines < complete.length; lines++) {
        if (!complete[lines].startsWith('{')) continue;
        const frame = JSON.parse(complete[lines]) as JsonObject;
        if (frame['type'] === 'result') sendNext();
        const request = frame['request'] as JsonObject | undefined;
        if (
          frame['type'] === 'control_request' &&
          request?.['subtype'] === 'can_use_tool'
        ) {
          approvals.push(String(request['tool_use_id']));
          child.stdin.write(
            `${JSON.stringify({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: frame['request_id'],
                response: { behavior: 'allow' },
              },
            })}\n`,
          );
        }
      }
    });
    let stderr = '';
    child.stderr.on('data', (data: Buffer) => (stderr += data));
    // A session whose first message is a user message runs without the
    // control channel, so it would never send `can_use_tool`.
    // 日本語
    // 最初のメッセージが user メッセージのセッションは制御チャネル無しで動くため、`can_use_tool` を送ってこない。
    // 【補足】そのため承認を検証するシナリオでは、先に initialize の control_request を送って制御チャネルを開く。
    if (scenario.approve) {
      child.stdin.write(
        `${JSON.stringify({
          type: 'control_request',
          request_id: 'initialize-parity',
          request: { subtype: 'initialize' },
        })}\n`,
      );
    }
    sendNext();
    const exitCode = await new Promise<number | null>((resolve) =>
      child.on('close', resolve),
    );
    // 【補足】ランタイムの書き込みがフィクスチャ側の home へ漏れていないことを確認する。
    expect(readdirSync(join(dir, '.qwen-home')).sort()).toEqual(homeBefore);
    const log = debugLog(runtimeDir);
    const count = (line: RegExp) => log.match(line)?.length ?? 0;
    // AgentCore's rounds on the kernel are `runAgentLoop` calls too. （カーネル上の AgentCore のラウンドも `runAgentLoop` 呼び出しである）
    // 【補足】そのため kernelMainRounds は KERNEL_RUN の総数からサブエージェント分を引いて求める。
    const kernelSubagentRounds = count(KERNEL_SUBAGENT_ROUND);
    return {
      exitCode,
      requests: modelRequests(server, dir),
      frames: streamFrames(stdout, dir),
      stderr,
      approvals,
      subagentRequests,
      sharedSubagentRounds: count(SHARED_SUBAGENT_ROUND),
      sharedSubagentBatches: count(SHARED_SUBAGENT_BATCH),
      kernelSubagentRounds,
      kernelMainRounds: count(KERNEL_RUN) - kernelSubagentRounds,
    };
  }

  /** The current loop, the shared loop, and the shared loop on the kernel. （現行ループ、共有ループ、カーネル上の共有ループの 3 アーム） */
  // 【補足】3 アームを順に実行し、current と shared ではカーネルが使われていないこと、kernel ではメインのラウンド数が期待どおりであることを確認する。
  async function arms(scenario: Scenario) {
    const current = await run(scenario, false);
    const shared = await run(scenario, true);
    const kernel = await run(scenario, true, true);
    expect(current.kernelMainRounds + current.kernelSubagentRounds).toBe(0);
    expect(shared.kernelMainRounds + shared.kernelSubagentRounds).toBe(0);
    // The main session runs each round in its own `runAgentLoop` call. （メインセッションは各ラウンドを個別の `runAgentLoop` 呼び出しで実行する）
    expect(kernel.kernelMainRounds).toBe(
      scenario.mainRounds ?? kernel.requests.length - kernel.subagentRequests,
    );
    return { current, shared, kernel };
  }

  // 【補足】read_file のツール呼び出しと、stream-json の user メッセージを作る小さなヘルパー。
  const read = (file: string, id: string) =>
    fakeToolCall('read_file', { file_path: file }, id);

  const message = (text: string) =>
    JSON.stringify({
      type: 'user',
      session_id: 'parity-session',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    });

  // 【補足】パリティ検証用シナリオ一覧: テキストのみ、ツール 1 件、並列の読み取り専用バッチ、安全/非安全の混在、
  // Code Mode の exec、出力が途中で切れた編集、ツール予算（--max-tool-calls）の境界、構造化出力、
  // サブエージェント（読み取り、ストリーム切断と再試行、ターン上限、許可されないツール、モデル失敗）。
  const scenarios: Scenario[] = [
    {
      name: 'plain text',
      prompt: 'Say hello.',
      reply: () => ({ content: 'Hello there.' }),
    },
    {
      name: 'one tool',
      prompt: 'Read the readme.',
      prepare: (r) => r.createFile('readme.txt', 'readme body\n'),
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? { toolCalls: [read(join(dir, 'readme.txt'), 'call_read')] }
          : { content: 'It says readme body.' },
    },
    {
      name: 'parallel read-only batch',
      prompt: 'Read both files.',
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
      name: 'mixed safe and unsafe calls',
      prompt: 'Read, write, read.',
      prepare: (r) => r.createFile('in.txt', 'input\n'),
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                read(join(dir, 'in.txt'), 'call_in'),
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'out.txt'), content: 'written\n' },
                  'call_write',
                ),
                read(join(dir, 'out.txt'), 'call_out'),
              ],
            }
          : { content: 'Done.' },
    },
    {
      name: 'Code Mode exec with a nested call',
      prompt: 'Read the readme through exec.',
      settings: { tools: { codeModeOnly: true } },
      prepare: (r) => r.createFile('readme.txt', 'readme body\n'),
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'exec',
                  {
                    source: `const r = await tools.read_file({ file_path: ${JSON.stringify(join(dir, 'readme.txt'))} }); text(r.output);`,
                  },
                  'call_exec',
                ),
              ],
            }
          : { content: 'It says readme body.' },
    },
    {
      name: 'cut-off edit',
      prompt: 'Write the notes.',
      // The cut-off reply is resent with a higher output limit. （途中で切れた応答は、出力上限を上げて再送される）
      // 【補足】finishReason: 'length'（出力上限で打ち切り）と不完全な JSON 引数を返して、この再送経路を起こす。
      mainRounds: 2,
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
      name: 'tool budget edge',
      prompt: 'Read both files.',
      args: ['--max-tool-calls', '1'],
      // 【補足】ツール呼び出し上限を超えると終了コード 55 で終わる。
      exitCode: 55,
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
      name: 'tool budget edge in a sequential batch',
      prompt: 'Write both files.',
      args: ['--max-tool-calls', '1'],
      exitCode: 55,
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'one.txt'), content: 'one\n' },
                  'call_one',
                ),
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'two.txt'), content: 'two\n' },
                  'call_two',
                ),
              ],
            }
          : { content: 'Both written.' },
    },
    {
      name: 'tool budget counts a rejected call',
      prompt: 'Read, then write.',
      args: ['--max-tool-calls', '1'],
      exitCode: 55,
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                fakeToolCall('read_file', {}, 'call_invalid'),
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'out.txt'), content: 'out\n' },
                  'call_write',
                ),
              ],
            }
          : { content: 'Done.' },
    },
    {
      name: 'structured output with a sibling call',
      prompt: 'Answer in the schema.',
      args: [
        '--json-schema',
        JSON.stringify({
          type: 'object',
          properties: { answer: { type: 'string' } },
          required: ['answer'],
        }),
      ],
      prepare: (r) => r.createFile('a.txt', 'alpha\n'),
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                read(join(dir, 'a.txt'), 'call_a'),
                fakeToolCall(
                  'structured_output',
                  { answer: '42' },
                  'call_structured',
                ),
              ],
            }
          : { content: 'Done.' },
    },
    {
      name: 'a subagent that reads a file',
      prompt: 'Have the reader read the notes.',
      prepare: (r) => {
        createSubagent(r);
        r.createFile('notes.txt', 'the notes\n');
      },
      subagentRounds: 2,
      subagentBatches: 1,
      reply: (messages, dir) =>
        fromSubagent(messages)
          ? toolResults(messages) === 0
            ? { toolCalls: [read(join(dir, 'notes.txt'), 'call_notes')] }
            : { content: 'The notes say: the notes.' }
          : toolResults(messages) === 0
            ? { toolCalls: [runSubagent('call_agent')] }
            : { content: 'Done.' },
    },
    {
      name: "a subagent's stream that drops and is retried",
      prompt: 'Have the reader answer.',
      prepare: (r) => createSubagent(r),
      subagentRounds: 1,
      subagentRecovery: { requests: 2, answer: 'A reader answers.' },
      reply: (messages, _dir, subagentRequest) =>
        subagentRequest !== undefined
          ? subagentRequest === 1
            ? {
                contentChunks: ['A reader ', 'answers.'],
                disconnectAfterContentChunks: 1,
              }
            : { contentChunks: ['A reader ', 'answers.'] }
          : toolResults(messages) === 0
            ? { toolCalls: [runSubagent('call_agent')] }
            : { content: 'Done.' },
    },
    {
      name: 'a subagent stopped at its turn limit',
      prompt: 'Have the reader read the notes.',
      prepare: (r) => {
        createSubagent(r, 1);
        r.createFile('notes.txt', 'the notes\n');
      },
      subagentRounds: 1,
      subagentBatches: 1,
      reply: (messages, dir) =>
        fromSubagent(messages)
          ? { toolCalls: [read(join(dir, 'notes.txt'), 'call_notes')] }
          : toolResults(messages) === 0
            ? { toolCalls: [runSubagent('call_agent')] }
            : { content: 'Done.' },
    },
    {
      name: 'a subagent call of a tool it may not use, beside one it may',
      prompt: 'Have the reader read the notes.',
      prepare: (r) => {
        createSubagent(r);
        r.createFile('notes.txt', 'the notes\n');
      },
      subagentRounds: 2,
      subagentBatches: 1,
      reply: (messages, dir) =>
        fromSubagent(messages)
          ? toolResults(messages) === 0
            ? {
                toolCalls: [
                  fakeToolCall(
                    'write_file',
                    { file_path: join(dir, 'out.txt'), content: 'x' },
                    'call_write',
                  ),
                  read(join(dir, 'notes.txt'), 'call_notes'),
                ],
              }
            : { content: 'The notes say: the notes.' }
          : toolResults(messages) === 0
            ? { toolCalls: [runSubagent('call_agent')] }
            : { content: 'Done.' },
    },
    {
      name: 'a subagent whose model fails',
      prompt: 'Have the reader answer.',
      prepare: (r) => createSubagent(r),
      subagentRounds: 1,
      reply: (messages) =>
        fromSubagent(messages)
          ? { errorContent: 'upstream exploded' }
          : toolResults(messages) === 0
            ? { toolCalls: [runSubagent('call_agent')] }
            : { content: 'Done.' },
    },
  ];

  // 【補足】it.each: シナリオごとに 3 アームを実行し、終了コード・モデルへの要求・出力フレームが一致すること、
  // サブエージェントのラウンド/バッチが期待どおりのループで動いたこと、再試行シナリオでは回答が正しく届いたことを検証する。
  it.each(scenarios.map((scenario) => [scenario.name, scenario] as const))(
    '%s: same requests and output',
    async (_name, scenario) => {
      const { current, shared, kernel } = await arms(scenario);

      expect(current.exitCode).toBe(scenario.exitCode ?? 0);
      expect(shared.exitCode).toBe(current.exitCode);
      expect(shared.requests).toEqual(current.requests);
      expect(shared.frames).toEqual(current.frames);
      // The kernel must send and print what the shared loop does. （カーネルは共有ループと同じものを送信・出力しなければならない）
      expect(kernel.exitCode).toBe(shared.exitCode);
      expect(kernel.requests).toEqual(shared.requests);
      expect(kernel.frames).toEqual(shared.frames);
      // Only the run with the setting on sends its subagent rounds on the
      // shared loop.
      // 日本語
      // 設定 on の実行だけが、サブエージェントのラウンドを共有ループで送る。
      expect(current.sharedSubagentRounds).toBe(0);
      expect(shared.sharedSubagentRounds).toBe(scenario.subagentRounds ?? 0);
      expect(current.sharedSubagentBatches).toBe(0);
      expect(shared.sharedSubagentBatches).toBe(scenario.subagentBatches ?? 0);
      expect(kernel.kernelSubagentRounds).toBe(scenario.subagentRounds ?? 0);
      expect(kernel.sharedSubagentBatches).toBe(scenario.subagentBatches ?? 0);
      const recovery = scenario.subagentRecovery;
      if (recovery) {
        for (const run of [current, shared, kernel]) {
          expect(run.subagentRequests).toBe(recovery.requests);
          expect(run.frames).toContainEqual({
            type: 'user',
            content: expect.arrayContaining([
              expect.objectContaining({
                type: 'tool_result',
                tool_use_id: 'call_agent',
                is_error: false,
                content: expect.stringContaining(recovery.answer),
              }),
            ]),
          });
        }
      }
    },
    240_000,
  );

  // 【補足】意図的な差分の検証: --max-session-turns を超えた stream-json メッセージの扱い（#15325）。
  it('ends a stream-json message past --max-session-turns at the limit (#15325)', async () => {
    const scenario: Scenario = {
      name: 'session turn cap',
      messages: [message('first question'), message('second question')],
      args: ['--input-format', 'stream-json', '--max-session-turns', '1'],
      reply: (messages) => ({ content: `answer ${userTurns(messages)}` }),
    };

    const { current, shared, kernel } = await arms(scenario);
    const results = (frames: unknown[]) =>
      frames.filter((frame) => (frame as JsonObject)['type'] === 'result');

    // The current loop reports the second message as a success that repeats
    // the first answer, without asking the model.
    // 日本語
    // 現行ループは 2 つ目のメッセージを、モデルに問い合わせず最初の回答を繰り返す「成功」として報告する。
    expect(current.exitCode).toBe(0);
    expect(current.requests).toHaveLength(1);
    expect(results(current.frames)).toMatchObject([
      { is_error: false, result: 'answer 1' },
      { is_error: false, result: 'answer 1' },
    ]);
    // The shared loop ends the run at the limit the way headless reports its
    // own limit: the error on stderr and exit code 53.
    // 日本語
    // 共有ループは、ヘッドレスが自身の上限を報告するのと同じ方法で上限に達した実行を終える: stderr にエラーを出し、終了コード 53。
    expect(shared.exitCode).toBe(53);
    expect(shared.requests).toHaveLength(1);
    expect(results(shared.frames)).toMatchObject([
      { is_error: false, result: 'answer 1' },
    ]);
    expect(shared.stderr).toContain('Reached max session turns');
    expect(kernel.exitCode).toBe(shared.exitCode);
    expect(kernel.requests).toEqual(shared.requests);
    expect(kernel.frames).toEqual(shared.frames);
    expect(kernel.stderr).toContain('Reached max session turns');
  }, 240_000);

  // 【補足】意図的な差分の検証: ツール予算の境界での承認要求のタイミング。
  it('asks for approval of a whole batch before the tool budget stops it', async () => {
    const scenario: Scenario = {
      name: 'approvals at the tool budget edge',
      messages: [message('Write both files.')],
      args: ['--input-format', 'stream-json', '--max-tool-calls', '1'],
      approve: true,
      reply: (messages, dir) =>
        toolResults(messages) === 0
          ? {
              toolCalls: [
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'one.txt'), content: 'one\n' },
                  'call_one',
                ),
                fakeToolCall(
                  'write_file',
                  { file_path: join(dir, 'two.txt'), content: 'two\n' },
                  'call_two',
                ),
              ],
            }
          : { content: 'Both written.' },
    };

    const { current, shared, kernel } = await arms(scenario);
    const output = (frames: unknown[]) =>
      frames.filter(
        (frame) => (frame as JsonObject)['type'] !== 'control_request',
      );

    expect(current.exitCode).toBe(55);
    expect(shared.exitCode).toBe(55);
    expect(shared.requests).toEqual(current.requests);
    expect(output(shared.frames)).toEqual(output(current.frames));
    // The current loop asks for each call right before it runs, so the call
    // past the budget is never asked. The shared loop asks for the whole batch
    // first, and the budget then stops the second call before it runs.
    // 日本語
    // 現行ループは各呼び出しの直前に承認を求めるので、予算を超えた呼び出しは一度も確認されない。
    // 共有ループはまずバッチ全体の承認を求め、その後予算が 2 つ目の呼び出しを実行前に止める。
    expect(current.approvals).toEqual(['call_one']);
    expect(shared.approvals).toEqual(['call_one', 'call_two']);
    expect(kernel.exitCode).toBe(shared.exitCode);
    expect(kernel.requests).toEqual(shared.requests);
    expect(output(kernel.frames)).toEqual(output(shared.frames));
    expect(kernel.approvals).toEqual(shared.approvals);
  }, 240_000);
});
