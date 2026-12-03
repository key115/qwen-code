/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 本会话在进程级共享命令队列中的视图。
 *
 * 入队必须 stamp `sessionId`，否则内部续跑会穿透到其他会话的 mid-turn 注入点。
 * `queueId` 是进程内私有映射，用来取回 wire 帧的私有字段；in-flight 批次按
 * predicate 归属到本会话。
 *
 * 日本語
 * プロセス単位で共有されるコマンドキューのうち、このセッションから見えるビュー。
 *
 * キューへ追加する際は必ず `sessionId` を刻印（stamp）しなければならない。さもないと内部の
 * 続行処理が他セッションのターン途中の注入ポイントに漏れ出てしまう。`queueId` はプロセス内
 * 専用の対応表のキーで、wire フレームの非公開フィールドを取り戻すのに使う。実行中（in-flight）の
 * バッチは述語（predicate）でこのセッションに帰属させる。
 *
 * 【補足】このファイルの役割: core（@qwen-code/core）が持つプロセス全体で 1 つのコマンドキュー
 * （enqueue / dequeue / peek / removeByFilter などのモジュール関数）を、セッション単位に
 * フィルタして操作するラッパー。1 プロセスに複数セッション（daemon 等）が同居するため、
 * 各操作は「自セッションのコマンドか」を判定する述語付きで呼ぶ。
 * 主な利用者は同ディレクトリの sessionCommandManager.ts（SessionCommandManager）。
 */

import { randomUUID } from 'node:crypto';
import {
  dequeue,
  enqueue,
  getCommandQueue,
  getInFlightDrainBatch,
  markCancelPending,
  markInFlightDrainBatchCancelPending,
  peek,
  removeByFilter,
  someInFlightDrainCommand,
  type InboundUserMessage,
  type QueuedCommand,
} from '@qwen-code/core';

/** 已接受帧的 UUID 上限，超出按 FIFO 淘汰（对齐 headlessSession 的 10_000）。 （受理済みフレームの UUID の上限。超えたら FIFO で古いものから捨てる（headlessSession の 10_000 に合わせている）） */
const MAX_ACCEPTED_UUIDS = 10_000;

export interface EnqueueOutcome {
  command?: QueuedCommand;
  /** 重复投递：同一个 uuid 已经接受过或已经落盘。 （重複投入: 同じ uuid が受理済み、またはディスクに永続化済み） */
  duplicate: boolean;
}

// 【補足】状態:
// - messageByQueueId: queueId → 元の受信メッセージ（wire フレーム）。キューの QueuedCommand には
//   載らない情報を後から取り出すために保持する。
// - acceptedUuids / acceptedUuidOrder: 受理済み uuid の集合と挿入順（重複投入の検出用。上限超過分は古い順に捨てる）。
export class SessionCommandQueue {
  private readonly messageByQueueId = new Map<string, InboundUserMessage>();
  private readonly acceptedUuids = new Set<string>();
  private readonly acceptedUuidOrder: string[] = [];

  constructor(private readonly sessionId: string) {}

  /**
   * wire 帧 → 队列命令。`sessionId` 与 `origin` 在这里被强制 stamp，调用方无法绕过。
   *
   * 日本語
   * wire フレーム → キューのコマンド。`sessionId` と `origin` はここで強制的に刻印され、
   * 呼び出し側は回避できない。
   * 【補足】`??` は null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
   * queueId は毎回 randomUUID() で新規に振る。
   */
  toCommand(msg: InboundUserMessage): QueuedCommand {
    return {
      prompt: msg.message.content,
      commandMode: msg.commandMode ?? 'prompt',
      priority: msg.priority ?? 'next',
      shouldQuery: msg.shouldQuery,
      uuid: msg.uuid,
      queueId: randomUUID(),
      isMeta: msg.isMeta ?? msg.isSynthetic,
      // A stream-json connection is bound to exactly one session. The wire field
      // is output metadata, not an input routing selector.
      // stream-json の接続は必ず１セッションに対応する。通信のこのフィールドは
      // 出力用メタデータであり、入力の振り分けには使わない。
      sessionId: this.sessionId,
      stopHookActive: msg.stopHookActive,
      // 用户随本轮输入选中的 Skill；mid-turn 注入走 core 的 drainMidTurnQueue。
      // ユーザーが今回の入力と一緒に選んだ Skill。ターン途中の注入は core の drainMidTurnQueue を通る。
      selectedSkills: msg.selected_skills,
      origin: {
        kind: 'bridge',
        sessionId: this.sessionId,
      },
    };
  }

