/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * send_message tool - send a message to a teammate, a background task, or
 * another Qwen Code session on this machine.
 *
 * Three routing modes, tried in this order:
 * - Background-task mode: `task_id` matches an entry in the background task
 *   registry. Running tasks receive the message at the next tool-round
 *   boundary; paused recovered tasks are resumed first and take the message as
 *   their first continuation instruction.
 * - Team mode: `to` matches a teammate name (or "*" for broadcast). Messages
 *   route through TeamManager as plain text. This tool carries content only;
 *   team control actions are separate tools (see `request-shutdown.ts`), so a
 *   teammate cannot express a control action at all — see #9276.
 * - Peer mode: `to` matches another Qwen Code session on this machine (see
 *   `ipc/peer-send.ts`). Plain text only, and only while cross-session
 *   messaging is enabled here; the message arrives there marked as coming
 *   from another session and may be held for that session's user to review.
 *
 * In-process wins: a name that is both a teammate and a peer session routes
 * to the teammate, because that is this session's own work. Broadcast never
 * crosses a session boundary.
 *
 * 日本語
 * send_message ツール — チームメイト、バックグラウンドタスク、またはこのマシン上の別の Qwen Code セッションに
 * メッセージを送る。
 *
 * 3 つのルーティングモードがあり、次の順に試す:
 * - バックグラウンドタスクモード: `task_id` がバックグラウンドタスクのレジストリのエントリに一致する。
 *   実行中のタスクは次のツールラウンドの境目でメッセージを受け取る。復元された一時停止中のタスクは先に再開され、
 *   そのメッセージを最初の継続指示として受け取る。
 * - チームモード: `to` がチームメイト名（または一斉送信の "*"）に一致する。メッセージはプレーンテキストとして
 *   TeamManager を経由して届けられる。このツールが運ぶのは内容だけで、チームの制御操作は別ツール
 *   （`request-shutdown.ts` 参照）なので、チームメイトは制御操作をそもそも表現できない — #9276 参照。
 * - ピアモード: `to` がこのマシン上の別の Qwen Code セッションに一致する（`ipc/peer-send.ts` 参照）。
 *   プレーンテキストのみで、ここでセッション間メッセージングが有効な間だけ使える。メッセージは相手側で
 *   「別セッションから来たもの」と印が付けられて届き、そのセッションのユーザーが確認するまで保留されることがある。
 *
 * プロセス内が優先: チームメイトでもありピアセッションでもある名前は、チームメイトに送られる。それが
 * このセッション自身の作業だからである。一斉送信はセッションの境界を決して越えない。
 *
 * 【補足】このファイルの役割: 上記のルーティングを行う send_message ツールの実装。
 * packages/core/src/config/config.ts の createToolRegistry() で登録される。
 * - バックグラウンドタスク: Config.getBackgroundTaskRegistry()（キュー投入・再開・復活）
 * - チーム: packages/core/src/agents/team/TeamManager.ts の sendMessage() / broadcast()
 * - ピア: packages/core/src/ipc/peer-send.ts の sendToPeer()
 */

import type { Config } from '../config/config.js';
import { peerMessagingOffReason } from '../ipc/peer-messaging-guidance.js';
import { toolSearchBridgeSentence } from '../skills/bundled-reference.js';
import type { PermissionDecision } from '../permissions/types.js';
import { ToolErrorType } from './tool-error.js';
import { findMemberByName } from '../agents/team/teamHelpers.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { getAgentName, isTeammate } from '../agents/team/identity.js';
import { isDirectToolBridgeAvailable } from './tool-search.js';
import { LEADER_NAME } from '../agents/team/types.js';
import type { ApprovalMode } from '../config/approval-mode.js';
import {
  isInProcessRecipient,
  type InProcessRoutingTeam,
} from '../ipc/peer-routing.js';
import { sendToPeer } from '../ipc/peer-send.js';
import {
  getPlanRequiredTeammatePreApprovalMessage,
  isPlanRequiredTeammateAwaitingApproval,
} from '../agents/runtime/subagent-plan-tool-policy.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';

