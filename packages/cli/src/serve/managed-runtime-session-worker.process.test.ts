/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-runtime-session-worker.ts（Managed セッションごとに Runtime ワーカー子プロセスを
// 起動し、ツールの「準備と権限確認はホスト、実行はワーカー」に分担させる仕組み）の、実プロセスを使う結合テスト。
// 構成: テスト（このプロセス）→ AcpSessionBridge（acp-session-bridge.ts）→ `qwen --acp` の Managed 子プロセス
//   （managed-engine-channel-factory.ts で起動）→ その子が起動する `managed-runtime-worker` ワーカー → シェル等。
// LLM はローカルの HTTP サーバーで偽装（OpenAI 互換のストリーミング応答を返す）し、turns 配列に積んだ
// 「台本」どおりにツール呼び出しやテキストを返させる。
// 主な検証: ツールがワーカー内で実行されること、権限確認がホストで行われること、耐久ログ（tool.intent / tool.receipt /
// checkpoint）が残ること、キャンセル・セッション終了・異常終了時にワーカーとシェルの子孫プロセスが確実に止まること、
// 台帳（ledger、managed-runtime-ledger.ts）による掃除。
// ファイル名の `.process.test.ts` は実プロセスを起動する重いテストであることを示す（タイムアウトが 120 秒など長め）。
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { BridgeExecutionEngine } from '@qwen-code/acp-bridge/bridgeOptions';
import type { AcpChannel, ChannelFactory } from '@qwen-code/acp-bridge/channel';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createSpawnChannelFactory } from '@qwen-code/acp-bridge/spawnChannel';
import { getProjectHash } from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  createAcpSessionBridge,
  type AcpSessionBridge,
} from './acp-session-bridge.js';
import { createManagedEngineChannelFactory } from './managed-engine-channel-factory.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { localManagedSessionKey } from '@qwen-code/qwen-code-core/utils/sessionStorageUtils.js';
import { parseHarnessCheckpointV1 } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import type { HarnessCheckpointV1 } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import type { ManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { testInternals } from './managed-runtime-ledger.js';

// Real `qwen --acp` children and their Runtime workers, run from source
// through tsx; workspace packages resolve to their sources too.
// 本物の `qwen --acp` 子プロセスとその Runtime ワーカーを、tsx 経由でソースから直接実行する。
// ワークスペース内のパッケージもソースに解決される。
// 【補足】CLI_ENTRY は CLI のエントリーポイント（../cli.ts）、TSX_LOADER は NODE_OPTIONS の --import に渡す
// tsx の ESM ローダー（TypeScript をビルドせずに実行するため）。RUNTIME_TOOLS はワーカーが提供する 4 ツールの名前（ソート済み）。
const CLI_ENTRY = fileURLToPath(new URL('../cli.ts', import.meta.url));
const CLI_TSCONFIG = fileURLToPath(
  new URL('../../tsconfig.json', import.meta.url),
);
const TSX_LOADER = pathToFileURL(
  createRequire(import.meta.url).resolve('tsx/esm'),
).href;
const MODEL = 'm5-fixture';
const RUNTIME_TOOLS = ['edit', 'read_file', 'run_shell_command', 'write_file'];

// 【補足】偽 LLM サーバーが 1 回の応答で返す内容（台本の 1 ターン）。テキストを返すか、ツール呼び出しの一覧を返すかの
// ユニオン型。`'text' in turn` でどちらかを判別している（TypeScript の in 演算子による型の絞り込み）。
type ModelTurn =
  | { readonly text: string }
  | {
      readonly toolCalls: ReadonlyArray<{
        readonly name: string;
        readonly args: Record<string, unknown>;
      }>;
    };

// 【補足】偽 LLM サーバーが受け取ったリクエストのうち、検証に使う部分（提示されたツール一覧と会話メッセージ）。
interface ModelRequest {
  readonly tools?: Array<{ function?: { name?: string } }>;
  readonly messages?: Array<{ role?: string; content?: unknown }>;
}

// 【補足】プロセスが生存しているかを判定する。シグナル 0 は実際には何も送らず存在確認だけを行う Unix の慣習。
// EPERM（権限なし）は「存在するが送信権限が無い」ので生存とみなす。
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The command lines of every process below `root`. （`root` 配下のすべての子孫プロセスのコマンドライン） */
// 【補足】`ps -eo pid=,ppid=,args=` でプロセス表を取り、親 PID → 子の一覧のマップを作ってから、
// root から深さ優先でたどって子孫のコマンドラインを集める。ワーカーが残っていないかの確認に使う。
function descendantArgs(root: number): string[] {
  const children = new Map<number, Array<{ pid: number; args: string }>>();
  for (const line of execFileSync('ps', ['-eo', 'pid=,ppid=,args='], {
    encoding: 'utf8',
    // A loaded CI shard's process table exceeds execFileSync's 1 MiB default.
    // 負荷の高い CI シャードではプロセス表が execFileSync の既定バッファ 1 MiB を超えるため、16 MiB に広げる。
    maxBuffer: 16 * 1024 * 1024,
  }).split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    const parent = Number(match[2]);
    const siblings = children.get(parent) ?? [];
    siblings.push({ pid: Number(match[1]), args: match[3]! });
    children.set(parent, siblings);
  }
  const found: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    for (const child of children.get(pending.pop()!) ?? []) {
      found.push(child.args);
      pending.push(child.pid);
    }
  }
  return found;
}

// 【補足】probe が undefined 以外を返すまで 50ms 間隔でポーリングし、その値を返す（既定 20 秒でタイムアウト）。
// 子プロセスがファイルを書き終えるのを待つ用途など。
async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error('Timed out waiting.');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

