/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { peerMessagingOffReason } from '../ipc/peer-messaging-guidance.js';
import {
  advertisablePeerAddress,
  listMessageablePeers,
} from '../ipc/peer-directory.js';
import { isInProcessRecipient } from '../ipc/peer-routing.js';
import { getOwnPeerIdentity } from '../ipc/peer-send.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
} from './tools.js';

// 【補足】このファイルの役割: LLM 向けツール `list_agents` の実装。
// 次の 2 種類の「メッセージを送れる相手」を JSON で一覧化して LLM に返す。
//   1. このセッション内のバックグラウンドサブエージェント（BackgroundTaskRegistry に登録されたもの）
//   2. 同じマシン上で到達可能な他の Qwen Code セッション（ピア。../ipc/peer-directory.ts で発見）
// LLM はここで得た task_id や "to" を send_message ツールの宛先に使う。
// 登録: packages/core/src/config/config.ts で new ListAgentsTool(this) として遅延登録される。
// Agent Team のチームメイトは別の仕組み（チームメッセージング）で結果が届くため、ここには載せない。

// 【補足】引数なしツールなので、パラメータ型は「キーを一切持たないオブジェクト」
// （Record<string, never> は、どのキーの値も never＝存在し得ないことを表す型）。
export type ListAgentsParams = Record<string, never>;

class ListAgentsInvocation extends BaseToolInvocation<
  ListAgentsParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: ListAgentsParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return 'List ordinary background subagents and reachable sessions';
  }

  // 【補足】処理の流れ:
  //   1. バックグラウンド化されたサブエージェントを列挙し、送信可否（can_message）や
  //      再開不可の理由（resume_blocked_reason）を付けて snake_case の JSON 形に変換する。
  //   2. 自分の受信箱（inbox）がある場合だけ、他セッション（ピア）を列挙し自分自身を除外する。
  //   3. 予約済みの宛先名と衝突しない、一意に届く宛先文字列（to）だけを広告する。
  //   4. どちらも 0 件なら説明的なメッセージ、あれば JSON 文字列を llmContent として返す。
  async execute(): Promise<ToolResult> {
    const agents = this.config
      .getBackgroundTaskRegistry()
      .getAll()
      .filter((entry) => entry.isBackgrounded)
      .map((entry) => ({
        task_id: entry.agentId,
        ...(entry.subagentType ? { subagent_type: entry.subagentType } : {}),
        description: entry.description,
        status: entry.status,
        can_message:
          !entry.resumeBlockedReason &&
          !entry.messagesBlockedReason &&
          (entry.status === 'running' ||
            entry.status === 'paused' ||
            entry.status === 'completed'),
        ...(entry.resumeBlockedReason || entry.messagesBlockedReason
          ? {
              resume_blocked_reason:
                entry.resumeBlockedReason ?? entry.messagesBlockedReason,
            }
          : {}),
      }));

    // Peer sessions are only listed once this session has an inbox of its
    // own: without one a message could be sent but never answered, and
    // advertising a one-way address invites exactly that.
    // Every incarnation of this session is dropped: `qwen --resume <id>`
    // in a second pane runs the same id under another process, and a twin
    // advertised here would be sent to as a peer — sendToPeer excludes by
    // the same rule, so the listing never shows an address the send path
    // treats as self.
    //
    // By session id alone. The reply address used to join the test, and
    // stopped meaning "the same session" once a process could host
    // several: they share one inbox, so filtering on it would hide every
    // sibling of this session from the listing.
    //
    // 日本語
    // ピアセッションは、このセッション自身が受信箱（inbox）を持っている場合にだけ一覧に出す。
    // 受信箱が無いとメッセージを送れても返信を受け取れず、一方通行のアドレスを広告すると
    // まさにその状況を招くため。
    // このセッションのあらゆる「化身（incarnation）」を除外する: 別ペインで
    // `qwen --resume <id>` を実行すると同じ ID が別プロセスで動き、ここで広告された双子は
    // ピアとして送信先にされてしまう。sendToPeer も同じ規則で除外するので、送信経路が
    // 「自分自身」とみなすアドレスを一覧に表示することは決してない。
    //
    // 判定はセッション ID だけで行う。以前は返信アドレスも条件に含めていたが、1 つのプロセスが
    // 複数セッションをホストできるようになって「同じセッション」を意味しなくなった。それらは
    // 1 つの受信箱を共有するため、受信箱で絞り込むとこのセッションの兄弟がすべて一覧から隠れてしまう。
    const slot = this.config.getSessionRegistrySlot();
    const self = await getOwnPeerIdentity(slot);
    let peers = self
      ? (await listMessageablePeers()).filter(
          (peer) => peer.sessionId !== self.sessionId,
        )
      : [];
    if (self && peers.some((peer) => peer.ipcPath === self.ipcPath)) {
      // The id filter above can read this session's record from before
      // a re-id patch landed (/clear, or a peer-driven re-assert); the
      // address does not move on a re-id, so an entry on this session's
      // own inbox is re-read before it is advertised as a sibling.
      // sendToPeer applies the same re-read before sending.
      // 日本語
      // 上の ID フィルタは、再 ID 化パッチ（/clear や、ピア主導の再アサート）が反映される前の
      // このセッションのレコードを読んでいる可能性がある。再 ID 化してもアドレスは変わらないので、
      // このセッション自身の受信箱上にあるエントリは、兄弟として広告する前に読み直す。
      // sendToPeer も送信前に同じ読み直しを行う。
      const fresh = await getOwnPeerIdentity(slot);
      if (fresh) {
        peers = peers.filter(
          (peer) =>
            peer.ipcPath !== self.ipcPath || peer.sessionId !== fresh.sessionId,
        );
      }
    }

    // send_message claims some addresses before it looks at peers — the
    // broadcast keyword, and with a team active the leader handle, the
    // lead agent id and member names. Validate every candidate against
    // that same rule and the peer-address grammar before advertising it.
    // 日本語
    // send_message はピアを見る前にいくつかの宛先を先取りする — ブロードキャスト用キーワード、
    // そしてチームが有効ならリーダーのハンドル、リードエージェント ID、メンバー名。
    // 広告する前に、すべての候補をその同じ規則とピアアドレスの文法で検証する。
    const teamFile = this.config.getTeamManager()?.getTeamFile();
    const isReserved = (address: string): boolean =>
      isInProcessRecipient(address, teamFile);
    const sessions = peers.flatMap((peer) => {
      const to = advertisablePeerAddress(peer, peers, isReserved);
      // A ref collision plus adversarial literal names can leave no string
      // in the supported grammar that uniquely selects this peer. Do not
      // advertise a misleading address that would route elsewhere.
      // 日本語
      // ref の衝突と悪意ある名前の組み合わせによっては、サポートされた文法の中で
      // このピアを一意に選べる文字列が存在しないことがある。別の相手に届いてしまう
      // 誤解を招くアドレスは広告しない。
      // 【補足】flatMap で [] を返すとその要素は結果から消える（filter と map を同時に行う書き方）。
      if (to === undefined) return [];
      // A registry writer can record a finite-but-Date-invalid startedAt;
      // toISOString would throw and take the whole listing down with it.
      // 日本語
      // レジストリの書き手は、有限値だが Date としては無効な startedAt を記録しうる。
      // そのまま toISOString を呼ぶと例外が出て一覧全体が失敗するので、無効なら省略する。
      const startedAt = new Date(peer.startedAt);
      return [
        {
          to,
          name: peer.name,
          ref: peer.ref,
          cwd: peer.cwd,
          kind: peer.kind,
          ...(Number.isNaN(startedAt.getTime())
            ? {}
            : { started_at: startedAt.toISOString() }),
        },
      ];
    });

    if (agents.length === 0 && sessions.length === 0) {
      const message =
        'No ordinary background subagents are available in this session' +
        (self
          ? ', and no other Qwen Code session on this machine is reachable. '
          : `. Other Qwen Code sessions cannot be discovered from this session (${peerMessagingOffReason(this.config)}). `) +
        'Named Agent Team teammates are not listed here; their results are ' +
        'delivered automatically through team messaging, so do not use ' +
        'list_agents to wait for a teammate.' +
        (self ? ` This session is named "${self.name}".` : '');
      return { llmContent: message, returnDisplay: message };
    }

    const counts: string[] = [];
    if (agents.length > 0) {
      counts.push(
        `${agents.length} background agent${agents.length === 1 ? '' : 's'}`,
      );
    }
    if (sessions.length > 0) {
      counts.push(
        `${sessions.length} other session${sessions.length === 1 ? '' : 's'}`,
      );
    }

    return {
      llmContent: JSON.stringify({
        agents,
        // This session's own handle, so a model that sees its own name in
        // a peer's message — or is told "reply to X" — can recognise it
        // instead of trying to message itself.
        // 日本語
        // このセッション自身のハンドル。ピアのメッセージ中に自分の名前を見たモデルや、
        // 「X に返信して」と言われたモデルが、それを自分だと認識し、自分宛てに送ろうとしないようにする。
        ...(self ? { self: { name: self.name, ref: self.ref } } : {}),
        ...(sessions.length > 0 ? { sessions } : {}),
      }),
      returnDisplay: `Listed ${counts.join(' and ')}.`,
    };
  }
}