export interface SendMessageParams {
  /**
   * Recipient teammate name, "*" for team broadcast, or the name of another
   * Qwen Code session on this machine (optionally `name [ref]`).
   * （宛先のチームメイト名、チーム一斉送信なら "*"、またはこのマシン上の別の Qwen Code セッション名
   * （`name [ref]` の形も可））
   */
  to?: string;
  /** Background-task ID, from the launch response (background mode). （バックグラウンドタスクの ID。起動時の応答で得たもの（バックグラウンドモード）） */
  task_id?: string;
  /** Message text to send. （送信するメッセージ本文） */
  message: string;
  /** Optional 5-10 word summary for UI display (team mode). （UI 表示用の 5〜10 語程度の任意の要約（チームモード）） */
  summary?: string;
}

class SendMessageInvocation extends BaseToolInvocation<
  SendMessageParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: SendMessageParams,
  ) {
    super(params);
  }

  getDescription(): string {
    if (this.params.task_id) {
      return `Send message to task ${this.params.task_id}`;
    }
    const preview = this.params.summary ?? this.params.message.slice(0, 50);
    return `Send to ${this.params.to}: ${preview}`;
  }

  /**
   * Send-message routes free-form text into a running background task or a
   * teammate, which will then execute it as a new instruction with full
   * tool access. Treat it as a privileged sink — the L4 default must not be
   * 'allow', because that would let the scheduler auto-approve in
   * AUTO mode (where 'allow' short-circuits the classifier). 'ask' lets
   * AUTO route through the classifier so the destination and message text
   * can be inspected.
   *
   * 日本語
   * send_message は自由形式のテキストを実行中のバックグラウンドタスクやチームメイトに送り込み、受け手は
   * それを全ツールにアクセスできる新しい指示として実行する。そのため特権的な出力先（privileged sink）として扱う —
   * L4 の既定値は 'allow' にしてはならない。'allow' だと AUTO モードでスケジューラーが自動承認してしまう
   * （AUTO モードでは 'allow' が分類器を素通りさせる）からである。'ask' にすると AUTO では分類器を経由するので、
   * 宛先とメッセージ本文を検査できる。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    return 'ask';
  }

  /**
   * Set when the peer route was consulted and found cross-session
   * messaging off here, so the final error can say so instead of
   * claiming a lookup that never happened.
   * （ピア経路を調べた結果、ここではセッション間メッセージングが無効だった場合に立てるフラグ。最終的な
   * エラーで、実際には行っていない検索を行ったかのように言わず、その事実を伝えられるようにする）
   */
  private peerMessagingOff = false;

  /**
   * Try to deliver to another Qwen Code session on this machine.
   *
   * Returns null when this is not a peer send at all — cross-session
   * messaging is off here, or the name resolved to nothing and there is
   * nothing to suggest — so the caller can fall through to its own error.
   * Every other outcome, including failures, is a result: each one has a
   * different next step for the model.
   *
   * 日本語
   * このマシン上の別の Qwen Code セッションへの配送を試みる。
   *
   * そもそもピア送信ではない場合は null を返す — ここでセッション間メッセージングが無効か、名前が何にも
   * 解決されず提案できる候補も無い場合 — ので、呼び出し側は自分のエラー処理に進める。それ以外の結果は
   * 失敗も含めてすべて ToolResult として返す: モデルが取るべき次の一手がそれぞれ異なるからである。
   * 【補足】sendToPeer() の結果 outcome.kind（disabled / self / not-found / ambiguous / failed / sent）で分岐する。
   */
  private async trySendToPeer(
    to: string,
    teamFile: InProcessRoutingTeam | undefined,
  ): Promise<ToolResult | null> {
    const teamActive = teamFile !== undefined;
    let approvalMode: ApprovalMode | null;
    try {
      approvalMode = this.config.getApprovalMode();
    } catch {
      // Asserting nothing makes the receiver hold the message rather than
      // trust a mode class this side could not read.
      // 何も主張しないことで、受信側はこちらが読み取れなかったモード種別を信用せず、メッセージを保留する。
      approvalMode = null;
    }

    const outcome = await sendToPeer({
      target: to,
      message: this.params.message,
      approvalMode,
      // Addresses this tool would keep in-process must never be handed
      // back to the model as a peer address, bare.
      // このツールがプロセス内で扱うべき宛先（チームメイト名など）を、素のままピアの宛先として
      // モデルに返してはならない。
      isReserved: (address) => isInProcessRecipient(address, teamFile),
      // Which of this process's records is the sender. Matters only for a
      // process hosting several sessions; the default covers the rest.
      // このプロセスのどのレコードが送信者かを示す。1 プロセスで複数セッションをホストする場合にだけ
      // 意味を持ち、それ以外は既定値で足りる。
      slot: this.config.getSessionRegistrySlot(),
    });

    switch (outcome.kind) {
      case 'disabled':
        this.peerMessagingOff = true;
        return null;

      case 'self': {
        const msg =
          `"${outcome.name}" is this session's own name — a session cannot message itself.` +
          (rosterReachable(this.config)
            ? ' Use list_agents to see the other sessions you can reach.'
            : '');
        return {
          llmContent: msg,
          returnDisplay: 'That is this session.',
          error: { message: msg, type: ToolErrorType.SEND_MESSAGE_NOT_FOUND },
        };
      }

      case 'not-found': {
        if (outcome.suggestions.length === 0) return null;
        const msg =
          `No reachable session${teamActive ? ' and no teammate' : ''} is named "${to}". Did you mean: ` +
          `${outcome.suggestions.join(', ')}?` +
          (rosterReachable(this.config)
            ? ' Use list_agents to see who is reachable.'
            : '');
        return {
          llmContent: msg,
          returnDisplay: 'No such session.',
          error: { message: msg, type: ToolErrorType.SEND_MESSAGE_NOT_FOUND },
        };
      }

      case 'ambiguous': {
        const msg =
          `"${to}" matches more than one live session:\n` +
          outcome.matches.map((line) => `  ${line}`).join('\n') +
          "\nRe-send with the full 'name [ref]' so it goes to the one you mean.";
        return {
          llmContent: msg,
          returnDisplay: 'Ambiguous recipient.',
          error: { message: msg, type: ToolErrorType.SEND_MESSAGE_NOT_FOUND },
        };
      }

      case 'failed': {
        const msg = `Failed to send to ${outcome.address}: ${outcome.reason}`;
        return {
          llmContent: msg,
          returnDisplay: 'Send failed.',
          error: { message: msg, type: ToolErrorType.SEND_MESSAGE_NOT_RUNNING },
        };
      }

      case 'sent': {
        const preview = this.params.summary ?? this.params.message.slice(0, 50);
        return {
          llmContent:
            `Sent to ${outcome.address} — another Qwen Code session on this machine, ` +
            `working in ${outcome.peer.cwd}. It arrives there as a marked cross-session ` +
            "message carrying none of your user's authority, and may be held for that " +
            "session's user to review before it reaches that session's model. You will " +
            'not be told whether it was delivered or held, so do not re-send; if that ' +
            'session replies, the reply arrives here as a <cross_session_message>.',
          returnDisplay: `“${preview}” → ${outcome.address}`,
        };
      }

      // 【補足】網羅性チェック: すべての kind を case で処理していれば outcome は never 型になる。
      // 新しい kind が追加されて処理漏れがあると、ここでコンパイルエラーになる（Java の sealed + switch に近い）。
      default: {
        const exhaustive: never = outcome;
        return exhaustive;
      }
    }
  }

  // 【補足】実行の流れ:
  // 0. プラン承認待ちのチームメイトなら拒否。
  // 1. task_id があればバックグラウンドタスクへ（見つからない・ブロック中・一時停止・完了・実行中で分岐）。
  // 2. to を正規化し、"*" ならチーム一斉送信。
  // 3. to がプロセス内の宛先（チームメイト・リーダー）でなければ、先にピアセッションへの送信を試す。
  // 4. それでも決まらなければ TeamManager.sendMessage() でチームメイトへ送る。
  // 失敗は例外ではなく error 付き ToolResult で返す。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    if (isPlanRequiredTeammateAwaitingApproval(this.config)) {
      const msg = getPlanRequiredTeammatePreApprovalMessage(
        ToolNames.SEND_MESSAGE,
      );
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    // Route 1: background task by task_id.
    // 経路 1: task_id によるバックグラウンドタスクへの送信。
    if (this.params.task_id) {
      const registry = this.config.getBackgroundTaskRegistry();
      const entry = registry.get(this.params.task_id);

      if (!entry) {
        const teamFile = this.config.getTeamManager()?.getTeamFile();
        const teammate = teamFile
          ? findMemberByName(teamFile.members, this.params.task_id)
          : undefined;
        // Mirror TeamManager.sendMessage's acceptance surface: the leader is
        // reachable through `to` under its reserved name and its agent id,
        // neither of which is a team member, so a task_id naming the leader
        // needs the same redirect a teammate name gets.
        // TeamManager.sendMessage が受け付ける範囲に合わせる: リーダーは予約名と自身のエージェント ID で
        // `to` から到達できるが、どちらもチームメンバーではない。そのため、リーダーを指す task_id にも、
        // チームメイト名と同じ「to を使ってください」という誘導が必要になる。
        // 【補足】モデルがチームメイト名を誤って task_id に入れたケースを救うためのヒント。
        const isLeaderDestination =
          !teammate &&
          teamFile !== undefined &&
          (this.params.task_id.toLowerCase() === LEADER_NAME ||
            this.params.task_id === teamFile.leadAgentId);
        const destination = teammate?.name ?? this.params.task_id;
        const teammateHint =
          teammate || isLeaderDestination
            ? ` Did you mean to message teammate "${destination}"? If so, use \`to: "${destination}"\` instead of \`task_id\`.`
            : '';
        return {
          llmContent: `Error: No background task found with ID "${this.params.task_id}".${teammateHint}`,
          returnDisplay: teammateHint
            ? `Task not found; use "to" for teammate "${destination}".`
            : 'Task not found.',
          error: {
            message: `Task not found: ${this.params.task_id}${teammateHint ? `.${teammateHint}` : ''}`,
            type: ToolErrorType.SEND_MESSAGE_NOT_FOUND,
          },
        };
      }

      // 【補足】再開やメッセージ受信がブロックされている理由があれば、継続できない旨のエラーを返す。
      const blocked = entry.resumeBlockedReason ?? entry.messagesBlockedReason;
      if (blocked) {
        return {
          llmContent: `Error: Background task "${this.params.task_id}" cannot be continued: ${blocked}`,
          returnDisplay: 'Task cannot be continued.',
          error: {
            message: `Task cannot be continued: ${this.params.task_id}`,
            type: ToolErrorType.SEND_MESSAGE_NOT_RUNNING,
          },
        };
      }

      if (entry.status === 'paused') {
        const resumed = await this.config.resumeBackgroundAgent(
          this.params.task_id,
          this.params.message,
        );
        if (!resumed) {
          return {
            llmContent: `Error: Background task "${this.params.task_id}" could not be resumed.`,
            returnDisplay: 'Task could not be resumed.',
            error: {
              message: `Task could not be resumed: ${this.params.task_id}`,
              type: ToolErrorType.SEND_MESSAGE_NOT_RUNNING,
            },
          };
        }

        return {
          llmContent: `Background task "${this.params.task_id}" resumed with your message as the first continuation instruction.`,
          returnDisplay: `Resumed ${entry.description}`,
        };
      }

      // Prefer the same in-process runtime when the completed agent is still
      // resident. This preserves its live chat and prepared tool surface. A
      // compatible runtime is not retained across session restore, so the
      // persisted transcript remains the cold fallback for resumable agents.
      // 完了したエージェントがまだメモリ上に残っていれば、同じプロセス内のランタイムを優先する。これにより
      // ライブのチャットと準備済みのツール群が保たれる。互換性のあるランタイムはセッション復元をまたいでは
      // 保持されないので、再開可能なエージェントについては、永続化されたトランスクリプトからの復活が
      // コールドなフォールバック（代替経路）として残る。
      // 【補足】continueResidentAgent() の結果: 'continued'（継続成功）/ 'capacity_wait'（同時実行枠待ち）/
      // それ以外 → reviveCompletedBackgroundAgent() でトランスクリプトから復活させる。
      if (entry.status === 'completed') {
        const continuation = registry.continueResidentAgent(
          this.params.task_id,
          this.params.message,
        );
        if (continuation === 'continued') {
          return {
            llmContent: `Background task "${this.params.task_id}" continued on its existing runtime with your message as the next instruction.`,
            returnDisplay: `Continued ${entry.description}`,
          };
        }
        if (continuation === 'capacity_wait') {
          return {
            llmContent: `Error: Background task "${this.params.task_id}" is waiting for background-agent capacity.`,
            returnDisplay: 'Task is waiting for capacity.',
            error: {
              message: `Background-agent capacity unavailable: ${this.params.task_id}`,
              type: ToolErrorType.SEND_MESSAGE_NOT_RUNNING,
            },
          };
        }

        const revived = await this.config.reviveCompletedBackgroundAgent(
          this.params.task_id,
          this.params.message,
        );
        if (!revived) {
          return {
            llmContent: `Error: Background task "${this.params.task_id}" could not be revived.`,
            returnDisplay: 'Task could not be revived.',
            error: {
              message: `Task could not be revived: ${this.params.task_id}`,
              type: ToolErrorType.SEND_MESSAGE_NOT_RUNNING,
            },
          };
        }

        return {
          llmContent: `Background task "${this.params.task_id}" had completed; revived it with your message as the next instruction.`,
          returnDisplay: `Revived ${entry.description}`,
        };
      }

      if (entry.status !== 'running') {
        return {
          llmContent: `Error: Background task "${this.params.task_id}" is not running (status: ${entry.status}). Cannot send messages to stopped tasks.`,
          returnDisplay: `Task not running (${entry.status}).`,
          error: {
            message: `Task is ${entry.status}: ${this.params.task_id}`,
            type: ToolErrorType.SEND_MESSAGE_NOT_RUNNING,
          },
        };
      }

      // 【補足】実行中タスクのメッセージキューに積む。タスクが終了処理中でキューに積めない場合は、
      // 終了処理の完了を待ってから execute() を再帰的にやり直す（状態が completed 等に変わっているので
      // 上の分岐で継続・復活の経路に進む）。待機が中断（signal）されたらキャンセル扱いで返す。
      if (
        registry.isFinishing(this.params.task_id) ||
        !registry.queueMessage(this.params.task_id, this.params.message)
      ) {
        const settled = await registry.waitForFinishing(
          this.params.task_id,
          signal,
        );
        if (!settled) {
          const message = `Message delivery to background task "${this.params.task_id}" was cancelled.`;
          return {
            llmContent: `Error: ${message}`,
            returnDisplay: message,
            error: {
              message,
              type: ToolErrorType.SEND_MESSAGE_NOT_RUNNING,
            },
          };
        }
        return this.execute(signal);
      }

      return {
        llmContent: `Message queued for delivery to background task "${this.params.task_id}". The task will receive it at the next tool-round boundary. There is no inline reply: whatever it does with your message shows up in its completion notification for this task_id. Do not relaunch the task while waiting.`,
        returnDisplay: `Message queued for ${entry.description}`,
      };
    }

    // Normalize once, here at the routing boundary: the in-process rule and
    // `TeamManager` match the handle exactly, while `resolvePeerTarget` trims
    // its target. Without a single spelling, a padded reserved handle
    // (`"leader "`, easily produced by copying from quoted text) slips past
    // the in-process check and gets delivered to a peer session that happens
    // to carry that name — the cross-session leak the Route 2 check exists
    // to prevent.
    // ルーティングの境界であるここで一度だけ正規化する: プロセス内判定のルールと `TeamManager` は宛先を
    // 完全一致で照合するが、`resolvePeerTarget` は宛先を trim する。表記を 1 つに揃えないと、前後に空白の
    // 付いた予約名（引用文からコピーすると簡単に生じる `"leader "` など）がプロセス内判定をすり抜け、
    // たまたまその名前を持つピアセッションに配送されてしまう — 経路 2 の判定が防ぐために存在する、
    // セッション間の漏えいそのものである。
    const to = this.params.to?.trim();
    if (!to) {
      const msg = 'Recipient "to" is required.';
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    const teamManager = this.config.getTeamManager();

    // Broadcast stays a team primitive. "Everyone" has no sensible meaning
    // once it could include sessions belonging to other work, so it never
    // fans out across sessions — a message worth sending to several
    // sessions is worth addressing to each of them.
    // 一斉送信はチームの基本機能のままにする。「全員」が他の作業に属するセッションまで含み得るなら意味を
    // なさないので、決してセッションをまたいで広がらない — 複数のセッションに送る価値のあるメッセージなら、
    // それぞれ宛先を指定して送るべきである。
    // 【補足】broadcast() の結果で、全員成功 / 全員失敗（エラー）/ 一部失敗（成功扱いで失敗先を列挙）に分ける。
    if (to === '*') {
      if (!teamManager) {
        const msg =
          'No active team to broadcast to. Broadcasting to other Qwen Code sessions ' +
          'is not supported — address each session by name' +
          (rosterReachable(this.config) ? ' from list_agents.' : '.');
        return {
          llmContent: msg,
          returnDisplay: 'No active team for broadcast.',
          error: { message: msg },
        };
      }
      try {
        const sender = getAgentName() ?? LEADER_NAME;
        const { total, failedRecipients } = await teamManager.broadcast(
          this.params.message,
          sender,
        );
        if (failedRecipients.length === 0) {
          const msg = 'Message broadcast to all teammates.';
          return { llmContent: msg, returnDisplay: msg };
        }
        const reached = total - failedRecipients.length;
        if (reached === 0) {
          const msg =
            `Broadcast failed: delivery was rejected for all ${total} ` +
            `recipient(s): ${failedRecipients.join(', ')}.`;
          return {
            llmContent: msg,
            returnDisplay: msg,
            error: { message: msg },
          };
        }
        const msg =
          `Message broadcast delivered to ${reached} of ${total} ` +
          `recipient(s); delivery failed for: ${failedRecipients.join(', ')}. ` +
          `The listed recipients did not receive the message.`;
        return { llmContent: msg, returnDisplay: msg };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        return {
          llmContent: `Failed to broadcast message: ${errMsg}`,
          returnDisplay: `Failed to broadcast message: ${errMsg}`,
          error: { message: errMsg },
        };
      }
    }

    // Route 2: teammate by name via TeamManager. In-process wins over a
    // same-named peer session: a teammate is part of this session's own
    // work, and silently routing off-process would be the more surprising
    // of the two. The leader is an in-process recipient too, though never
    // a member: a teammate reports back with `to: "leader"` (or the lead
    // agent id), and TeamManager resolves both — so must this check, or a
    // teammate's report would go looking for a session named "leader".
    // 経路 2: TeamManager を介した名前によるチームメイトへの送信。同名のピアセッションよりプロセス内が優先:
    // チームメイトはこのセッション自身の作業の一部であり、黙ってプロセス外に送る方が、2 つのうちでより
    // 意外な挙動になる。リーダーもメンバーではないがプロセス内の宛先である: チームメイトは `to: "leader"`
    // （またはリーダーのエージェント ID）で報告を返し、TeamManager は両方を解決する — この判定も同じに
    // しなければ、チームメイトの報告が "leader" という名前のセッションを探しに行ってしまう。
    const teamFile = teamManager?.getTeamFile();
    const inProcessRecipient = isInProcessRecipient(to, teamFile);

    if (!inProcessRecipient) {
      // Route 3: another Qwen Code session on this machine.
      // 経路 3: このマシン上の別の Qwen Code セッション。
      // 【補足】null が返った（ピア送信ではなかった）場合は、下のチーム送信またはエラー処理に進む。
      const peerResult = await this.trySendToPeer(to, teamFile);
      if (peerResult) return peerResult;
    }

    if (!teamManager) {
      const msg = this.peerMessagingOff
        ? `No active team and no task_id, and cross-session peer lookup is unavailable in this session (${peerMessagingOffReason(this.config)}), so "${to}" could not be checked as another session. ` +
          'Create a team, or pass `task_id` to message a background task.'
        : `No active team, no task_id, and no reachable session named "${to}". ` +
          (rosterReachable(this.config)
            ? 'Create a team, pass `task_id` to message a background task, or use ' +
              'list_agents to see which sessions are reachable.'
            : 'Create a team, or pass `task_id` to message a background task.');
      return {
        llmContent: msg,
        returnDisplay: msg,
        error: { message: msg },
      };
    }

    try {
      await teamManager.sendMessage(
        to,
        this.params.message,
        getAgentName() ?? LEADER_NAME,
        this.params.summary,
      );
      const msg = `Message sent to "${to}".`;
      return { llmContent: msg, returnDisplay: msg };
    } catch (error) {
      let errMsg = error instanceof Error ? error.message : String(error);
      // The team's "not found" is only half the answer once the peer
      // directory was searched too.
      // ピアのディレクトリも検索した後では、チームの「見つからない」は答えの半分でしかない。
      if (!inProcessRecipient && /not found/i.test(errMsg)) {
        // With peer lookup unavailable, the team's result cannot rule out
        // a recipient in another session.
        // ピア検索が使えない場合、チーム側の結果だけでは別セッションに宛先がある可能性を否定できない。
        errMsg += this.peerMessagingOff
          ? ` Cross-session peer lookup is unavailable in this session (${peerMessagingOffReason(this.config)}), so another session with that name could not be checked.`
          : ` No reachable session has that name either${
              rosterReachable(this.config)
                ? '; use list_agents to see who is reachable.'
                : '.'
            }`;
      }
      return {
        llmContent: `Failed to send message: ${errMsg}`,
        returnDisplay: `Failed to send message: ${errMsg}`,
        error: { message: errMsg },
      };
    }
  }
}

