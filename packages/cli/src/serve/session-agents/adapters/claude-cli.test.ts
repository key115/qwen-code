/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./claude-cli.ts（外部の claude CLI を子プロセスとして 1 ターン実行するアダプター）の単体テスト。
// 本物の claude は起動せず、spawn を差し替えて FakeClaude（標準入出力がメモリ上のストリームの偽プロセス）を返す。
// claude CLI は `--input-format stream-json` / `--output-format stream-json` で、1 行 1 JSON（NDJSON）を
// stdin から受け取り stdout へ出す。テストは「stdin に書かれた行に応じて stdout に何を返すか」を Script で台本化する。
// 主な検証対象: 引数の組み立て、ストリーム → アダプターイベントへの変換、権限確認（can_use_tool）の中継、
// 再開（--resume）拒否時の新規セッションでのやり直し、MCP 設定の一時ファイル、中断（AbortSignal）、起動失敗。

import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type {
  AgentAdapterEvent,
  AgentAdapterTurnInput,
  SessionAgentPermissionPrompt,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type { AgentProcess, AgentSpawnOptions } from './agent-process.js';
import {
  buildClaudeArgs,
  claudeResumeWasRejected,
  createClaudeCliAdapter,
} from './claude-cli.js';

/** A child process whose stdio is in-memory; `onLine` scripts the CLI. （標準入出力がメモリ上にある子プロセス。`onLine` が CLI の振る舞いを台本化する） */
// 【補足】AgentProcess インターフェース（./agent-process.ts）を満たす偽の claude プロセス。
// - stdin に書かれた内容を改行で区切って JSON として解析し、written に記録してから onLine（台本）を呼ぶ。
// - send() で stdout に 1 行 JSON を書く＝CLI の出力を模擬する。
// - kill() は受け取ったシグナルを signals に記録し、そのシグナルで終了したことにする。
// - exit() は二重終了を防ぎつつ stdout/stderr を閉じて 'exit' イベントを発火する。
// pid が undefined なので、アダプターのプロセスグループ kill は child.kill() にフォールバックする。
class FakeClaude extends EventEmitter {
  readonly pid = undefined;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly written: Array<Record<string, unknown>> = [];
  readonly signals: string[] = [];

  constructor(
    onLine: (line: Record<string, unknown>, fake: FakeClaude) => void,
    exitOnStdinClose = true,
  ) {
    super();
    let buffer = '';
    this.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = JSON.parse(buffer.slice(0, index)) as Record<
          string,
          unknown
        >;
        buffer = buffer.slice(index + 1);
        this.written.push(line);
        onLine(line, this);
      }
    });
    // The CLI exits once stdin closes (after `result`).
    // CLI は stdin が閉じられると（`result` の後に）終了する。
    // 【補足】setImmediate で次のイベントループに遅らせ、本物のプロセスと同様に非同期で終了させる。
    if (exitOnStdinClose) {
      this.stdin.on('finish', () => setImmediate(() => this.exit(0)));
    }
  }

  send(message: unknown): void {
    this.stdout.write(`${JSON.stringify(message)}\n`);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(String(signal));
    this.exit(null, (signal as NodeJS.Signals) ?? 'SIGTERM');
    return true;
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, signal);
  }
}

// 【補足】台本の型: stdin に書かれた 1 行（JSON）と偽プロセスを受け取り、必要なら fake.send() で応答する。
type Script = (line: Record<string, unknown>, fake: FakeClaude) => void;

