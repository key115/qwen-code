/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode の「セル（cell）」= 実行中スクリプト 1 本の寿命を管理する。
// - CodeMode ツールはスクリプトを起動すると最長 yield_time_ms だけ待って途中経過を返し、
//   続きは CodeModeWait ツールでポーリングする。その間スクリプトを生かしておく入れ物がセル。
// - セルは出力・画像・フック出力を蓄積し、ポーリングのたびに「前回以降の差分」だけを返す。
// - セルが生きている間は、そのエージェントの他のツール実行をアドミッションガード
//   （admission guard）で拒否し、ツール実行の所有権を握る。
// - 主な呼び出し元: session.ts の createCodeModeCell()（生成）、tools/code-mode.ts の
//   execute() / pollCell()（start / poll / retire / deliverHooks）、result.ts（callReceipt）。
import { randomUUID } from 'node:crypto';
import type { ScriptCallSummary, ScriptImage, ScriptResult } from './types.js';
import type { CodeModeSummary } from './host.js';
import type {
  QueryLifecycle,
  ToolAdmissionGuard,
  ToolUseContext,
} from '../tools/tool-types.js';
import {
  isCodeModeDisplay,
  type CodeModeChildDisplay,
  type ToolLiveOutput,
} from '../tools/tools.js';
import {
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
} from '../tools/tool-names.js';

// 【補足】スクリプト完了時の最終結果（ランタイムの結果 + スコープの要約）。
export interface CellCompletion {
  result: ScriptResult;
  summary: CodeModeSummary;
}

// 【補足】Pick<T, K> は T から指定プロパティだけを抜き出した型。実行途中の進捗表示に使う。
export type CellProgress = Pick<
  CodeModeSummary,
  'calls' | 'children' | 'storeError'
>;

// 【補足】1 回のポーリングで返す差分（新しい出力・画像、完了していれば completion）。
export interface CellSlice {
  output: string[];
  images: ScriptImage[];
  completion?: CellCompletion;
}

/**
 * One cell per session/agent, retaining the same VM, scope and permission
 * context across polls. While it lives, it owns its agent's tool execution
 * and retires when its query ends.
 *
 * 日本語
 * セッション/エージェントごとに 1 つのセル。ポーリングをまたいで同じ VM・スコープ・
 * 権限コンテキストを保持する。生きている間はそのエージェントのツール実行を占有し、
 * クエリ（ユーザー入力 1 回分のエージェントループ）が終わると retire（引退）する。
 */
export class CodeModeCell {
  rootToolUseId?: string;
  readonly id = randomUUID();
  /** Child calls carry this scheduler ID; the admission guard lets them through. （子呼び出しはこのスケジューラ ID を持つ。アドミッションガードはそれらを通す） */
  readonly toolCallScopeId = `codemode:${this.id}`;
  readonly started = performance.now();
  readonly controller = new AbortController();
  readonly output: string[] = [];
  readonly images: ScriptImage[] = [];
  readonly hookOutputs: NonNullable<ToolUseContext['pendingHookOutputs']> = [];
  readonly hookAttachments: NonNullable<
    ToolUseContext['pendingHookAttachments']
  > = [];
  /** Set by the running script; cleared once the final summary exists. （実行中スクリプトが設定する。最終要約ができたらクリアされる） */
  getProgress?: () => CellProgress;
  // 【補足】以下は「どこまで呼び出し側に渡したか」を覚えるカーソル類。
  // cursor/imageCursor: 出力・画像の既読位置。shownChildren/shownCalls: 表示済みの子呼び出し。
  // hookOutputCursor/hookAttachmentCursor: 引き渡し済みのフック出力位置。
  // polling: 同時に 2 つのポーリングが走らないためのフラグ。
  // finished: スクリプト完了で解決する Promise（`!` は「後で必ず代入する」と TS に伝える
  // 明確代入アサーション。start() で代入される）。
  private onUpdate?: ToolUseContext['updateOutput'];
  private cursor = 0;
  private imageCursor = 0;
  private readonly shownChildren = new Map<string, CodeModeChildDisplay>();
  private readonly shownCalls = new Map<string, string>();
  private hookOutputCursor = 0;
  private hookAttachmentCursor = 0;
  private polling = false;
  private completion?: CellCompletion;
  private finished!: Promise<CellCompletion>;
  private readonly retireWithQuery = () => this.retire();
  // 【補足】アドミッションガード: エージェントがツールを呼ぼうとするたびに QueryLifecycle から
  // 呼ばれる。CodeMode / CodeModeWait 自身と、このセルの子呼び出し（toolCallScopeId 一致）は
  // undefined（許可）、それ以外は拒否理由の文字列を返してモデルに CodeModeWait を促す。
  private readonly guard: ToolAdmissionGuard = (request) =>
    request.name === CODE_MODE_TOOL_NAME ||
    request.name === CODE_MODE_WAIT_TOOL_NAME ||
    request.toolCallScopeId === this.toolCallScopeId
      ? undefined
      : `CodeMode cell ${this.id} owns this agent's tool execution. Call ${CODE_MODE_WAIT_TOOL_NAME} with this cell_id to wait, or with cancel: true to stop it, before calling another tool.`;

