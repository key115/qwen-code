/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { sanitizeChildEnv } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  AgentEventEmitter,
  AgentEventType,
  AgentTerminateMode,
  renderSubagentSystemPrompt,
  type AgentExternalInput,
  type AgentStatsSummary,
  type ContextState,
  type ExternalAgentExecutor,
  type ExternalAgentExecutorParams,
  type SubagentExecutor,
  type SubagentExecutorCore,
} from '@qwen-code/qwen-code-core/subagentRuntime';
import {
  assertExternalAgentSpawnPlatformSupported,
  isExpectedExternalAgentCleanupExit,
  isUnprovenExternalAgentTreeExit,
} from './acp-subagent-executor.js';

// 【補足】このファイルの役割: サブエージェント（Agent ツールで委譲されるタスク）を、
// 外部の OpenAI Codex CLI に実行させるための executor。定義の executor 指定が kind: 'codex' のとき使われる。
// - `codex app-server --stdio` を子プロセスとして起動し、stdin/stdout 上の改行区切り JSON（JSON-RPC 風）で通信する
// - 1 回の委譲 = 1 スレッド・1 ターンの使い捨て（one-shot）。追加メッセージや再開（resume）はできない
// - Codex からの承認要求・ユーザー入力要求には、無人実行として自動で「拒否」を返す
// 生成経路: packages/cli/src/config/config.ts の config.setExternalAgentExecutor() で、
// spec.kind === 'codex' のときだけこのモジュールを動的 import し codexExternalAgentExecutor.create() を呼ぶ。
// 実際の呼び出し元は packages/core/src/subagents/subagent-manager.ts（getExternalAgentExecutor().create()）。
// ACP 版の executor（./acp-subagent-executor.ts）とプラットフォーム判定・後片付けの判定関数を共有する。
const debugLogger = createDebugLogger('EXTERNAL_AGENT');
type JsonObject = Record<string, unknown>;
// 【補足】キャンセルまたは時間切れによる中断を表す専用例外。mode で終了理由（CANCELLED / TIMEOUT）を運ぶ。
// 通常のエラー（ERROR 扱いで呼び出し元に再スロー）と区別し、中断は例外を投げずに終了状態として報告するために使う。
// `readonly mode` はコンストラクター引数にアクセス修飾子を付けた「パラメータプロパティ」で、
// 同名のフィールド宣言と代入を一度に行う（Java でいうフィールド＋コンストラクター代入の省略記法）。
class CodexInterruption extends Error {
  constructor(
    readonly mode: AgentTerminateMode.CANCELLED | AgentTerminateMode.TIMEOUT,
  ) {
    super(
      mode === AgentTerminateMode.TIMEOUT
        ? 'Codex task exceeded its time limit.'
        : 'Codex task cancelled.',
    );
  }
}

// 【補足】外部プロセスから来た値を検証するヘルパー。object() はプレーンなオブジェクトであること、
// id() は空でない文字列であることを確認し、違えばプロトコル違反として例外を投げる。
// unknown 型の値は検証しないと使えない（Java の Object より厳しい）ため、ここで型を確定させる。
function object(value: unknown): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Codex returned an invalid protocol object.');
  }
  return value as JsonObject;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !value) {
    throw new Error('Codex returned an invalid thread or turn ID.');
  }
  return value;
}

