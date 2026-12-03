/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as acp from '@agentclientprotocol/sdk';
import { isDeepStrictEqual } from 'node:util';
import {
  completedToolCallToResult,
  CoreToolCallStatus,
  type ToolCallSnapshotSubscriber,
} from '@qwen-code/core';
import {
  projectToolCall,
  projectToolCallUpdate,
  projectTerminalOutputUpdate,
  type ProjectToolCallUpdateInput,
} from './toolProjection.js';

// 【補足】このファイルの役割: 1 回のプロンプト（ターン）中のツール呼び出しの進行を、ACP の
// session/update 通知（tool_call / tool_call_update）としてクライアント（IDE）へ送る出版者（publisher）。
// acpSessionHost.ts でコマンド（プロンプト）開始時に生成され（state.toolPublisher）、ターン終了時に
// flush() で送信完了を待ってから dispose() される。
// 情報源は 2 つ:
//   1. Core の ToolCallSnapshotSubscriber（ツールスケジューラーの状態スナップショット。実行中/完了をリアルタイムに観測）
//   2. acpSessionHost からの明示的な declare()/result() 呼び出し（アシスタントメッセージや結果の順序どおりの投影）
// 両方から同じツール呼び出しが届くため、toolCallId ごとに送信済み状態を記録して重複を除く。

// 【補足】送信済みツールの記録。status は最後に送った状態、result は最後に送った結果（重複判定に使う）。
type PublishedTool = {
  name?: string;
  status: acp.ToolCallStatus;
  result?: acp.ToolCallUpdate;
};

/** One prompt's ACP projection. Observes execution without changing result order. */
// 1 つのプロンプトの実行を ACP 向けに表現する。結果の順序を変えずに進行状況を観測する。
export class AcpToolCallPublisher {
  private readonly tools = new Map<string, PublishedTool>();
  private pending: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly unsubscribe: () => void;

  // 【補足】引数:
  //   snapshots: Core のツール呼び出しスナップショットの購読元（config.toolCallSnapshots）
  //   toolCallScopeId: 対象スコープ（ルートのエージェント。サブエージェント等の別スコープは無視する）
  //   messageId: このプロンプトのコマンド UUID。他のターンのツール呼び出しを除外するために使う
  //   supportsTerminalOutput: クライアントが端末出力（terminal）の埋め込み表示に対応しているか
  //   send: session/update をクライアントへ送る関数
  constructor(
    snapshots: ToolCallSnapshotSubscriber,
    toolCallScopeId: string,
    messageId: string,
    private readonly supportsTerminalOutput: boolean,
    private readonly send: (update: acp.SessionUpdate) => Promise<void>,
  ) {
    this.unsubscribe = snapshots.subscribeToolCallSnapshots((snapshot) => {
      if (snapshot.toolCallScopeId !== toolCallScopeId) return;
      for (const call of snapshot.toolCalls) {
        if (call.request.message_id !== messageId) continue;
        // 【補足】承認待ち（AwaitingApproval）やスケジュール済みなどの状態はここでは扱わない。
        // 承認待ちは request_permission 側（permissionRequested）で表示されるため。
        if (
          call.status !== CoreToolCallStatus.Executing &&
          call.status !== CoreToolCallStatus.Success &&
          call.status !== CoreToolCallStatus.Error &&
          call.status !== CoreToolCallStatus.Cancelled
        )
          continue;
        void this.enqueue(async () => {
          // Execution may precede the assistant message. Declare the known
          // invocation first; the later assistant projection is deduped.
          // アシスタントのメッセージより実行が先になることがある。判明した呼び出しを
          // 先に通知し、後から届くアシスタント側の同じ呼び出しは重複として除く。
          await this.declareNow(
            projectToolCall({
              toolCallId: call.request.callId,
              name: call.request.name,
              input: call.request.args,
              kind: call.tool?.kind,
              status: 'pending',
              supportsTerminalOutput: this.supportsTerminalOutput,
            }),
            call.request.name,
          );
          if (this.disposed) return;
          if (call.status === CoreToolCallStatus.Executing) {
            const published = this.tools.get(call.request.callId)!;
            if (published.status !== 'pending') return;
            await this.send({
              sessionUpdate: 'tool_call_update',
              toolCallId: call.request.callId,
              status: 'in_progress',
            });
            published.status = 'in_progress';
          } else {
            if (this.tools.get(call.request.callId)?.result) return;
            const result = completedToolCallToResult(call);
            // Image uploads happen later in the ordered result path. Publish
            // status/text now without rendering raw image bytes as JSON text.
            // 順序を保って結果を処理する後段で画像をアップロードする。ここでは画像の
            // 生バイトを JSON テキストにせず、状態とテキストを先に公開する。
            const content = Array.isArray(result.content)
              ? result.content.filter(
                  (part) =>
                    part.type !== 'image' || part.source.type !== 'base64',
                )
              : result.content;
            await this.resultNow({
              toolCallId: result.tool_use_id,
              name: call.request.name,
              content:
                Array.isArray(content) && content.length === 0
                  ? undefined
                  : content,
              isError: result.is_error,
            });
          }
        });
      }
    });
  }

