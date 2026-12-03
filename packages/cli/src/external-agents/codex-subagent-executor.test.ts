/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/external-agents/codex-subagent-executor.ts のテスト。
// この executor はサブエージェントのタスクを外部の OpenAI Codex CLI（`codex app-server --stdio`）に
// 1 スレッド・1 ターンの使い捨て（one-shot）で実行させ、改行区切り JSON で通信する。
// 本物の Codex の代わりに、下の `fixture`（Codex app-server を真似る小さな Node スクリプト）を子プロセスとして
// 起動し、シナリオ名（process.argv[1]）ごとに正常終了・異常終了・出力の乱れ・承認要求・ハング・
// SIGTERM を無視する子孫プロセスなどを再現して、executor が
// 1) 承認モードを Codex のサンドボックス設定へ正しく変換するか 2) 最終回答を正しく取り出すか
// 3) 失敗を成功と誤認しないか 4) キャンセル・タイムアウト・後始末失敗を正しく報告するか を検証する。

import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { Config } from '@qwen-code/qwen-code-core';
import {
  AgentEventEmitter,
  AgentEventType,
  AgentTerminateMode,
  ContextState,
  type ExternalAgentExecutorParams,
  type SubagentExecutor,
} from '@qwen-code/qwen-code-core/subagentRuntime';
import { codexExternalAgentExecutor } from './codex-subagent-executor.js';

