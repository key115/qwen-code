/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./codex-app-server.ts（codex CLI を `codex app-server` モードで子プロセス起動し、
// 標準入出力上の JSON-RPC 2.0 で 1 ターンを実行するアダプター）の単体テスト。
// 本物の codex は起動せず、FakeCodex（メモリ上のストリームで JSON-RPC を喋る偽サーバー）を spawn の代わりに返す。
// JSON-RPC の基本: id 付き＝リクエスト（応答 result/error が必要）、id なし＝通知（notification、応答不要）。
// 双方向で、codex 側からも承認リクエスト（requestApproval）などを送ってくる。
// 主な検証対象: ハンドシェイク（initialize → initialized → thread/start|resume → turn/start）、
// 通知 → アダプターイベント変換、承認の保留と直列化、再開失敗時の新規スレッド、各種中断パターン、引数組み立て。

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type {
  AgentAdapterEvent,
  AgentAdapterTurnInput,
  SessionAgentPermissionPrompt,
} from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type { AgentProcess, AgentSpawnOptions } from './agent-process.js';
import {
  buildCodexArgs,
  codexApprovalResponse,
  CodexTurnGate,
  createCodexAppServerAdapter,
} from './codex-app-server.js';

type Message = Record<string, unknown>;

/** An in-memory `codex app-server`: `onMessage` scripts its JSON-RPC side. （メモリ上の `codex app-server`。`onMessage` がその JSON-RPC 側の振る舞いを台本化する） */
// 【補足】AgentProcess を満たす偽の codex。stdin に届いた行を JSON として received に記録し、台本 onMessage を呼ぶ。
// send は jsonrpc: '2.0' を付けて stdout へ書く。reply はリクエストへの応答、notify は通知を送るための薄いラッパー。
// kill はシグナルを signalCode に記録して終了イベントを出す（テストで SIGTERM が送られたかを確認するため）。
class FakeCodex extends EventEmitter {
  readonly pid = undefined;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly received: Message[] = [];

  constructor(
    private readonly onMessage: (message: Message, fake: FakeCodex) => void,
  ) {
    super();
    let buffer = '';
    this.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let index: number;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const message = JSON.parse(buffer.slice(0, index)) as Message;
        buffer = buffer.slice(index + 1);
        this.received.push(message);
        this.onMessage(message, this);
      }
    });
  }

  send(message: Message): void {
    this.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  reply(request: Message, result: unknown): void {
    this.send({ id: request['id'], result });
  }

  notify(method: string, params: Message): void {
    this.send({ method, params });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return true;
    this.signalCode = (signal as NodeJS.Signals) ?? 'SIGTERM';
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', null, this.signalCode);
    return true;
  }
}

// 【補足】台本の型: アダプターから届いた 1 メッセージと偽サーバーを受け取り、応答や通知を返す。
type Script = (message: Message, fake: FakeCodex) => void;

// 【補足】偽 spawn を作る。n 回目の起動には scripts[n]（無ければ最後の台本）を使い、引数・オプション・偽プロセスを記録する。
// 再開失敗でプロセスを作り直すケース（2 回起動）の検証に使う。
function harness(scripts: Script[]) {
  const spawns: Array<{
    args: string[];
    options: AgentSpawnOptions;
    fake: FakeCodex;
  }> = [];
  const spawn = (
    _command: string,
    args: readonly string[],
    options: AgentSpawnOptions,
  ) => {
    const fake = new FakeCodex(
      scripts[spawns.length] ?? scripts[scripts.length - 1]!,
    );
    spawns.push({ args: [...args], options, fake });
    return fake as unknown as AgentProcess;
  };
  return { spawns, spawn };
}

// 【補足】runTurn 用の入力を作る。既定ではすべての権限確認に 'allow_once' で答え、イベントは events に溜める。
function turnInput(overrides: Partial<AgentAdapterTurnInput> = {}) {
  const events: AgentAdapterEvent[] = [];
  const input: AgentAdapterTurnInput = {
    prompt: 'do it',
    cwd: '/work',
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
    awaitPermission: async () => 'allow_once',
    ...overrides,
  };
  return { input, events };
}

/** The text the adapter sent with `turn/start`. （アダプターが `turn/start` で送ったテキスト） */
function turnText(fake: FakeCodex): unknown {
  const request = fake.received.find(
    (message) => message['method'] === 'turn/start',
  );
  const params = request?.['params'] as
    | { input?: ReadonlyArray<{ text?: string }> }
    | undefined;
  return params?.input?.[0]?.text;
}