  // 【補足】公開メソッド declare / result はすべて enqueue() で直列化され、送信順序が保証される。
  declare(call: acp.ToolCall, name: string): Promise<void> {
    return this.enqueue(() => this.declareNow(call, name));
  }

  /** request_permission already supplies the tool's initial presentation. */
  // ツールを最初に表示するための情報は、request_permission がすでに渡している。
  permissionRequested(toolCallId: string, name: string): void {
    void this.enqueue(async () => {
      if (!this.tools.has(toolCallId)) {
        this.tools.set(toolCallId, { name, status: 'pending' });
      }
    });
  }

  result(input: ProjectToolCallUpdateInput): Promise<void> {
    return this.enqueue(() => this.resultNow(input));
  }

  // 【補足】キューに積まれた送信がすべて終わるまで待つための Promise を返す（ターン終了の直前に呼ばれる）。
  flush(): Promise<void> {
    return this.pending;
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.tools.clear();
  }

  // 【補足】Promise チェーンによる簡易な直列実行キュー。this.pending の末尾に task を then でつなぐことで、
  // 前のタスクの完了後に次のタスクが走る（Java の単一スレッド Executor に近い）。
  // dispose 後に実行順が回ってきたタスクはスキップされる。
  private enqueue(task: () => Promise<void>): Promise<void> {
    this.pending = this.pending.then(async () => {
      if (!this.disposed) await task();
    });
    // Snapshot listeners are synchronous. Surface transport errors through the
    // next awaited projection or flush, without an unhandled rejection.
    // スナップショットのリスナーは同期的に動く。通信エラーは次に完了を
    // 待つ反映処理かフラッシュで伝え、未処理の拒否を発生させない。
    void this.pending.catch(() => {});
    return this.pending;
  }

  // 【補足】ツール呼び出しの初回通知（tool_call）。既に記録済みなら何もしない（重複防止）。
  // `{ sessionUpdate: 'tool_call', ...call }` はスプレッド構文で call のプロパティを展開してオブジェクトを合成する。
  private async declareNow(call: acp.ToolCall, name: string): Promise<void> {
    if (this.tools.has(call.toolCallId)) return;
    await this.send({ sessionUpdate: 'tool_call', ...call });
    if (this.disposed) return;
    this.tools.set(call.toolCallId, { name, status: call.status ?? 'pending' });
  }

  // 【補足】ツール結果の通知（tool_call_update）。処理の流れ:
  //   1. 結果を ACP 形式に投影（projectToolCallUpdate）
  //   2. 既に結果を送っていて、状態が変わった（＝矛盾する更新）か内容が完全に同じなら送らない
  //   3. 初回結果なら、先に端末出力（シェル実行結果など）の更新を送る
  //   4. 2 回目以降（スナップショット経由の速報後に、順序どおりの正式な結果で画像などを補う場合）は
  //      status と _meta を消して内容だけを追加更新する
  //   5. 送信済みとして記録する
  // `result.status!` の `!` は非 null アサーション（null でないとコンパイラに伝える。実行時チェックは無い）。
  private async resultNow(input: ProjectToolCallUpdateInput): Promise<void> {
    const previous = this.tools.get(input.toolCallId);
    const projectedInput = {
      ...input,
      name: input.name ?? previous?.name,
      supportsTerminalOutput: this.supportsTerminalOutput,
    };
    const result = projectToolCallUpdate(projectedInput);
    if (
      previous?.result &&
      (previous.result.status !== result.status ||
        isDeepStrictEqual(previous.result, result))
    )
      return;
    if (!previous?.result) {
      const output = projectTerminalOutputUpdate(projectedInput);
      if (output)
        await this.send({ sessionUpdate: 'tool_call_update', ...output });
    }
    if (this.disposed) return;
    const update = { ...result };
    if (previous?.result) {
      // Enrich the existing result, without repeating terminal exit/output.
      // 端末の終了状態や出力は繰り返さず、既存の結果に情報を加える。
      delete update.status;
      delete update._meta;
    }
    await this.send({ sessionUpdate: 'tool_call_update', ...update });
    if (this.disposed) return;
    this.tools.set(input.toolCallId, {
      name: projectedInput.name,
      status: result.status!,
      result,
    });
  }
}