  hasAcceptedUuid(uuid: string): boolean {
    return this.acceptedUuids.has(uuid);
  }

  /** 记录已接受的 uuid，按 FIFO 淘汰；返回被淘汰的 uuid 供调用方清理终态去重表。 （受理した uuid を記録し FIFO で古いものを捨てる。捨てた uuid を返し、呼び出し側が終端状態の重複排除表を掃除できるようにする） */
  acceptUuid(uuid: string): string[] {
    this.acceptedUuids.add(uuid);
    this.acceptedUuidOrder.push(uuid);
    if (this.acceptedUuidOrder.length <= MAX_ACCEPTED_UUIDS) return [];
    const expired = this.acceptedUuidOrder.splice(
      0,
      this.acceptedUuidOrder.length - MAX_ACCEPTED_UUIDS,
    );
    for (const value of expired) this.acceptedUuids.delete(value);
    return expired;
  }

  // 【補足】メッセージをコマンドに変換し、元フレームを queueId で記録してから共有キューに積む。
  // `command.queueId!` の `!` は非 null 表明（non-null assertion）。toCommand が必ず設定するので安全。
  enqueueMessage(msg: InboundUserMessage): QueuedCommand {
    const command = this.toCommand(msg);
    this.messageByQueueId.set(command.queueId!, msg);
    enqueue(command);
    return command;
  }

  originalMessage(command: QueuedCommand): InboundUserMessage | undefined {
    return command.queueId === undefined
      ? undefined
      : this.messageByQueueId.get(command.queueId);
  }

  /** 本会话的主线 SDK 命令：有 queueId、原始帧还在、不指向子 agent、属于本会话。 （このセッションのメインスレッドの SDK コマンド: queueId があり、元フレームが残っていて、サブエージェント宛てでなく、このセッションに属するもの） */
  isOwnCommand(command: QueuedCommand): boolean {
    return (
      command.queueId !== undefined &&
      this.messageByQueueId.has(command.queueId) &&
      command.targetAgentId === undefined &&
      (command.sessionId === undefined || command.sessionId === this.sessionId)
    );
  }

  /** 本会话的主线命令（含任务通知、队友消息这类内部续跑）。 （このセッションのメインスレッドのコマンド（タスク通知やチームメイトのメッセージといった内部続行も含む）） */
  isOwnMainThreadCommand(command: QueuedCommand): boolean {
    return (
      command.targetAgentId === undefined &&
      (command.sessionId === undefined || command.sessionId === this.sessionId)
    );
  }

  // 【補足】自セッションの「内部続行」コマンドか: タスク完了通知（task-notification）、または
  // peer（チームメイト等の別エージェント）由来の prompt。ユーザー入力ではないが自セッションで処理する。
  isOwnContinuation(command: QueuedCommand): boolean {
    if (!this.isOwnMainThreadCommand(command)) return false;
    if (command.commandMode === 'task-notification') return true;
    return command.commandMode === 'prompt' && command.origin?.kind === 'peer';
  }

  // 【補足】次に実行する自セッションのコマンド（ユーザー入力または内部続行）を取り出す。
  dequeueNext(): QueuedCommand | undefined {
    return dequeue(
      (command) =>
        this.isOwnCommand(command) || this.isOwnContinuation(command),
    );
  }

  dequeueContinuation(): QueuedCommand | undefined {
    return dequeue((command) => this.isOwnContinuation(command));
  }

  /**
   * 是否还有本会话的续跑排着；退出前的后台收尾据此判断能否离场。
   *
   * 日本語
   * このセッションの続行処理がまだキューにあるか。終了前のバックグラウンド後処理は、
   * これを見て退出してよいかを判断する。
   */
  hasOwnContinuation(): boolean {
    return peek((command) => this.isOwnContinuation(command)) !== undefined;
  }

  // 【補足】priority='now'（現在のターンを中断して割り込む）の自セッションコマンドがあるか。
  hasPriorityNowCommand(): boolean {
    return (
      peek(
        (command) => this.isOwnCommand(command) && command.priority === 'now',
      ) !== undefined
    );
  }

  /** 本会话是否有排着、下一轮可派发的命令（prompt suggestion 取消的触发判据）。 （このセッションに、次のターンでディスパッチ可能なキュー待ちコマンドがあるか（プロンプト提案（prompt suggestion）を取り消す判定に使う）） */
  hasDispatchableCommand(): boolean {
    return peek(
      (command) =>
        this.isOwnCommand(command) || this.isOwnContinuation(command),
    ) !== undefined;
  }