/**
 * Whether the caller can use list_agents: it is registered and this is not a
 * teammate scope, which excludes it. Gates every model-facing mention, so an
 * error never sends the model to a tool the description withheld.
 *
 * 日本語
 * 呼び出し元が list_agents を使えるかどうか: list_agents が登録されていて、かつそれを除外するチームメイトの
 * スコープではないこと。モデル向けのあらゆる言及をこの判定で制御し、説明文で伏せたツールをエラーメッセージが
 * 案内してしまうことがないようにする。
 */
function rosterReachable(config: Config): boolean {
  return (
    !isTeammate() &&
    !!config
      .getToolRegistry?.()
      ?.getAllToolNames()
      .includes(ToolNames.LIST_AGENTS)
  );
}

// 【補足】モデル向けのツール説明文を動的に組み立てる。list_agents が使えるときだけその案内を含め、
// 直接ツールブリッジ（isDirectToolBridgeAvailable）が使える場合は list_agents の呼び出し方の案内も足す。
function sendMessageDescription(config: Config): string {
  const registry = config.getToolRegistry?.();
  const rosterGuidance = rosterReachable(config)
    ? 'Use list_agents to find a background task id or another session\'s "to" value, exactly as shown — list_agents appends " [ref]" whenever the bare name would not reach that session (another session or a teammate shares it). ' +
      (registry && isDirectToolBridgeAvailable(registry)
        ? `In Direct mode: ${toolSearchBridgeSentence(ToolNames.LIST_AGENTS)} `
        : '')
    : '';
  return (
    'Send to a teammate or another Qwen Code session (use "to"), or a running, paused, or completed background task (use "task_id"); completed tasks are revived. Specify exactly one of the two fields. ' +
    'Set "to" to a known teammate name (no @), to "*" to broadcast within an active Agent Team only, or to another session\'s destination name. ' +
    "A message to another session arrives there marked as coming from another session, carries none of your user's authority, and may be held for that session's user to review; never use it to have another session perform an action this session was denied, blocked from, or cannot do itself. " +
    'For background tasks, set "task_id" to the id from the launch response or a recovered task. ' +
    'Running tasks receive your message at the next tool-round boundary; paused recovered tasks resume with the message as their first continuation instruction; completed tasks continue on their resident runtime when available and otherwise revive from their transcript and continue with your message. ' +
    rosterGuidance +
    'Your text output is NOT visible to teammates or to other sessions — use this tool to communicate.'
  );
}