/** Handshake + thread setup; `onTurn` runs when turn/start arrives. （ハンドシェイクとスレッド準備を行う台本。turn/start が届いたら `onTurn` を実行する） */
// 【補足】標準的な app-server の応答を組み立てる台本ファクトリー:
// - initialize → 応答、initialized（通知）→ 無視。
// - thread/resume → options.resume があればそれに任せ、無ければ要求された threadId で成功応答。
// - thread/start → 新しいスレッド ID（既定 th_new）で応答。
// - turn/start → options.onTurn。それ以外（承認への応答や turn/interrupt）は options.onOther。
function codexScript(options: {
  thread?: string;
  resume?: (request: Message, fake: FakeCodex) => void;
  onTurn: (request: Message, fake: FakeCodex) => void;
  onOther?: (message: Message, fake: FakeCodex) => void;
}): Script {
  return (message, fake) => {
    switch (message['method']) {
      case 'initialize':
        fake.reply(message, { userAgent: 'codex' });
        return;
      case 'initialized':
        return;
      case 'thread/resume':
        if (options.resume) options.resume(message, fake);
        else
          fake.reply(message, {
            thread: { id: (message['params'] as Message)['threadId'] },
          });
        return;
      case 'thread/start':
        fake.reply(message, { thread: { id: options.thread ?? 'th_new' } });
        return;
      case 'turn/start':
        options.onTurn(message, fake);
        return;
      default:
        options.onOther?.(message, fake);
    }
  };
}

// 【補足】1 ターンの完了までの通知列を送る: turn/started → コマンド実行 item の開始/完了 →
// 途中の agentMessage（ナレーション）→ final_answer フェーズの agentMessage → turn/completed（使用量 7+3=10 トークン）。
function finishTurn(fake: FakeCodex, threadId: string, text = 'final'): void {
  fake.notify('turn/started', { threadId, turn: { id: 'turn_1' } });
  fake.notify('item/started', {
    threadId,
    turnId: 'turn_1',
    item: { type: 'commandExecution', id: 'cmd_1', command: 'ls' },
  });
  fake.notify('item/completed', {
    threadId,
    turnId: 'turn_1',
    item: {
      type: 'commandExecution',
      id: 'cmd_1',
      command: 'ls',
      status: 'completed',
    },
  });
  fake.notify('item/completed', {
    threadId,
    turnId: 'turn_1',
    item: { type: 'agentMessage', id: 'm1', text: 'narration' },
  });
  fake.notify('item/completed', {
    threadId,
    turnId: 'turn_1',
    item: { type: 'agentMessage', id: 'm2', text, phase: 'final_answer' },
  });
  fake.notify('turn/completed', {
    threadId,
    turn: {
      id: 'turn_1',
      status: 'completed',
      usage: { input_tokens: 7, output_tokens: 3 },
    },
  });
}