// 【補足】ps コマンドやプロセスグループ、シグナルなど Unix 前提の検証なので Windows ではスキップする。
describe.skipIf(process.platform === 'win32')('Managed Runtime tools', () => {
  let root: string;
  let workspace: string;
  let server: Server;
  let turns: ModelTurn[];
  let modelRequests: ModelRequest[];
  let bridge: AcpSessionBridge | undefined;
  let registry: ProcessRegistry;
  let sourceEnv: NodeJS.ProcessEnv;
  let settingsFile: string;
  let started: Record<BridgeExecutionEngine, AcpChannel[]>;
  const strayPids: number[] = [];

  // 【補足】各テストの準備:
  //   1. 一時ディレクトリにワークスペースと設定ディレクトリ（QWEN_HOME）を作る
  //   2. 偽 LLM サーバー（OpenAI 互換の SSE ストリーミング）を空きポートで起動する
  //   3. その URL を使う settings.json を書く（approvalMode: 'default' で書き込み・コマンドは毎回確認させる）
  //   4. 子プロセス用の環境変数（HOME / QWEN_HOME を一時ディレクトリへ、tsx ローダー、API キー等）を組み立てる
  //   5. AcpSessionBridge を作る。legacy / managed の両エンジンのチャネル生成を record() で包み、
  //      起動されたチャネルを started に記録する。select は常に 'managed' を選ぶ
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'qwen-m5-')));
    workspace = path.join(root, 'workspace');
    const qwenHome = path.join(root, 'config');
    await mkdir(workspace);
    await mkdir(qwenHome);
    turns = [];
    modelRequests = [];
    let callSequence = 0;
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as ModelRequest;
      // Side queries, such as the session title, declare no tools and do not
      // take the conversation's scripted turns.
      // セッションタイトル生成のような副次的な問い合わせはツールを宣言しないので、会話の台本（turns）を消費しない。
      // 【補足】台本が尽きたら既定で 'DONE' を返す。応答は Chat Completions のストリーミング形式（data: ... の SSE）で、
      // テキストなら finish_reason 'stop'、ツール呼び出しなら 'tool_calls' で終える。
      const conversation = body.tools !== undefined;
      if (conversation) modelRequests.push(body);
      const turn = (conversation ? turns.shift() : undefined) ?? {
        text: 'DONE',
      };
      const deltas: Array<[Record<string, unknown>, string | null]> =
        'text' in turn
          ? [
              [{ role: 'assistant', content: turn.text }, null],
              [{}, 'stop'],
            ]
          : [
              [
                {
                  role: 'assistant',
                  tool_calls: turn.toolCalls.map((call, index) => ({
                    index,
                    id: `call_${++callSequence}`,
                    type: 'function',
                    function: {
                      name: call.name,
                      arguments: JSON.stringify(call.args),
                    },
                  })),
                },
                null,
              ],
              [{}, 'tool_calls'],
            ];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const [delta, finishReason] of deltas) {
        res.write(
          `data: ${JSON.stringify({
            id: 'fixture',
            object: 'chat.completion.chunk',
            created: 0,
            model: MODEL,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        );
      }
      res.end('data: [DONE]\n\n');
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    settingsFile = path.join(qwenHome, 'settings.json');
    await writeFile(
      settingsFile,
      JSON.stringify({
        security: { auth: { selectedType: 'openai' } },
        model: { name: MODEL },
        // Every file write and command asks, so the host's approval flow is
        // visible to the test.
        // ファイル書き込みとコマンドは毎回確認を求めるので、ホストの承認フローがテストから見える。
        tools: { approvalMode: 'default' },
        telemetry: { enabled: false },
        privacy: { usageStatisticsEnabled: false },
        modelProviders: {
          openai: [{ id: MODEL, envKey: 'OPENAI_API_KEY', baseUrl }],
        },
      }),
    );
    sourceEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')),
    );
    Object.assign(sourceEnv, {
      HOME: root,
      QWEN_HOME: qwenHome,
      QWEN_RUNTIME_DIR: path.join(root, 'runtime'),
      QWEN_CLI_ENTRY: CLI_ENTRY,
      NODE_OPTIONS: `--import ${TSX_LOADER}`,
      TSX_TSCONFIG_PATH: CLI_TSCONFIG,
      OPENAI_API_KEY: 'm5-fixture-key',
      OPENAI_BASE_URL: baseUrl,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      NO_COLOR: '1',
    });
    registry = new ProcessRegistry();
    started = { legacy: [], managed: [] };
    const record =
      (
        target: BridgeExecutionEngine,
        factory: ChannelFactory,
      ): ChannelFactory =>
      async (...args) => {
        const channel = await factory(...args);
        started[target].push(channel);
        return channel;
      };
    const options = { sourceEnv, processRegistry: registry };
    bridge = createAcpSessionBridge({
      boundWorkspace: workspace,
      sessionScope: 'thread',
      channelIdleTimeoutMs: 0,
      initializeTimeoutMs: 60_000,
      executionEngines: {
        legacy: record('legacy', createSpawnChannelFactory(options)),
        managed: record('managed', createManagedEngineChannelFactory(options)),
        select: () => 'managed',
      },
    });
  });

  // 【補足】後始末: ブリッジとプロセス登録簿（ProcessRegistry）を停止し、テスト中に記録した PID（ワーカーや sleep）を
  // 念のため SIGKILL してから、偽 LLM サーバーを閉じて一時ディレクトリを削除する。プロセスの取り残しを防ぐ。
  afterEach(async () => {
    await bridge?.shutdown();
    bridge = undefined;
    await registry.shutdown();
    for (const pid of strayPids.splice(0)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
        // 既に終了している。
      }
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】ブリッジ経由で新しいセッションを作り（Managed 子プロセスが起動する）、そのセッション ID を返す。
  async function newSession(): Promise<string> {
    const session = await bridge!.spawnOrAttach({
      workspaceCwd: workspace,
      sessionScope: 'thread',
    });
    return session.sessionId;
  }

  /** Sends a prompt, approving every permission the host asks for. （プロンプトを送り、ホストが求める権限確認をすべて承認する） */
  // 【補足】イベント購読（for await で非同期イテレーション）を並行して回し、permission_request が来たら
  // 'allow_once' を選んで応答し、確認されたツール名を permissions に記録する。turn_complete / turn_error で購読を終える。
  // updates が渡されれば session_update も集める。戻り値は停止理由（stopReason）と確認されたツール名の一覧。
  async function prompt(sessionId: string, updates?: SessionUpdate[]) {
    const permissions: string[] = [];
    const events = bridge!.subscribeEvents(sessionId);
    const watching = (async () => {
      for await (const event of events) {
        if (event.type === 'permission_request') {
          const data = event.data as {
            requestId: string;
            toolCall: { _meta?: { toolName?: string } };
            options: Array<{ optionId: string; kind: string }>;
          };
          permissions.push(data.toolCall._meta?.toolName ?? '');
          bridge!.respondToPermission(data.requestId, {
            outcome: {
              outcome: 'selected',
              optionId: data.options.find(
                (option) => option.kind === 'allow_once',
              )!.optionId,
            },
          });
        }
        if (event.type === 'session_update' && updates) {
          updates.push((event.data as { update: SessionUpdate }).update);
        }
        if (event.type === 'turn_complete' || event.type === 'turn_error') {
          return;
        }
      }
    })();
    try {
      const response = await bridge!.sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text: 'go' }],
      });
      await watching;
      return { stopReason: response.stopReason, permissions };
    } finally {
      if (updates) await watching;
      else void watching.catch(() => undefined);
    }
  }

  /** The durable outcome behind the newest tool.receipt on these log lines. （これらのログ行のうち最新の tool.receipt が指す、耐久化された実行結果） */
  // 【補足】tool.receipt は結果本体ではなく参照（toolOutcomeRef）だけを持つので、LocalManagedSessionResourceStore
  // からその参照先を読み出し、executionStatus を取り出す。
  async function readLatestOutcome(
    lines: Array<{
      managedSession?: {
        kind?: string;
        payload?: { toolOutcomeRef?: ManagedSessionDurableRef };
      };
    }>,
    sessionId: string,
  ): Promise<{ executionStatus: string }> {
    const sessionKey = localManagedSessionKey(workspace, sessionId);
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: path.join(root, 'runtime'),
      sessionKey,
    });
    const refs = lines
      .filter((line) => line.managedSession?.kind === 'tool.receipt')
      .map((line) => line.managedSession!.payload!.toolOutcomeRef!);
    const envelope = JSON.parse(
      (await resources.read(refs[refs.length - 1]! as never)).toString(),
    ) as { result?: { executionStatus?: string } };
    return { executionStatus: envelope.result?.executionStatus ?? 'unknown' };
  }

  /** The session's Managed Session log, as the child left it. （子プロセスが書き残した、そのセッションの Managed Session ログ） */
  // 【補足】SessionService でトランスクリプト（JSONL）のパスを求め、空でない内容が書かれるまで待って返す。
  async function readManagedLog(sessionId: string): Promise<string> {
    const transcript = new SessionService(workspace, {
      runtimeBaseDir: path.join(root, 'runtime'),
    }).getSessionTranscriptPath(sessionId);
    return waitFor(async () => {
      const text = await readFile(transcript, 'utf8').catch(() => undefined);
      return text !== undefined && text.length > 0 ? text : undefined;
    });
  }

  /** A shell command that records the worker's pid, command and parent. （ワーカーの PID・コマンドライン・親 PID を記録するシェルコマンド） */
  // 【補足】シェルの $PPID はシェルを起動したプロセス＝ワーカー。その PID、ワーカーの親（Managed 子プロセス）の PID、
  // ワーカーのコマンドラインの 3 行をファイルへ書く。then で後続コマンド（sleep など）を連結できる。
  function recordWorker(file: string, then = ''): Record<string, unknown> {
    return {
      command:
        `printf '%s\\n%s\\n%s\\n' "$PPID" "$(ps -o ppid= -p "$PPID" | tr -d ' ')"` +
        ` "$(ps -o args= -p "$PPID")" > ${JSON.stringify(file)}${then}`,
      description: 'record the worker',
    };
  }

  // 【補足】recordWorker() が書いたファイルを 3 行揃うまで待って読み、ワーカー情報を返す。
  // ワーカー PID は strayPids に登録し、テスト失敗時も afterEach で確実に殺せるようにする。
  async function readWorker(file: string) {
    const [pid, parent, args] = await waitFor(async () => {
      const lines = (await readFile(file, 'utf8').catch(() => '')).split('\n');
      return lines.length >= 3 && lines[2] ? lines : undefined;
    });
    const worker = { pid: Number(pid), parent: Number(parent), args };
    strayPids.push(worker.pid);
    return worker;
  }

  // 【補足】中心となるシナリオ: 2 ターンで write_file + シェル、edit + read_file を呼ぶ台本を流し、
  //   - 権限確認はホストの承認フローで write_file / run_shell_command / edit の順に行われる（read_file は確認不要）
  //   - シェルは Runtime ワーカー（'managed-runtime-worker'）の下で実行され、その親は Managed 子プロセス
  //   - モデルに提示されたツールはちょうどワーカー提供の 4 つで、ワーカーの結果がモデルに届いている
  //   - セッションを閉じるとワーカーは停止する
  //   - 耐久ログに tool.intent / tool.receipt が 4 件ずつ、durable_wait と turn_complete があり、
  //     'turn_settled' のチェックポイントに 4 件すべてが確定・消費済みで記録されている
  // ことを確認する。
  it('prepares and asks in the host, and runs the tools in the session worker', async () => {
    const sessionId = await newSession();
    const written = path.join(workspace, 'written.txt');
    const shellOut = path.join(workspace, 'shell.txt');
    turns.push(
      {
        toolCalls: [
          {
            name: 'write_file',
            args: { file_path: written, content: 'from the worker\n' },
          },
          { name: 'run_shell_command', args: recordWorker(shellOut) },
        ],
      },
      {
        toolCalls: [
          {
            name: 'edit',
            args: {
              file_path: written,
              old_string: 'from the worker',
              new_string: 'edited in the worker',
            },
          },
          { name: 'read_file', args: { file_path: written } },
        ],
      },
      { text: 'DONE' },
    );

    const result = await prompt(sessionId);
    expect(result.stopReason).toBe('end_turn');
    // The host's own approval flow asked before each write and the command.
    // 各書き込みとコマンドの前に、ホスト自身の承認フローが確認を求めた。
    expect(result.permissions).toEqual([
      'write_file',
      'run_shell_command',
      'edit',
    ]);
    expect(await readFile(written, 'utf8')).toBe('edited in the worker\n');

    // The command ran under the session's Runtime worker, whose parent is the
    // Managed child, not under the host itself.
    // コマンドはホスト自身ではなく、セッションの Runtime ワーカー（親は Managed 子プロセス）の下で実行された。
    const worker = await readWorker(shellOut);
    expect(worker.args).toContain('managed-runtime-worker');
    const managedChild = worker.parent;
    expect(managedChild).not.toBe(worker.pid);
    expect(isAlive(worker.pid)).toBe(true);

    // The model was offered exactly the Runtime-backed tools, and read the
    // worker's results.
    // モデルにはちょうど Runtime が裏付けるツールだけが提示され、モデルはワーカーの結果を読んだ。
    for (const request of modelRequests) {
      expect(request.tools?.map((tool) => tool.function?.name).sort()).toEqual(
        RUNTIME_TOOLS,
      );
    }
    const results = (modelRequests.at(-1)?.messages ?? []).filter(
      (message) => message.role === 'tool',
    );
    expect(results).toHaveLength(4);
    // The read returned the file as the worker's edit left it.
    // read はワーカーの edit が残した状態のファイル内容を返した。
    expect(JSON.stringify(results.at(-1)?.content)).toContain(
      'edited in the worker',
    );

    // Closing the session stops its worker before the session ends.
    // セッションを閉じると、セッションが終わる前にそのワーカーが停止する。
    await bridge!.closeSession(sessionId);
    expect(isAlive(worker.pid)).toBe(false);

    // Every call's evidence is durable: admitted before dispatch, settled as
    // it ended, and the batch closed behind it before the model continued.
    // 各呼び出しの証跡は耐久化されている: ディスパッチ前に受付（tool.intent）、終了時に確定（tool.receipt）、
    // そしてモデルが続行する前にそのバッチが閉じられている。
    const log = await readManagedLog(sessionId);
    const count = (needle: string) => log.split(needle).length - 1;
    expect(count('"tool.intent"')).toBe(4);
    expect(count('"tool.receipt"')).toBe(4);
    expect(count('"durable_wait"')).toBeGreaterThanOrEqual(1);
    expect(count('"turn_complete"')).toBeGreaterThanOrEqual(1);

    // The batch closed behind the results: a consumed turn_settled
    // checkpoint names every call settled with its outcome.
    // バッチは結果の後ろで閉じられている: 消費済みの turn_settled チェックポイントが、確定した全呼び出しを
    // その結果（outcomeRef）付きで列挙している。
    const checkpointRefs = log
      .split('\n')
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            managedSession?: { kind?: string; payload?: { stateRef?: never } };
          },
      )
      .filter((line) => line.managedSession?.kind === 'checkpoint.committed')
      .map((line) => line.managedSession!.payload!.stateRef!);
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: path.join(root, 'runtime'),
      sessionKey: localManagedSessionKey(workspace, sessionId),
    });
    const checkpoints: HarnessCheckpointV1[] = [];
    for (const ref of checkpointRefs) {
      // parse, not JSON.parse: the decoded body must satisfy the schema, so
      // a renamed or dropped field fails here rather than passing vacuously.
      // JSON.parse ではなく parse を使う: 復号した本体がスキーマを満たす必要があるので、フィールドの改名や欠落は
      // 素通り（中身の無い成功）にならず、ここで失敗する。
      checkpoints.push(parseHarnessCheckpointV1(await resources.read(ref)));
    }
    const closed = checkpoints
      .reverse()
      .find(
        (checkpoint) =>
          checkpoint.continuation.phase === 'turn_settled' &&
          Array.isArray(checkpoint.tools?.items),
      );
    const closedItems = closed?.tools?.items;
    expect(closedItems).toBeDefined();
    expect(closedItems!.length).toBe(4);
    expect(
      closedItems!.every(
        (item) =>
          item.state === 'settled' &&
          item.consumed === true &&
          item.outcomeRef !== null,
      ),
    ).toBe(true);
  }, 120_000);

  // 【補足】ツールを一度も呼ばないセッションではワーカーを起動しない（遅延起動）ことを、子孫プロセスに
  // 'managed-runtime-worker' が無いことで確認する。セッションを閉じると Managed 子プロセスは正常終了（exitCode 0）し、
  // プロセス登録簿の確定済みプロセス数が 0 に戻る。
  it('starts no worker for a session that calls no tool', async () => {
    const sessionId = await newSession();
    turns.push({ text: 'NO_TOOLS' });
    expect((await prompt(sessionId)).stopReason).toBe('end_turn');
    const [managed] = started.managed;
    expect(managed).toBeDefined();
    // While the idle session lives, no worker runs below this test.
    // 何もしていないセッションが生きている間、このテストの配下ではワーカーは動いていない。
    expect(
      descendantArgs(process.pid).filter((args) =>
        args.includes('managed-runtime-worker'),
      ),
    ).toEqual([]);
    await bridge!.closeSession(sessionId);
    expect(await managed.exited).toEqual({ exitCode: 0, signalCode: null });
    await managed.registryReleased;
    expect(registry.committedProcessCount).toBe(0);
  }, 120_000);

  // 【補足】120 秒眠るシェルを実行中にセッションをキャンセルすると、プロンプトは 'cancelled' で終わり、
  // sleep プロセスは止まる（ワーカー自体は生きたまま）こと、キャンセルも tool.receipt として耐久化され、
  // その結果本体の executionStatus が 'cancelled' であることを確認する。
  // `exec sleep 120` でシェル自身を sleep に置き換えているので、$$（シェルの PID）がそのまま sleep の PID になる。
  it('stops a running command when the session is cancelled', async () => {
    const sessionId = await newSession();
    const shellOut = path.join(workspace, 'shell.txt');
    const sleeper = path.join(workspace, 'sleeper.pid');
    turns.push({
      toolCalls: [
        {
          name: 'run_shell_command',
          args: recordWorker(
            shellOut,
            `; echo $$ > ${JSON.stringify(sleeper)}; exec sleep 120`,
          ),
        },
      ],
    });
    const running = prompt(sessionId);
    void running.catch(() => undefined);
    const worker = await readWorker(shellOut);
    const sleepPid = Number(
      await waitFor(
        async () =>
          (await readFile(sleeper, 'utf8').catch(() => '')).trim() || undefined,
      ),
    );
    strayPids.push(sleepPid);
    await bridge!.cancelSession(sessionId);
    expect((await running).stopReason).toBe('cancelled');
    // The worker settled the call only after the command stopped.
    // ワーカーは、コマンドが止まった後にはじめて呼び出しを確定させた。
    expect(isAlive(sleepPid)).toBe(false);
    expect(isAlive(worker.pid)).toBe(true);
    // The cancellation settled as a receipt too, and its outcome says how
    // the call ended — read from the outcome itself, not a substring.
    // キャンセルも受領物（receipt）として確定しており、その結果が呼び出しの終わり方を示している。
    // 部分文字列の一致ではなく、結果そのものから読み取って確認する。
    const cancelledLog = await readManagedLog(sessionId);
    expect(cancelledLog).toContain('"tool.intent"');
    expect(cancelledLog).toContain('"tool.receipt"');
    const outcome = await readLatestOutcome(
      cancelledLog
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              managedSession?: {
                kind?: string;
                payload?: { toolOutcomeRef?: ManagedSessionDurableRef };
              };
            },
        ),
      sessionId,
    );
    expect(outcome.executionStatus).toBe('cancelled');

    // The same worker serves the session's next call.
    // 同じワーカーが、そのセッションの次の呼び出しも処理する（キャンセルでワーカーは作り直されない）。
    const nextOut = path.join(workspace, 'next.txt');
    turns.push(
      {
        toolCalls: [{ name: 'run_shell_command', args: recordWorker(nextOut) }],
      },
      { text: 'DONE' },
    );
    expect((await prompt(sessionId)).stopReason).toBe('end_turn');
    expect((await readWorker(nextOut)).pid).toBe(worker.pid);
  }, 120_000);

  // 【補足】統合エージェントループ／イベントバス版ループ（環境変数で ACP に対して有効化）での検証。
  // ワーカーを SIGSTOP（一時停止）させた状態でキャンセルすると、ツールの結果が確定できないため
  // 11 秒待ってもプロンプトは終わらず、sleep もまだ生きている（結果不明のまま勝手に完了扱いにしない）。
  // その後ワーカーを SIGKILL すると、プロンプトは 'managed_runtime_outcome_unknown' で失敗し、
  // 以降のプロンプトも同じエラーで拒否され、モデルへの追加リクエストは発生しないことを確認する。
  it('does not finish a kernel cancellation while a Managed tool is unresolved', async () => {
    sourceEnv['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP'] = 'acp=1';
    sourceEnv['QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP'] = 'acp=1';
    const sessionId = await newSession();
    const shellOut = path.join(workspace, 'shell.txt');
    const sleeper = path.join(workspace, 'sleeper.pid');
    turns.push({
      toolCalls: [
        {
          name: 'run_shell_command',
          args: recordWorker(
            shellOut,
            `; echo $$ > ${JSON.stringify(sleeper)}; exec sleep 120`,
          ),
        },
      ],
    });
    const running = prompt(sessionId);
    const finished = vi.fn();
    void running.then(finished, finished);
    const worker = await readWorker(shellOut);
    const sleepPid = Number(
      await waitFor(
        async () =>
          (await readFile(sleeper, 'utf8').catch(() => '')).trim() || undefined,
      ),
    );
    strayPids.push(sleepPid);
    const requestsBefore = modelRequests.length;
    process.kill(worker.pid, 'SIGSTOP');
    const cancelling = bridge!.cancelSession(sessionId);
    void cancelling.catch(() => undefined);
    try {
      await new Promise((resolve) => setTimeout(resolve, 11_000));
      expect(finished).not.toHaveBeenCalled();
      expect(isAlive(sleepPid)).toBe(true);
    } finally {
      process.kill(worker.pid, 'SIGKILL');
    }
    const unknownOutcome = {
      data: { errorKind: 'managed_runtime_outcome_unknown' },
    };
    await expect(running).rejects.toMatchObject(unknownOutcome);
    await cancelling;
    await expect(prompt(sessionId)).rejects.toMatchObject(unknownOutcome);
    expect(modelRequests).toHaveLength(requestsBefore);
  }, 120_000);

  // 【補足】read_file の PostToolUse フック（ツール実行後に呼ばれるコマンドフック）を settings.json に追加する。
  // フックは ready ファイルを作ってから、release ファイルが作られるまで待ち続ける。これで
  // 「Runtime での実行は確定したが、後処理のフックがまだ終わっていない」状態を人為的に作れる。
  async function holdReadFilePostHook() {
    const ready = path.join(workspace, 'hook.ready');
    const release = path.join(workspace, 'hook.release');
    const settings = JSON.parse(await readFile(settingsFile, 'utf8')) as object;
    await writeFile(
      settingsFile,
      JSON.stringify({
        ...settings,
        hooks: {
          PostToolUse: [
            {
              matcher: 'read_file',
              hooks: [
                {
                  type: 'command',
                  command:
                    `touch ${JSON.stringify(ready)}; ` +
                    `while [ ! -f ${JSON.stringify(release)} ]; do sleep 0.05; done; printf '{}'`,
                },
              ],
            },
          ],
        },
      }),
    );
    return { ready, release };
  }

  // 【補足】Runtime で read_file の実行が確定（tool.receipt あり）した後、PostToolUse フックの待ち中にキャンセルした場合、
  //   - プロンプトは 'cancelled' で終わり、read_file の状態更新は 'failed'、ライフサイクル情報は
  //     outcome='cancelled'・executionStatus='success'（実行自体は成功していた）となる
  //   - 既に Runtime が返した読み取り内容（knownOutput）はクライアントにもモデルにも公開されず、
  //     次のターンでモデルに渡るツール結果は '[Operation Cancelled]' になる
  //   - セッションを閉じて loadSession で復元した後も同じ（耐久ログから正しく再構成される）
  // ことを確認する。
  it('cancels after Runtime settlement without publishing pending post-tool output', async () => {
    sourceEnv['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP'] = 'acp=1';
    sourceEnv['QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP'] = 'acp=1';
    const { ready, release } = await holdReadFilePostHook();
    const sessionId = await newSession();
    const file = path.join(workspace, 'input.txt');
    const knownOutput = 'content already returned by Runtime';
    const expectCancelledToolMessage = () => {
      const toolMessages = modelRequests
        .at(-1)
        ?.messages?.filter(({ role }) => role === 'tool');
      expect(toolMessages).toHaveLength(1);
      expect(JSON.stringify(toolMessages)).toContain('[Operation Cancelled]');
      expect(JSON.stringify(toolMessages)).not.toContain(knownOutput);
    };
    await writeFile(file, knownOutput);
    turns.push({
      toolCalls: [{ name: 'read_file', args: { file_path: file } }],
    });
    const updates: SessionUpdate[] = [];
    const running = prompt(sessionId, updates);
    void running.catch(() => undefined);
    try {
      await waitFor(() => existsSync(ready) || undefined);
      expect(await readManagedLog(sessionId)).toContain('"tool.receipt"');
      const cancelling = bridge!.cancelSession(sessionId);
      void cancelling.catch(() => undefined);
      const cancelled = vi.fn();
      void running.then(cancelled, () => undefined);
      await waitFor(() => cancelled.mock.calls[0]?.[0], 13_000);
      expect((await running).stopReason).toBe('cancelled');
      await cancelling;
      expect(
        updates.flatMap((update) =>
          update.sessionUpdate === 'tool_call_update' &&
          update._meta?.['toolName'] === 'read_file' &&
          (update.status === 'completed' || update.status === 'failed')
            ? [update.status]
            : [],
        ),
      ).toEqual(['failed']);
      expect(
        updates.map((update) => update._meta?.['toolLifecycle']),
      ).toContainEqual(
        expect.objectContaining({
          toolName: 'read_file',
          phase: 'ended',
          outcome: 'cancelled',
          executionStatus: 'success',
        }),
      );
      expect(JSON.stringify(updates)).not.toContain(knownOutput);
      turns.push({ text: 'CONTINUED' });
      expect((await prompt(sessionId)).stopReason).toBe('end_turn');
      expectCancelledToolMessage();
    } finally {
      await writeFile(release, '');
      await running.catch(() => undefined);
    }

    await bridge!.closeSession(sessionId);
    await bridge!.loadSession({ sessionId, workspaceCwd: workspace });
    turns.push({ text: 'RESTORED' });
    expect((await prompt(sessionId)).stopReason).toBe('end_turn');
    expectCancelledToolMessage();
  }, 120_000);

  it.each([
    { mode: 'kernel cancellation', eventBus: 'acp=1', cancel: true },
    { mode: 'kernel error', eventBus: 'acp=1', cancel: false },
    { mode: 'shared error', eventBus: '0', cancel: false },
  ])(
    'reports an unknown outcome with a settled sibling still in a post-tool hook ($mode)',
    async ({ eventBus, cancel }) => {
      // 【補足】同じバッチの 2 つの呼び出しのうち、read_file は確定済みで PostToolUse フック待ち、シェルは
      // FIFO（名前付きパイプ）の読み取りで止まっている状態でワーカーを SIGKILL する。
      // シェルの結果は不明になるので、カーネル（新ループ）のキャンセル／エラー、共有ループのエラーのいずれのモードでも
      // 'managed_runtime_outcome_unknown' で失敗し、以降のプロンプトも拒否され、モデルへのリクエストが増えないことを確認する。
      // mkfifo で作った FIFO は書き手が現れるまで `cat` をブロックさせ続けられるので、「実行中」を安定して作れる。
      sourceEnv['QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP'] = 'acp=1';
      sourceEnv['QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP'] = eventBus;
      const { ready, release } = await holdReadFilePostHook();
      const sessionId = await newSession();
      const marker = path.join(workspace, 'worker.txt');
      turns.push(
        {
          toolCalls: [
            { name: 'run_shell_command', args: recordWorker(marker) },
          ],
        },
        { text: 'READY' },
      );
      expect((await prompt(sessionId)).stopReason).toBe('end_turn');
      const worker = await readWorker(marker);
      const fifo = path.join(workspace, 'wait.fifo');
      execFileSync('mkfifo', [fifo]);
      const file = path.join(workspace, 'fixture.txt');
      await writeFile(file, 'fixture');
      turns.push({
        toolCalls: [
          { name: 'read_file', args: { file_path: file } },
          {
            name: 'run_shell_command',
            args: {
              command: `cat ${JSON.stringify(fifo)}`,
              description: 'Wait for the fixture',
            },
          },
        ],
      });
      const running = prompt(sessionId);
      const rejected = vi.fn();
      void running.catch(rejected);
      const unknownOutcome = {
        data: { errorKind: 'managed_runtime_outcome_unknown' },
      };
      try {
        await waitFor(() => existsSync(ready) || undefined);
        await waitFor(
          () =>
            descendantArgs(worker.pid).some((args) => args.includes(fifo)) ||
            undefined,
        );
        process.kill(worker.pid, 'SIGKILL');
        const cancelling = cancel
          ? bridge!.cancelSession(sessionId)
          : undefined;
        void cancelling?.catch(() => undefined);
        const error = await waitFor(() => rejected.mock.calls[0]?.[0], 13_000);
        expect(error).toMatchObject(unknownOutcome);
        await cancelling;
        const requestsBefore = modelRequests.length;
        await expect(prompt(sessionId)).rejects.toMatchObject(unknownOutcome);
        expect(modelRequests).toHaveLength(requestsBefore);
      } finally {
        if (isAlive(worker.pid)) process.kill(worker.pid, 'SIGKILL');
        await writeFile(release, '');
        await running.catch(() => undefined);
      }
    },
    120_000,
  );

  // 【補足】Managed 子プロセス（ワーカーの親）が SIGKILL で突然死した場合でも、ワーカーとその配下のシェル（sleep）が
  // 停止し、プロンプトは失敗し、ワーカーの台帳（ledger）ファイルも掃除されて残らないことを確認する。
  // 子プロセスが自分の停止処理を走らせられない状況での後始末の保証。
  it('stops the worker and its command when the Managed child dies', async () => {
    const sessionId = await newSession();
    const shellOut = path.join(workspace, 'shell.txt');
    const sleeper = path.join(workspace, 'sleeper.pid');
    turns.push({
      toolCalls: [
        {
          name: 'run_shell_command',
          args: recordWorker(
            shellOut,
            `; echo $$ > ${JSON.stringify(sleeper)}; exec sleep 120`,
          ),
        },
      ],
    });
    const running = prompt(sessionId);
    void running.catch(() => undefined);
    const worker = await readWorker(shellOut);
    const sleepPid = Number(
      await waitFor(
        async () =>
          (await readFile(sleeper, 'utf8').catch(() => '')).trim() || undefined,
      ),
    );
    strayPids.push(sleepPid);

    // Kill only the Managed child: no shutdown of its own runs, and the
    // worker sits in a process group of its own.
    // Managed 子プロセスだけを殺す: 子自身の停止処理は一切走らず、ワーカーは独自のプロセスグループにいる
    // （親と一緒にシグナルで巻き込まれることはない）。
    process.kill(worker.parent, 'SIGKILL');
    await waitFor(() =>
      !isAlive(worker.pid) && !isAlive(sleepPid) ? true : undefined,
    );
    await expect(running).rejects.toThrow();
    // M5c.3's first half: the worker's disconnect-driven close swept its
    // ledger too — the file is gone with the groups it named, not left
    // behind for a later child's startup sweep.
    // M5c.3 の前半: ワーカーは接続断をきっかけに閉じる際、自分の台帳（ledger）も掃除した。
    // 台帳ファイルは、そこに記されたプロセスグループと一緒に消えており、後の子プロセスの起動時掃除に残されてはいない。
    await waitFor(async () =>
      (await managedRuntimeLedgerFiles()).length === 0 ? true : undefined,
    );
  }, 120_000);

  // 【補足】シェル実行中にワーカーが死に、結果が分からなくなった場合にセッションをブロックすることを確認する。
  //   - プロンプトは 'managed_runtime_outcome_unknown' で失敗し、シェルの状態は 'failed' も 'completed' も付かない
  //     （結果をでっち上げない）
  //   - モデルに続行を依頼せず、次のプロンプトも拒否する
  //   - 耐久ログには tool.intent が 1 件だけあり、tool.receipt も tool_result のメッセージも無い。
  //     同じバッチの後続の write_file は実行されない。durable_wait が記録されている
  it('blocks the session when a call outcome cannot be learned', async () => {
    const sessionId = await newSession();
    const shellOut = path.join(workspace, 'shell.txt');
    const sleeper = path.join(workspace, 'sleeper.pid');
    const laterWrite = path.join(workspace, 'later.txt');
    const updates: SessionUpdate[] = [];
    turns.push({
      toolCalls: [
        {
          name: 'run_shell_command',
          args: recordWorker(
            shellOut,
            `; echo $$ > ${JSON.stringify(sleeper)}; exec sleep 120`,
          ),
        },
        {
          name: 'write_file',
          args: { file_path: laterWrite, content: 'must not run' },
        },
      ],
    });
    const running = prompt(sessionId, updates);
    void running.catch(() => undefined);
    const worker = await readWorker(shellOut);
    const sleepPid = Number(
      await waitFor(
        async () =>
          (await readFile(sleeper, 'utf8').catch(() => '')).trim() || undefined,
      ),
    );
    strayPids.push(sleepPid);
    const requestsBefore = modelRequests.length;

    // The worker dies mid-call: whether the command took effect is unknown.
    // ワーカーが呼び出しの途中で死ぬ: コマンドが効果を持ったかどうかは分からない。
    process.kill(worker.pid, 'SIGKILL');
    const unknownOutcome = {
      data: { errorKind: 'managed_runtime_outcome_unknown' },
    };
    await expect(running).rejects.toMatchObject(unknownOutcome);
    const toolUpdates = updates.filter(
      (update) =>
        update.sessionUpdate === 'tool_call' ||
        update.sessionUpdate === 'tool_call_update',
    );
    const runningShell = toolUpdates.find(
      (update) =>
        update.status === 'in_progress' &&
        update._meta?.['toolName'] === 'run_shell_command',
    );
    expect(runningShell).toBeDefined();
    const shellStatuses = toolUpdates
      .filter(({ toolCallId }) => toolCallId === runningShell?.toolCallId)
      .map(({ status }) => status);
    expect(shellStatuses).not.toContain('failed');
    expect(shellStatuses).not.toContain('completed');
    // The model was not asked to continue with an invented result, and the
    // session refuses another turn.
    // でっち上げた結果でモデルに続行を求めることはなく、セッションは次のターンを拒否する。
    expect(modelRequests).toHaveLength(requestsBefore);
    turns.push({ text: 'SHOULD_NOT_RUN' });
    await expect(prompt(sessionId)).rejects.toMatchObject(unknownOutcome);
    expect(modelRequests).toHaveLength(requestsBefore);

    await bridge!.closeSession(sessionId);
    // The durable form of the block: admitted before dispatch, never settled,
    // and the log answers nothing for it.
    // ブロックの耐久的な形: ディスパッチ前に受付（tool.intent）されたが確定せず、ログはその呼び出しに何も答えていない。
    const blockedLog = await readManagedLog(sessionId);
    const events = blockedLog
      .trim()
      .split('\n')
      .map(
        (line) =>
          (
            JSON.parse(line) as {
              managedSession?: { kind: string; payload: { role?: string } };
            }
          ).managedSession,
      );
    expect(
      events.filter((event) => event?.kind === 'tool.intent'),
    ).toHaveLength(1);
    expect(events).not.toContainEqual(
      expect.objectContaining({ kind: 'tool.receipt' }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({
        kind: 'message.committed',
        payload: expect.objectContaining({ role: 'tool_result' }),
      }),
    );
    expect(existsSync(laterWrite)).toBe(false);
    expect(blockedLog).toContain('"durable_wait"');
  }, 120_000);

  /** The ledger files any worker of this project left behind. （このプロジェクトのワーカーが残した台帳ファイル） */
  // 【補足】台帳は <runtime>/tmp/<プロジェクトハッシュ>/managed-runtime/ 配下に置かれるので、tmp 配下の全エントリを走査して集める。
  async function managedRuntimeLedgerFiles(): Promise<string[]> {
    const found: string[] = [];
    const tmpRoot = path.join(root, 'runtime', 'tmp');
    for (const entry of await readdir(tmpRoot).catch(() => [] as string[])) {
      const directory = path.join(tmpRoot, entry, 'managed-runtime');
      for (const file of await readdir(directory).catch(() => [] as string[])) {
        found.push(path.join(directory, file));
      }
    }
    return found;
  }

  // 【補足】シェル実行中は、そのプロセスグループが台帳ファイル（ディスク上）に記録されていること、
  // 実行中にワーカーが SIGKILL されると結果不明エラーになり、その後の掃除（sweep）で
  // 台帳が消える（記録されたプロセスグループも止められる）ことを確認する。
  it('sweeps the worker ledger when the worker is killed mid-call', async () => {
    const sessionId = await newSession();
    const shellOut = path.join(workspace, 'shell.txt');
    const sleeper = path.join(workspace, 'sleeper.pid');
    turns.push({
      toolCalls: [
        {
          name: 'run_shell_command',
          args: recordWorker(
            shellOut,
            `; echo $$ > ${JSON.stringify(sleeper)}; exec sleep 120` +
              ' # intentional-sleep: hold the worker Shell for the crash witness',
          ),
        },
      ],
    });
    const running = prompt(sessionId);
    void running.catch(() => undefined);
    const worker = await readWorker(shellOut);
    const sleepPid = Number(
      await waitFor(
        async () =>
          (await readFile(sleeper, 'utf8').catch(() => '')).trim() || undefined,
      ),
    );
    strayPids.push(sleepPid);

    // While the Shell runs, its process group is durable on disk: the ledger
    // names it for whoever must sweep after a crash.
    // シェルが動いている間、そのプロセスグループはディスク上に耐久化されている。台帳は、クラッシュ後に
    // 掃除する担当者のためにそのグループを記している。
    const ledgerDuringRun = await waitFor(async () => {
      const files = await managedRuntimeLedgerFiles();
      return files.length > 0
        ? files.map((file) => path.basename(file))
        : undefined;
    });

    // Mid-call, the worker dies; answering for the call is impossible.
    // 呼び出しの途中でワーカーが死ぬ。この呼び出しの結果に答えることは不可能になる。
    process.kill(worker.pid, 'SIGKILL');
    await expect(running).rejects.toMatchObject({
      data: { errorKind: 'managed_runtime_outcome_unknown' },
    });

    // The ledger is swept: the worker's truth is gone once its groups are.
    // 台帳は掃除される: ワーカーの記録（真実）は、そのプロセスグループが消えた時点で消える。
    expect(ledgerDuringRun).toHaveLength(1);
    await waitFor(async () => {
      const files = await managedRuntimeLedgerFiles();
      return files.length === 0 ? true : undefined;
    });
  }, 120_000);

  // 【補足】子プロセスとワーカーが両方死んで残された「古い台帳 + 孤児になったシェルのプロセスグループ」を、
  // 次に起動した子プロセスが起動時の掃除で片付けることを確認する。
  //   1. まず普通にエンジンが起動・応答できることを確認
  //   2. testInternals.writeLedgerDocument() で、存在しないワーカー PID と生きた孤児 sleep のグループを記した台帳を偽造
  //   3. ブリッジを停止（誰もその台帳を処理しない状態）
  //   4. 新しいブリッジ・セッションを作り、掃除が終わる前かもしれない時間帯にも実際のツール呼び出しが受け付けられること
  //   5. 古い台帳が消え、孤児プロセスが止まり、セッション終了後は台帳が 1 つも残らないこと
  it('sweeps a stale worker ledger and its orphan group when the next child starts', async () => {
    // First, prove the engine boots and prompts over a clean ledger dir.
    // まず、きれいな台帳ディレクトリの状態でエンジンが起動しプロンプトに応答できることを証明する。
    const sessionId = await newSession();
    turns.push({ text: 'DONE' });
    expect((await prompt(sessionId)).stopReason).toBe('end_turn');

    // Debris left by a child and worker that both died: a ledger naming a
    // dead worker and a live orphaned Shell group that holds it.
    // 子プロセスとワーカーの両方が死んで残した残骸: 死んだワーカーを記した台帳と、それに記録された
    // 生きたままの孤児シェルのプロセスグループ。
    // 【補足】detached: true で新しいプロセスグループ（pgid = 自身の PID）として sleep を起動し、unref() で
    // テストプロセスの終了を妨げないようにしている。
    const orphan = spawn('sleep', ['300'], {
      detached: true,
      stdio: 'ignore',
    });
    orphan.unref();
    orphan.on('exit', () => undefined);
    if (orphan.pid === undefined) throw new Error('spawn failed');
    strayPids.push(orphan.pid);
    const ledgerDir = path.join(
      root,
      'runtime',
      'tmp',
      getProjectHash(workspace),
      'managed-runtime',
    );
    await mkdir(ledgerDir, { recursive: true });
    const workFile = path.join(ledgerDir, 'orphan-worker.json');
    testInternals.writeLedgerDocument(
      workFile,
      {
        pid: 42424242,
        pgid: 42424242,
        hostPid: 42424243,
        incarnation: 'incarnation-9',
        startedAt: Date.now(),
      },
      [
        {
          pgid: orphan.pid,
          callId: 'call-orphan',
          startedAt: Date.now(),
        },
      ],
    );

    // Nothing currently alive will deal with it, and the bridge goes down.
    // 現在生きているものは誰もこれを処理しない。そしてブリッジも停止する。
    await bridge!.shutdown();
    bridge = undefined;
    expect(existsSync(workFile)).toBe(true);
    expect(isAlive(orphan.pid)).toBe(true);

    // The next engine's first environment proves the ledger's truth before
    // any new Managed work runs.
    // 次のエンジンの最初の実行環境が、新しい Managed の作業を動かす前に台帳の内容（真実）を確かめる。
    // 【補足】ここでは beforeEach と同じ環境変数を組み立て直して、新しいブリッジを作っている。
    const sourceEnv: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('VITEST')),
    );
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No address');
    Object.assign(sourceEnv, {
      HOME: root,
      QWEN_HOME: path.join(root, 'config'),
      QWEN_RUNTIME_DIR: path.join(root, 'runtime'),
      QWEN_CLI_ENTRY: CLI_ENTRY,
      NODE_OPTIONS: `--import ${TSX_LOADER}`,
      TSX_TSCONFIG_PATH: CLI_TSCONFIG,
      OPENAI_API_KEY: 'm5-fixture-key',
      OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      NO_COLOR: '1',
    });
    bridge = createAcpSessionBridge({
      boundWorkspace: workspace,
      sessionScope: 'thread',
      channelIdleTimeoutMs: 0,
      initializeTimeoutMs: 60_000,
      executionEngines: {
        legacy: createSpawnChannelFactory({
          sourceEnv,
          processRegistry: registry,
        }),
        managed: createManagedEngineChannelFactory({
          sourceEnv,
          processRegistry: registry,
        }),
        select: () => 'managed',
      },
    });
    const restartedSessionId = await newSession();
    // The next engine runs a real tool call while the stale sweep may still
    // be pending: fresh Managed work is genuinely admitted inside that
    // window.
    // 次のエンジンは、古い台帳の掃除がまだ保留中かもしれない間に本物のツール呼び出しを実行する。
    // つまり新しい Managed の作業がその時間帯の中で実際に受け付けられる（掃除の完了を待たされない）。
    turns.push(
      {
        toolCalls: [
          {
            name: 'read_file',
            args: { file_path: path.join(workspace, 'written-by-test.txt') },
          },
        ],
      },
      { text: 'DONE' },
    );
    await writeFile(path.join(workspace, 'written-by-test.txt'), 'seed\n');
    const restarted = await prompt(restartedSessionId);
    expect(restarted.stopReason).toBe('end_turn');
    // The debris is gone — its groups were swept by the new child's sweep
    // of its stale ledgers, and the live restarted worker's own ledger is
    // allowed to exist while its session stays open. The sweep is
    // fire-and-forget, so both postconditions are polled, not sampled once.
    // 残骸は消えた — そのプロセスグループは新しい子プロセスによる古い台帳の掃除で片付けられた。再起動後に動いている
    // ワーカー自身の台帳は、そのセッションが開いている間は存在してよい。掃除は投げっぱなし（fire-and-forget）なので、
    // 両方の事後条件は 1 回だけの確認ではなくポーリングで確認する。
    await waitFor(async () =>
      (await managedRuntimeLedgerFiles()).includes(workFile) ? undefined : true,
    );
    await waitFor(() => (!isAlive(orphan.pid!) ? true : undefined));
    await bridge!.closeSession(restartedSessionId);
    expect(await managedRuntimeLedgerFiles()).toEqual([]);
  }, 120_000);
});