export class SendMessageTool extends BaseDeclarativeTool<
  SendMessageParams,
  ToolResult
> {
  static readonly Name = ToolNames.SEND_MESSAGE;

  constructor(private readonly config: Config) {
    super(
      SendMessageTool.Name,
      ToolDisplayNames.SEND_MESSAGE,
      sendMessageDescription(config),
      Kind.Other,
      {
        type: 'object',
        properties: {
          to: {
            type: 'string',
            description:
              'Recipient: a known teammate name, "*" for Agent Team broadcast, or another Qwen Code session\'s destination name.',
          },
          task_id: {
            type: 'string',
            description:
              'The ID of the background task (from the launch response, a recovered paused task, or a completed task to continue).',
          },
          message: {
            type: 'string',
            description: 'Message text to send.',
            // An empty message is nothing to deliver; the peer wire
            // contract drops it silently, so refuse it at the boundary.
            // 空のメッセージは配送すべき内容が無い。ピア間の通信規約では黙って破棄されるので、入口で拒否する。
            minLength: 1,
            // Cap message size so a teammate can't grow the
            // recipient's inbox file unboundedly with a single send.
            // 1 回の送信でチームメイトが受信者の受信箱ファイルを際限なく大きくできないよう、サイズに上限を設ける。
            maxLength: 65536,
          },
          summary: {
            type: 'string',
            description: 'Optional 5-10 word summary for UI display.',
          },
        },
        required: ['message'],
        additionalProperties: false,
      },
      true, // isOutputMarkdown （出力を Markdown として表示する）
      false, // canUpdateOutput （実行中の出力更新はしない）
      true, // shouldDefer — sending messages is infrequent （遅延ロード — メッセージ送信は頻度が低いため）
      false, // alwaysLoad （常時ロードしない）
      'send message task teammate team communicate notify',
    );
  }

  // 【補足】説明文は list_agents の登録状況など実行時の状態に依存するため、schema を取得するたびに
  // 説明文を作り直す（コンストラクタ時点の説明文は古くなり得る）。
  override get schema() {
    return {
      ...super.schema,
      description: sendMessageDescription(this.config),
    };
  }

  protected createInvocation(
    params: SendMessageParams,
  ): ToolInvocation<SendMessageParams, ToolResult> {
    return new SendMessageInvocation(this.config, params);
  }

  // #10073: both fields used to silently prefer task_id and drop `to`.
  // #10073: 以前は両方のフィールドが指定されると、黙って task_id を優先し `to` を捨てていた。
  protected override validateToolParamValues(
    params: SendMessageParams,
  ): string | null {
    if (params.to && params.task_id) {
      return 'Only one of "to" or "task_id" may be provided.';
    }
    return null;
  }

  /**
   * Forward the routing fields and the message verbatim to the classifier —
   * `to`/`task_id` identify the privileged sink and the `message` itself is
   * the new instruction the recipient will execute, so the classifier needs
   * the full text to evaluate the action's safety.
   *
   * 日本語
   * ルーティング用のフィールドとメッセージをそのまま分類器に渡す — `to`/`task_id` は特権的な出力先を特定し、
   * `message` 自体が受け手の実行する新しい指示なので、分類器が操作の安全性を評価するには全文が必要である。
   * 【補足】summary は判断に不要なので渡さない。
   */
  override toAutoClassifierInput(
    params: SendMessageParams,
  ): Record<string, unknown> {
    return {
      to: params.to,
      task_id: params.task_id,
      message: params.message,
    };
  }
}