// 【補足】偽の spawn 関数を作る。n 回目の起動には scripts[n] を使い、足りなければ最後の台本を使い回す。
// spawns に command / args / options / fake を記録するので、「何回起動されたか」「どの引数か」を検証できる。
// exitOnStdinClose=false にすると stdin を閉じても終了しない（シグナルでのみ終了する）プロセスになる。
// `as unknown as AgentProcess` は型を強制変換する二段キャスト（構造が完全一致しないため）。
function harness(scripts: Script[], exitOnStdinClose = true) {
  const spawns: Array<{
    command: string;
    args: string[];
    options: AgentSpawnOptions;
    fake: FakeClaude;
  }> = [];
  const spawn = (
    command: string,
    args: readonly string[],
    options: AgentSpawnOptions,
  ) => {
    const script = scripts[spawns.length] ?? scripts[scripts.length - 1]!;
    const fake = new FakeClaude(script, exitOnStdinClose);
    spawns.push({ command, args: [...args], options, fake });
    return fake as unknown as AgentProcess;
  };
  return { spawns, spawn };
}

// 【補足】runTurn に渡す入力を作るヘルパー。onEvent で受けたイベントは events に、
// awaitPermission（ユーザーへの権限確認）で受けたプロンプトは prompts に溜め、既定では常に 'allow_once' を返す。
// `Partial<T>` は全プロパティを省略可能にした型で、overrides で一部だけ上書きできる。
function turnInput(overrides: Partial<AgentAdapterTurnInput> = {}) {
  const events: AgentAdapterEvent[] = [];
  const prompts: SessionAgentPermissionPrompt[] = [];
  const input: AgentAdapterTurnInput = {
    prompt: 'hello',
    cwd: '/work',
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
    awaitPermission: async (prompt) => {
      prompts.push(prompt);
      return 'allow_once';
    },
    ...overrides,
  };
  return { input, events, prompts };
}

const isUserTurn = (line: Record<string, unknown>) => line['type'] === 'user';

/** The text of the user turn written to a fake's stdin. （偽プロセスの stdin に書かれたユーザーターンのテキスト） */
function userText(fake: FakeClaude): unknown {
  const turn = fake.written.find(isUserTurn) as
    | { message?: { content?: ReadonlyArray<{ text?: string }> } }
    | undefined;
  return turn?.message?.content?.[0]?.text;
}

// 【補足】正常な 1 ターンを再現する台本。ユーザーターンを受けたら次の順で出力する:
// 1. system/init（セッション ID の通知） 2. assistant（思考・テキスト・ツール呼び出し Bash: ls -la）
// 3. user（ツール結果 tool_result） 4. assistant（最終テキスト） 5. result（成功、トークン使用量付き）
function completeTurn(sessionId: string, text = 'done'): Script {
  return (line, fake) => {
    if (!isUserTurn(line)) return;
    fake.send({ type: 'system', subtype: 'init', session_id: sessionId });
    fake.send({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'pondering' },
          { type: 'text', text: 'Looking. ' },
          {
            type: 'tool_use',
            id: 'tu_1',
            name: 'Bash',
            input: { command: 'ls -la' },
          },
        ],
      },
    });
    fake.send({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }],
      },
    });
    fake.send({
      type: 'assistant',
      message: { content: [{ type: 'text', text }] },
    });
    fake.send({
      type: 'result',
      subtype: 'success',
      result: text,
      is_error: false,
      session_id: sessionId,
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 },
    });
  };
}