// 【補足】list_agents ツールの宣言。説明文は LLM へのプロンプトの一部となり、
// 「チームメイト待ちには使わない」「他セッションは部下ではなく対等なピア」などの使い方を指示する。
// 末尾の位置引数 true, false, true は isOutputMarkdown, canUpdateOutput, shouldDefer
// （= 初期の関数宣言リストから外し ToolSearch 経由で発見させる）に対応する。
export class ListAgentsTool extends BaseDeclarativeTool<
  ListAgentsParams,
  ToolResult
> {
  static readonly Name = ToolNames.LIST_AGENTS;

  constructor(private readonly config: Config) {
    super(
      ListAgentsTool.Name,
      ToolDisplayNames.LIST_AGENTS,
      'List addressable ordinary background subagents in this session and, when cross-session messaging is on, the other Qwen Code sessions on this machine.\n\n' +
        'Including agents restored from a prior session run, plus this ' +
        "session's own name. " +
        'Named Agent Team teammates are NOT listed here: they have their own ' +
        'team lifecycle and deliver their final reports automatically, so do ' +
        'not use list_agents (or poll task_list) to wait for a teammate. Use ' +
        'the returned task_id with send_message to continue a running, ' +
        'paused, or completed agent; use a session\'s "to" value verbatim to ' +
        'message that session. Each session also reports a "kind" saying ' +
        'what registered it (tui: someone at a terminal, headless or serve: ' +
        'a session another program drives, external: not a Qwen Code ' +
        "session at all) — it is that session's own claim about itself, " +
        'useful for deciding whether a person is likely to read what you ' +
        'send, and nothing more. Other sessions are peers, not your ' +
        "workers — do not delegate this session's work to them.",
      Kind.Read,
      {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      true,
      false,
      true,
    );
  }

  protected createInvocation(
    params: ListAgentsParams,
  ): ToolInvocation<ListAgentsParams, ToolResult> {
    return new ListAgentsInvocation(this.config, params);
  }
}
