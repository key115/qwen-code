/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * PreToolUse and PostToolUseFailure `additionalContext` from a real command
 * hook must reach the tool result in the next model request, on the core
 * (headless and interactive) and ACP paths.
 *
 * 日本語
 * 実際のコマンドフックが返す PreToolUse / PostToolUseFailure の `additionalContext`（追加コンテキスト）は、
 * core 経路（ヘッドレスと対話モード）および ACP 経路のいずれでも、次のモデルリクエストの
 * ツール結果（tool result）に届かなければならない。
 *
 * 【補足】このファイルの役割: フックが返した追加コンテキストが「ツール結果メッセージの中」に
 * ちょうど 1 回だけ入り、user メッセージ側には漏れないことを、偽 OpenAI サーバーが受け取った
 * リクエスト本文を調べて検証する統合テスト。ほかに、フォルダ信頼（folder trust）機能が無効・未信頼のときに
 * プロジェクトのフックが読み込まれないこと、権限判断（deny / ask）と組み合わせた場合、
 * code mode の exec ツール内のネスト呼び出し（`<id>:code:N`）の場合も扱う。
 * フック実行は packages/core/src/hooks/ 配下、ACP サーバーは `--acp` で起動する CLI のモード。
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

const HOOK_SCRIPT = 'context-hook.mjs';
const HITS_LOG = 'hook-hits.jsonl';
// The PreToolUse decision is read from a file in the (volume-mounted) test
// directory rather than the environment, which a container sandbox does not
// forward.
// 日本語
// PreToolUse の判断（decision）は環境変数ではなく、（ボリュームマウントされる）テストディレクトリ内の
// ファイルから読み取る。コンテナサンドボックスは環境変数を転送しないためである。
const DECISION_FILE = 'pre-decision.txt';

// Emits `P02A_<event>_<tool_call_id>#` so each marker names the call that
// produced it; the trailing `#` keeps a parent id from matching its nested
// `<id>:code:N` calls.
// 日本語
// `P02A_<イベント名>_<tool_call_id>#` を出力し、各マーカーがそれを生んだ呼び出しを特定できるようにする。
// 末尾の `#` は、親の id がネストされた `<id>:code:N` 呼び出しのマーカーにまで部分一致しないようにするためのもの。
// 【補足】hookSource はフックとして実行される Node スクリプト（文字列）。stdin のフック入力 JSON を読み、
// 発火記録を hook-hits.jsonl に追記し、hookSpecificOutput.additionalContext にマーカーを入れて返す。
// DECISION_FILE があれば PreToolUse で permissionDecision（deny / ask）も返す。
const hookSource = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
const event = input.hook_event_name;
appendFileSync(${JSON.stringify(HITS_LOG)}, JSON.stringify({ event, call: input.tool_call_id }) + '\\n');
const out = { hookEventName: event, additionalContext: 'P02A_' + event + '_' + input.tool_call_id + '#' };
const decision = existsSync(${JSON.stringify(DECISION_FILE)})
  ? readFileSync(${JSON.stringify(DECISION_FILE)}, 'utf8').trim()
  : '';