// 【補足】Codex app-server を 1 回起動してプロンプトを 1 ターン実行し、最終回答の文字列を返す。
// 処理の流れ:
//   1. 環境変数を整理して子プロセスを起動し、ProcessRegistry にプロセスツリーごと登録する
//   2. initialize → initialized → thread/start（ephemeral＝保存しないスレッド）→ turn/start の順にリクエストを送る
//   3. stdout の通知（turn/completed、item/completed）を受けて最終回答を集め、ターン完了を待つ
//   4. 途中で Codex から来る承認要求などには自動で拒否を返す
//   5. 成功・失敗・中断のいずれでも finally でタイマー・リスナーを解除し、プロセスツリーを終了させる
// 中断（AbortSignal）や時間切れは CodexInterruption、その他の異常は Error として reject される。
// sandbox は Codex のサンドボックス指定（'read-only' / 'workspace-write' / 'danger-full-access'）。
async function runCodex(
  params: ExternalAgentExecutorParams,
  prompt: string,
  sandbox: string,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) throw new CodexInterruption(AgentTerminateMode.CANCELLED);
  // 【補足】子プロセスに渡す環境変数。sanitizeChildEnv()（packages/core/src/utils/sanitize-child-env.ts）で
  // qwen-code 内部用の機密環境変数を除いたうえで、
  // Codex のスレッド ID、Claude Code 実行中を示す変数、NODE_OPTIONS（親の Node 設定）を引き継がないよう削除する。
  // 引き継ぐと Codex が自分を入れ子実行と誤認したり、親のデバッグ設定などが混入したりするため【推測】。
  const env = sanitizeChildEnv(process.env);
  delete env['CODEX_THREAD_ID'];
  delete env['CLAUDECODE'];
  delete env['NODE_OPTIONS'];
  const child = spawn(
    params.spec.command,
    params.spec.args ?? ['app-server', '--stdio'],
    {
      cwd: params.runtimeContext.getTargetDir(),
      env,
      stdio: 'pipe',
      detached: process.platform !== 'win32',
      windowsHide: true,
    },
  );
  // 【補足】detached: true（POSIX）で子を新しいプロセスグループのリーダーにする。
  // ProcessRegistry（@qwen-code/acp-bridge）に ownsProcessTree: true で登録しておくと、
  // 後で terminate() したとき子だけでなくその子孫（Codex が起動したシェルや MCP サーバー等）もまとめて終了させられる。
  const tracked = new ProcessRegistry().reserve().attach(child, {
    ownsProcessTree: true,
  });
  // 【補足】stderr は読まずに捨てる（resume() で流しておかないとパイプが詰まり子プロセスが止まりうる）。
  // stdout は readline で 1 行ずつ（1 行 = 1 JSON フレーム）読む。
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  // 【補足】自分が送ったリクエストの応答待ち表。キーはリクエスト ID、値は Promise の resolve/reject。
  // 応答フレームを受け取ったら ID で引いて対応する Promise を完了させる（JSON-RPC の対応付け）。
  const pending = new Map<
    number,
    { resolve: (result: JsonObject) => void; reject: (error: Error) => void }
  >();
  let sequence = 0;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let finalAnswer: string | undefined;
  let unphasedAnswer: string | undefined;
  let terminal = false;
  let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;
  // 【補足】状態変数: finalAnswer は phase が 'final_answer' の応答、unphasedAnswer は phase の無い応答
  // （phase を付けない Codex 向けの予備【推測】）。terminal は turn/completed を受け取りターンが終わったことを表す。
  // 次の 2 つは「外から resolve/reject できる Promise」（Deferred パターン）。
  // - failure: どこかで fail() が呼ばれると reject される。run() と Promise.race して異常を即座に伝える
  // - completed: turn/completed 通知で resolve される
  // `let fail!:` の `!` は「代入は Promise のコンストラクター内で必ず行われる」とコンパイラーに伝える
  // 確定代入アサーション（definite assignment assertion）。
  let fail!: (error: Error) => void;
  const failure = new Promise<never>((_resolve, reject) => {
    fail = reject;
  });
  let complete!: (turn: JsonObject) => void;
  const completed = new Promise<JsonObject>((resolve) => {
    complete = resolve;
  });
  // 【補足】write: フレームを 1 行の JSON として stdin に書く。
  // request: 連番 ID を振ってリクエストを送り、応答を待つ Promise を返す。
  // abort: 中断シグナル受信時、ターン実行中なら turn/interrupt を送り（失敗は無視）、CANCELLED で失敗させる。
  const write = (frame: JsonObject) => {
    child.stdin.write(`${JSON.stringify(frame)}\n`);
  };
  const request = (
    method: string,
    parameters: JsonObject,
  ): Promise<JsonObject> => {
    const requestId = ++sequence;
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      write({ id: requestId, method, params: parameters });
    });
  };
  const abort = () => {
    if (threadId && turnId) {
      void request('turn/interrupt', { threadId, turnId }).catch(() => {});
    }
    fail(new CodexInterruption(AgentTerminateMode.CANCELLED));
  };
  signal.addEventListener('abort', abort, { once: true });
  // 【補足】起動失敗（ENOENT＝コマンドが PATH に無い等）を分かりやすいメッセージに変換して失敗させる。
  child.once('error', (error: NodeJS.ErrnoException) => {
    fail(
      new Error(
        error.code === 'ENOENT'
          ? `Cannot start ${params.spec.command}. Install Codex and make it available on PATH.`
          : `Cannot start Codex: ${error.code ?? 'process error'}`,
      ),
    );
  });
  const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) => {
    // Drain buffered output, but do not wait forever on a descendant's pipe.
    // バッファに残った出力は読み切らせるが、子孫プロセスがパイプを握り続ける場合に備えて永遠には待たない。
    // 【補足】プロセス終了直後はまだ stdout に未処理の行（turn/completed など）が残っている可能性があるため、
    // 即座に失敗にはせず 10 秒の猶予を置く。その間に正常完了すれば finally でこのタイマーは解除される。
    exitDrainTimer = setTimeout(
      () =>
        fail(
          new Error(`Codex exited before completion (${exitSignal ?? code}).`),
        ),
      10_000,
    );
  };
  child.once('exit', onExit);
  child.stdin.on('error', () => fail(new Error('Codex input stream closed.')));
  child.stdout.on('error', () =>
    fail(new Error('Codex output stream failed.')),
  );
  // 【補足】通知に含まれるターン ID を記録し、別のターンの ID が来たらプロトコル違反として扱う
  // （この executor は 1 ターンしか実行しないため）。
  const associateTurn = (value: unknown) => {
    const observed = id(value);
    if (turnId && observed !== turnId)
      throw new Error('Codex returned another turn.');
    turnId = observed;
  };
  // 【補足】stdout の 1 行ごとの処理。フレームは次の 3 種類に分かれる:
  //   A. method が無い → 自分が送ったリクエストへの応答。pending から取り出して resolve/reject する
  //   B. method と id がある → Codex からのリクエスト（承認・入力要求など）。無人実行として自動応答する
  //   C. method だけ → 通知。対象スレッドのものだけを見て、ターン完了・最終回答を拾う
  // ターン完了（terminal）後は、未応答のリクエストへの応答以外は無視する。
  // ハンドラー内の例外はすべて fail() に渡し、runCodex 全体を失敗させる。
  lines.on('line', (line) => {
    if (terminal && pending.size === 0) return;
    try {
      let frame: JsonObject;
      try {
        frame = object(JSON.parse(line));
      } catch (error) {
        if (terminal) return;
        throw error;
      }
      if (typeof frame['method'] !== 'string') {
        const reply = pending.get(frame['id'] as number);
        if (!reply) return;
        pending.delete(frame['id'] as number);
        if (frame['error'])
          reply.reject(new Error('Codex rejected an app-server request.'));
        else reply.resolve(object(frame['result']));
        return;
      }
      if (terminal) return;
      const method = frame['method'];
      const parameters = object(frame['params'] ?? {});
      if (frame['id'] !== undefined) {
        let result: JsonObject;
        switch (method) {
          case 'item/commandExecution/requestApproval':
          case 'item/fileChange/requestApproval': {
            // 【補足】コマンド実行・ファイル変更の承認要求。人に確認できないため、提示された選択肢から
            // 'decline'（拒否）→ 'cancel' の順で選ぶ。選択肢の一覧が無ければ 'decline' を返す。
            // どちらも無い（無人で拒否できない）場合はプロトコル上安全に応えられないので失敗させる。
            // approvalPolicy: 'never' で起動しているため、通常は要求自体が来ない想定【推測】。
            const available = parameters['availableDecisions'];
            const decision = Array.isArray(available)
              ? available.includes('decline')
                ? 'decline'
                : available.includes('cancel')
                  ? 'cancel'
                  : undefined
              : 'decline';
            if (!decision)
              throw new Error('Codex offered no unattended rejection.');
            result = { decision };
            break;
          }
          // 【補足】権限追加の要求には「何も付与しない」、ユーザー入力要求には「回答なし」、
          // MCP サーバーの elicitation（ユーザーへの問い合わせ）には「辞退」を返す。
          // それ以外の未知の要求は JSON-RPC の Method not found（-32601）で応答したうえで失敗させる。
          case 'item/permissions/requestApproval':
            result = { permissions: {}, scope: 'turn' };
            break;
          case 'item/tool/requestUserInput':
            result = { answers: {} };
            break;
          case 'mcpServer/elicitation/request':
            result = { action: 'decline', content: null, _meta: null };
            break;
          default:
            write({
              id: frame['id'],
              error: {
                code: -32601,
                message: 'Unsupported unattended request.',
              },
            });
            throw new Error(
              `Codex requested unsupported interaction: ${method}`,
            );
        }
        write({ id: frame['id'], result });
        return;
      }
      // 【補足】ここから通知の処理。自分のスレッド以外の通知は無視する。
      // turn/completed でターン終了を記録して completed を resolve し、
      // item/completed のうち agentMessage（エージェントの発言）から回答テキストを拾う。
      if (!threadId || parameters['threadId'] !== threadId) return;
      if (method === 'turn/started' || method === 'turn/completed') {
        const turn = object(parameters['turn']);
        associateTurn(turn['id']);
        if (method === 'turn/completed') {
          terminal = true;
          complete(turn);
        }
      } else if (method === 'item/completed') {
        associateTurn(parameters['turnId']);
        const item = object(parameters['item']);
        if (item['type'] !== 'agentMessage') return;
        if (typeof item['text'] !== 'string')
          throw new Error('Codex returned an invalid message.');
        if (item['phase'] === 'final_answer') finalAnswer = item['text'];
        else if (item['phase'] == null) unphasedAnswer = item['text'];
      }
    } catch (error) {
      fail(
        error instanceof Error
          ? error
          : new Error('Invalid Codex protocol frame.'),
      );
    }
  });
  // 【補足】stdout が閉じたのにターンが終わっていない、または応答待ちが残っていれば異常終了とみなす。
  lines.on('close', () => {
    if (!terminal || pending.size > 0)
      fail(new Error('Codex protocol closed before completion.'));
  });
  // 【補足】タイマーは 2 種類。initTimer は初期化（スレッド作成まで）が 10 秒以内に終わらなければ失敗させる。
  // executionTimer は定義の max_time_minutes（実行時間の上限）を超えたら TIMEOUT で中断する。未指定なら上限なし。
  const initTimer = setTimeout(
    () => fail(new Error('Codex initialization timed out.')),
    10_000,
  );
  const minutes = params.runConfig.max_time_minutes;
  const executionTimer =
    minutes === undefined
      ? undefined
      : setTimeout(
          () => fail(new CodexInterruption(AgentTerminateMode.TIMEOUT)),
          minutes * 60_000,
        );
  // 【補足】正常系の手順。initialize のハンドシェイク後、approvalPolicy: 'never'（承認を求めない）と
  // ephemeral: true（スレッドを保存しない）でスレッドを作る。ephemeral にならなかった場合は安全側に倒して失敗させる。
  // turn/start でプロンプトを送り、completed（turn/completed 通知）を待って最終回答を返す。
  const run = async () => {
    await request('initialize', {
      clientInfo: { name: 'qwen-code', version: '1.0.0' },
      capabilities: { experimentalApi: false },
    });
    write({ method: 'initialized' });
    const started = await request('thread/start', {
      cwd: params.runtimeContext.getTargetDir(),
      ephemeral: true,
      approvalPolicy: 'never',
      sandbox,
    });
    const thread = object(started['thread']);
    threadId = id(thread['id']);
    if (thread['ephemeral'] !== true)
      throw new Error('Codex did not create an ephemeral thread.');
    clearTimeout(initTimer);
    const startedTurn = await request('turn/start', {
      threadId,
      input: [{ type: 'text', text: prompt, text_elements: [] }],
    });
    associateTurn(object(startedTurn['turn'])['id']);
    const turn = await completed;
    if (turn['status'] !== 'completed')
      throw new Error(
        `Codex turn ended with status ${String(turn['status'])}.`,
      );
    const answer = finalAnswer ?? unphasedAnswer;
    if (!answer?.trim())
      throw new Error('Codex completed without a final answer.');
    return answer;
  };
  let completedAnswer: string | undefined;
  let interruption: CodexInterruption | undefined;
  // 【補足】run() と failure を Promise.race で競争させる。どこかで fail() が呼ばれれば
  // （プロセス異常終了・タイムアウト・中断・プロトコル違反）run() の完了を待たずに即座に失敗となる。
  // finally では成否にかかわらず後片付けを行い、最後にプロセスツリーを終了させる。
  // 後片付けの失敗は分類して扱う:
  //   - ツリーの消滅を証明できなかった場合 → 警告ログと ERROR イベントで報告するだけ（例外にしない）
  //   - 想定どおりの終了（終了時の異常終了コード等）→ 無視
  //   - それ以外 → 中断中なら中断例外にメッセージを追記して投げ直し、そうでなければ
  //     完了済みの回答があれば添えて「後片付け失敗」として例外を投げる
  try {
    completedAnswer = await Promise.race([run(), failure]);
    return completedAnswer;
  } catch (error) {
    if (error instanceof CodexInterruption) interruption = error;
    throw error;
  } finally {
    clearTimeout(initTimer);
    clearTimeout(executionTimer);
    clearTimeout(exitDrainTimer);
    child.removeListener('exit', onExit);
    signal.removeEventListener('abort', abort);
    lines.close();
    for (const reply of pending.values())
      reply.reject(new Error('Codex connection closed.'));
    pending.clear();
    await tracked
      .terminate()
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        if (isUnprovenExternalAgentTreeExit(error)) {
          const diagnostic = `Codex process tree not proven gone after cleanup: ${detail}`;
          debugLogger.warn(diagnostic);
          if (params.eventEmitter?.rawListeners(AgentEventType.ERROR).length) {
            params.eventEmitter.emit(AgentEventType.ERROR, {
              subagentId: params.subagentId ?? params.name,
              error: diagnostic,
              timestamp: Date.now(),
            });
          }
        } else if (!isExpectedExternalAgentCleanupExit(error)) {
          if (interruption) {
            interruption.message += `\n\nCodex cleanup failed: ${detail}`;
            throw interruption;
          }
          throw new Error(
            `Codex cleanup failed: ${detail}` +
              (completedAnswer === undefined
                ? ''
                : `\n\nCompleted Codex answer:\n${completedAnswer}`),
          );
        }
      })
      .finally(() => {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      });
  }
}