// 【補足】テスト用の偽 Codex app-server のソースコード（String.raw でそのまま文字列化）。
// stdin から 1 行ずつ JSON を読み、initialize / thread/start / turn/start に応答する。
// finish() は「途中経過（commentary）」と「最終回答（final_answer）」の item/completed を送り、
// 最後に turn/completed を送る。最終回答の本文には受け取ったスレッド設定・タスク・自分の pid・
// 環境変数などを JSON で詰めて返すので、テスト側はそれを解析して executor の送った内容を検証できる。
// 'terminal-*' シナリオは複数行を 1 回の write（batch）でまとめて送り、完了通知の後ろに空行・不正 JSON・
// 別ターンの通知などが続く「1 バッチ内の後続出力」を再現する。'slow-*' は SIGTERM 受信時に
// argv[2] のファイルへ 'cleaning' と書き、後始末中の状態をテストから観測できるようにする。
const fixture = String.raw`
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const scenario = process.argv[1];
if (scenario.startsWith('slow-')) process.on('SIGTERM', () => {
  writeFileSync(process.argv[2], 'cleaning');
});
let thread;
let task;
let descendant;
let interaction;
let batch;
const send = (value) => {
  const line = JSON.stringify(value) + '\n';
  if (batch !== undefined) batch += line;
  else process.stdout.write(line);
};
const reply = (id, result) => send({id, result});
const notify = (method, params) => send({method, params: {threadId:'thread', ...params}});
const finish = () => {
  notify('item/completed', {turnId:'turn', item:{type:'agentMessage',phase:'commentary',text:'not final'}});
  if (scenario !== 'missing-answer') notify('item/completed', {
    turnId: scenario === 'wrong-turn' ? 'foreign' : 'turn',
    item:{type:'agentMessage',phase: scenario === 'unphased' ? null : 'final_answer',
      text:JSON.stringify({thread,task,pid:process.pid,descendant,interaction,env:process.env.CODEX_THREAD_ID ?? null,
        padding:scenario === 'exit' ? 'x'.repeat(1_500_000) : undefined})}
  });
  if (scenario === 'unterminated' || scenario === 'exit') {
    const terminal = JSON.stringify({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed'}}});
    return process.stdout.end(terminal + (scenario === 'exit' ? '\n' : ''), () => {
      if (scenario === 'exit') process.exit(0);
    });
  }
  notify('turn/completed', {turn:{id:'turn',status: scenario === 'failed' ? 'failed' : 'completed'}});
};
createInterface({input:process.stdin}).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') {
    if (scenario === 'init-hang') return;
    return reply(frame.id, {});
  }
  if (frame.method === 'thread/start') {
    thread = frame.params;
    return reply(frame.id, {thread:{id:'thread',ephemeral:scenario !== 'durable'}});
  }
  if (frame.method === 'turn/start') {
    task = frame.params;
    if (scenario === 'missing-reply') {
      finish();
      return process.stdout.end();
    }
    if (scenario.startsWith('terminal-')) {
      batch = '';
      const delayedReply = scenario.startsWith('terminal-before-reply');
      if (!delayedReply) reply(frame.id, {turn:{id:'turn'}});
      finish();
      const trailing = {
        'terminal-blank': '\n',
        'terminal-before-reply-blank': '\n',
        'terminal-before-reply-junk': 'junk line\n',
        'terminal-before-reply-nonobject': 'null\n',
        'terminal-invalid': 'invalid json\n',
        'terminal-request': JSON.stringify({id:101,method:'future/request'}) + '\n',
        'terminal-foreign': JSON.stringify({method:'turn/completed',params:{threadId:'thread',turn:{id:'foreign',status:'completed'}}}) + '\n',
        'terminal-overwrite': JSON.stringify({method:'item/completed',params:{threadId:'thread',turnId:'turn',item:{type:'agentMessage',phase:'final_answer',text:'overwritten'}}}) + '\n',
      };
      batch += trailing[scenario] ?? '';
      if (scenario === 'terminal-before-reply-notification') notify('item/completed', {
        turnId:'foreign',item:{type:'agentMessage',phase:'final_answer',text:'overwritten'}
      });
      if (delayedReply) reply(frame.id, scenario === 'terminal-before-reply-null-result' ? null : {
        turn:{id:scenario === 'terminal-before-reply-invalid' ? 'foreign' : 'turn'}
      });
      process.stdout.write(batch);
      batch = undefined;
      return;
    }
    reply(frame.id, {turn:{id:'turn'}});
    if (scenario.startsWith('slow-')) {
      writeFileSync(process.argv[2], 'ready');
      if (scenario === 'slow-error') process.stdout.write('invalid json\n');
      if (scenario === 'slow-finish') finish();
      return;
    }
    if (scenario === 'hold') return;
    if (scenario === 'bad-json') return process.stdout.write('invalid json\n');
    if (scenario === 'close') return process.stdout.end();
    if (scenario === 'exit-held-pipe') {
      setTimeout(() => {
        const child = spawn(process.execPath, ['-e','process.send("ready");setInterval(()=>{},1000)'], {detached:true,stdio:['ignore',1,'ignore','ipc']});
        writeFileSync(process.argv[2], String(child.pid));
        child.once('message', () => process.exit(0));
      }, 300);
      return;
    }
    if (scenario === 'tree') {
      const child = spawn(process.execPath, ['-e','process.on("SIGTERM",()=>{});process.send("ready");setInterval(()=>{},1000)'], {stdio:['ignore','ignore','ignore','ipc']});
      descendant = child.pid;
      child.once('message', finish);
      return;
    }
    const requests = {
      approval:'item/commandExecution/requestApproval',
      'file-approval':'item/fileChange/requestApproval',
      permissions:'item/permissions/requestApproval',
      question:'item/tool/requestUserInput',
      elicitation:'mcpServer/elicitation/request',
      'unknown-request':'future/request',
    };
    if (requests[scenario]) {
      return send({id:100,method:requests[scenario],params:{availableDecisions:['accept','decline']}});
    }
    finish();
  }
  if (frame.id === 100 && !frame.method) {
    interaction = frame.result;
    if (scenario === 'approval' && frame.result?.decision !== 'decline') process.exit(42);
    finish();
  }
});
setInterval(()=>{},1000);
`;