describe('codex-app-server adapter', () => {
  // 【補足】新規スレッドの正常系。確認内容:
  // - 結果: completed、最終回答テキスト、スレッド ID がネイティブセッション ID、totalTokens=10、resumeRejected なし。
  // - メッセージ順: initialize → initialized → thread/start → turn/start。
  // - initialize で experimentalApi を有効化している。
  // - thread/start に cwd・model・approvalPolicy 'on-request'（ツール実行前に承認を求める）・
  //   developerInstructions（エージェントの指示文）・persistExtendedHistory が渡る。
  // - 通知が step（running → completed）と text_delta に変換される。コマンドのタイトルは 'exec_command: ls'。
  it('starts a thread on-request and returns the final answer', async () => {
    const { spawn, spawns } = harness([
      codexScript({
        onTurn: (request, fake) => {
          fake.reply(request, {});
          finishTurn(fake, 'th_new', 'The answer.');
        },
      }),
    ]);
    const { input, events } = turnInput({
      instructions: 'persona',
      model: 'gpt-5',
    });
    const result = await createCodexAppServerAdapter({
      spawn,
      env: {},
    }).runTurn(input);

    expect(result).toMatchObject({
      status: 'completed',
      outputText: 'The answer.',
      nativeSessionId: 'th_new',
      totalTokens: 10,
    });
    expect(result.resumeRejected).toBeUndefined();
    const received = spawns[0]!.fake.received;
    expect(received.map((message) => message['method'])).toEqual([
      'initialize',
      'initialized',
      'thread/start',
      'turn/start',
    ]);
    expect(received[0]!['params']).toMatchObject({
      capabilities: { experimentalApi: true },
    });
    expect(received[2]!['params']).toMatchObject({
      cwd: '/work',
      model: 'gpt-5',
      approvalPolicy: 'on-request',
      developerInstructions: 'persona',
      persistExtendedHistory: true,
    });
    expect(received[3]!['params']).toEqual({
      threadId: 'th_new',
      input: [{ type: 'text', text: 'do it' }],
    });
    expect(events).toContainEqual({
      type: 'native_session',
      nativeSessionId: 'th_new',
    });
    expect(events).toContainEqual({
      type: 'step',
      step: { id: 'cmd_1', title: 'exec_command: ls', status: 'running' },
    });
    expect(events).toContainEqual({
      type: 'step',
      step: { id: 'cmd_1', title: 'exec_command: ls', status: 'completed' },
    });
    expect(events).toContainEqual({ type: 'text_delta', text: 'narration' });
    expect(events).toContainEqual({ type: 'text_delta', text: 'The answer.' });
  });

  // 【補足】既存スレッドの再開の検証。
  // - thread/resume 中に codex が履歴を再生（replay）して送ってくる通知は、ゲート（CodexTurnGate）が
  //   まだ有効化前なので捨てられ、出力に 'replayed' が混ざらない。
  // - ターン中に別スレッド（サブエージェント th_sub）の通知が来ても捨てられる。
  // - 再開したスレッドは履歴を持つので、送るのは差分（delta）のみ。
  // - 承認ポリシー（on-request）とサンドボックス（read-only）は再開時にも毎回指定し直す（永続化を信用しない）。
  it('resumes, drops replay before turn/start and foreign threads', async () => {
    const { spawn, spawns } = harness([
      codexScript({
        resume: (request, fake) => {
          // History replayed during resume: before the gate is armed.
          // 再開中に再生される履歴: ゲートが有効化される前に届く。
          fake.notify('item/completed', {
            threadId: 'th_old',
            item: {
              type: 'agentMessage',
              id: 'r',
              text: 'replayed',
              phase: 'final_answer',
            },
          });
          fake.reply(request, { thread: { id: 'th_old' } });
        },
        onTurn: (request, fake) => {
          fake.reply(request, {});
          fake.notify('item/completed', {
            threadId: 'th_sub',
            item: {
              type: 'agentMessage',
              id: 's',
              text: 'subagent',
              phase: 'final_answer',
            },
          });
          finishTurn(fake, 'th_old');
        },
      }),
    ]);
    const { input, events } = turnInput({
      nativeSessionId: 'th_old',
      prompt: 'delta',
      freshPrompt: 'whole conversation',
    });
    const result = await createCodexAppServerAdapter({
      spawn,
      env: {},
    }).runTurn(input);
    expect(result).toMatchObject({
      status: 'completed',
      outputText: 'final',
      nativeSessionId: 'th_old',
    });
    expect(result.resumeRejected).toBeUndefined();
    // The resumed thread holds the history: it gets only the delta.
    // 再開したスレッドは履歴を持っている: 差分だけを受け取る。
    expect(turnText(spawns[0]!.fake)).toBe('delta');
    const texts = events.flatMap((event) =>
      event.type === 'text_delta' ? [event.text] : [],
    );
    expect(texts).not.toContain('replayed');
    expect(texts).not.toContain('subagent');
    // The approval contract is re-pinned on resume, not trusted to persist.
    // 承認に関する取り決めは再開時に改めて固定する。保存されていることを当てにしない。
    const resume = spawns[0]!.fake.received.find(
      (message) => message['method'] === 'thread/resume',
    );
    expect(resume!['params']).toMatchObject({
      threadId: 'th_old',
      approvalPolicy: 'on-request',
      sandbox: 'read-only',
    });
  });

  // 【補足】thread/resume が JSON-RPC エラー（存在しないスレッド）で拒否された場合、同じプロセスのまま
  // thread/start で新規スレッドを作ってやり直す（spawns は 1 回）。新規スレッドには会話全体（freshPrompt）を送り、
  // 結果に resumeRejected: true を付けてオーケストレーターに古いスレッド ID を破棄させる。
  it('falls back to thread/start when thread/resume is refused', async () => {
    const { spawn, spawns } = harness([
      codexScript({
        thread: 'th_fresh',
        resume: (request, fake) =>
          fake.send({
            id: request['id'],
            error: { code: -32600, message: 'no such thread' },
          }),
        onTurn: (request, fake) => {
          fake.reply(request, {});
          finishTurn(fake, 'th_fresh');
        },
      }),
    ]);
    const result = await createCodexAppServerAdapter({
      spawn,
      env: {},
    }).runTurn(
      turnInput({
        nativeSessionId: 'th_gone',
        prompt: 'delta',
        freshPrompt: 'whole conversation',
      }).input,
    );
    expect(spawns).toHaveLength(1);
    // The fresh thread holds none of the history: it gets all of it now.
    // 新規スレッドは履歴を一切持たない: ここで履歴全体を受け取る。
    expect(turnText(spawns[0]!.fake)).toBe('whole conversation');
    expect(result).toMatchObject({
      status: 'completed',
      nativeSessionId: 'th_fresh',
      resumeRejected: true,
    });
  });

  // 【補足】承認リクエストの保留の検証。codex がコマンド実行の承認（id 99）を求めると、アダプターは
  // permission_request イベントを出し、awaitPermission が解決されるまで codex へ応答しない（received に id 99 が無い）。
  // ユーザーが allow_once を選ぶと {decision: 'accept'} が返され、permission_resolved イベントが出る。
  // `let answer!: ...` の `!` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  it('holds an approval request until the person answers', async () => {
    let answer!: (optionId: string) => void;
    const prompts: SessionAgentPermissionPrompt[] = [];
    let fakeRef!: FakeCodex;
    const { spawn } = harness([
      codexScript({
        onTurn: (request, fake) => {
          fakeRef = fake;
          fake.reply(request, {});
          fake.notify('turn/started', {
            threadId: 'th_new',
            turn: { id: 'turn_1' },
          });
          fake.send({
            id: 99,
            method: 'item/commandExecution/requestApproval',
            params: {
              threadId: 'th_new',
              turnId: 'turn_1',
              itemId: 'cmd',
              command: 'rm -rf build',
            },
          });
        },
        onOther: (message, fake) => {
          if (message['id'] === 99) {
            finishTurn(fake, 'th_new');
          }
        },
      }),
    ]);
    const { input, events } = turnInput({
      awaitPermission: (prompt) => {
        prompts.push(prompt);
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    });
    const running = createCodexAppServerAdapter({ spawn, env: {} }).runTurn(
      input,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompts[0]).toMatchObject({
      requestId: '99',
      title: 'exec_command: rm -rf build',
      toolName: 'exec_command',
    });
    expect(events).toContainEqual({
      type: 'permission_request',
      prompt: prompts[0],
    });
    expect(fakeRef.received.some((message) => message['id'] === 99)).toBe(
      false,
    );

    answer('allow_once');
    const result = await running;
    expect(fakeRef.received.find((message) => message['id'] === 99)).toEqual({
      jsonrpc: '2.0',
      id: 99,
      result: { decision: 'accept' },
    });
    expect(events).toContainEqual({
      type: 'permission_resolved',
      requestId: '99',
    });
    expect(result.status).toBe('completed');
  });

  // 【補足】承認の直列化の検証（claude アダプターと同じ方針）。ファイル変更の承認 98, 99 が同時に届いても、
  // ユーザーへは 98 → 99 の順に 1 件ずつ出す。98 は accept、99 は reject_once → decline で応答されることも確認する。
  it('puts one approval to the person at a time', async () => {
    const pending: Array<(optionId: string) => void> = [];
    let fakeRef!: FakeCodex;
    const { spawn } = harness([
      codexScript({
        onTurn: (request, fake) => {
          fakeRef = fake;
          fake.reply(request, {});
          fake.notify('turn/started', {
            threadId: 'th_new',
            turn: { id: 'turn_1' },
          });
          for (const id of [98, 99]) {
            fake.send({
              id,
              method: 'item/fileChange/requestApproval',
              params: {
                threadId: 'th_new',
                turnId: 'turn_1',
                itemId: `f${id}`,
              },
            });
          }
        },
        onOther: (message, fake) => {
          if (message['id'] === 99) finishTurn(fake, 'th_new');
        },
      }),
    ]);
    const { input, events } = turnInput({
      awaitPermission: () =>
        new Promise((resolve) => {
          pending.push(resolve);
        }),
    });
    const running = createCodexAppServerAdapter({ spawn, env: {} }).runTurn(
      input,
    );
    const requested = () =>
      events.flatMap((event) =>
        event.type === 'permission_request' ? [event.prompt.requestId] : [],
      );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requested()).toEqual(['98']);
    pending[0]!('allow_once');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(requested()).toEqual(['98', '99']);
    expect(
      fakeRef.received.find((message) => message['id'] === 98),
    ).toMatchObject({
      result: { decision: 'accept' },
    });
    pending[1]!('reject_once');
    expect((await running).status).toBe('completed');
    expect(
      fakeRef.received.find((message) => message['id'] === 99),
    ).toMatchObject({
      result: { decision: 'decline' },
    });
  });

  // 【補足】codexApprovalResponse の変換表の検証。リクエストの種類ごとに応答形式が異なる:
  // - 新形式（item/*/requestApproval）: reject_once → decline、allow_always → acceptForSession。
  // - 旧形式（execCommandApproval）: allow_once → approved。
  // - permissions: 要求された権限のうち既知のもの（network）だけを許可し、scope: 'turn'（このターン限り）。
  // - MCP の elicitation（追加入力の要求）: 回答なし（undefined）なら decline。
  it('maps decisions per request kind', () => {
    expect(
      codexApprovalResponse(
        'item/fileChange/requestApproval',
        {},
        'reject_once',
      ),
    ).toEqual({
      decision: 'decline',
    });
    expect(
      codexApprovalResponse(
        'item/commandExecution/requestApproval',
        {},
        'allow_always',
      ),
    ).toEqual({ decision: 'acceptForSession' });
    expect(
      codexApprovalResponse('execCommandApproval', {}, 'allow_once'),
    ).toEqual({
      decision: 'approved',
    });
    expect(
      codexApprovalResponse(
        'item/permissions/requestApproval',
        { permissions: { network: { enabled: true }, other: 1 } },
        'allow_once',
      ),
    ).toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' });
    expect(
      codexApprovalResponse('mcpServer/elicitation/request', {}, undefined),
    ).toEqual({
      action: 'decline',
      content: null,
    });
  });

  // 【補足】未知のサーバー発リクエストには JSON-RPC の「Method not found」(-32601) で応答し、
  // 応答しないまま codex を待たせない。対応できない要求が来たことはターン失敗として報告され、エラーにメソッド名が載る。
  it('answers an unknown server request with -32601', async () => {
    let fakeRef!: FakeCodex;
    const { spawn } = harness([
      codexScript({
        onTurn: (request, fake) => {
          fakeRef = fake;
          fake.reply(request, {});
          fake.send({ id: 7, method: 'something/new', params: {} });
        },
        onOther: (message, fake) => {
          if (message['id'] === 7) finishTurn(fake, 'th_new');
        },
      }),
    ]);
    const result = await createCodexAppServerAdapter({
      spawn,
      env: {},
    }).runTurn(turnInput().input);
    expect(
      fakeRef.received.find((message) => message['id'] === 7),
    ).toMatchObject({
      error: { code: -32601 },
    });
    expect(result.status).toBe('failed');
    expect(result.error).toContain('something/new');
  });

  // 【補足】codex は thread/resume の応答にスレッド全体を 1 行で載せるため、巨大なスレッドは行長上限を超え得る。
  // maxLineBytes=1000 に対し 5000 文字の応答を返させ、LineTooLongError → プロセスを終了 → 新しいプロセスで
  // thread/start からやり直す（spawns が 2 回）ことを確認する。2 回目には会話全体を送り、resumeRejected: true になる。
  it('retires a thread whose resume response overflows the line cap', async () => {
    const { spawn, spawns } = harness([
      codexScript({
        resume: (request, fake) =>
          fake.reply(request, {
            thread: { id: 'th_big', turns: 'x'.repeat(5_000) },
          }),
        onTurn: () => {},
      }),
      codexScript({
        thread: 'th_fresh',
        onTurn: (request, fake) => {
          fake.reply(request, {});
          finishTurn(fake, 'th_fresh');
        },
      }),
    ]);
    const result = await createCodexAppServerAdapter({
      spawn,
      env: {},
      maxLineBytes: 1_000,
      timeouts: { terminateGraceMs: 10 },
    }).runTurn(
      turnInput({
        nativeSessionId: 'th_big',
        prompt: 'delta',
        freshPrompt: 'whole conversation',
      }).input,
    );
    expect(spawns).toHaveLength(2);
    expect(turnText(spawns[1]!.fake)).toBe('whole conversation');
    expect(
      spawns[1]!.fake.received.map((message) => message['method']),
    ).toContain('thread/start');
    expect(result).toMatchObject({
      status: 'completed',
      nativeSessionId: 'th_fresh',
      resumeRejected: true,
    });
  });

  // 【補足】ハング検出の検証。turn/start に応答した後、通知を一切出さない codex に対して、
  // firstTurnNoProgressMs（20ms）経過で 'no progress' を含むエラーとして失敗させる。
  it('fails a turn that makes no progress', async () => {
    const { spawn } = harness([
      codexScript({ onTurn: (request, fake) => fake.reply(request, {}) }),
    ]);
    const result = await createCodexAppServerAdapter({
      spawn,
      env: {},
      timeouts: { firstTurnNoProgressMs: 20, terminateGraceMs: 10 },
    }).runTurn(turnInput().input);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('no progress');
  });

  // 【補足】ターン実行中の中断の検証。turn/started 後に abort すると、アダプターは turn/interrupt
  // （threadId と turnId 付き）を送り、interrupted で完了した後にプロセスを SIGTERM で止める。結果は cancelled。
  it('cancels with turn/interrupt and stops the process', async () => {
    const controller = new AbortController();
    const { spawn, spawns } = harness([
      codexScript({
        onTurn: (request, fake) => {
          fake.reply(request, {});
          fake.notify('turn/started', {
            threadId: 'th_new',
            turn: { id: 'turn_1' },
          });
          setImmediate(() => controller.abort());
        },
        onOther: (message, fake) => {
          if (message['method'] === 'turn/interrupt') {
            fake.reply(message, {});
            fake.notify('turn/completed', {
              threadId: 'th_new',
              turn: { id: 'turn_1', status: 'interrupted' },
            });
          }
        },
      }),
    ]);
    const result = await createCodexAppServerAdapter({
      spawn,
      env: {},
      timeouts: { terminateGraceMs: 10 },
    }).runTurn(turnInput({ signal: controller.signal }).input);
    expect(result.status).toBe('cancelled');
    expect(
      spawns[0]!.fake.received.find((m) => m['method'] === 'turn/interrupt')?.[
        'params'
      ],
    ).toEqual({
      threadId: 'th_new',
      turnId: 'turn_1',
    });
    expect(spawns[0]!.fake.signalCode).toBe('SIGTERM');
  });

  // 【補足】スレッド準備中（thread/start の応答待ち）の中断の検証。応答が来なくても待ち続けずに巻き戻し、
  // turn/start を送らない、native_session イベントも出さない、エラー扱いにせず cancelled、プロセスは SIGTERM。
  it('a cancel during thread setup never sends turn/start', async () => {
    const controller = new AbortController();
    const { spawn, spawns } = harness([
      (message, fake) => {
        if (message['method'] === 'initialize') {
          fake.reply(message, { userAgent: 'codex' });
        }
        // thread/start is never answered: the cancel must unwind it.
        // thread/start には決して応答しない: 中断がそれを巻き戻さなければならない。
        if (message['method'] === 'thread/start') controller.abort();
      },
    ]);
    const { input, events } = turnInput({ signal: controller.signal });
    const result = await createCodexAppServerAdapter({
      spawn,
      env: {},
      timeouts: { terminateGraceMs: 10 },
    }).runTurn(input);
    expect(result.status).toBe('cancelled');
    expect(result.error).toBeUndefined();
    const methods = spawns[0]!.fake.received.map((m) => m['method']);
    expect(methods).toEqual(['initialize', 'initialized', 'thread/start']);
    expect(events.map((event) => event.type)).not.toContain('native_session');
    expect(spawns[0]!.fake.signalCode).toBe('SIGTERM');
  });

  // 【補足】turn/start の応答前（ターン ID 未確定）に中断された場合の検証。ID が分かった時点で
  // turn/interrupt を 1 回だけ送る（ID 無しで送ったり二重に送ったりしない）ことを確認する。
  it('interrupts a turn cancelled before its id was known', async () => {
    const controller = new AbortController();
    const { spawn, spawns } = harness([
      codexScript({
        onTurn: (request, fake) => {
          // Cancelled while turn/start is in flight: no turn id yet.
          // turn/start の処理中に中断された: まだターン ID が無い。
          controller.abort();
          fake.reply(request, { turn: { id: 'turn_1' } });
          fake.notify('turn/started', {
            threadId: 'th_new',
            turn: { id: 'turn_1' },
          });
        },
        onOther: (message, fake) => {
          if (message['method'] === 'turn/interrupt') {
            fake.reply(message, {});
            fake.notify('turn/completed', {
              threadId: 'th_new',
              turn: { id: 'turn_1', status: 'interrupted' },
            });
          }
        },
      }),
    ]);
    const result = await createCodexAppServerAdapter({
      spawn,
      env: {},
      timeouts: { terminateGraceMs: 10 },
    }).runTurn(turnInput({ signal: controller.signal }).input);
    expect(result.status).toBe('cancelled');
    const interrupts = spawns[0]!.fake.received.filter(
      (m) => m['method'] === 'turn/interrupt',
    );
    expect(interrupts.map((m) => m['params'])).toEqual([
      { threadId: 'th_new', turnId: 'turn_1' },
    ]);
    expect(spawns[0]!.fake.signalCode).toBe('SIGTERM');
  });

  // 【補足】turn/start が永遠に応答しない状態での中断の検証。ターン ID が分からないので turn/interrupt は送れない。
  // ハンドシェイクのタイムアウト（60 秒）を待たずに、interruptMs（20ms）で見切りをつけてプロセスを止め cancelled とする。
  it('unwinds a cancelled turn/start that is never answered', async () => {
    const controller = new AbortController();
    const { spawn, spawns } = harness([
      codexScript({
        // turn/start hangs: no response, no turn/started.
        // turn/start がハングする: 応答も turn/started も来ない。
        onTurn: () => controller.abort(),
      }),
    ]);
    const result = await createCodexAppServerAdapter({
      spawn,
      env: {},
      // The handshake timeout stays long: the cancel must not wait it out.
      // ハンドシェイクのタイムアウトは長いままにしておく: 中断がその満了を待ってはならない。
      timeouts: { interruptMs: 20, handshakeMs: 60_000, terminateGraceMs: 10 },
    }).runTurn(turnInput({ signal: controller.signal }).input);
    expect(result.status).toBe('cancelled');
    expect(
      spawns[0]!.fake.received.some((m) => m['method'] === 'turn/interrupt'),
    ).toBe(false);
    expect(spawns[0]!.fake.signalCode).toBe('SIGTERM');
  });

  // 【補足】buildCodexArgs の検証。session_send 用 MCP サーバーを codex の設定上書きフラグ `-c key=value`
  // （値は TOML/JSON 形式の文字列）で追加する。Windows パスのバックスラッシュは JSON 文字列としてエスケープされ、
  // 設定キーとして不正な環境変数名（'bad key'）は除外される。
  it('adds the session_send MCP server with -c overrides', () => {
    expect(
      buildCodexArgs({
        command: 'C:\\node.exe',
        args: ['cli.js', '--url', 'http://127.0.0.1:1/x'],
        env: { QWEN_SESSION_SEND_TOKEN: 'tok', 'bad key': 'x' },
      }),
    ).toEqual([
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'mcp_servers.qwen-session.command="C:\\\\node.exe"',
      '-c',
      'mcp_servers.qwen-session.args=["cli.js","--url","http://127.0.0.1:1/x"]',
      '-c',
      'mcp_servers.qwen-session.env.QWEN_SESSION_SEND_TOKEN="tok"',
    ]);
  });

  // 【補足】CodexTurnGate の単体検証。arm() 前（再開時の履歴再生中）の通知は全て拒否。
  // arm() 後は turn/started で現在のターン ID（t2）を覚え、別ターン（t1）の item/turn 通知は拒否、
  // 現在ターンの通知は受理する。終端の error 通知は失敗ターンの最初の出力になり得るので常に受理する。
  it('gates notifications to the current turn', () => {
    const gate = new CodexTurnGate();
    expect(gate.accept('item/completed', {})).toBe(false);
    gate.arm();
    expect(gate.accept('turn/started', { turn: { id: 't2' } })).toBe(true);
    expect(gate.accept('item/completed', { turnId: 't1' })).toBe(false);
    expect(gate.accept('item/completed', { turnId: 't2' })).toBe(true);
    expect(gate.accept('turn/completed', { turn: { id: 't1' } })).toBe(false);
    expect(gate.accept('error', {})).toBe(true);
  });
});