// 【補足】SubagentExecutor インターフェース（packages/core/src/agents/runtime/subagent-executor.ts）の Codex 実装。
// core 側のサブエージェント実行基盤からは、通常の（プロセス内の）サブエージェントと同じように扱われ、
// START / ROUND_TEXT / FINISH などのイベントを AgentEventEmitter 経由で UI・記録へ流す。
// Codex は 1 回きりの実行なので、継続入力（executeExternalInputs / setExternalMessageProvider）は拒否する。
// トークン数・ツール呼び出し数などの統計は 0 で報告する（Codex から取得していないため【推測】）。
class CodexSubagentExecutor implements SubagentExecutor {
  readonly continuationBlockedReason =
    'Codex agents are one-shot: start a new Agent task instead of sending messages or resuming.';
  private readonly controller = new AbortController();
  private readonly emitter: AgentEventEmitter;
  private readonly core: SubagentExecutorCore;
  private readonly sandbox: string;
  private execution?: Promise<void>;
  private finalText = '';
  private terminateMode = AgentTerminateMode.ERROR;
  private durationMs = 0;

  // 【補足】コンストラクターで実行前の検証を行う（不正なら例外で生成自体を失敗させる）:
  // - Windows 非対応、kind が 'codex' であること、信頼済みワークスペース（trusted folder）であること
  // - max_turns は非対応。max_time_minutes は正の有限値で、Node のタイマー上限（約 24.8 日 = 2^31-1 ms）以内
  // - 親セッションの承認モード（approvalMode）を Codex のサンドボックスに対応付ける:
  //   default / plan / auto → read-only、auto-edit → workspace-write、yolo → danger-full-access
  //   （親より強い権限を Codex に与えないための対応表）
  constructor(private readonly params: ExternalAgentExecutorParams) {
    assertExternalAgentSpawnPlatformSupported();
    if (params.spec.kind !== 'codex')
      throw new Error('Expected a Codex executor.');
    if (!params.runtimeContext.isTrustedFolder())
      throw new Error('Codex agents require a trusted workspace.');
    const minutes = params.runConfig.max_time_minutes;
    if (
      params.runConfig.max_turns !== undefined ||
      (minutes !== undefined &&
        (!Number.isFinite(minutes) ||
          minutes <= 0 ||
          minutes * 60_000 > 2_147_483_647))
    ) {
      throw new Error(
        'Codex requires a valid time limit and does not support max_turns.',
      );
    }
    switch (params.approvalMode ?? 'default') {
      case 'default':
      case 'plan':
      case 'auto':
        this.sandbox = 'read-only';
        break;
      case 'auto-edit':
        this.sandbox = 'workspace-write';
        break;
      case 'yolo':
        this.sandbox = 'danger-full-access';
        break;
      default:
        throw new Error(
          `Codex does not support approval mode ${params.approvalMode}.`,
        );
    }
    this.emitter = params.eventEmitter ?? new AgentEventEmitter();
    this.core = {
      getEventEmitter: () => this.emitter,
      modelConfig: { model: 'external-codex:codex' },
    };
  }

