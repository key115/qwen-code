/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `/peers` — review cross-session peer traffic.
 *
 * Lists reachable peer sessions and any messages the inbound gate parked, and
 * approves or denies them. Held messages are otherwise unreachable: the gate
 * deliberately keeps them out of the model's context until a human decides.
 */
// /peers はセッション間のピア通信を確認するコマンド。
// 到達できるピアと受信判定で保留したメッセージを列挙し、承認または拒否できる。
// 人が判断するまでは保留メッセージをモデルのコンテキストに入れないため、ここで確認する必要がある。
//
// 【補足】このファイルの役割（背景）: 同じマシン上で動く複数の CLI セッション（別ターミナルなど）は、
// ソケット経由で互いにメッセージを送れる（「ピア（peer）」）。他セッションからのメッセージをそのままモデルに渡すと、
// 権限確認を省略しているセッションを踏み台にされる危険があるため、受信ゲート（inbound gate）が方針
// （accept / hold / refuse）に従って受け入れ・保留・拒否を決める。このコマンドは保留分を人が判断する窓口。
//   - /peers               … 受信方針、自分の表記、到達可能なピア一覧、保留メッセージ一覧を表示
//   - /peers approve <id>  … 保留メッセージを承認（次のターンでモデルに渡される）
//   - /peers deny <id>     … 拒否（送信者に拒否を通知）
// ピアの列挙・保留キューの実体は @qwen-code/core 側、方針の設定読み込みは config/crossSessionInbound.ts。

import {
  assignPeerLabels,
  boundPeerIdentity,
  currentModeClass,
  describeEffectiveInboundPolicy,
  displayNameForSession,
  handleFact,
  isPeerModeEmitEnabled,
  listAllPeers,
  listHeldMessages,
  peerHandleFromAddress,
  resolveHeldMessage,
  summarizeHeldMessage,
  type HeldMessageSummary,
  type PeerEntry,
} from '@qwen-code/core';
import {
  resolveCrossSessionInbound,
  type CrossSessionInboundScope,
} from '../../config/crossSessionInbound.js';
import {
  createLocalCommandResultItem,
  type LocalCommandResultSeverity,
} from '../utils/localCommandResult.js';
import { type CommandContext, CommandKind, type SlashCommand } from './types.js';

function report(
  context: CommandContext,
  text: string,
  severity: LocalCommandResultSeverity = 'info',
): void {
  context.ui.addItem(createLocalCommandResultItem(text, severity));
}

function formatAge(receivedAt: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - receivedAt) / 60_000));
  return minutes < 1 ? 'just now' : `${minutes}m ago`;
}

// 【補足】Record<K, V> はキー K（ここでは設定スコープのユニオン型）すべてに値 V を持つオブジェクト型。
// キーの書き漏れがあるとコンパイルエラーになるので、スコープが増えたときの対応漏れを防げる。
const SCOPE_LABELS: Record<CrossSessionInboundScope, string> = {
  flag: 'the --settings file',
  user: 'your user settings',
  project: "this repository's settings",
  local: 'your local project settings',
};

/**
 * One line stating the effective policy and where it came from.
 *
 * Printed unconditionally. A repository setting can override the user's own
 * choice by design, and under `refuse` nothing is ever held to hint at it, so
 * the empty-queue case is exactly when this line matters most.
 *
 * With nothing configured the line states the *rule*, not the verdict on one
 * hypothetical message. Describing a single sample used to produce a header
 * that contradicted the peers listed directly beneath it — announcing `hold`
 * above a list of peers that would every one of them be accepted.
 */
// 実際に適用する受信方針とその設定元を、常に１行で表示する。
// 設計上リポジトリの設定がユーザーの設定より優先される場合があり、refuse では保留項目も残らないため、キューが空のときこそこの行が重要になる。
// 未設定なら規則そのものを示す。
// 仮の１件の判定を見出しに使うと、一覧のピアはすべて受け入れられるのに hold と表示することがあった。
function describePolicy(context: CommandContext): string {
  const configured = resolveCrossSessionInbound(context.services.settings);
  if (configured) {
    const where = SCOPE_LABELS[configured.scope];
    const path = configured.path ? ` (${configured.path})` : '';
    const overridden =
      configured.source === 'repo'
        ? ' — a repository setting may only make this stricter, and it is doing so here'
        : '';
    return `Inbound policy: ${configured.policy} — set in ${where}${path}${overridden}`;
  }

  return `Inbound policy: not configured — ${describeParityRule()}`;
}