if (event === 'PreToolUse' && decision) {
  out.permissionDecision = decision;
  out.permissionDecisionReason = 'p02a policy';
}
process.stdout.write(JSON.stringify({ hookSpecificOutput: out }));
`;

// 【補足】OpenAI 互換 API の messages 配列の要素のうち、検証に必要な項目だけを型にしたもの。
type ToolMessage = { role: string; tool_call_id?: string; content?: unknown };

// 【補足】全テスト共通の後片付け: スタブした環境変数・NO_PROXY の復元・偽サーバーの停止・一時ディレクトリの削除。
// `?.()` は関数が undefined なら呼ばない（オプショナル呼び出し）という TypeScript/JavaScript の構文。
describe('tool hook additionalContext delivery', () => {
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

  // 【補足】各テストの共通準備:
  // 1. 全ツール（matcher: '*'）に対して PreToolUse / PostToolUseFailure フックを設定した TestRig を作る。
  // 2. フックスクリプトと読み取り対象の note.txt を作成する。
  // 3. 偽サーバーを起動し、最初のストリーミング要求には指定ツール（toolName, callId）の呼び出しを、
  //    以降は 'done' を返す。非ストリーミング要求（補助的な呼び出し）には '{}' を返す。
  // 4. OpenAI 用の環境変数を偽サーバーに向ける。
  // buildArgs と extraSettings は既定値付き引数で、exec テストでは引数の形と設定を差し替える。
  async function setup(
    testName: string,
    toolName: string,
    fileName: string,
    callId: string,
    buildArgs: (filePath: string) => Record<string, unknown> = (filePath) => ({
      file_path: filePath,
    }),
    extraSettings: Record<string, unknown> = {},
  ): Promise<FakeOpenAIServer> {
    rig = new TestRig();
    const hookGroup = [
      {
        matcher: '*',
        hooks: [{ type: 'command', command: `node ${HOOK_SCRIPT}` }],
      },
    ];
    await rig.setup(testName, {
      settings: {
        hooks: { PreToolUse: hookGroup, PostToolUseFailure: hookGroup },
        ...extraSettings,
      },
    });
    writeFileSync(join(rig.testDir!, HOOK_SCRIPT), hookSource);
    rig.createFile('note.txt', 'hello from note\n');

    let streaming = 0;
    const server = await startFakeOpenAIServer(({ body }) => {
      if (body['stream'] !== true) return { content: '{}' };
      return streaming++ === 0
        ? {
            toolCalls: [
              fakeToolCall(
                toolName,
                buildArgs(join(rig.testDir!, fileName)),
                callId,
              ),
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

  /** The tool message for `callId` in the model request that follows it. （`callId` に対するツールメッセージを、その直後のモデルリクエストから取り出す。） */
  // 【補足】同時に、マーカー（P02A_）が user メッセージ側に混入していないことも検証する。
  // 戻り値はツールメッセージの content を JSON 文字列化したもの。
  function toolResultFor(server: FakeOpenAIServer, callId: string): string {
    const followUp = server.requests.find(
      (request) =>
        request.body['stream'] === true &&
        (request.body['messages'] as ToolMessage[]).some(
          (message) => message.role === 'tool',
        ),
    );
    const messages = (followUp?.body['messages'] ?? []) as ToolMessage[];
    const toolMessage = messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === callId,
    );
    expect(toolMessage, 'no paired tool result was sent').toBeDefined();
    expect(
      JSON.stringify(messages.filter((message) => message.role === 'user')),
    ).not.toContain('P02A_');
    return JSON.stringify(toolMessage!.content);
  }

  // 【補足】フックの発火記録（hook-hits.jsonl）を読み、{ event, call } の配列として返す。ファイルが無ければ空配列。
  function hookHits(): Array<{ event: string; call: string }> {
    const log = join(rig.testDir!, HITS_LOG);
    if (!existsSync(log)) return [];
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  // 【補足】text 中に needle が何回出現するかを数える（マーカーが重複せず 1 回だけ入ることの検証に使う）。
  function count(text: string, needle: string): number {
    return text.split(needle).length - 1;
  }

  function marker(event: string, callId: string): string {
    return `P02A_${event}_${callId}#`;
  }

  // 【補足】次の実行で PreToolUse フックに返させる権限判断（'deny' または 'ask'）をファイルに書き込む。
  // `'deny' | 'ask'` は文字列リテラルのユニオン型で、Java の enum に近い役割を型だけで表す。
  function setPreDecision(decision: 'deny' | 'ask'): void {
    writeFileSync(join(rig.testDir!, DECISION_FILE), decision);
  }

  it('headless: delivers PreToolUse context with a successful result', async () => {
    // 【補足】ヘッドレス実行で、許可されたツール呼び出しの成功結果に PreToolUse のマーカーが 1 回だけ付くことを検証する。
    const server = await setup(
      'hook context headless allow',
      'read_file',
      'note.txt',
      'call_allow',
    );
    await rig.run('read the note', ...fakeModelLaunchArgs(server));

    expect(hookHits()).toEqual([{ event: 'PreToolUse', call: 'call_allow' }]);
    const result = toolResultFor(server, 'call_allow');
    expect(result).toContain('hello from note');
    expect(count(result, marker('PreToolUse', 'call_allow'))).toBe(1);
  });

  it('headless: withholds project hooks while the trust feature is disabled', async () => {
    // 【補足】ユーザー設定でフォルダ信頼機能を無効にすると、プロジェクトのフックは読み込まれず（発火記録なし）、
    // ツール結果にもマーカーが入らないことを検証する。
    const server = await setup(
      'hook context headless feature off',
      'read_file',
      'note.txt',
      'call_feature_off',
    );
    // The gate must see the feature OFF in the USER scope: a workspace
    // `security.folderTrust` is stripped by WORKSPACE_RESTRICTED_SETTINGS,
    // so writing it via setup() would leave the rig's user-scope `true`
    // in charge and the test would pass on the pre-change code too.
    // 日本語
    // ゲートはユーザースコープでこの機能が OFF であることを見なければならない。ワークスペースの
    // `security.folderTrust` は WORKSPACE_RESTRICTED_SETTINGS によって除去されるため、setup() 経由で書くと
    // TestRig のユーザースコープの `true` が有効なままになり、変更前のコードでもテストが通ってしまう。
    writeFileSync(
      join(rig.testDir!, '.qwen-home', 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: false } } }),
    );
    await rig.run('read the note', ...fakeModelLaunchArgs(server));

    expect(hookHits()).toEqual([]);
    const result = toolResultFor(server, 'call_feature_off');
    expect(result).toContain('hello from note');
    expect(count(result, marker('PreToolUse', 'call_feature_off'))).toBe(0);
  });

  it('headless: delivers PreToolUse context with a denied result', async () => {
    // 【補足】フックが deny を返した場合でも、拒否結果（理由 'p02a policy'）にマーカーが 1 回だけ付き、
    // ファイル内容は返らないことを検証する。
    const server = await setup(
      'hook context headless deny',
      'read_file',
      'note.txt',
      'call_deny',
    );
    setPreDecision('deny');
    await rig.run('read the note', ...fakeModelLaunchArgs(server));

    const result = toolResultFor(server, 'call_deny');
    expect(result).toContain('p02a policy');
    expect(result).not.toContain('hello from note');
    expect(count(result, marker('PreToolUse', 'call_deny'))).toBe(1);
  });

  it('headless: delivers nested exec PreToolUse context with the exec result', async () => {
    // 【補足】code mode（tools.codeModeOnly）の exec ツールから read_file をネスト呼び出しした場合、
    // exec 自身（call_exec）とネスト呼び出し（call_exec:code:1）の両方のマーカーが exec の結果に 1 回ずつ入り、
    // スクリプト内で受け取るネスト結果そのものは書き換えられない（'raw'）ことを検証する。
    const server = await setup(
      'hook context headless nested exec',
      'exec',
      'note.txt',
      'call_exec',
      (filePath) => ({
        // Consumes the nested result without printing it.
        // ネストされた結果を出力せずに消費する。
        source: `const r = await tools.read_file({ file_path: ${JSON.stringify(filePath)} }); text(JSON.stringify(r).includes('P02A_') ? 'changed' : 'raw')`,
      }),
      { tools: { codeModeOnly: true } },
    );
    await rig.run('run the script', ...fakeModelLaunchArgs(server));

    expect(hookHits()).toEqual(
      expect.arrayContaining([
        { event: 'PreToolUse', call: 'call_exec' },
        { event: 'PreToolUse', call: 'call_exec:code:1' },
      ]),
    );
    const result = toolResultFor(server, 'call_exec');
    expect(result).toContain('raw');
    expect(result).not.toContain('changed');
    // The exec call's own context and its nested call's, once each.
    // exec 呼び出し自身のコンテキストと、ネスト呼び出しのコンテキストがそれぞれ 1 回ずつ入る。
    expect(count(result, marker('PreToolUse', 'call_exec'))).toBe(1);
    expect(count(result, marker('PreToolUse', 'call_exec:code:1'))).toBe(1);
  });

  it('headless: delivers nested exec PostToolUseFailure context with the exec result', async () => {
    // 【補足】ネスト呼び出しが失敗した（存在しないファイル）場合、PostToolUseFailure のマーカーが
    // スクリプト内のエラーメッセージではなく、exec の結果のほうに 1 回だけ入ることを検証する。
    const server = await setup(
      'hook context headless nested exec failure',
      'exec',
      'missing.txt',
      'call_exec_fail',
      (filePath) => ({
        // Swallows the nested error without printing it.
        // ネストされたエラーを出力せずに握りつぶす。
        source: `let seen = ''; try { await tools.read_file({ file_path: ${JSON.stringify(filePath)} }); } catch (error) { seen = String(error && error.message); } text(seen.includes('P02A_') ? 'changed' : seen ? 'raw' : 'no error')`,
      }),
      { tools: { codeModeOnly: true } },
    );
    await rig.run('run the script', ...fakeModelLaunchArgs(server));

    expect(hookHits()).toEqual(
      expect.arrayContaining([
        { event: 'PostToolUseFailure', call: 'call_exec_fail:code:1' },
      ]),
    );
    const result = toolResultFor(server, 'call_exec_fail');
    expect(result).toContain('raw');
    expect(result).not.toContain('changed');
    expect(
      count(result, marker('PostToolUseFailure', 'call_exec_fail:code:1')),
    ).toBe(1);
  });

  it('interactive: withholds project hooks in an untrusted folder and says why', async () => {
    // 【補足】対話モード（疑似端末 PTY）で、未信頼フォルダではプロジェクトのフックが読み込まれず、
    // その理由（.qwen/settings.json のプロジェクトフックを読み込まなかった旨）が警告表示されることを検証する。
    const server = await setup(
      'hook context interactive untrusted',
      'read_file',
      'note.txt',
      'call_untrusted',
    );
    // Every other fixture runs pre-trusted, so drop the rig's trust grant to
    // reach the withheld branch the gate exists for.
    // 日本語
    // 他のフィクスチャはすべて事前に信頼済みで実行されるため、ゲートが存在する目的である
    // 「フックを保留（withheld）する」分岐に到達するよう、TestRig の信頼付与を取り消す。
    writeFileSync(
      join(rig.testDir!, '.qwen-home', 'settings.json'),
      JSON.stringify({ security: { folderTrust: { enabled: true } } }),
    );
    writeFileSync(
      join(rig.testDir!, '.qwen-home', 'trustedFolders.json'),
      JSON.stringify({}),
    );
    const { ptyProcess } = rig.runInteractive(...fakeModelLaunchArgs(server));
    let output = '';
    ptyProcess.onData((data) => {
      output += data;
    });
    const waitFor = makeWaitFor(rig, () => output);
    // The pane wraps the warning, so match on a fragment inside one line.
    // ペインが警告を折り返して表示するので、1 行に収まる断片で照合する。
    await waitFor('the folder-trust dialog', () =>
      output.includes('Do you trust this folder?'),
    );
    // The third option declines trust; esc alone leaves the dialog open.
    // 3 番目の選択肢が信頼を拒否する。esc だけではダイアログが開いたままになる。
    // 【補足】'\u001b[B' は下矢印キーの ANSI エスケープシーケンス、'\r' は Enter。
    ptyProcess.write('\u001b[B');
    ptyProcess.write('\u001b[B');
    ptyProcess.write('\r');
    await waitFor('the composer after declining trust', () =>
      output.includes('Type your message'),
    );
    await waitFor('the withheld-hooks warning', () =>
      output.includes('Project hooks in .qwen/settings.json were not loaded'),
    );

    const prompt = 'read the note';
    ptyProcess.write(prompt);
    await waitFor('the prompt to echo', () => output.includes(prompt));
    ptyProcess.write('\r');
    await waitFor('the follow-up model request', () =>
      server.requests.some(
        (request) =>
          request.body['stream'] === true &&
          JSON.stringify(request.body['messages']).includes('"role":"tool"'),
      ),
    );
    await exitInteractive(ptyProcess, waitFor, () => output);

    expect(hookHits()).toEqual([]);
    const result = toolResultFor(server, 'call_untrusted');
    expect(result).toContain('hello from note');
    expect(count(result, marker('PreToolUse', 'call_untrusted'))).toBe(0);
  }, 360_000);

  it('interactive: delivers the first PreToolUse ask context once after approval', async () => {
    // 【補足】PreToolUse が 'ask' を返すと確認ダイアログが表示され、1 回だけ承認した後のツール結果に
    // マーカーが 1 回だけ入る（承認の前後で重複しない）ことを検証する。
    const server = await setup(
      'hook context interactive ask',
      'read_file',
      'note.txt',
      'call_ask',
    );
    setPreDecision('ask');
    const { ptyProcess } = rig.runInteractive(...fakeModelLaunchArgs(server));
    let output = '';
    ptyProcess.onData((data) => {
      output += data;
    });
    const waitFor = makeWaitFor(rig, () => output);
    await waitFor('the CLI to start', () =>
      output.includes('Type your message'),
    );

    const prompt = 'read the note';
    ptyProcess.write(prompt);
    await waitFor('the prompt to echo', () => output.includes(prompt));
    ptyProcess.write('\r');
    await waitFor('the ask confirmation', () => output.includes('p02a policy'));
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

    expect(hookHits()).toEqual([{ event: 'PreToolUse', call: 'call_ask' }]);
    const result = toolResultFor(server, 'call_ask');
    expect(result).toContain('hello from note');
    expect(count(result, marker('PreToolUse', 'call_ask'))).toBe(1);
  }, 360_000); // CI: 5 waits at the 60s default + 60s setup slack. （CI: 既定 60 秒の待機 5 回分 ＋ セットアップの余裕 60 秒。）

  it('ACP: delivers PreToolUse and PostToolUseFailure context on a returned error', async () => {
    // 【補足】ACP（Agent Client Protocol）経路で、存在しないファイルの read_file が失敗した場合に
    // PreToolUse と PostToolUseFailure の両方のマーカーがツール結果に 1 回ずつ入ることを検証する。
    // CLI を `--acp` で子プロセス起動し、stdin/stdout 上の JSON-RPC（1 行 1 メッセージ）で
    // initialize → session/new → session/prompt を送るミニクライアントをこのテスト内に実装している。
    const server = await setup(
      'hook context acp failure',
      'read_file',
      'missing.txt',
      'call_fail',
    );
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
    // 応答行を受け取ったら id で引いて Promise を完了させる（Java の CompletableFuture を id で管理するのに近い）。
    const pending = new Map<
      number,
      { resolve: (value: unknown) => void; reject: (error: Error) => void }
    >();
    let nextId = 0;
    let disposed = false;
    const stderr: string[] = [];
    child.stderr!.on('data', (chunk) => stderr.push(chunk.toString()));
    // A dead agent would otherwise surface as a bare timeout (#12871).
    // `disposed` keeps teardown from rejecting promises nobody awaits.
    // 日本語
    // こうしないと、エージェントが落ちた場合に単なるタイムアウトとしてしか表面化しない（#12871）。
    // `disposed` は、誰も await していない Promise を後片付け時に reject しないようにするためのフラグ。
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
    // 【補足】stdout を 1 行ずつ読み、id があり method が無ければ自分のリクエストへの応答、
    // method があればエージェントからクライアントへのリクエストとして扱う。
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let message: { id?: number; method?: string; result?: unknown };
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id === undefined) return;
      if (message.method === undefined) {
        pending.get(message.id)?.resolve(message.result);
        pending.delete(message.id);
      } else {
        // Answer any client request (e.g. permission) so the turn proceeds.
        // どのクライアントリクエスト（例: 権限確認）にも応答して、ターンが進むようにする。
        // 【補足】session/request_permission には「今回だけ許可（proceed_once）」を返し、それ以外は null を返す。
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
      }
    });
    // 【補足】JSON-RPC リクエストを送り、対応する応答で解決される Promise を返すジェネリック関数。
    // `<T>` は型パラメータで、呼び出し側が結果の型（例: { sessionId: string }）を指定できる。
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

    // 【補足】finally で必ず子プロセスを kill して close を待ち、一時 QWEN_HOME を削除する（失敗時もリークさせない）。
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
      await request('session/prompt', {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'read the missing note' }],
      });
    } finally {
      disposed = true;
      child.kill();
      await closed;
      await removeScratchDir(qwenHome);
    }

    expect(hookHits()).toEqual([
      { event: 'PreToolUse', call: 'call_fail' },
      { event: 'PostToolUseFailure', call: 'call_fail' },
    ]);
    const result = toolResultFor(server, 'call_fail');
    expect(count(result, marker('PreToolUse', 'call_fail'))).toBe(1);
    expect(count(result, marker('PostToolUseFailure', 'call_fail'))).toBe(1);
  });
});
