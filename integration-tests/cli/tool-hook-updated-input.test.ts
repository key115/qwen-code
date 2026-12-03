/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A real PreToolUse command hook's `updatedInput` replaces the tool input:
 * the tool runs once with the replacement, permission checks and approval
 * prompts see the replacement, and the model's own function call is kept.
 *
 * 日本語
 * 実際の PreToolUse コマンドフックが返す `updatedInput` はツールの入力を置き換える:
 * ツールは置き換え後の入力で 1 回だけ実行され、権限チェックや承認プロンプトも置き換え後の入力を見る。
 * 一方、モデル自身が出した関数呼び出し（function call）の引数は元のまま保持される。
 *
 * 【補足】このファイルの役割: フックによる入力書き換え（updatedInput）の統合テスト。
 * ヘッドレス・対話モード（PTY）・ACP の各経路で、(1) 書き換え後のファイルが読まれる/書かれる、
 * (2) deny ルールは書き換え後のコマンドに対して評価される、(3) オブジェクト以外の updatedInput は拒否されツールは実行されない、
 * (4) code mode の exec 内のネスト呼び出しも書き換えられる、(5) 承認ダイアログや ACP の権限要求に書き換え後の入力が表示される、
 * (6) 次のモデルリクエストで再送される tool_calls の引数はモデルの元の値のまま、を確認する。
 * 偽 OpenAI サーバー（integration-tests/fake-openai-server.ts）でツール呼び出しを強制している。
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyContainerSandboxNoProxy,
  fakeServerHostOptions,
  TestRig,
} from '../test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  exitInteractive,
  fakeModelLaunchArgs,
  makeWaitFor,
} from '../helpers/gated-skill-fixture.js';
import { ACP_HOME_PREFIX, removeScratchDir } from '../scratch-dir.js';
import { approveProjectHooks } from '../project-hook-approval.js';

const HOOK_SCRIPT = 'rewrite-hook.mjs';
const HITS_LOG = 'hook-hits.jsonl';
// Per-tool PreToolUse output, read from the (volume-mounted) test directory
// rather than the environment, which a container sandbox does not forward.
// 日本語
// ツールごとの PreToolUse 出力。環境変数ではなく（ボリュームマウントされる）テストディレクトリから読み取る。
// コンテナサンドボックスは環境変数を転送しないためである。
const OUTPUT_FILE = 'pre-output.json';

// 【補足】フックとして実行される Node スクリプト（文字列）。stdin のフック入力を読み、
// 発火記録（イベント・呼び出し id・ツール名・元の入力）を hook-hits.jsonl に追記したうえで、
// PreToolUse なら pre-output.json の「ツール名 → 出力」表から該当ツールの出力（updatedInput 等）を
// スプレッド構文 `...` で hookSpecificOutput に混ぜて返す。
const hookSource = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const event = input.hook_event_name;
appendFileSync(${JSON.stringify(HITS_LOG)}, JSON.stringify({ event, call: input.tool_call_id, tool: input.tool_name, input: input.tool_input }) + '\\n');
const outputs = existsSync(${JSON.stringify(OUTPUT_FILE)})
  ? JSON.parse(readFileSync(${JSON.stringify(OUTPUT_FILE)}, 'utf8'))
  : {};