/**
 * The parity rule as it applies to this session right now.
 *
 * Branches on the mode-emit gate so it never describes a path the gate has
 * closed: while the gate is off nobody declares a class, so mode matching
 * cannot happen and saying otherwise would describe an unreachable outcome.
 */
// このセッションで現在適用するモード照合の規則。
// モードを通知するゲートが無効なら、どの送信者もモードの分類を宣言せず、照合は成立しない。
// 実際に起こり得る判定だけを説明する。
function describeParityRule(): string {
  const effective = describeEffectiveInboundPolicy();

  if (effective.cause === 'mode-unknown') {
    return 'holding everything until this session\'s permission mode is known';
  }
  if (effective.cause === 'no-review-surface') {
    return 'refusing peer messages; this session is non-interactive, so a held message could never be reviewed';
  }

  // Holds whatever this session's mode is, so it is said wherever a message
  // could otherwise be accepted — not where every message is held anyway.
  // この条件ではセッションのモードを問わず保留になる。
  // 通常なら受け入れる可能性がある場合にだけこの条件に言及し、すべて保留になる場合には重ねて説明しない。
  const unregistered =
    '; messages from an address that matches no registered session are held for your approval';

  if (!isPeerModeEmitEnabled()) {
    return effective.policy === 'hold'
      ? 'peer messages are held for your approval while this session bypasses permission checks'
      : `peer messages are accepted; this session prompts for permissions, so a peer cannot use it to skip a check it would face itself${unregistered}`;
  }

  const ourClass = currentModeClass() === 'bypass' ? 'bypass' : 'prompting';
  return `a peer declaring the same permission posture as this session (${ourClass}) is accepted${unregistered}; anything else is held for your approval`;
}

/**
 * How this session appears in its peers' listings.
 *
 * Named with the rule peers name it by, so the line answers the question a user
 * with several terminals open actually has: which of these rows am I, and what
 * do I tell a peer to address me as.
 */
// 他のピアの一覧から見たこのセッションの表記。
// ピアが使うものと同じ命名規則に従い、複数の端末を開いていても、自分の行と相手に伝える宛先が分かるようにする。
function describeSelf(context: CommandContext): string | undefined {
  const identity = boundPeerIdentity();
  if (!identity) return undefined;

  const name = displayNameForSession({
    ...(context.services.agentContext?.config?.topicState?.getTopic() !==
      undefined && {
      name: context.services.agentContext?.config?.topicState?.getTopic(),
    }),
    cwd: process.cwd(),
    messagingSocketPath: identity.socketPath,
  });
  // 【補足】表示名が既に "-<handle>" で終わっていればハンドルを重ねて表示しない。
  const carried = name.endsWith(`-${identity.handle}`);
  return `This session: ${name}${carried ? '' : `, handle -${identity.handle}`}`;
}

/**
 * Attribution for one held message.
 *
 * The handle comes from the address the sender asked replies at, not from the
 * name it typed. Neither is authenticated — nothing here has kernel-verified
 * sender identity — but a handle is checkable: it either names a peer in the
 * listing directly above or it names nothing, and that is stated either way.
 *
 * Reads the summary rather than the entry: both strings the sender authored
 * reach a terminal from here, and the summary is where they have been stripped
 * of escapes, bidi overrides and the box-drawing characters this CLI's own
 * dialogs are made of. Sanitizing an address is a no-op — none of those
 * characters are legal in one — so the handle is derived from the same value.
 */
// 保留メッセージの送信元表示。
// ハンドルは名乗った名前でなく、送信者が応答先に指定したアドレスから得る。
// どちらも認証済みの身元ではないが、そのハンドルが直上のピア一覧にあるかは確認できるので、結果を示す。
// 送信者が指定した２つの文字列を端末に出す際は、エスケープ、双方向テキスト制御文字、ダイアログの罫線文字を取り除いた要約を使う。
// それらの文字はアドレスでは元から使えず、整形してもハンドルの元の値は変わらない。
function describeSender(
  summary: HeldMessageSummary,
  peers: readonly PeerEntry[],
): string {
  const handle = peerHandleFromAddress(summary.claimedAddress);
  if (!handle) return summary.claimedName ?? summary.claimedAddress;

  const live = peers.filter((peer) => peer.handle === handle);
  if (live.length === 1) return `-${handle} (${live[0].displayName})`;
  if (live.length > 1) return `-${handle} (${live.length} peers share it)`;
  const claimed = summary.claimedName ? `; claims "${summary.claimedName}"` : '';
  return `-${handle} (not reachable${claimed})`;
}