  // 【補足】生成と同時にクエリのライフサイクルへ登録する。クエリ終了時に cleanups が
  // 実行されて retire し、admissionGuards で他ツールの割り込みを防ぐ。
  // releaseOwner は session.ts が渡す「登録解除」コールバック。
  constructor(
    private readonly lifecycle: QueryLifecycle,
    private readonly releaseOwner: () => void,
  ) {
    lifecycle.cleanups.add(this.retireWithQuery);
    lifecycle.admissionGuards.add(this.guard);
  }

  // 【補足】スクリプト実行を開始する（待たずに戻る）。run は tools/code-mode.ts が渡す関数で、
  // ランタイム起動 → スクリプト実行 → スコープのクローズまでを行い CellCompletion を返す。
  // 処理の流れ:
  // 1. クエリの中断シグナルをセル自身の AbortController に連動させる。
  // 2. Promise.resolve().then(...) で run を次のマイクロタスクで実行（同期例外も catch で拾える）。
  // 3. 失敗時は runtime_start エラーの結果に変換する。
  // 4. 完了時は出力・画像を最終結果で置き換え、completion を記録し、リスナーを外す。
  start(run: (cell: CodeModeCell) => Promise<CellCompletion>): void {
    const signal = this.lifecycle.signal;
    const abort = () => this.controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    this.finished = Promise.resolve()
      .then(() => run(this))
      .catch(
        (error: unknown): CellCompletion => ({
          result: {
            status: 'error',
            output: this.output,
            errorKind: 'runtime_start',
            error:
              error instanceof Error ? error.message : 'Unable to start cell',
          },
          summary: { calls: [], endsTurn: false, newMessages: [] },
        }),
      )
      .then((completion) => {
        this.output.splice(0, this.output.length, ...completion.result.output);
        if (completion.result.images)
          this.images.splice(
            0,
            this.images.length,
            ...completion.result.images,
          );
        this.completion = completion;
        // The summary is final; release the scope and its original tool results.
        // 要約は確定したので、スコープとその元のツール結果（への参照）を解放する。
        this.getProgress = undefined;
        signal.removeEventListener('abort', abort);
        return completion;
      });
  }

  /** Forwards live progress to the current poller, omitting children it has already shown. （実行中の進捗を現在のポーリング元へ転送する。既に表示済みの子呼び出しは省く） */
  publish(output: ToolLiveOutput): void {
    this.onUpdate?.(
      isCodeModeDisplay(output)
        ? {
            ...output,
            children: output.children.filter(
              (child) => this.shownChildren.get(child.callId) !== child,
            ),
            totalCalls: output.children.length,
          }
        : output,
    );
  }