// 【補足】作成した executor を記録し、afterEach で必ず dispose（子プロセスの終了・回収）する。
const executors: SubagentExecutor[] = [];
afterEach(async () => {
  await Promise.all(
    executors.splice(0).map((executor) => executor.dispose?.()),
  );
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// 【補足】executor 生成パラメータのヘルパー。現在の Node 実行ファイルで fixture を起動する。
// Codex executor は信頼済みワークスペースでしか動かないため、isTrustedFolder() を true にスパイする。
// systemPrompt 'Check the result.' はタスク本文の前に結合されて送られる。
function params(scenario = 'normal'): ExternalAgentExecutorParams {
  const runtimeContext = new Config({
    sessionId: 'codex-fixture',
    targetDir: process.cwd(),
    cwd: process.cwd(),
    model: 'unused',
    debugMode: false,
  });
  vi.spyOn(runtimeContext, 'isTrustedFolder').mockReturnValue(true);
  return {
    spec: {
      kind: 'codex',
      command: process.execPath,
      args: ['--input-type=module', '-e', fixture, scenario],
    },
    name: 'codex-fixture',
    promptConfig: { systemPrompt: 'Check the result.' },
    modelConfig: {},
    runConfig: {},
    runtimeContext,
    eventEmitter: new AgentEventEmitter(),
  };
}

async function create(options = params()): Promise<SubagentExecutor> {
  const executor = await codexExternalAgentExecutor.create(options);
  executors.push(executor);
  return executor;
}

// 【補足】サブエージェントへのタスク（'task_prompt'）を入れた ContextState を作るヘルパー。
function context(): ContextState {
  const state = new ContextState();
  state.set('task_prompt', 'Inspect this repository.');
  return state;
}

// 【補足】後始末（プロセスツリーの終了）の失敗を注入するヘルパー。ProcessRegistry.prototype.reserve を
// スパイし、予約→attach で得られる追跡オブジェクトの terminate() を差し替える。差し替え後の terminate() は
// 1) 本物の terminate() で子プロセスを実際に終了させ（プロセスを漏らさない）
// 2) その後で指定メッセージの Error を投げる
// これにより「子は消えたが acp-bridge が失敗を報告した」状況を再現できる。
// `function (this: ProcessRegistry)` は this の型を宣言する TS の構文（アロー関数では this を束縛できない）。
function injectCleanupError(message: string): void {
  const reserve = ProcessRegistry.prototype.reserve;
  vi.spyOn(ProcessRegistry.prototype, 'reserve').mockImplementation(function (
    this: ProcessRegistry,
  ) {
    const reservation = reserve.call(this);
    const attach = reservation.attach;
    reservation.attach = (...args) => {
      const tracked = attach(...args);
      const terminate = tracked.terminate.bind(tracked);
      vi.spyOn(tracked, 'terminate').mockImplementation(async () => {
        await terminate().catch(() => {});
        throw new Error(message);
      });
      return tracked;
    };
    return reservation;
  });
}

// 【補足】Windows では子プロセスを起動する前に、macOS/Linux/WSL を案内するエラーで拒否すること。
// process.platform を一時的に書き換えて確認し、finally で必ず元に戻す。
it('rejects Windows before spawning with an actionable platform error', async () => {
  const options = params();
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    await expect(create(options)).rejects.toThrow(
      /POSIX-only.*macOS\/Linux.*WSL/,
    );
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

// These subprocess fixtures require POSIX signals and process-group cleanup.
// これらのサブプロセスを使う fixture は POSIX のシグナルとプロセスグループの後始末を必要とする。
describe.skipIf(process.platform === 'win32')('Codex subagent executor', () => {
  // 【補足】ホストの承認モードを Codex のサンドボックス設定に変換する表のテスト。
  // default/plan/auto → read-only、auto-edit → workspace-write、yolo → danger-full-access。
  // あわせて 1) 承認ポリシーは常に 'never'（Codex 側で人に確認しない） 2) スレッドは ephemeral（保存しない）
  // 3) ホストのモデルを引き継がない 4) 親の CODEX_THREAD_ID を子に渡さない（env が null）
  // 5) タスクにシステムプロンプトが含まれる 6) 完了後に子プロセスが終了している（kill(pid,0) が例外）
  // 7) FINISH イベントが GOAL で出る、を確認する。
  it.each([
    ['default', 'read-only'],
    ['plan', 'read-only'],
    ['auto', 'read-only'],
    ['auto-edit', 'workspace-write'],
    ['yolo', 'danger-full-access'],
  ])(
    'maps %s without inheriting a host model or persisting a thread',
    async (approvalMode, sandbox) => {
      vi.stubEnv('CODEX_THREAD_ID', 'parent-thread');
      const options = { ...params(), approvalMode };
      const finish = vi.fn();
      options.eventEmitter!.on(AgentEventType.FINISH, finish);
      const executor = await create(options);
      await executor.execute(context());
      expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
      const result = JSON.parse(executor.getFinalText());
      expect(result.thread).toEqual({
        cwd: process.cwd(),
        ephemeral: true,
        approvalPolicy: 'never',
        sandbox,
      });
      expect(result.task).toMatchObject({
        threadId: 'thread',
        input: [
          {
            type: 'text',
            text: expect.stringContaining('Inspect this repository.'),
          },
        ],
      });
      expect(result.task.input[0].text).toContain('Check the result.');
      expect(result.env).toBeNull();
      expect(() => process.kill(result.pid, 0)).toThrow();
      expect(finish).toHaveBeenCalledWith(
        expect.objectContaining({ terminateReason: AgentTerminateMode.GOAL }),
      );
    },
  );

  // 【補足】自動メモリのカタログは、システムプロンプトがある場合に限りタスクの後ろに付けること。
  // システムプロンプトが空ならタスク本文だけを送る。
  it('delivers the memory catalog after the task only when a system prompt is sent', async () => {
    const withSystem = params();
    vi.spyOn(withSystem.runtimeContext, 'getAutoMemoryContext').mockReturnValue(
      'CATALOG SENTINEL',
    );
    const withoutSystem = params();
    withoutSystem.promptConfig.systemPrompt = '';
    vi.spyOn(
      withoutSystem.runtimeContext,
      'getAutoMemoryContext',
    ).mockReturnValue('CATALOG SENTINEL');

    const prompts: string[] = [];
    for (const options of [withSystem, withoutSystem]) {
      const executor = await create(options);
      await executor.execute(context());
      prompts.push(JSON.parse(executor.getFinalText()).task.input[0].text);
    }
    const [withCatalog, withoutCatalog] = prompts;

    expect(withCatalog).toContain('Check the result.');
    expect(
      withCatalog?.endsWith('Inspect this repository.\n\nCATALOG SENTINEL'),
    ).toBe(true);
    expect(withoutCatalog).toBe('Inspect this repository.');
  });

  // 【補足】完了通知（turn/completed）と同じバッチ内に空行・不正 JSON・未知のリクエスト・別ターンの通知・
  // 最終回答の上書き・turn/start への返信より先の完了通知などが混ざっていても、すでに確定した回答を
  // 保持して GOAL で終わること。完了後のゴミ出力で成功結果を壊さないための検証。
  it.each([
    'terminal-blank',
    'terminal-invalid',
    'terminal-request',
    'terminal-foreign',
    'terminal-overwrite',
    'terminal-before-reply',
    'terminal-before-reply-notification',
    'terminal-before-reply-blank',
    'terminal-before-reply-junk',
    'terminal-before-reply-nonobject',
  ])(
    'preserves a completed answer with %s output in one batch',
    async (scenario) => {
      const executor = await create(params(scenario));
      await executor.execute(context());
      expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
      expect(JSON.parse(executor.getFinalText()).task.threadId).toBe('thread');
    },
  );

  // 【補足】phase 無しの回答、承認要求を経た回答、最後の行に改行が無い完了通知、完了直後のプロセス終了
  // （1.5MB の大きな回答）でも、最終回答があれば成功（GOAL）として受け入れること。
  it.each(['unphased', 'approval', 'unterminated', 'exit'])(
    'accepts %s completion with a final answer',
    async (scenario) => {
      const executor = await create(params(scenario));
      await executor.execute(context());
      expect(executor.getTerminateMode()).toBe(AgentTerminateMode.GOAL);
      expect(JSON.parse(executor.getFinalText()).task.threadId).toBe('thread');
      if (scenario === 'exit')
        expect(JSON.parse(executor.getFinalText()).padding).toBe(
          'x'.repeat(1_500_000),
        );
    },
  );

  // 【補足】Codex からのファイル変更承認・権限要求・ユーザーへの質問・MCP の elicitation（入力要求）には、
  // 人に聞かずに自動で「拒否」に相当する応答を返すこと（無人実行のため）。expected が返した応答の形。
  it.each([
    ['file-approval', { decision: 'decline' }],
    ['permissions', { permissions: {}, scope: 'turn' }],
    ['question', { answers: {} }],
    ['elicitation', { action: 'decline', content: null, _meta: null }],
  ])('denies %s without human interaction', async (scenario, expected) => {
    const executor = await create(params(scenario));
    await executor.execute(context());
    expect(JSON.parse(executor.getFinalText()).interaction).toEqual(expected);
  });

  // 【補足】Codex が SIGTERM を無視する子孫プロセスを残しても、それを確実に終了させてから完了を
  // 報告すること（ルートと子孫の両方が消えていることを kill(pid, 0) で確認）。
  it('waits for a TERM-resistant descendant before publishing completion', async () => {
    const executor = await create(params('tree'));
    await executor.execute(context());
    const result = JSON.parse(executor.getFinalText());
    expect(typeof result.descendant).toBe('number');
    expect(() => process.kill(result.pid, 0)).toThrow();
    expect(() => process.kill(result.descendant, 0)).toThrow();
  }, 15_000);

  // 【補足】最終回答なし・ターン失敗・別ターンの回答・不正 JSON・永続スレッド・完了前の切断・
  // 不正なプロトコルオブジェクト・未対応のリクエストなどは、成功として公開せずに ERROR で失敗させること。
  // 失敗理由は例外メッセージと finalText の両方に含まれる。
  it.each([
    ['missing-answer', /without a final answer/],
    ['failed', /status failed/],
    ['wrong-turn', /another turn/],
    ['bad-json', /JSON/],
    ['durable', /ephemeral/],
    ['close', /closed before completion/],
    ['missing-reply', /closed before completion/],
    ['terminal-before-reply-invalid', /another turn/],
    ['terminal-before-reply-null-result', /invalid protocol object/],
    ['unknown-request', /unsupported interaction/],
  ])('fails %s instead of publishing success', async (scenario, error) => {
    const executor = await create(params(scenario));
    await expect(executor.execute(context())).rejects.toThrow(error);
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
    expect(executor.getFinalText()).toMatch(error);
  });

  // 【補足】実行ファイルが無ければ「Install Codex」と案内するエラーになること。
  it('reports a missing executable', async () => {
    const options = params();
    options.spec.command = '/nonexistent/qwen-codex-fixture';
    const executor = await create(options);
    await expect(executor.execute(context())).rejects.toThrow(/Install Codex/);
  });

  // 【補足】開始時点で中断済み、または dispose 済みなら、子プロセスを起動せずに CANCELLED で終わること
  // （存在しないコマンドを指定しているので、起動しようとすればエラーになる）。
  it('does not spawn after cancellation or disposal', async () => {
    const options = params();
    options.spec.command = '/nonexistent/qwen-codex-fixture';
    const executor = await create(options);
    await executor.execute(context(), AbortSignal.abort());
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.CANCELLED);
    const disposed = await create(options);
    await disposed.dispose?.();
    await disposed.execute(context());
    expect(disposed.getTerminateMode()).toBe(AgentTerminateMode.CANCELLED);
  });

  // 【補足】初期化中に応答しない Codex を、200ms 後の中断でキャンセルし、後始末を待ってから CANCELLED で終わること。
  it('cancels an active initialization and awaits cleanup', async () => {
    const executor = await create(params('init-hang'));
    const abort = new AbortController();
    const execution = executor.execute(context(), abort.signal);
    setTimeout(() => abort.abort(), 200);
    await execution;
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.CANCELLED);
  });

  // 【補足】max_time_minutes（約 300ms）を超えたら TIMEOUT にし、時間切れのメッセージを返すこと。
  it('bounds execution time', async () => {
    const options = params('hold');
    options.runConfig = { max_time_minutes: 0.005 };
    const executor = await create(options);
    await executor.execute(context());
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.TIMEOUT);
    expect(executor.getFinalText()).toContain('exceeded its time limit');
  });

  // 【補足】キャンセル後の後始末（SIGTERM → 終了待ち）に時間がかかっても、元の結果を保持すること。
  // fixture は準備完了・SIGTERM 受信を ready ファイルに書くので、vi.waitFor でそれを待ってから中断する。
  // - slow-hold: 中断 → CANCELLED
  // - slow-error: 不正 JSON による ERROR が先に確定しているので ERROR のまま
  // - slow-finish: 回答済みなら CANCELLED でも回答本文を保持し ROUND_TEXT を出す
  // いずれも後始末の間に時間切れ扱い（'time limit'）へ変わってはならない。
  it.each(['slow-hold', 'slow-error', 'slow-finish'])(
    'preserves the original outcome during %s cleanup',
    async (scenario) => {
      const directory = await mkdtemp(join(tmpdir(), 'codex-cleanup-'));
      const ready = join(directory, 'ready');
      const options = params(scenario);
      options.spec.args!.push(ready);
      options.runConfig = { max_time_minutes: 0.02 };
      const executor = await create(options);
      const roundText = vi.fn();
      options.eventEmitter!.on(AgentEventType.ROUND_TEXT, roundText);
      const abort = new AbortController();
      const execution = executor.execute(context(), abort.signal);
      const settled = execution.then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        await vi.waitFor(() => {
          expect(existsSync(ready)).toBe(true);
          if (scenario !== 'slow-hold')
            expect(readFileSync(ready, 'utf8')).toBe('cleaning');
        });
        abort.abort();
        const error = await settled;
        if (scenario !== 'slow-error') {
          expect(error).toBeUndefined();
          expect(executor.getTerminateMode()).toBe(
            AgentTerminateMode.CANCELLED,
          );
          if (scenario === 'slow-finish') {
            const result = JSON.parse(executor.getFinalText());
            expect(result.task.threadId).toBe('thread');
            expect(() => process.kill(result.pid, 0)).toThrow();
            expect(roundText).toHaveBeenCalledWith(
              expect.objectContaining({ text: executor.getFinalText() }),
            );
          }
        } else {
          expect(error).toBeInstanceOf(Error);
          expect(executor.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
          expect(executor.getFinalText()).toMatch(/JSON/);
        }
        expect(executor.getFinalText()).not.toContain('time limit');
      } finally {
        await executor.dispose?.();
        await rm(directory, { recursive: true, force: true });
      }
    },
    15_000,
  );

  // 【補足】後始末で「プロセスツリーが消えたことを証明できない」（スナップショット競合）エラーが出ても、
  // ERROR イベントで報告するだけで、元の結果（GOAL / CANCELLED）を置き換えないこと。
  it.each(['normal', 'hold'])(
    'reports an unproven initial snapshot without replacing the %s outcome',
    async (scenario) => {
      injectCleanupError(
        'ACP child pid=1 exited before its initial process-tree snapshot completed',
      );
      const options = params(scenario);
      const onError = vi.fn();
      options.eventEmitter!.on(AgentEventType.ERROR, onError);
      const executor = await create(options);
      const abort = new AbortController();
      const execution = executor.execute(context(), abort.signal);
      if (scenario === 'hold') setTimeout(() => abort.abort(), 200);
      await execution;
      expect(executor.getTerminateMode()).toBe(
        scenario === 'normal'
          ? AgentTerminateMode.GOAL
          : AgentTerminateMode.CANCELLED,
      );
      if (scenario === 'normal')
        expect(JSON.parse(executor.getFinalText()).task.threadId).toBe(
          'thread',
        );
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.stringContaining('process tree not proven gone'),
        }),
      );
    },
  );

  // 【補足】本物の後始末失敗（子孫が残っている可能性あり）は再スローして ERROR にすること。
  // ただし完了済みの回答は失われないよう、finalText の 'Completed Codex answer:' 以降に残す。
  it.each([
    'process-tree snapshot failed: unavailable ps',
    'process-tree snapshot exceeded 256 processes or depth 8',
    'did not exit with its owned process groups within 10000ms (surviving pgids=1)',
  ])('propagates a genuine cleanup failure: %s', async (message) => {
    injectCleanupError(`ACP child pid=1 ${message}`);
    const executor = await create();
    await expect(executor.execute(context())).rejects.toThrow(message);
    expect(executor.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
    const [, answer] = executor
      .getFinalText()
      .split('\n\nCompleted Codex answer:\n');
    expect(JSON.parse(answer).task.threadId).toBe('thread');
  });

  // 【補足】キャンセル/タイムアウトの最中に本物の後始末失敗が起きても、終了モードは CANCELLED/TIMEOUT を
  // 保ち、finalText に終了理由と後始末失敗の詳細の両方を含めること。
  it.each([AgentTerminateMode.CANCELLED, AgentTerminateMode.TIMEOUT])(
    'retains %s with genuine cleanup failure details',
    async (mode) => {
      const message = 'process-tree snapshot exceeded 256 processes or depth 8';
      injectCleanupError(`ACP child pid=1 ${message}`);
      const options = params('hold');
      if (mode === AgentTerminateMode.TIMEOUT) {
        options.runConfig = { max_time_minutes: 0.005 };
      }
      const finish = vi.fn();
      options.eventEmitter!.on(AgentEventType.FINISH, finish);
      const executor = await create(options);
      const abort = new AbortController();
      const execution = executor.execute(context(), abort.signal);
      if (mode === AgentTerminateMode.CANCELLED) {
        setTimeout(() => abort.abort(), 200);
      }
      await execution;
      expect(executor.getTerminateMode()).toBe(mode);
      expect(finish).toHaveBeenCalledWith(
        expect.objectContaining({ terminateReason: mode }),
      );
      expect(executor.getFinalText()).toContain(
        mode === AgentTerminateMode.CANCELLED
          ? 'Codex task cancelled.'
          : 'Codex task exceeded its time limit.',
      );
      expect(executor.getFinalText()).toContain(
        `Codex cleanup failed: ACP child pid=1 ${message}`,
      );
    },
  );

  // 【補足】ルートプロセスが終了しても、切り離された孫プロセスが stdout のパイプを握ったままだと EOF が来ない。
  // その場合でも出力の読み切り（draining）を時間で打ち切り、'exited before completion' で失敗すること。
  // finally では、孫プロセスが残っていれば SIGKILL で掃除する（既に消えていれば ESRCH で問題なし）。
  it('bounds output draining when an exited root leaves an open pipe', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'codex-held-pipe-'));
    const pidFile = join(directory, 'pid');
    const options = params('exit-held-pipe');
    options.spec.args!.push(pidFile);
    const executor = await create(options);
    try {
      await expect(executor.execute(context())).rejects.toThrow(
        /exited before completion/,
      );
      expect(executor.getTerminateMode()).toBe(AgentTerminateMode.ERROR);
    } finally {
      await executor.dispose?.();
      if (existsSync(pidFile)) {
        try {
          process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL');
        } catch (error) {
          expect((error as NodeJS.ErrnoException).code).toBe('ESRCH');
        }
      }
      await rm(directory, { recursive: true, force: true });
    }
  }, 25_000);

  // 【補足】max_time_minutes が無くても、初期化には独自のタイムアウトがあり、無限に待たないこと。
  it('bounds initialization even without a configured task limit', async () => {
    const executor = await create(params('init-hang'));
    await expect(executor.execute(context())).rejects.toThrow(
      /initialization timed out/,
    );
  }, 15_000);

  // 【補足】Codex executor は one-shot なので、2 回目の execute()・継続入力・外部メッセージプロバイダー登録・
  // 会話履歴の引き継ぎ（initial_messages_override）をすべて拒否すること。
  it('rejects continuation and history import', async () => {
    const executor = await create();
    await executor.execute(context());
    await expect(executor.execute(context())).rejects.toThrow(/one-shot/);
    await expect(executor.executeExternalInputs(['continue'])).rejects.toThrow(
      /one-shot/,
    );
    expect(() => executor.setExternalMessageProvider(() => [])).toThrow(
      /one-shot/,
    );
    const imported = await create();
    const state = context();
    state.set('initial_messages_override', []);
    await expect(imported.execute(state)).rejects.toThrow(
      /conversation history/,
    );
  });

  // 【補足】未知の承認モードや、信頼されていないワークスペースでは起動前に拒否すること
  // （Codex に書き込み権限を与えうるため、信頼済みフォルダーに限定するセキュリティ上の制約）。
  it('rejects unsupported approval modes and untrusted workspaces before spawning', async () => {
    await expect(
      create({ ...params(), approvalMode: 'invalid' }),
    ).rejects.toThrow(/approval mode/);
    const options = params();
    vi.mocked(options.runtimeContext.isTrustedFolder).mockReturnValue(false);
    await expect(create(options)).rejects.toThrow(/trusted workspace/);
  });
});