describe('claude-cli adapter', () => {
  // 【補足】buildClaudeArgs の検証。stream-json での入出力、権限確認を stdio 経由で受ける
  // `--permission-prompt-tool stdio`、`--permission-mode default`（bypassPermissions を絶対に使わない＝
  // 人の承認なしにツールが動かない）、AskUserQuestion ツールの無効化、指示文の `--append-system-prompt`。
  // 再開時（resumeSessionId あり）は `--resume s1` を付け、システムプロンプトは既にセッションに含まれるので付けない。
  it('builds argv without bypassing permissions', () => {
    const args = buildClaudeArgs({ model: 'sonnet', instructions: 'be terse' });
    expect(args).toEqual(
      expect.arrayContaining([
        '-p',
        '--output-format',
        'stream-json',
        '--input-format',
        'stream-json',
        '--verbose',
        '--permission-prompt-tool',
        'stdio',
      ]),
    );
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
    expect(args).not.toContain('bypassPermissions');
    expect(args[args.indexOf('--disallowedTools') + 1]).toBe('AskUserQuestion');
    expect(args[args.indexOf('--append-system-prompt') + 1]).toBe('be terse');

    const resumed = buildClaudeArgs({
      resumeSessionId: 's1',
      instructions: 'be terse',
    });
    expect(resumed[resumed.indexOf('--resume') + 1]).toBe('s1');
    expect(resumed).not.toContain('--append-system-prompt');
  });

  // 【補足】1 ターンの正常系。確認内容:
  // - 結果: completed、最終テキスト、ネイティブセッション ID、totalTokens=17（入力10 + 出力5 + キャッシュ読込2）。
  // - 起動: 指定の実行ファイル・cwd で 1 回だけ。env から CLAUDECODE / CLAUDECODE_X が除去され、
  //   ユーザー設定の CLAUDE_CODE_USE_BEDROCK は残る（scrubAgentEnv の挙動）。
  // - stdin の最初の行がユーザーターン（プロンプト 'hello'）である。
  // - stream がイベント（native_session, thought_delta, text_delta, step running→completed, usage）に変換される。
  it('runs a turn and maps the stream to events', async () => {
    const { spawn, spawns } = harness([completeTurn('sess-1', 'All done.')]);
    const adapter = createClaudeCliAdapter({
      executable: '/bin/claude',
      env: {
        PATH: '/bin',
        CLAUDECODE: '1',
        CLAUDECODE_X: '1',
        CLAUDE_CODE_USE_BEDROCK: '1',
      },
      spawn,
    });
    const { input, events } = turnInput({
      instructions: 'persona',
      model: 'opus',
    });
    const result = await adapter.runTurn(input);

    expect(result).toMatchObject({
      status: 'completed',
      outputText: 'All done.',
      nativeSessionId: 'sess-1',
      totalTokens: 17,
    });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]!.command).toBe('/bin/claude');
    expect(spawns[0]!.options.cwd).toBe('/work');
    expect(spawns[0]!.options.env['CLAUDECODE']).toBeUndefined();
    expect(spawns[0]!.options.env['CLAUDECODE_X']).toBeUndefined();
    expect(spawns[0]!.options.env['CLAUDE_CODE_USE_BEDROCK']).toBe('1');
    expect(spawns[0]!.fake.written[0]).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    });
    expect(events).toContainEqual({
      type: 'native_session',
      nativeSessionId: 'sess-1',
    });
    expect(events).toContainEqual({ type: 'thought_delta', text: 'pondering' });
    expect(events).toContainEqual({ type: 'text_delta', text: 'Looking. ' });
    expect(events).toContainEqual({
      type: 'step',
      step: { id: 'tu_1', title: 'Bash: ls -la', status: 'running' },
    });
    expect(events).toContainEqual({
      type: 'step',
      step: { id: 'tu_1', title: 'Bash: ls -la', status: 'completed' },
    });
    expect(events).toContainEqual({ type: 'usage', totalTokens: 17 });
  });

  // 【補足】権限確認の中継の検証。claude が control_request（subtype: can_use_tool）で「このツールを使ってよいか」を
  // 尋ねると、アダプターは awaitPermission でユーザーに確認し、control_response で allow / deny を返す。
  // 台本: req-1（Bash, バックグラウンド実行指定あり）→ 応答後に req-2（Write）→ 応答後に result。
  // 回答は 1 回目 allow_once、2 回目 reject_once。
  // 特に重要なのは、run_in_background: true が false に書き換えられ、その書き換え後の入力が
  // ユーザーに見せるプレビューと allow 応答の updatedInput の両方に使われる点（承認した内容＝実行される内容）。
  it('relays can_use_tool to awaitPermission and answers allow / deny', async () => {
    const script: Script = (line, fake) => {
      if (isUserTurn(line)) {
        fake.send({ type: 'system', session_id: 's' });
        fake.send({
          type: 'control_request',
          request_id: 'req-1',
          request: {
            subtype: 'can_use_tool',
            tool_name: 'Bash',
            input: { command: 'npm test', run_in_background: true },
          },
        });
        return;
      }
      if (line['type'] === 'control_response') {
        const response = line['response'] as { request_id: string };
        if (response.request_id === 'req-1') {
          fake.send({
            type: 'control_request',
            request_id: 'req-2',
            request: {
              subtype: 'can_use_tool',
              tool_name: 'Write',
              input: { file_path: '/a' },
            },
          });
        } else {
          fake.send({
            type: 'result',
            result: 'ok',
            is_error: false,
            session_id: 's',
          });
        }
      }
    };
    const { spawn, spawns } = harness([script]);
    const adapter = createClaudeCliAdapter({ spawn, env: {} });
    const answers = ['allow_once', 'reject_once'];
    const { input, events, prompts } = turnInput({
      awaitPermission: async (prompt) => {
        prompts.push(prompt);
        return answers.shift()!;
      },
    });
    const result = await adapter.runTurn(input);
    expect(result.status).toBe('completed');

    expect(prompts[0]).toMatchObject({
      requestId: 'req-1',
      title: 'Bash: npm test',
      toolName: 'Bash',
    });
    expect(prompts[0]!.options.map((option) => option.kind)).toEqual([
      'allow_once',
      'reject_once',
    ]);
    // The person approves the input that runs: background forced off.
    // 人が承認するのは実際に実行される入力: バックグラウンド実行は強制的にオフにされる。
    expect(JSON.parse(prompts[0]!.inputPreview!)).toEqual({
      command: 'npm test',
      run_in_background: false,
    });
    const responses = spawns[0]!.fake.written.filter(
      (line) => line['type'] === 'control_response',
    );
    expect(responses[0]).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'req-1',
        response: {
          behavior: 'allow',
          updatedInput: { command: 'npm test', run_in_background: false },
        },
      },
    });
    expect(responses[1]).toMatchObject({
      response: { request_id: 'req-2', response: { behavior: 'deny' } },
    });
    expect(
      events.filter((event) => event.type === 'permission_resolved'),
    ).toHaveLength(2);
  });

  // 【補足】権限確認の直列化の検証。claude が p1, p2 を立て続けに要求しても、ユーザーへは 1 件ずつ出す。
  // awaitPermission は手動で resolve する Promise を返し（pending に resolve 関数を溜める）、
  // 20ms 待つたびに permission_request イベントが p1 だけ → p1, p2 と増えることを確認する。
  // 同時に複数の承認ダイアログが出て取り違えるのを防ぐための仕様。
  it('puts one permission to the person at a time', async () => {
    const script: Script = (line, fake) => {
      if (isUserTurn(line)) {
        for (const id of ['p1', 'p2']) {
          fake.send({
            type: 'control_request',
            request_id: id,
            request: {
              subtype: 'can_use_tool',
              tool_name: 'Edit',
              input: { file_path: id },
            },
          });
        }
        return;
      }
      const response = line['response'] as { request_id?: string } | undefined;
      if (response?.request_id === 'p2') {
        fake.send({ type: 'result', result: 'ok', session_id: 's' });
      }
    };
    const { spawn } = harness([script]);
    const pending: Array<(optionId: string) => void> = [];
    const { input, events } = turnInput({
      awaitPermission: () =>
        new Promise((resolve) => {
          pending.push(resolve);
        }),
    });
    const running = createClaudeCliAdapter({ spawn, env: {} }).runTurn(input);
    const requested = () =>
      events.flatMap((event) =>
        event.type === 'permission_request' ? [event.prompt.requestId] : [],
      );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requested()).toEqual(['p1']);
    pending[0]!('allow_once');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requested()).toEqual(['p1', 'p2']);
    pending[1]!('reject_once');
    expect((await running).status).toBe('completed');
  });

  // 【補足】安全側に倒す設計の検証。未知の subtype の control_request には error で応答し、
  // 応答 JSON のどこにも 'allow' が含まれないこと（誤って許可しないこと）を確認する。
  it('never answers an unknown control_request with allow', async () => {
    const script: Script = (line, fake) => {
      if (isUserTurn(line)) {
        fake.send({
          type: 'control_request',
          request_id: 'x',
          request: { subtype: 'mystery' },
        });
        fake.send({ type: 'result', result: 'ok', session_id: 's' });
      }
    };
    const { spawn, spawns } = harness([script]);
    await createClaudeCliAdapter({ spawn, env: {} }).runTurn(turnInput().input);
    const response = spawns[0]!.fake.written.find(
      (line) => line['type'] === 'control_response',
    );
    expect(response).toMatchObject({
      response: { subtype: 'error', request_id: 'x' },
    });
    expect(JSON.stringify(response)).not.toContain('allow');
  });

  // 【補足】再開拒否からの回復の検証。1 回目は --resume old で起動するが、claude が別のセッション ID 'other' を報告して
  // エラー終了する（＝再開できなかった）。ツールはまだ動いていないので、アダプターは --resume なしで 2 回目を起動する。
  // 2 回目は新規セッションなのでシステムプロンプト（--append-system-prompt）を付け、プロンプトには差分（delta）ではなく
  // 会話全体（freshPrompt）を送る。結果には resumeRejected: true と新しいセッション ID 'fresh' が載る。
  it('retries in a fresh session when the resume is rejected before any tool ran', async () => {
    const rejected: Script = (line, fake) => {
      if (!isUserTurn(line)) return;
      fake.send({ type: 'system', session_id: 'other' });
      fake.send({
        type: 'result',
        is_error: true,
        result: 'boom',
        session_id: 'other',
      });
    };
    const { spawn, spawns } = harness([rejected, completeTurn('fresh')]);
    const adapter = createClaudeCliAdapter({ spawn, env: {} });
    const result = await adapter.runTurn(
      turnInput({
        nativeSessionId: 'old',
        instructions: 'persona',
        prompt: 'delta',
        freshPrompt: 'whole conversation',
      }).input,
    );
    expect(spawns).toHaveLength(2);
    expect(spawns[0]!.args).toContain('--resume');
    expect(spawns[1]!.args).not.toContain('--resume');
    expect(spawns[1]!.args).toContain('--append-system-prompt');
    // The resumed session holds the history, so it gets the delta; the fresh
    // one holds none, so it gets the conversation from the start.
    // 再開したセッションは履歴を持っているので差分を受け取る。新規セッションは履歴を持たないので、
    // 会話を最初から受け取る。
    expect(userText(spawns[0]!.fake)).toBe('delta');
    expect(userText(spawns[1]!.fake)).toBe('whole conversation');
    expect(result).toMatchObject({
      status: 'completed',
      nativeSessionId: 'fresh',
      resumeRejected: true,
    });
  });

  // 【補足】freshPrompt が与えられていない場合、やり直しでも通常の prompt（delta）を送ることを確認する。
  // 1 回目は 'No conversation found with session ID' という文言で再開拒否と判定される。
  it('sends the prompt when there is no fresh prompt for the retry', async () => {
    const rejected: Script = (line, fake) => {
      if (!isUserTurn(line)) return;
      fake.send({
        type: 'result',
        is_error: true,
        result: 'No conversation found with session ID: old',
      });
    };
    const { spawn, spawns } = harness([rejected, completeTurn('fresh')]);
    const result = await createClaudeCliAdapter({ spawn, env: {} }).runTurn(
      turnInput({ nativeSessionId: 'old', prompt: 'delta' }).input,
    );
    expect(spawns).toHaveLength(2);
    expect(userText(spawns[1]!.fake)).toBe('delta');
    expect(result).toMatchObject({ status: 'completed', resumeRejected: true });
  });

  // 【補足】claudeResumeWasRejected の判定表（引数: 要求したセッション ID, claude が報告した ID, 失敗したか, エラーテキスト群）:
  // - 拒否の定型文があれば true（stderr 由来のテキストでも検出できる）。
  // - 同じ ID が報告され、定型文も無い（レート制限など別原因）なら false。
  // - 再開を要求していない、または失敗していないなら false。
  it('detects "no conversation found" on stderr as a rejected resume', () => {
    expect(
      claudeResumeWasRejected('old', undefined, true, [
        '',
        'No conversation found with session ID: old',
      ]),
    ).toBe(true);
    expect(claudeResumeWasRejected('old', 'old', true, ['rate limited'])).toBe(
      false,
    );
    expect(claudeResumeWasRejected(undefined, 'x', true, [])).toBe(false);
    expect(claudeResumeWasRejected('old', 'x', false, [])).toBe(false);
  });

  // 【補足】コンテキストウィンドウ枯渇（terminal_reason: prompt_too_long）の検証。is_error: false の「成功」形式で
  // 届いても、再開したセッションが満杯ならそのセッションを破棄（retire）し、会話全体を新規セッションで送り直す。
  // 満杯のセッションを再開し続けても毎回失敗するだけなので必要な処理。
  it('retires a saturated session even when prompt_too_long arrives as a clean success', async () => {
    const saturated: Script = (line, fake) => {
      if (!isUserTurn(line)) return;
      fake.send({ type: 'system', session_id: 'old' });
      fake.send({
        type: 'result',
        is_error: false,
        terminal_reason: 'prompt_too_long',
        result: '',
        session_id: 'old',
      });
    };
    const { spawn, spawns } = harness([saturated, completeTurn('fresh')]);
    const result = await createClaudeCliAdapter({ spawn, env: {} }).runTurn(
      turnInput({
        nativeSessionId: 'old',
        prompt: 'delta',
        freshPrompt: 'whole conversation',
      }).input,
    );
    expect(spawns).toHaveLength(2);
    expect(userText(spawns[1]!.fake)).toBe('whole conversation');
    expect(result).toMatchObject({ status: 'completed', resumeRejected: true });
  });

  // 【補足】新規セッション（再開なし）で prompt_too_long になった場合は、やり直しても同じなので再試行せず failed とする
  // （無限リトライの防止）。エラーメッセージに prompt_too_long が含まれることも確認する。
  it('fails without retrying when a fresh session overflows', async () => {
    const saturated: Script = (line, fake) => {
      if (!isUserTurn(line)) return;
      fake.send({
        type: 'result',
        is_error: true,
        terminal_reason: 'prompt_too_long',
        session_id: 's',
      });
    };
    const { spawn, spawns } = harness([saturated]);
    const result = await createClaudeCliAdapter({ spawn, env: {} }).runTurn(
      turnInput().input,
    );
    expect(spawns).toHaveLength(1);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('prompt_too_long');
  });

  // 【補足】ツールが既に 1 回でも実行された後の再開拒否では、新規セッションでやり直さない。
  // やり直すとツール（ファイル書き込み等の副作用）が二重に実行される恐れがあるため。
  // failed + resumeRejected: true とし、拒否されたセッション ID は再開先として保存しない（nativeSessionId なし）。
  it('does not retry fresh when a tool already ran', async () => {
    const rejectedAfterTool: Script = (line, fake) => {
      if (!isUserTurn(line)) return;
      fake.send({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }],
        },
      });
      fake.send({
        type: 'result',
        is_error: true,
        result: 'No conversation found',
        session_id: 'x',
      });
    };
    const { spawn, spawns } = harness([rejectedAfterTool]);
    const result = await createClaudeCliAdapter({ spawn, env: {} }).runTurn(
      turnInput({ nativeSessionId: 'old' }).input,
    );
    expect(spawns).toHaveLength(1);
    expect(result).toMatchObject({ status: 'failed', resumeRejected: true });
    expect(result.nativeSessionId).toBeUndefined();
  });

  // 【補足】session_send（エージェントがチャットへ投稿するための MCP サーバー）の設定ファイルの扱いを検証する。
  // spawn をスパイで包み、起動時点で `--mcp-config` に渡されたファイルの内容とパーミッションを読み取る。
  // - 内容: mcpServers['qwen-session'] にコマンド・引数・トークン入りの env が書かれている。
  // - パーミッション: トークンを含むので 0o600（所有者のみ読み書き可）。Windows には POSIX パーミッションが無いので除外。
  // - ターン終了後はファイルが削除されている（トークンをディスクに残さない）。
  // `undefined as ... | undefined` は、クロージャ内で代入される変数の型を TypeScript に正しく推論させるための書き方。
  it('writes the session_send MCP config to a private temp file and removes it', async () => {
    let seen = undefined as
      | { path: string; content: unknown; mode: number }
      | undefined;
    const { spawn, spawns } = harness([completeTurn('s')]);
    const spy = (
      command: string,
      args: readonly string[],
      options: AgentSpawnOptions,
    ) => {
      const path = args[args.indexOf('--mcp-config') + 1]!;
      seen = {
        path,
        content: JSON.parse(readFileSync(path, 'utf8')),
        mode: statSync(path).mode & 0o777,
      };
      return spawn(command, args, options);
    };
    await createClaudeCliAdapter({ spawn: spy, env: {} }).runTurn(
      turnInput({
        sessionSendServer: {
          command: '/usr/bin/node',
          args: [
            '/cli.js',
            'agents',
            'session-send-mcp',
            '--url',
            'http://127.0.0.1:1/x',
          ],
          env: { QWEN_SESSION_SEND_TOKEN: 'tok' },
        },
      }).input,
    );
    expect(spawns).toHaveLength(1);
    expect(seen!.content).toEqual({
      mcpServers: {
        'qwen-session': {
          command: '/usr/bin/node',
          args: [
            '/cli.js',
            'agents',
            'session-send-mcp',
            '--url',
            'http://127.0.0.1:1/x',
          ],
          env: { QWEN_SESSION_SEND_TOKEN: 'tok' },
        },
      },
    });
    if (process.platform !== 'win32') expect(seen!.mode).toBe(0o600);
    expect(existsSync(seen!.path)).toBe(false);
  });

  // 【補足】中断（AbortController.abort）の検証。台本は部分的なテキストを出した直後に abort する。
  // 偽プロセスは stdin を閉じても終了しない設定なので、アダプターは猶予時間（terminateGraceMs=10ms）後に
  // SIGTERM で終了させる必要がある。結果は cancelled で、そこまでの出力 'partial' が保持される。
  it('cancels by closing stdin and terminating the process', async () => {
    const controller = new AbortController();
    const hang: Script = (line, fake) => {
      if (!isUserTurn(line)) return;
      fake.send({ type: 'system', session_id: 's' });
      fake.send({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'partial' }] },
      });
      setImmediate(() => controller.abort());
    };
    // Exits only on a signal, not on stdin close.
    // stdin が閉じられても終了せず、シグナルでのみ終了する。
    const { spawn, spawns } = harness([hang], false);
    const result = await createClaudeCliAdapter({
      spawn,
      env: {},
      terminateGraceMs: 10,
    }).runTurn(turnInput({ signal: controller.signal }).input);
    expect(result).toMatchObject({
      status: 'cancelled',
      outputText: 'partial',
    });
    expect(spawns[0]!.fake.signals).toContain('SIGTERM');
  });

  // 【補足】実行ファイルが見つからない（spawn が 'error' イベントで ENOENT を通知する）場合に、
  // 例外で落ちたりハングしたりせず、failed のターン結果として返すことを確認する。
  it('reports a missing executable as a failed turn', async () => {
    const result = await createClaudeCliAdapter({
      spawn: () => {
        const fake = new FakeClaude(() => {});
        setImmediate(() => {
          fake.emit('error', new Error('spawn claude ENOENT'));
          fake.stdout.destroy();
        });
        return fake as unknown as AgentProcess;
      },
      env: {},
    }).runTurn(turnInput().input);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('ENOENT');
  });
});