// 【補足】引数なしの /peers で表示する一覧を組み立てる。構成:
//   1. 受信方針の説明（describePolicy）  2. このセッションの表記（describeSelf）
//   3. 到達可能なピア一覧               4. 保留メッセージ一覧（id・送信元・保留理由・経過時間・プレビュー）
async function renderOverview(context: CommandContext): Promise<void> {
  const [peers, held] = [await listAllPeers(), listHeldMessages()];
  const now = Date.now();
  const lines: string[] = [describePolicy(context), ''];

  const self = describeSelf(context);
  if (self) lines.push(self, '');

  lines.push(
    peers.length === 0
      ? 'Peer sessions: none reachable.'
      : `Peer sessions (${peers.length}):`,
  );
  const labels = assignPeerLabels(peers);
  for (const peer of peers) {
    const label = labels.get(peer) ?? peer.displayName;
    const handle = handleFact(label, peer);
    lines.push(
      `  ${label} — ${peer.session.kind ?? 'interactive'}, ` +
        `${peer.session.status ?? 'unknown'}, cwd ${peer.session.cwd}` +
        `${handle ? `, ${handle}` : ''}`,
    );
  }

  lines.push('');
  if (held.length === 0) {
    lines.push('Held messages: none.');
  } else {
    lines.push(`Held messages (${held.length}):`);
    for (const entry of held) {
      // The same summary the approval dialog renders, so neither surface can
      // show the body while omitting what came with it.
      // 承認ダイアログと同じ要約を使い、どちらの画面でも添付情報を省いて本文だけを表示しないようにする。
      const summary = summarizeHeldMessage(entry);
      lines.push(
        `  [${entry.id}] from ${describeSender(summary, peers)} · ${entry.cause} · ` +
          `${formatAge(entry.receivedAt, now)}`,
      );
      lines.push(`      ${summary.preview}`);

      const notes: string[] = [];
      if (summary.attachmentCount > 0) {
        notes.push(
          `${summary.attachmentCount} file(s) already copied into this session`,
        );
      }
      if (summary.truncated) notes.push('preview shortened; approving delivers the full message');
      if (notes.length > 0) lines.push(`      (${notes.join('; ')})`);
    }
    lines.push('');
    lines.push('Approve with /peers approve <id>, decline with /peers deny <id>.');
  }

  report(context, lines.join('\n'));
}

export const peersCommand: SlashCommand = {
  name: 'peers',
  description: 'List peer sessions and review held cross-session messages',
  kind: CommandKind.BUILT_IN,
  autoExecute: false,
  argumentHint: '[approve <id> | deny <id>]',
  action: async (context: CommandContext, args: string) => {
    // 【補足】配列の分割代入で 1 語目を動詞（approve/deny）、2 語目をメッセージ ID として取り出す。
    const [verb, id] = args.trim().split(/\s+/).filter(Boolean);
    if (!verb) {
      await renderOverview(context);
      return;
    }

    if (verb !== 'approve' && verb !== 'deny') {
      report(context, 'Usage: /peers [approve <id> | deny <id>]', 'error');
      return;
    }
    if (!id) {
      report(context, `Usage: /peers ${verb} <id>`, 'error');
      return;
    }

    // 【補足】結果は 'delivered'（承認して配送予約）、'dropped'（拒否）、それ以外（該当 ID なし）。
    const outcome = resolveHeldMessage(id, verb);
    switch (outcome) {
      case 'delivered':
        report(context, `Approved ${id}; it will run on the next turn.`);
        return;
      case 'dropped':
        report(context, `Declined ${id}; the sender was told it was denied.`);
        return;
      default:
        report(
          context,
          `No held message with id ${id}. Run /peers to see the current list.`,
          'error',
        );
    }
  },
};