  /** 当前排队 / 在途的本会话命令 uuid，`interrupt` 与 `cancel_async_message` 都要用。 （現在キュー待ち / 実行中のこのセッションのコマンド uuid。`interrupt` と `cancel_async_message` の両方で使う） */
  queuedUuids(): string[] {
    const uuids = new Set<string>();
    const record = (command: QueuedCommand) => {
      if (this.isOwnMainThreadCommand(command) && command.uuid !== undefined) {
        uuids.add(command.uuid);
      }
    };
    for (const command of getInFlightDrainBatch()) record(command);
    for (const command of getCommandQueue()) record(command);
    return [...uuids];
  }

  /** `interrupt {cancel_queued:true}`：整批作废，含没有公开 uuid 的命令。 （`interrupt {cancel_queued:true}`: まとめて無効化する。公開 uuid を持たないコマンドも含む） */
  cancelQueued(): QueuedCommand[] {
    const inFlight = markInFlightDrainBatchCancelPending((command) =>
      this.isOwnMainThreadCommand(command),
    );
    const removed = removeByFilter((command) =>
      this.isOwnMainThreadCommand(command),
    );
    const all = [...inFlight, ...removed];
    for (const command of all) this.forgetQueueId(command);
    return all;
  }

  /**
   * `cancel_async_message`：按 uuid 作废。命中在途批次时只打标记（批次结算时整批丢弃），
   * 返回 `cancelled: false` 是 wire 契约，与既有实现一致。
   *
   * 日本語
   * `cancel_async_message`: uuid を指定して無効化する。実行中のバッチに含まれていた場合は印を
   * 付けるだけ（バッチ確定時にバッチごと破棄される）。その場合に `cancelled: false` を返すのは
   * wire 契約で、既存実装と同じ振る舞い。
   */
  cancelByUuid(messageUuid: string): { cancelled: boolean } {
    const isInFlight = someInFlightDrainCommand(
      (command) => this.isOwnCommand(command) && command.uuid === messageUuid,
    );
    if (isInFlight) {
      markCancelPending(messageUuid);
      return { cancelled: false };
    }
    const removed = removeByFilter(
      (command) => this.isOwnCommand(command) && command.uuid === messageUuid,
    );
    for (const command of removed) this.forgetQueueId(command);
    return { cancelled: removed.length > 0 };
  }

  /** teardown：把仍属于本会话的排队命令全部取出，调用方发 `discarded` 终态。 （teardown（後始末）: このセッションに属するキュー待ちコマンドをすべて取り出す。呼び出し側が `discarded` 終端状態を送る） */
  discardQueued(): QueuedCommand[] {
    const removed = removeByFilter((command) => this.isOwnCommand(command));
    for (const command of removed) this.forgetQueueId(command);
    return removed;
  }

  /**
   * 原始帧映射的回收：队列与在途批次里都不再出现的 queueId 即可丢弃。
   * 不要在队列订阅回调里同步调用——`dequeue()` 先 splice 再通知，同步 prune 会
   * 删掉正在派发那一帧的映射；调用方必须推迟到微任务。
   *
   * 日本語
   * 元フレーム対応表の回収: キューにも実行中バッチにも現れなくなった queueId は捨ててよい。
   * キューの購読コールバック内で同期的に呼ばないこと — `dequeue()` は先に splice してから通知する
   * ので、同期的に prune するとディスパッチ中のフレームの対応まで消してしまう。呼び出し側は
   * マイクロタスク（queueMicrotask など、現在の同期処理が終わった直後に走る処理）まで遅延させる必要がある。
   */
  prune(): void {
    const live = new Set<string>();
    for (const command of [...getCommandQueue(), ...getInFlightDrainBatch()]) {
      if (command.queueId) live.add(command.queueId);
    }
    for (const queueId of this.messageByQueueId.keys()) {
      if (!live.has(queueId)) this.messageByQueueId.delete(queueId);
    }
  }

  // 【補足】取り消し・破棄したコマンドの元フレーム対応を即座に削除する。
  forgetQueueId(command: QueuedCommand): void {
    if (command.queueId) this.messageByQueueId.delete(command.queueId);
  }

  // 【補足】セッション終了時などに全状態をリセットする（共有キュー自体には触れない）。
  clear(): void {
    this.messageByQueueId.clear();
    this.acceptedUuids.clear();
    this.acceptedUuidOrder.length = 0;
  }
}