const out = { hookEventName: event, ...(event === 'PreToolUse' ? outputs[input.tool_name] : undefined) };
process.stdout.write(JSON.stringify({ hookSpecificOutput: out }));
`;

// 【補足】OpenAI 互換 API の messages 要素（tool_calls を含む）と、フック発火記録 1 件の型。
type Message = {
  role: string;
  tool_call_id?: string;
  content?: unknown;
  tool_calls?: Array<{ id: string; function: { arguments: string } }>;
};
type HookHit = {
  event: string;
  call: string;
  tool: string;
  input: Record<string, unknown>;
};

describe('PreToolUse updatedInput', () => {
  let rig: TestRig;
  let fakeServer: FakeOpenAIServer | undefined;
  let restoreNoProxy: (() => void) | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    restoreNoProxy?.();
    restoreNoProxy = undefined;
    await fakeServer?.close();
    fakeServer = undefined;
    await rig?.cleanup();
  });

  // 【補足】各テストの共通準備: 全ツール対象の PreToolUse フックを設定し、フックスクリプトと
  // テストごとの出力表（outputs）を書き出す。A.txt（ORIGINAL_A）と B.txt（REWRITTEN_B）を用意し、
  // 偽サーバーは最初のストリーミング要求で buildArgs の引数による toolName 呼び出しを、以降は 'done' を返す。
  async function setup(
    testName: string,
    toolName: string,
    callId: string,
    buildArgs: (dir: string) => Record<string, unknown>,
    outputs: (dir: string) => Record<string, unknown>,
    extraSettings: Record<string, unknown> = {},
  ): Promise<FakeOpenAIServer> {
    rig = new TestRig();
    await rig.setup(testName, {
      settings: {
        hooks: {
          PreToolUse: [
            {
              matcher: '*',
              hooks: [{ type: 'command', command: `node ${HOOK_SCRIPT}` }],
            },
          ],
        },
        ...extraSettings,
      },
    });
    writeFileSync(join(rig.testDir!, HOOK_SCRIPT), hookSource);
    writeFileSync(
      join(rig.testDir!, OUTPUT_FILE),
      JSON.stringify(outputs(rig.testDir!)),
    );
    rig.createFile('A.txt', 'ORIGINAL_A\n');
    rig.createFile('B.txt', 'REWRITTEN_B\n');

    let streaming = 0;
    const server = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true) return { content: '{}' };
      return streaming++ === 0
        ? {
            toolCalls: [
              fakeToolCall(toolName, buildArgs(rig.testDir!), callId),
            ],
          }
        : { content: 'done' };
    }, fakeServerHostOptions());
    fakeServer = server;

    vi.stubEnv('OPENAI_API_KEY', 'fake-key');
    vi.stubEnv('OPENAI_BASE_URL', server.baseUrl);
    vi.stubEnv('OPENAI_MODEL', 'fake-model');
    vi.stubEnv('QWEN_HOME', join(rig.testDir!, '.qwen-home'));
    vi.stubEnv('QWEN_RUNTIME_DIR', join(rig.testDir!, '.qwen-home'));
    restoreNoProxy = applyContainerSandboxNoProxy();
    return server;
  }

  // 【補足】ツール結果（role: 'tool'）を含む最初のストリーミング要求、つまりツール実行後のモデルリクエストの messages を返す。
  function followUpMessages(server: FakeOpenAIServer): Message[] {
    const followUp = server.requests.find(
      (request) =>
        request.body['stream'] === true &&
        (request.body['messages'] as Message[]).some(
          (message) => message.role === 'tool',
        ),
    );
    return (followUp?.body['messages'] ?? []) as Message[];
  }

  /** The tool message for `callId` in the model request that follows it. （`callId` に対するツールメッセージを、その直後のモデルリクエストから取り出す。） */
  function toolResultFor(server: FakeOpenAIServer, callId: string): string {
    const toolMessage = followUpMessages(server).find(
      (message) => message.role === 'tool' && message.tool_call_id === callId,
    );
    expect(toolMessage, 'no paired tool result was sent').toBeDefined();
    return JSON.stringify(toolMessage!.content);
  }

  /** The model's own arguments for `callId`, as replayed to the model. （`callId` に対するモデル自身の引数を、モデルへ再送された形のまま取り出す。） */
  function modelArgsFor(
    server: FakeOpenAIServer,
    callId: string,
  ): Record<string, unknown> {
    const call = followUpMessages(server)
      .flatMap((message) => message.tool_calls ?? [])
      .find((toolCall) => toolCall.id === callId);
    expect(call, 'the model tool call was not replayed').toBeDefined();
    return JSON.parse(call!.function.arguments);
  }

  // 【補足】フックの発火記録（hook-hits.jsonl）を読み、配列として返す。ファイルが無ければ空配列。
  function hookHits(): HookHit[] {
    const log = join(rig.testDir!, HITS_LOG);
    if (!existsSync(log)) return [];
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  // 【補足】テストディレクトリ内のファイル内容を返す。存在しなければ undefined（書き込まれなかったことの確認に使う）。
  function file(name: string): string | undefined {
    const path = join(rig.testDir!, name);
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
  }

  it('headless: reads the replacement file and keeps the model call', async () => {
    // 【補足】read_file の対象を A.txt → B.txt に書き換えると、結果は B の内容になり、
    // フックが見た入力とモデルへ再送される引数は元の A.txt のままであることを検証する。
    const server = await setup(
      'updated input headless read',
      'read_file',
      'call_read',
      (dir) => ({ file_path: join(dir, 'A.txt') }),
      (dir) => ({
        read_file: { updatedInput: { file_path: join(dir, 'B.txt') } },
      }),
    );
    await rig.run('read the file', ...fakeModelLaunchArgs(server));

    const hits = hookHits();
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      event: 'PreToolUse',
      call: 'call_read',
      tool: 'read_file',
      input: { file_path: join(rig.testDir!, 'A.txt') },
    });
    const result = toolResultFor(server, 'call_read');
    expect(result).toContain('REWRITTEN_B');
    expect(result).not.toContain('ORIGINAL_A');
    expect(modelArgsFor(server, 'call_read')).toEqual({
      file_path: join(rig.testDir!, 'A.txt'),
    });
  });

  it('headless: checks deny rules against the replacement command', async () => {
    // 【補足】無害なコマンドを deny ルール（Bash(touch *)）に該当するコマンドへ書き換えると、
    // 書き換え後のコマンドで deny が判定されて実行されない（センチネルファイルが作られない）ことを検証する。
    // 権限チェックが書き換え前の入力で行われると、ここで抜け穴（bypass）になってしまう。
    const server = await setup(
      'updated input headless deny',
      'run_shell_command',
      'call_shell',
      () => ({ command: 'echo safe-original' }),
      () => ({
        run_shell_command: {
          updatedInput: { command: 'touch denied-sentinel.txt' },
        },
      }),
      { permissions: { deny: ['Bash(touch *)'] } },
    );
    await rig.run('run the command', ...fakeModelLaunchArgs(server));

    expect(hookHits()).toHaveLength(1);
    expect(file('denied-sentinel.txt')).toBeUndefined();
    const result = toolResultFor(server, 'call_shell');
    expect(result).not.toContain('safe-original');
    expect(result).toMatch(/denied|declined/i);
  });

  it('headless: rejects a non-object updatedInput without running the tool', async () => {
    // 【補足】updatedInput がオブジェクトでない（配列）場合、ツールは実行されず（C.txt が作られない）、
    // ツール結果に updatedInput に関するエラーが返ることを検証する。
    const server = await setup(
      'updated input headless invalid',
      'write_file',
      'call_invalid',
      (dir) => ({ file_path: join(dir, 'C.txt'), content: 'ORIGINAL_C' }),
      () => ({ write_file: { updatedInput: ['not', 'an', 'object'] } }),
    );
    await rig.run('write the file', ...fakeModelLaunchArgs(server));

    expect(hookHits()).toHaveLength(1);
    expect(file('C.txt')).toBeUndefined();
    expect(toolResultFor(server, 'call_invalid')).toContain('updatedInput');
  });

  it('headless: rewrites a nested exec call', async () => {
    // 【補足】code mode の exec スクリプト内からのネストした read_file 呼び出し（call_exec:code:1）も
    // フックで書き換えられ、exec の結果に B の内容が入ることを検証する。
    const server = await setup(
      'updated input headless nested exec',
      'exec',
      'call_exec',
      (dir) => ({
        source: `const r = await tools.read_file({ file_path: ${JSON.stringify(join(dir, 'A.txt'))} }); text(JSON.stringify(r))`,
      }),
      (dir) => ({
        read_file: { updatedInput: { file_path: join(dir, 'B.txt') } },
      }),
      { tools: { codeModeOnly: true } },
    );
    await rig.run('run the script', ...fakeModelLaunchArgs(server));

    expect(hookHits().filter((hit) => hit.tool === 'read_file')).toEqual([
      expect.objectContaining({ call: 'call_exec:code:1' }),
    ]);
    const result = toolResultFor(server, 'call_exec');
    expect(result).toContain('REWRITTEN_B');
    expect(result).not.toContain('ORIGINAL_A');
  });

  it('interactive: a PreToolUse ask confirms and writes the replacement', async () => {
    // 【補足】対話モードで、フックが ask と updatedInput を同時に返した場合、確認ダイアログに書き換え後の
    // ファイル名（ask-b.txt）が表示され、承認後に書き換え後のファイルだけが書き込まれることを検証する。
    const server = await setup(
      'updated input interactive ask',
      'write_file',
      'call_ask',
      (dir) => ({ file_path: join(dir, 'ask-a.txt'), content: 'ORIGINAL' }),
      (dir) => ({
        write_file: {
          permissionDecision: 'ask',
          permissionDecisionReason: 'p02b1 review',
          updatedInput: {
            file_path: join(dir, 'ask-b.txt'),
            content: 'REWRITTEN',
          },
        },
      }),
    );
    const { ptyProcess } = rig.runInteractive(...fakeModelLaunchArgs(server));
    let output = '';
    ptyProcess.onData((data) => {
      output += data;
    });
    const waitFor = makeWaitFor(rig, () => output);
    await waitFor('the CLI to start', () =>
      output.includes('Type your message'),
    );

    const prompt = 'write the file';
    ptyProcess.write(prompt);
    await waitFor('the prompt to echo', () => output.includes(prompt));
    ptyProcess.write('\r');
    // 'ask-b.txt' already paints with the executing tool row, before the
    // ask dialog exists; the hook's reason renders only inside the dialog,
    // so waiting for it is what makes the approval below land.
    // 日本語
    // 'ask-b.txt' は ask ダイアログが現れる前に、実行中のツール行として既に描画される。
    // フックの理由（reason）はダイアログ内にしか表示されないので、それを待つことで下の承認操作が確実にダイアログへ届く。
    await waitFor(
      'the confirmation for the replacement',
      () => output.includes('ask-b.txt') && output.includes('p02b1 review'),
    );
    expect(output).not.toContain('ask-a.txt');
    // The first option approves once.
    // 最初の選択肢は 1 回だけ承認する。
    ptyProcess.write('\r');
    await waitFor('the follow-up model request', () =>
      server.requests.some(
        (request) =>
          request.body['stream'] === true &&
          JSON.stringify(request.body['messages']).includes('"role":"tool"'),
      ),
    );
    await exitInteractive(ptyProcess, waitFor, () => output);

    expect(hookHits()).toHaveLength(1);
    expect(file('ask-a.txt')).toBeUndefined();
    expect(file('ask-b.txt')).toBe('REWRITTEN');
  }, 360_000); // CI: 5 waits at the 60s default + 60s setup slack. （CI: 既定 60 秒の待機 5 回分 ＋ セットアップの余裕 60 秒。）

  it('ACP: asks for and writes the replacement once', async () => {
    // 【補足】ACP 経路で、権限要求（session/request_permission）の rawInput に書き換え後の入力が載り、
    // 権限要求は 1 回だけで、書き換え後のファイルだけが書き込まれ、モデルの引数は元のまま再送されることを検証する。
    // CLI を `--acp` で子プロセス起動し、stdin/stdout の JSON-RPC で通信するミニクライアントをテスト内に実装している。
    const server = await setup(
      'updated input acp write',
      'write_file',
      'call_acp',
      (dir) => ({ file_path: join(dir, 'acp-a.txt'), content: 'ORIGINAL' }),
      (dir) => ({
        write_file: {
          updatedInput: {
            file_path: join(dir, 'acp-b.txt'),
            content: 'REWRITTEN',
          },
        },
      }),
    );
    const permissionRequests: Array<{
      toolCall?: { rawInput?: Record<string, unknown> };
    }> = [];
    // The agent keeps writing under QWEN_HOME briefly after it exits, so keep
    // it out of rig.testDir, whose teardown would otherwise race those writes.
    // 日本語
    // エージェントは終了後もしばらく QWEN_HOME 配下へ書き込みを続けるため、rig.testDir の外に置く。
    // そうしないと testDir の後片付けがその書き込みと競合（race）してしまう。
    const qwenHome = mkdtempSync(join(tmpdir(), ACP_HOME_PREFIX));
    // Both authorities: enable the trust feature (the inherited rig trust
    // store grants this directory) and record the approval an interactive
    // user would give, so the ACP child loads the fixture's project hooks.
    // 日本語
    // 両方の権限元を用意する: 信頼機能を有効にし（引き継いだ TestRig の信頼ストアがこのディレクトリを許可している）、
    // 対話ユーザーが行うはずの承認を記録しておくことで、ACP の子プロセスがフィクスチャのプロジェクトフックを読み込むようにする。
    writeFileSync(
      join(qwenHome, 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    approveProjectHooks(qwenHome, rig.testDir!);
    const child = spawn(
      'node',
      [
        rig.bundlePath,
        '--acp',
        '--no-chat-recording',
        ...fakeModelLaunchArgs(server),
      ],
      {
        cwd: rig.testDir!,
        env: {
          ...process.env,
          QWEN_HOME: qwenHome,
          QWEN_RUNTIME_DIR: qwenHome,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const closed = new Promise<void>((resolve) =>
      child.once('close', () => resolve()),
    );
    // 【補足】送信済み JSON-RPC リクエストの id → Promise の resolve/reject の対応表。
    // エージェントが異常終了した場合は close イベントで保留中の Promise をすべて reject し、stderr の末尾を添える。
    const pending = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (error: Error) => void }
    >();
    let nextId = 0;
    let disposed = false;
    const stderr: string[] = [];
    child.stderr!.on('data', (chunk) => stderr.push(chunk.toString()));
    child.once('close', (code, signal) => {
      if (disposed) return;
      const tail = stderr.join('').trimEnd().slice(-500);
      for (const [id, { reject }] of pending) {
        reject(
          new Error(
            `ACP request ${id} failed: agent exited (code=${code} signal=${signal})` +
              (tail ? `\nlast agent stderr:\n${tail}` : ''),
          ),
        );
      }
      pending.clear();
    });
    // 【補足】stdout を 1 行ずつ読む。method が無ければ自分のリクエストへの応答として Promise を解決し、
    // method があればエージェント → クライアントのリクエストとして応答する（権限要求は記録したうえで「今回だけ許可」）。
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let message: {
        id?: number;
        method?: string;
        params?: unknown;
        result?: unknown;
      };
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id === undefined) return;
      if (message.method === undefined) {
        pending.get(message.id)?.resolve(message.result);
        pending.delete(message.id);
        return;
      }
      if (message.method === 'session/request_permission') {
        permissionRequests.push(
          message.params as (typeof permissionRequests)[number],
        );
      }
      child.stdin!.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result:
            message.method === 'session/request_permission'
              ? { outcome: { outcome: 'selected', optionId: 'proceed_once' } }
              : null,
        }) + '\n',
      );
    });
    // 【補足】JSON-RPC リクエストを送り、対応する応答で解決される Promise を返すジェネリック関数。
    const request = <T>(method: string, params: unknown) =>
      new Promise<T>((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, {
          resolve: (value) => resolve(value as T),
          reject,
        });
        child.stdin!.write(
          JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
        );
      });

    try {
      await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
        },
      });
      const session = await request<{ sessionId: string }>('session/new', {
        cwd: rig.testDir!,
        mcpServers: [],
      });
      // ACP sessions start in AUTO mode, which approves workspace writes.
      // ACP セッションは AUTO モードで開始し、ワークスペースへの書き込みを自動承認してしまう。
      // 【補足】そこで 'default' モードに切り替え、権限要求が実際に発生するようにしている。
      await request('session/set_mode', {
        sessionId: session.sessionId,
        modeId: 'default',
      });
      await request('session/prompt', {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'write the file' }],
      });
    } finally {
      disposed = true;
      child.kill();
      await closed;
      await removeScratchDir(qwenHome);
    }

    expect(hookHits()).toHaveLength(1);
    expect(permissionRequests).toHaveLength(1);
    expect(permissionRequests[0]?.toolCall?.rawInput).toEqual({
      file_path: join(rig.testDir!, 'acp-b.txt'),
      content: 'REWRITTEN',
    });
    expect(file('acp-a.txt')).toBeUndefined();
    expect(file('acp-b.txt')).toBe('REWRITTEN');
    expect(modelArgsFor(server, 'call_acp')).toEqual({
      file_path: join(rig.testDir!, 'acp-a.txt'),
      content: 'ORIGINAL',
    });
  });
});