  // 【補足】実行開始。2 回目以降の呼び出しは one-shot 制約により拒否する。
  // 実行中の Promise は this.execution に保持し、dispose() で完了を待つのに使う。
  execute(context: ContextState, signal?: AbortSignal): Promise<void> {
    if (this.execution)
      return Promise.reject(new Error(this.continuationBlockedReason));
    this.execution = this.run(context, signal);
    return this.execution;
  }

  private async run(
    context: ContextState,
    signal?: AbortSignal,
  ): Promise<void> {
    // 【補足】外部から渡された signal の中断を、内部の AbortController に中継する。
    // 内部コントローラーは dispose() からも中断できるため、2 つの中断要因を 1 つの signal にまとめられる。
    // 処理: START イベント送出 → システムプロンプトの描画 → runCodex() → 終了状態の決定。
    // finally で必ず ROUND_TEXT（最終テキスト）と FINISH（統計付きの終了）イベントを送出する。
    // 中断（CodexInterruption）は例外にせず終了状態として報告し、それ以外のエラーは再スローする。
    const start = Date.now();
    const subagentId = this.params.subagentId ?? this.params.name;
    const abort = () => this.controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    try {
      if (this.controller.signal.aborted)
        throw new CodexInterruption(AgentTerminateMode.CANCELLED);
      if (context.get('initial_messages_override') !== undefined)
        throw new Error('Codex agents cannot import conversation history.');
      this.emitter.emit(AgentEventType.START, {
        subagentId,
        name: this.params.name,
        model: this.core.modelConfig.model,
        tools: [],
        timestamp: Date.now(),
      });
      const system = renderSubagentSystemPrompt(
        this.params.promptConfig,
        context,
        this.params.runtimeContext,
      );
      const task = String(context.get('task_prompt') ?? 'Get Started!');
      this.finalText = await runCodex(
        { ...this.params, eventEmitter: this.emitter },
        // The rendered memory policy promises the legacy catalog at the
        // request tail, which only LlmChat appends; deliver it here.
        // 描画済みのメモリーポリシーは「リクエスト末尾に従来のカタログが付く」ことを前提にしているが、
        // それを付け足すのは LlmChat だけなので、ここで自前で付ける。
        // 【補足】Codex は LlmChat（qwen-code 内蔵の LLM 通信層）を通らないため、
        // システムプロンプト・タスク・自動メモリーのコンテキストを 1 つのテキストに連結して送る。
        [
          system,
          task,
          system ? this.params.runtimeContext.getAutoMemoryContext() : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
        this.sandbox,
        this.controller.signal,
      );
      this.terminateMode = this.controller.signal.aborted
        ? AgentTerminateMode.CANCELLED
        : AgentTerminateMode.GOAL;
    } catch (error) {
      this.terminateMode =
        error instanceof CodexInterruption
          ? error.mode
          : AgentTerminateMode.ERROR;
      this.finalText = error instanceof Error ? error.message : String(error);
      if (!(error instanceof CodexInterruption)) throw error;
    } finally {
      signal?.removeEventListener('abort', abort);
      this.durationMs = Date.now() - start;
      this.emitter.emit(AgentEventType.ROUND_TEXT, {
        subagentId,
        round: 1,
        text: this.finalText,
        thoughtText: '',
        timestamp: Date.now(),
      });
      this.emitter.emit(AgentEventType.FINISH, {
        subagentId,
        terminateReason: this.terminateMode,
        rounds: 1,
        totalDurationMs: this.durationMs,
        totalToolCalls: 0,
        successfulToolCalls: 0,
        failedToolCalls: 0,
        timestamp: Date.now(),
      });
    }
  }

  async executeExternalInputs(inputs: AgentExternalInput[]): Promise<void> {
    if (inputs.length) throw new Error(this.continuationBlockedReason);
  }
  setExternalMessageProvider(): void {
    throw new Error(this.continuationBlockedReason);
  }
  getFinalText(): string {
    return this.finalText;
  }
  getTerminateMode(): AgentTerminateMode {
    return this.terminateMode;
  }
  getCore(): SubagentExecutorCore {
    return this.core;
  }
  getExecutionSummary(): AgentStatsSummary {
    return {
      rounds: this.execution ? 1 : 0,
      totalDurationMs: this.durationMs,
      totalToolCalls: 0,
      successfulToolCalls: 0,
      failedToolCalls: 0,
      successRate: 0,
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      toolUsage: [],
    };
  }
  // 【補足】破棄: 実行中なら中断し、実行の終了（プロセスの後片付けを含む）を待つ。エラーは無視する。
  async dispose(): Promise<void> {
    this.controller.abort();
    await this.execution?.catch(() => {});
  }
}

// 【補足】外部に公開するファクトリー。config.ts の setExternalAgentExecutor() から動的 import 経由で使われる。
export const codexExternalAgentExecutor: ExternalAgentExecutor = {
  create: async (params) => new CodexSubagentExecutor(params),
};