  /** One receipt feeds both transcript children and the returned display. （1 つの受領情報（receipt）を、トランスクリプトの子要素と返却する表示の両方に使う） */
  // 【補足】前回のポーリング以降に変化した呼び出しだけを抜き出す。戻り値の commit() は、
  // 呼び出し側（result.ts）がレポートを作り終えてから「表示済み」として記録するためのもの
  // （レポート作成が失敗したら記録しない＝次回また出す、という 2 段階方式）。
  callReceipt(calls: ScriptCallSummary[], children: CodeModeChildDisplay[]) {
    const displays = new Map(children.map((child) => [child.callId, child]));
    const changed = calls.flatMap((call) => {
      const child = displays.get(call.callId);
      const displayStatus = child?.status;
      const snapshot = {
        ...call,
        ...(displayStatus ? { displayStatus } : {}),
        ...(child?.hostResult ? { hostResult: child.hostResult } : {}),
      };
      // Child displays are replaced on update, so their identity tracks native result changes.
      // 子の表示オブジェクトは更新時に置き換わるので、オブジェクトの同一性でネイティブ結果の変化を追える。
      // 【補足】一方 call（要約）は JSON 文字列化した指紋（fingerprint）で変化を判定する。
      const fingerprint = JSON.stringify(call);
      return (child && this.shownChildren.get(call.callId) !== child) ||
        this.shownCalls.get(call.callId) !== fingerprint
        ? [{ snapshot, fingerprint }]
        : [];
    });
    const ids = new Set(changed.map(({ snapshot }) => snapshot.callId));
    return {
      calls: changed.map(({ snapshot }) => snapshot),
      children: children.filter((child) => ids.has(child.callId)),
      commit: () => {
        for (const { snapshot, fingerprint } of changed)
          this.shownCalls.set(snapshot.callId, fingerprint);
        for (const child of children) this.shownChildren.set(child.callId, child);
      },
    };
  }

  // 【補足】子呼び出しで発生したフック出力・添付を、今回のポーリングを行ったツール呼び出しの
  // コンテキストへ差分だけ引き渡す（tools/code-mode.ts の pollCell() から呼ばれる）。
  deliverHooks(ctx: ToolUseContext): void {
    // Keep the original queues intact: the scope still inspects stop attachments
    // when a child completes after an earlier poll delivered its hook output.
    //
    // 日本語
    // 元のキューはそのまま残す: 以前のポーリングでフック出力を渡した後に子が完了した場合でも、
    // スコープは停止用の添付（stop attachments）を調べるため。
    ctx.pendingHookOutputs?.push(
      ...this.hookOutputs.slice(this.hookOutputCursor),
    );
    ctx.pendingHookAttachments?.push(
      ...this.hookAttachments.slice(this.hookAttachmentCursor),
    );
    this.hookOutputCursor = this.hookOutputs.length;
    this.hookAttachmentCursor = this.hookAttachments.length;
  }

  get done(): boolean {
    return this.completion !== undefined;
  }

  // 【補足】セルを引退させる: スクリプトを取り消して完了を待ち、セッションの登録を外し、
  // ライフサイクルへの登録（cleanup とガード）を解除する。
  async retire(): Promise<void> {
    await this.cancel();
    this.releaseOwner();
    this.lifecycle.cleanups.delete(this.retireWithQuery);
    this.lifecycle.admissionGuards.delete(this.guard);
  }

  // 【補足】AbortController を中断してスクリプト（と子呼び出し）を止め、完了処理を待つ。
  async cancel(): Promise<void> {
    this.controller.abort('CodeMode cell cancelled');
    await this.finished;
  }

  // 【補足】1 回分のポーリング。最大 yieldMs だけ完了を待ち、その間に溜まった差分を返す。
  // - 同時ポーリングは禁止（polling フラグ）。
  // - 呼び出し元ツールの中断シグナルもスクリプトに伝搬させる。
  // - Promise.race で「完了」と「タイマー」の早い方を待つ。finally でタイマーとリスナーを必ず片付ける。
  async poll(options: {
    yieldMs: number;
    signal: AbortSignal;
    onUpdate?: ToolUseContext['updateOutput'];
    /** Stop the script first and wait for its scope to settle. （先にスクリプトを止め、スコープが落ち着く（決着する）のを待つ） */
    cancel?: boolean;
  }): Promise<CellSlice> {
    const { yieldMs, signal } = options;
    if (this.polling)
      throw new Error('This CodeMode cell already has a pending wait');
    this.polling = true;
    this.onUpdate = options.onUpdate;
    const abort = () => this.controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (options.cancel) await this.cancel();
      if (!this.done && yieldMs > 0)
        await Promise.race([
          this.finished,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, yieldMs);
          }),
        ]);
      // Cancellation must settle the scope before its owner continues.
      // 取り消し時は、所有者（呼び出し元）が先へ進む前にスコープを決着させなければならない。
      if (signal.aborted) await this.finished;
      const output = this.output.slice(this.cursor);
      this.cursor = this.output.length;
      const images = this.images.slice(this.imageCursor);
      this.imageCursor = this.images.length;
      return {
        output,
        images,
        ...(this.completion ? { completion: this.completion } : {}),
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      this.onUpdate = undefined;
      this.polling = false;
    }
  }
}
