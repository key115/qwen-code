/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Inbound side of the peer transport.
 *
 * Binds a Unix Domain Socket inside a 0700 directory, reads newline-delimited
 * JSON frames, and hands accepted user frames to the prompt queue. Filesystem
 * permissions are the entire isolation story here — there is no verified sender
 * identity. See docs/designs/2026-08-08-cross-session-peer-messaging.md §6.8.
 *
 * 日本語
 * ピア間通信（transport）の受信側。
 *
 * パーミッション 0700 のディレクトリ内に Unix ドメインソケット（UDS）を bind し、改行区切りの
 * JSON（NDJSON）フレームを読み、受け入れたユーザーフレームをプロンプトキューに渡す。
 * ここでの隔離はファイルシステムのパーミッションがすべてであり、検証済みの送信者識別情報は無い。
 * 詳細は docs/designs/2026-08-08-cross-session-peer-messaging.md §6.8 を参照。
 */

// 【補足】このファイルの役割と全体の流れ:
//   1. startUdsMessaging: ソケットを bind して待ち受ける
//      （packages/harness/cli/src/startup/crossSessionMessaging.ts が起動時に呼ぶ）。
//   2. attachLineReader: 接続ごとにバイト列を NDJSON の 1 行ずつに分割する。
//   3. routeInbound: フレームの type で振り分ける。
//      - 'control' → handleControlFrame（自分が送ったメッセージの受領通知）
//      - 'user'    → handleUserFrame（他セッションからのメッセージ本体）
//   4. handleUserFrame: エンベロープ検証・ループ検出の後、inbound-policy.ts の
//      decideInboundPolicy で accept（受理）/ hold（ユーザー承認待ち）/ refuse（拒否）を決め、
//      applyInboundPolicy でキューへ投入するか保留する。
//   5. makeReceiptSink: 判定結果を送信元へ受領通知（control フレーム）として返す。
// 受け入れられたメッセージは、このセッションのモデルへの次のユーザー入力として処理される。

import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import * as path from 'node:path';
import {
  BRAND_TEMP_PATH_SLUG,
  ENV_MESSAGING_SELF_TOKEN,
  ENV_MESSAGING_SOCKET,
} from '../config/brand.js';
import type { QueuedCommand, QueuePriority } from '../input/types.js';
import { enqueuePendingNotification } from '../services/messageQueueManager.js';
import { runLogger } from '../utils/runLogger.js';
import {
  boundMessagingSocket,
  setBoundMessagingSocket,
} from './bound-socket.js';
import {
  buildCrossSessionEnvelope,
  parseCrossSessionEnvelope,
} from './cross-session-envelope.js';
import {
  applyInboundPolicy,
  decideInboundPolicy,
  currentModeClass,
  setPeerReceiptSink,
  HOLD_SETTLEMENT_BUDGET_MS,
  type PeerMessageStatus,
} from './inbound-policy.js';
import {
  UDS_ADDRESS_PREFIX,
  hopChainContains,
  hopIdForAddress,
  isLocalIpcPath,
  isValidPeerAddress,
  parsePeerAddress,
  toUdsAddress,
} from './peer-address.js';
import { peerDropReporter, type PeerDropReason } from './peer-guard.js';
import { injectPeerFilePrefix, materializePeerFiles } from './peer-files.js';
import { sanitizeForDisplay } from './peer-message-preview.js';
import { isKnownPeerAddress, probeSocket } from './session-registry.js';
import {
  admitReceiptForOutstandingSend,
  ownSelfToken,
  sendControlFrame,
} from './uds-client.js';

/**
 * Conservative `sun_path` bound. Linux allows 108 bytes and macOS 104; using the
 * smaller keeps one code path.
 *
 * 日本語
 * `sun_path`（ソケットアドレス構造体のパス欄）の保守的な上限。Linux は 108 バイト、
 * macOS は 104 バイトまで許すので、小さい方に合わせて処理を 1 本にしている。
 */
const MAX_SUN_PATH_BYTES = 104;

/** Largest single NDJSON frame this server will assemble. （このサーバーが組み立てる NDJSON フレーム 1 つの最大サイズ） */
const MAX_FRAME_BYTES = 1024 * 1024;

const NEWLINE_BYTE = 0x0a;

// 【補足】ソケットを置くディレクトリ名（例: qwen-code-socks）。
const SOCKET_DIR_NAME = `${BRAND_TEMP_PATH_SLUG}-socks`;

/**
 * Shortest base a socket can live under, and the fallback for every other one.
 *
 * `/tmp` rather than `os.tmpdir()`: on macOS the latter is a per-user
 * `/var/folders/<hash>/T` around 50 bytes long, which eats half the `sun_path`
 * budget and renders as an unreadable wall wherever an address is displayed.
 *
 * 日本語
 * ソケットを置ける最も短いベースディレクトリで、他のすべての場合のフォールバック先。
 *
 * `os.tmpdir()` ではなく `/tmp` を使う。macOS では前者がユーザーごとの
 * `/var/folders/<hash>/T` という 50 バイト前後のパスになり、`sun_path` の予算の半分を食う上、
 * アドレスを表示する場所で読めない文字の壁になってしまうため。
 */
const DEFAULT_SOCKET_BASE = '/tmp';

/** This process's uid, or 0 where the platform has no concept of one. （このプロセスの uid。uid の概念が無いプラットフォーム（Windows）では 0） */
function currentUid(): number {
  return process.getuid?.() ?? 0;
}

/**
 * Whether this user can bind inside the given socket directory.
 *
 * A directory that does not exist yet is usable — we create it. An existing one
 * is usable only when this uid owns it, because the `0700` mode it is bound
 * under makes it unusable to everyone else. `/tmp` is shared, so the name may
 * well already belong to another user on a multi-user host.
 *
 * 日本語
 * このユーザーが、指定のソケットディレクトリ内で bind できるかどうか。
 *
 * まだ存在しないディレクトリは使える（自分で作る）。既存のものは、この uid が所有している
 * 場合だけ使える。`0700` のモードで作られるため、所有者以外には使えないからである。
 * `/tmp` は共有なので、マルチユーザーのホストではその名前がすでに別ユーザーのものである
 * 可能性が十分にある。
 */
function isUsableSocketDir(directory: string): boolean {
  try {
    return lstatSync(directory).uid === currentUid();
  } catch {
    // Does not exist, or sits somewhere we cannot stat. Either way the bind
    // path's own verification is the one that decides.
    // （存在しないか stat できない場所にある。どちらにしても判断は bind 処理側の検証
    // （ensureOwnPrivateDirectory）に任せる）
    return true;
  }
}

/**
 * Default socket path for this process.
 *
 * Prefers `XDG_RUNTIME_DIR`, which is per-user, `0700` and typically tmpfs
 * where it exists at all, and otherwise uses `/tmp`. The shared directory name
 * gives way to a uid-scoped one when another user got there first: it is
 * `0700`, so without this a second user on the same host could never bind.
 *
 * 日本語
 * このプロセスの既定のソケットパス。
 *
 * `XDG_RUNTIME_DIR` を優先する（存在すれば、ユーザーごと・`0700`・通常は tmpfs）。無ければ
 * `/tmp` を使う。共有ディレクトリ名を別ユーザーが先に作っていた場合は uid 付きの名前に切り替える。
 * そのディレクトリは `0700` なので、これが無いと同じホストの 2 人目のユーザーは bind できない。
 * 【補足】例: /run/user/1000/qwen-code-socks/12345.sock、または /tmp/qwen-code-socks-1000/12345.sock
 * （ファイル名はプロセスの pid）。cli/src/startup/crossSessionMessaging.ts が、明示パスが
 * 指定されなかったときに使う。
 */
export function getDefaultUdsSocketPath(): string {
  const base = process.env['XDG_RUNTIME_DIR'] || DEFAULT_SOCKET_BASE;
  const shared = path.join(base, SOCKET_DIR_NAME);
  const directory = isUsableSocketDir(shared)
    ? shared
    : path.join(base, `${SOCKET_DIR_NAME}-${currentUid()}`);

  const preferred = path.join(directory, `${process.pid}.sock`);
  if (Buffer.byteLength(preferred) <= MAX_SUN_PATH_BYTES) return preferred;

  // Only reachable from a long XDG_RUNTIME_DIR now that the default base is
  // `/tmp`, and shorter than what it replaces because no base is shorter.
  // （既定ベースが `/tmp` になった今、ここに来るのは長い XDG_RUNTIME_DIR の場合だけ。
  // これより短いベースは無いので、置き換え前より必ず短くなる）
  return path.join(
    DEFAULT_SOCKET_BASE,
    `${SOCKET_DIR_NAME}-${currentUid()}`,
    `${process.pid}.sock`,
  );
}

/**
 * Mints the descendant token unless one was inherited.
 *
 * Provenance only: a peer presenting our token is our own descendant. It is not
 * an authenticator and must never gate anything but a default policy choice.
 *
 * 日本語
 * 継承したトークンが無ければ「子孫トークン（descendant token）」を新たに発行する。
 *
 * 出自（provenance）を示すだけのもの: 自分のトークンを提示するピアは自分の子孫である。
 * 認証手段ではないので、既定のポリシー選択以外のゲートに使ってはならない。
 * 【補足】環境変数に入れることで、このプロセスが起動する子プロセスに自動で引き継がれる。
 * 子から届いたフレームの self_token と比較して selfSent ヒントを作る（handleUserFrame 参照）。
 */
export function ensureSelfToken(): string {
  const existing = ownSelfToken();
  if (existing) return existing;
  const token = randomUUID();
  process.env[ENV_MESSAGING_SELF_TOKEN] = token;
  return token;
}

// Re-exported so this stays the import site it has always been; the state moved
// to its own module because the send path needs it too and cannot import back.
// （以前からの import 先を維持するために再エクスポートしている。状態自体は送信側も必要とし、
// かつ送信側からここへ import し返すと循環してしまうため、別モジュール bound-socket.ts に移した）
export { boundMessagingSocket };

// 【補足】startUdsMessaging の戻り値。close() で待ち受けを停止しソケットファイルを削除する。
export interface UdsMessagingHandle {
  socketPath: string;
  close(): Promise<void>;
}

export interface StartUdsMessagingOptions {
  /** True when the path came from `--messaging-socket-path`. （パスが `--messaging-socket-path` で明示指定された場合 true） */
  isExplicit?: boolean;
  /** Resolves the current session id at delivery time. （配信時点の現在のセッション ID を返す関数） */
  getSessionId: () => string;
}

// 【補足】受信した 1 行の JSON の形。外部から来る信頼できないデータなので、
// 全フィールドを unknown として受け、asString などで検証してから使う。
interface InboundFrame {
  type?: unknown;
  msg_id?: unknown;
  uuid?: unknown;
  priority?: unknown;
  from?: unknown;
  self_token?: unknown;
  message?: { role?: unknown; content?: unknown };
  file_attachments?: unknown;
  action?: unknown;
  status?: unknown;
  orig_msg_id?: unknown;
}

// 【補足】受領通知として受け付ける状態: held=保留、denied=拒否、expired=期限切れ、delivered=配信済み。
const RECEIPT_STATUSES: readonly string[] = [
  'held',
  'denied',
  'expired',
  'delivered',
];

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Drops a frame the gate will never see, inside the drop reporter's suppression
 * window: a looping or hostile peer produces these as fast as it can write, so
 * the report is rate-limited rather than logged per frame.
 *
 * 日本語
 * ゲート（受信ポリシー判定）まで届かないフレームを、破棄レポーターの抑制期間内で捨てる。
 * ループしているピアや悪意あるピアは書けるだけの速さでこうしたフレームを生成するので、
 * フレームごとにログを出すのではなくレート制限付きで報告する。
 */
function dropInbound(from: string, reason: PeerDropReason): void {
  peerDropReporter.report({ from, reason });
}

// 【補足】フレームの priority を検証する。'now'（即時）/'later'（後回し）以外はすべて 'next'。
function asPriority(value: unknown): QueuePriority {
  return value === 'now' || value === 'later' ? value : 'next';
}

/**
 * Notifies the local model when one of its sends was parked, rejected, or
 * finally delivered after being parked.
 *
 * `delivered` is otherwise silent: the common case should not add a turn. The
 * exception is a message this session was told to wait on — leaving that
 * instruction unresolved is what made the wait indefinite.
 *
 * The delivered wording deliberately does not claim approval. A policy or
 * permission-mode change releasing the queue produces the same `delivered`
 * status as a human answering the prompt, and nothing on the wire tells them
 * apart, so asserting either would sometimes be false.
 *
 * 日本語
 * 自分の送信が保留された・拒否された・保留後に最終的に配信された、のいずれかのときに、
 * ローカルのモデルに通知する。
 *
 * `delivered` は通常は無通知。よくあるケースでターンを増やすべきではないため。例外は、
 * このセッションが「待て」と指示されていたメッセージで、その指示を解消しないまま放置したことが
 * 待ちを無期限にしていた原因だった。
 *
 * delivered の文言はあえて「承認された」とは言わない。ポリシーや権限モードの変更でキューが
 * 解放された場合も、人間がプロンプトに答えた場合と同じ `delivered` になり、通信内容から
 * 両者を区別できないので、どちらかを断言すると誤りになることがあるため。
 * 【補足】通知は enqueuePendingNotification で 'task-notification' モード・priority 'later' の
 * メタメッセージとしてキューに積まれ、モデルの次のターンで読まれる。customContext/sessionId は
 * 送信時のターン情報で、正しいセッション（サブエージェント等）を起こすために使う。
 */
function notifySenderOfReceipt(
  status: PeerMessageStatus,
  peer: string,
  wasHeld: boolean,
  customContext?: Readonly<Record<string, string>>,
  sessionId?: string,
): void {
  if (status === 'delivered' && !wasHeld) return;
  const detail =
    status === 'delivered'
      ? 'is no longer held and has been delivered'
      : status === 'held'
        ? 'is awaiting that user\'s approval before it is delivered'
        : status === 'denied'
          ? 'was declined by that session'
          : 'expired before that session reviewed it';
  // A delivered message is now in that session's queue, so the advice is to
  // expect an answer rather than to stop waiting for one.
  // （配信済みのメッセージは相手セッションのキューに入っているので、待つのをやめるのではなく
  // 返事を期待するよう助言する）
  const advice =
    status === 'delivered'
      ? 'That session will act on it in its own time; do not resend it.'
      : 'Do not resend it; continue with other work.';
  enqueuePendingNotification({
    prompt: `Your cross-session message to ${peer} ${detail}. ${advice}`,
    commandMode: 'task-notification',
    priority: 'later',
    isMeta: true,
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(customContext !== undefined ? { customContext } : {}),
  });
}

// 【補足】受領通知（control フレーム）の処理。自分が過去に送ったメッセージの ID と照合し
// （uds-client.ts の admitReceiptForOutstandingSend）、一致したときだけモデルに通知する。
// 照合できない通知（偽造・期限切れ）はデバッグログだけ出して無視する。
function handleControlFrame(frame: InboundFrame): void {
  if (frame.action !== 'peer_message_status') return;
  const status = asString(frame.status);
  const origMsgId = asString(frame.orig_msg_id);
  if (!status || !RECEIPT_STATUSES.includes(status) || !origMsgId) return;

  const admitted = admitReceiptForOutstandingSend(
    origMsgId,
    status as PeerMessageStatus,
  );
  if (!admitted) {
    runLogger.debug(`[uds-messaging] Unmatched receipt for ${origMsgId}`);
    return;
  }
  notifySenderOfReceipt(
    status as PeerMessageStatus,
    admitted.to,
    admitted.wasHeld,
    admitted.customContext,
    admitted.sessionId,
  );
}

/** Per-server context, so identity comes from the bind rather than a global. （サーバーごとのコンテキスト。識別情報をグローバル変数ではなく bind 結果から得るため） */
export interface InboundContext {
  getSessionId: () => string;
  /** This server's own reply address. （このサーバー自身の返信先アドレス） */
  ownAddress: string;
}

// 【補足】他セッションからのユーザーメッセージ 1 件を処理する。手順:
//   1. message.content をエンベロープとして解析。不正なら破棄。
//   2. 送信元が自分自身（self-echo）、またはホップチェーンに自分が含まれる（ループ）なら破棄。
//   3. 送信元がレジストリにある既知ピアか確認（isKnownPeerAddress）。
//   4. ヒント（selfSent / fromMode / knownPeer）から受信ポリシーを決定（decideInboundPolicy）。
//   5. refuse なら添付を書き出す前に拒否して終了。
//   6. それ以外は添付ファイルをこのセッションの領域へコピー（materializePeerFiles）してから、
//      applyInboundPolicy でキュー投入（accept）または保留（hold）する。
async function handleUserFrame(
  frame: InboundFrame,
  context: InboundContext,
): Promise<void> {
  const { getSessionId, ownAddress: myAddress } = context;
  const raw = asString(frame.message?.content);
  if (!raw) return;

  const envelope = parseCrossSessionEnvelope(raw);
  if (!envelope) {
    dropInbound(asString(frame.from) ?? 'unknown', 'invalid-envelope');
    return;
  }

  const from = envelope.from ?? asString(frame.from) ?? 'unknown';

  if (from === myAddress) {
    dropInbound(from, 'self-echo');
    return;
  }
  // Against a chain built by something that relays. This process never builds
  // one — every send is a single hop — so a chain arriving with our own hop in
  // it came back to us the long way round.
  // （中継を行う何かが作ったチェーンへの対策。このプロセス自身はチェーンを作らない
  // （送信は常に 1 ホップ）ので、自分のホップを含むチェーンが届いたなら、遠回りして
  // 自分に戻ってきたということ）
  if (hopChainContains(envelope.hopChain, hopIdForAddress(myAddress))) {
    dropInbound(from, 'loop-detected');
    return;
  }

  // Resolved here rather than inside the receipt sink. The sink has to stay
  // synchronous: `hold` puts `held` on the wire before offering the message to a
  // review surface, so that a surface answering synchronously cannot land
  // `delivered` ahead of the `held` that explains it. Awaiting a registry read
  // inside the sink would turn that ordering into a race. The gate, the approval
  // dialog and the delivered message's marker want the same answer, so one read
  // serves all of them — and it comes first because the gate is one of them.
  //
  // 日本語
  // 受領通知の送信処理（receipt sink）の中ではなく、ここで解決しておく。sink は同期的で
  // なければならない: `hold` はメッセージを確認画面に出す前に `held` を送信するので、
  // 同期的に応答する画面があっても、その説明となる `held` より先に `delivered` が届くことはない。
  // sink 内でレジストリ読み込みを await すると、この順序が競合状態になってしまう。
  // ゲート、承認ダイアログ、配信メッセージのマーカーはすべて同じ答えを必要とするので、
  // 1 回の読み込みで全部を賄う。ゲートもその 1 つなので、最初に行う。
  const knownPeer = await isKnownPeerAddress(from);

  // 【補足】ポリシー判定のヒント:
  //   selfSent  = 自分の子孫プロセスからの送信か（self_token の一致）
  //   fromMode  = 送信元の権限モード分類（エンベロープ記載、自己申告）
  //   knownPeer = 送信元がレジストリに載っているか
  const selfToken = ownSelfToken();
  const hints = {
    selfSent: selfToken !== undefined && frame.self_token === selfToken,
    ...(envelope.fromMode !== undefined && { fromMode: envelope.fromMode }),
    knownPeer,
  };
  const decision = decideInboundPolicy(hints);

  const msgId = asString(frame.msg_id);
  const baseMessage = {
    from,
    ...(envelope.fromName !== undefined && { fromName: envelope.fromName }),
    ...(msgId !== undefined && { msgId }),
    knownPeer,
    hints,
  };

  // `attachmentCount` is passed rather than closed over: the refuse path builds
  // its command before anything is materialized, and reading a variable that is
  // assigned later would report whatever the last message happened to bring.
  //
  // 日本語
  // `attachmentCount` はクロージャで捕捉せず引数で渡す。refuse の経路は添付を書き出す前に
  // コマンドを作るので、後で代入される変数を読むと、直前のメッセージが持ってきた値を
  // 報告してしまうため。
  // 【補足】buildCommand はキューに積む QueuedCommand（モデルへの入力 1 件）を作る。
  // prompt にはエンベロープで包んだ本文が入り、origin には表示・承認 UI 用の素の情報が入る。
  const buildCommand = (
    body: string,
    attachmentCount: number,
  ): QueuedCommand => ({
    prompt: buildCrossSessionEnvelope({ ...envelope, body }),
    commandMode: 'prompt',
    priority: asPriority(frame.priority),
    isMeta: true,
    // A peer's leading slash is text, never a command in this session.
    // （ピアのメッセージ先頭の `/` はただのテキストで、このセッションのスラッシュコマンドとしては扱わない）
    skipSlashCommands: true,
    // Minted here, never taken from the frame. This is the public dedup and
    // cancellation identity: it picks the representative of a coalesced batch
    // and keys the lifecycle events handed to an SDK client, so a peer choosing
    // it could cancel or displace work this session is already running. The
    // sender mints a fresh one per message anyway, so the value carries nothing
    // across the wire that is worth preserving.
    //
    // 日本語
    // ここで新規発行し、フレームの値は決して使わない。これは公開された重複排除・キャンセル用の
    // 識別子で、まとめられたバッチの代表を選んだり、SDK クライアントに渡すライフサイクルイベントの
    // キーになったりする。ピアが値を選べると、このセッションで実行中の作業をキャンセルしたり
    // 押しのけたりできてしまう。どうせ送信側もメッセージごとに新しい値を作るので、通信経由で
    // 保持する価値のある情報は無い。
    uuid: randomUUID(),
    sessionId: getSessionId(),
    // Peer-authored text bound for a terminal: collapsing whitespace takes out
    // newlines and tabs but leaves ESC and bidi overrides exactly where they are.
    // （端末に出るピアのテキスト。空白の畳み込みでは改行やタブは消えるが、ESC や bidi
    // オーバーライドはそのまま残るので、先に sanitizeForDisplay を通す）
    displaySummary: sanitizeForDisplay(envelope.body)
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80),
    origin: {
      kind: 'peer' as const,
      transport: 'uds' as const,
      from,
      ...(envelope.fromName !== undefined && { name: envelope.fromName }),
      body: envelope.body,
      ...(msgId !== undefined && { msgId }),
      ...(envelope.fromMode !== undefined && { fromMode: envelope.fromMode }),
      ...(envelope.hopChain !== undefined && { hopChain: envelope.hopChain }),
      ...(hints.selfSent && { selfSent: true }),
      knownPeer,
      ...(attachmentCount > 0 && { attachmentCount }),
    },
  });

  // Refuse must settle before any attachment byte reaches disk, otherwise a
  // session that opted out is still coerced into writing a peer's files.
  // （refuse は添付ファイルの 1 バイトでもディスクに書かれる前に確定させる。そうしないと、
  // 受信を拒否する設定のセッションでもピアのファイルを書かされてしまう）
  if (decision.policy === 'refuse') {
    applyInboundPolicy(
      { ...baseMessage, command: buildCommand(envelope.body, 0) },
      decision,
    );
    peerDropReporter.report({ from, reason: 'refused' });
    return;
  }

  // Attachments are written before the hold gate rather than after it. Copying
  // captures the bytes as they were described; deferring until an approval
  // minutes later would re-read paths the sender is free to have changed. The
  // hold queue therefore owns them, and discards them if the message is never
  // accepted.
  //
  // 日本語
  // 添付は保留ゲートの後ではなく前に書き出す。コピーすることで、説明されたときの内容のまま
  // バイト列を確保できる。数分後の承認まで遅らせると、送信者が自由に変更できるパスを
  // 読み直すことになってしまう。そのため保留キューが添付を所有し、メッセージが最終的に
  // 受理されなければ破棄する。
  // 【補足】injectPeerFilePrefix は本文の先頭に `@"コピー先パス"` を付け、モデルが
  // ファイルを参照できるようにする。
  let body = envelope.body;
  let attachmentPaths: string[] = [];
  if (Array.isArray(frame.file_attachments) && frame.file_attachments.length) {
    const materialized = await materializePeerFiles(
      frame.file_attachments,
      getSessionId(),
    );
    attachmentPaths = materialized.paths;
    body = injectPeerFilePrefix(body, materialized);
  }

  applyInboundPolicy(
    {
      ...baseMessage,
      command: buildCommand(body, attachmentPaths.length),
      ...(attachmentPaths.length > 0 && { attachmentPaths }),
      sessionId: getSessionId(),
    },
    decision,
  );
}

/** Serializes ordinary frames so two messages cannot interleave. （通常のフレームを直列化し、2 つのメッセージの処理が入り混じらないようにする） */
// 【補足】session-registry.ts の writeChain と同じ Promise チェーンによる直列化。
// handleUserFrame は内部で await（レジストリ読み込みや添付コピー）するため、直列化しないと
// 後から届いたメッセージが先にキューに入り得る。
let inboundChain: Promise<void> = Promise.resolve();

// 【補足】フレームを type で振り分ける。control は同期処理、user は（通常）直列キュー経由。
function routeInbound(frame: InboundFrame, context: InboundContext): void {
  if (frame.type === 'control') {
    handleControlFrame(frame);
    return;
  }
  if (frame.type !== 'user') return;

  // A `now` frame without attachments is cheap and latency-sensitive, so it
  // skips the queue. Ordering is therefore not guaranteed across priorities.
  // （添付の無い `now` フレームは軽くて遅延に敏感なので、直列キューを飛ばす。そのため
  // 優先度が異なるメッセージ間の順序は保証されない）
  if (frame.priority === 'now' && frame.file_attachments === undefined) {
    void handleUserFrame(frame, context).catch((error) =>
      runLogger.debug(`[uds-messaging] Inbound handling failed: ${error}`),
    );
    return;
  }

  inboundChain = inboundChain
    .then(() => handleUserFrame(frame, context))
    .catch((error) =>
      runLogger.debug(`[uds-messaging] Inbound handling failed: ${error}`),
    );
}

/**
 * Splits a connection's byte stream into NDJSON frames.
 *
 * @internal Exported for the framing tests. What they assert is which bytes
 * arrive together — a batch in one write, a frame split across chunks, a newline
 * landing exactly on a chunk boundary — and no real socket lets a test say.
 *
 * 日本語
 * 接続のバイトストリームを NDJSON のフレームに分割する。
 *
 * @internal フレーム分割のテストのためにエクスポートしている。テストが検証するのは
 * 「どのバイトがまとめて届くか」（1 回の write に複数フレーム、チャンクをまたぐフレーム、
 * ちょうどチャンク境界に来る改行）で、本物のソケットではテストからそれを指定できないため。
 * 【補足】TCP/UDS はストリームなので、1 回の 'data' イベントが 1 メッセージとは限らない。
 * 改行を区切りとして自前でフレームを組み立てる必要がある（Java の BufferedReader.readLine に相当
 * する処理を、サイズ上限付きで手書きしている）。
 */
export function attachLineReader(
  connection: net.Socket,
  context: InboundContext,
): void {
  // Deliberately no setEncoding. The cap here is a byte count, and a decoded
  // string can only be measured in bytes by re-encoding it — worse, a
  // StringDecoder turns each malformed byte into a 3-byte U+FFFD, so the count
  // drifts on exactly the input this cap exists for. Bytes in; decode once, per
  // frame, at the parse.
  //
  // 日本語
  // あえて setEncoding しない。ここでの上限はバイト数であり、デコード済みの文字列はバイト数を
  // 測るのに再エンコードが必要になる。さらに悪いことに、StringDecoder は不正な 1 バイトを
  // 3 バイトの U+FFFD に変換するので、まさにこの上限が想定する入力でカウントがずれる。
  // バイトのまま受け取り、パース時にフレームごとに 1 回だけデコードする。
  // 【補足】pendingChunks: まだ改行が来ていない（未完成フレームの）バイト片、pendingBytes: その合計。
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;

  const reset = () => {
    pendingChunks = [];
    pendingBytes = 0;
  };

  const dropConnection = () => {
    runLogger.warn(
      `[uds-messaging] Frame exceeded ${MAX_FRAME_BYTES} bytes; dropping connection`,
    );
    dropInbound('unknown', 'oversized');
    reset();
    connection.destroy();
  };

  // 【補足】dropConnection: 上限超過時に接続ごと破棄する。dispatch: 1 フレームを JSON として
  // パースし routeInbound へ渡す（パース失敗は 'invalid-frame' として破棄）。

  /** Joins everything buffered so far with this frame's tail. （これまでバッファしたものと、このフレームの末尾部分を連結する） */
  const takeFrame = (tail: Buffer): Buffer => {
    if (pendingChunks.length === 0) return tail;
    pendingChunks.push(tail);
    const frame = Buffer.concat(pendingChunks);
    reset();
    return frame;
  };

  const dispatch = (frame: Buffer) => {
    const line = frame.toString('utf8');
    if (!line.trim()) return;
    try {
      routeInbound(JSON.parse(line) as InboundFrame, context);
    } catch {
      dropInbound('unknown', 'invalid-frame');
    }
  };

  connection.on('data', (chunk: Buffer) => {
    // Only the new chunk is scanned; everything already buffered is known to
    // hold no newline. That is what keeps a peer writing one byte at a time from
    // turning this into a repeated scan of a megabyte-long tail.
    // （新しいチャンクだけを走査する。すでにバッファ済みの部分に改行が無いことは分かっている。
    // これにより、1 バイトずつ書いてくるピアがいても、1MB の末尾を何度も走査することにはならない）
    let start = 0;
    let newline = chunk.indexOf(NEWLINE_BYTE, start);
    while (newline !== -1) {
      // Complete frames are consumed before the cap is applied. The cap bounds
      // one frame; applying it to the whole unconsumed buffer used to destroy a
      // peer that batched several perfectly valid frames into a single write.
      // （完成したフレームは上限チェックより先に消費する。上限は 1 フレームに対するもので、
      // 以前は未消費バッファ全体に適用していたため、正当なフレームを 1 回の write にまとめた
      // ピアを切断してしまっていた）
      const frame = takeFrame(chunk.subarray(start, newline));
      // Still enforced per frame: a complete oversized line arriving in one
      // chunk tripped the old check, and must not now reach JSON.parse instead.
      // （それでもフレーム単位では上限を課す。1 チャンクで届いた巨大な完成行は旧チェックで
      // 弾かれていたので、今それが JSON.parse に届いてしまってはならない）
      if (frame.length > MAX_FRAME_BYTES) {
        dropConnection();
        return;
      }
      dispatch(frame);
      start = newline + 1;
      newline = chunk.indexOf(NEWLINE_BYTE, start);
    }

    // 【補足】最後の改行以降の残り（未完成フレーム）をバッファに積む。合計が上限を超えたら切断。
    const rest = chunk.subarray(start);
    if (rest.length > 0) {
      pendingChunks.push(rest);
      pendingBytes += rest.length;
    }
    if (pendingBytes > MAX_FRAME_BYTES) dropConnection();
  });
  // 【補足】相手が送信を終えた（FIN）ら、改行で終わっていない最後のフレームも処理する。
  connection.on('end', () => {
    if (pendingBytes > 0) dispatch(Buffer.concat(pendingChunks));
    reset();
    // allowHalfOpen keeps our side open after the peer's FIN. Nothing is ever
    // written back on this connection, so close it — otherwise server.close()
    // waits forever on connections that will never end themselves.
    // （allowHalfOpen のため、相手の FIN の後もこちら側は開いたまま。この接続で何かを
    // 書き返すことは無いので閉じる。そうしないと server.close() が、自分からは決して
    // 終わらない接続を永遠に待ってしまう）
    connection.end();
  });
  connection.on('error', () => connection.destroy());
}

/**
 * Builds the receipt sink.
 *
 * A reply only goes to a `.sock` path that either names a session in the local
 * registry or sits in this session's own socket directory. That is a guard
 * against misrouting — a typo, a stale address, a bug of ours — and not a
 * security boundary: both halves are writable by any process of this user, which
 * is the same population that can forge a `from` in the first place. What it buys
 * is that a control frame cannot be aimed at an unrelated local socket by
 * accident.
 *
 * Synchronous on purpose. See the note where `knownPeer` is resolved.
 *
 * 日本語
 * 受領通知の送信関数（receipt sink）を作る。
 *
 * 返信を送るのは、ローカルのレジストリにあるセッションを指すか、このセッション自身の
 * ソケットディレクトリ内にある `.sock` パスだけ。これは誤配送（タイプミス、古いアドレス、
 * こちらのバグ）に対するガードであって、セキュリティ境界ではない。どちらの条件も、
 * このユーザーの任意のプロセスが書き換えられるもので、それはそもそも `from` を偽造できる
 * のと同じ範囲の相手だから。これで得られるのは、制御フレームが無関係なローカルソケットに
 * 誤って向けられないことである。
 *
 * あえて同期的にしている。`knownPeer` を解決している箇所の注記（handleUserFrame）を参照。
 * 【補足】返す関数は setPeerReceiptSink で inbound-policy.ts に登録され、ポリシー適用時
 * （held/delivered/denied/expired の確定時）に呼ばれる。送らない場合は undefined を返す。
 */
function makeReceiptSink(socketPath: string) {
  const ownDir = path.dirname(socketPath);
  return (
    message: { from: string; msgId?: string; knownPeer?: boolean },
    status: PeerMessageStatus,
  ): Promise<void> | undefined => {
    const { from, msgId, knownPeer } = message;
    if (!from.startsWith(UDS_ADDRESS_PREFIX) || !isValidPeerAddress(from)) {
      return undefined;
    }
    const target = parsePeerAddress(from).target;
    if (!isLocalIpcPath(target) || !target.endsWith('.sock')) return undefined;
    // Registry membership *or* our own directory. Comparing directories alone
    // silently cut off every peer that bound an explicit path or whose
    // XDG_RUNTIME_DIR differs from ours: its model had been told the message was
    // awaiting approval and not to resend, and the answer never came.
    // （レジストリにある *または* 自分と同じディレクトリ。ディレクトリ比較だけだと、明示パスで
    // bind したピアや XDG_RUNTIME_DIR が異なるピアをすべて黙って切り捨てていた。そのピアの
    // モデルは「承認待ちなので再送するな」と言われたまま、答えが永遠に来なかった）
    if (!knownPeer && path.dirname(target) !== ownDir) {
      runLogger.debug(
        `[uds-messaging] Receipt skipped: ${from} is not a known peer`,
      );
      return undefined;
    }
    // Returned rather than floated so shutdown settlement can await the batch.
    // `expired` is only ever emitted while tearing down, so it carries the
    // shorter timeout that keeps a dead peer from outliving the exit budget.
    // （投げっぱなしにせず Promise を返すので、終了時の後処理がまとめて await できる。
    // `expired` は終了処理中にしか出ないので、短いタイムアウトを付け、死んだピアのせいで
    // 終了の時間予算を超えないようにする）
    return sendControlFrame(
      target,
      {
        type: 'control',
        action: 'peer_message_status',
        status,
        from: toUdsAddress(socketPath),
        ...(msgId !== undefined && { orig_msg_id: msgId }),
      },
      status === 'expired' ? HOLD_SETTLEMENT_BUDGET_MS : undefined,
    );
  };
}

/**
 * Verifies a socket directory is a real directory this user owns, tightening
 * its mode when it is ours to tighten.
 *
 * The default base is world-writable, so the directory may have been created by
 * someone else moments before us. `lstat` rather than `stat`: a symlink planted
 * at this path reports as a link and is rejected here, instead of being
 * followed so that the bind — and the `unlink` that precedes it — land wherever
 * it points.
 *
 * Verifying rather than tightening is the point. Older code assumed a directory
 * it had not created could be brought into line with a `chmod`; against an
 * unexpected owner or an unexpected type the honest answer is to refuse.
 *
 * Throws rather than returning a flag: the caller already treats a failed
 * directory preparation as "no messaging this session", which is the right
 * outcome here too.
 *
 * 日本語
 * ソケットディレクトリが、このユーザーの所有する本物のディレクトリであることを検証し、
 * 自分のものであればパーミッションを厳しくする。
 *
 * 既定のベース（/tmp）は誰でも書き込めるので、直前に別人がディレクトリを作った可能性がある。
 * `stat` ではなく `lstat` を使う: このパスに仕掛けられたシンボリックリンクはリンクとして
 * 報告されここで拒否される。`stat` だとリンクを辿ってしまい、bind（とその前の `unlink`）が
 * リンク先で行われてしまう。
 *
 * 要点は「厳しくする」ことではなく「検証する」こと。古いコードは、自分が作っていない
 * ディレクトリも `chmod` で正せると仮定していたが、予期しない所有者や種類に対しては
 * 拒否するのが正直な答えである。
 *
 * フラグを返すのではなく例外を投げる。呼び出し側はディレクトリ準備の失敗をすでに
 * 「このセッションではメッセージング無し」として扱っており、ここでもそれが正しい結果だから。
 */
async function ensureOwnPrivateDirectory(directory: string): Promise<void> {
  const stats = await fs.lstat(directory);
  if (!stats.isDirectory()) {
    throw new Error('not a directory');
  }

  const uid = currentUid();
  if (stats.uid !== uid) {
    throw new Error(`owned by uid ${stats.uid}, not ${uid}`);
  }

  if ((stats.mode & 0o777) === 0o700) return;

  // Ours, but looser than it should be — recursive mkdir leaves an existing
  // directory's mode alone, so this is the ordinary upgrade path.
  // （自分のものだが本来より緩い。再帰的 mkdir は既存ディレクトリのモードを変えないので、
  // これは通常のアップグレード経路）
  await fs.chmod(directory, 0o700);
  const tightened = await fs.lstat(directory);
  if ((tightened.mode & 0o777) !== 0o700) {
    throw new Error('mode is still not 0700 after chmod');
  }
}

/**
 * Binds the peer socket.
 *
 * Returns undefined when the socket cannot be bound; callers treat that as
 * "this session has no cross-session capability" and continue.
 *
 * 日本語
 * ピア用ソケットを bind する。
 *
 * bind できなければ undefined を返す。呼び出し側はそれを「このセッションにはセッション間
 * 通信機能が無い」とみなして処理を続ける。
 * 【補足】処理の流れ:
 *   1. パスがローカル IPC か確認し、ディレクトリを 0700 で作成・検証する。
 *   2. listen を試みる。EADDRINUSE（既にファイルがある）なら:
 *      a. 誰かが待ち受けていれば（probeSocket）奪わずに諦める。
 *      b. 明示パスでソケット以外のファイルなら削除せず諦める。
 *      c. それ以外はクラッシュしたセッションの残骸とみなし、削除して 1 回だけ再試行。
 *   3. ソケットファイルを 0600 に chmod（失敗したら待ち受けを中止）。
 *   4. 環境変数・bound-socket 状態・子孫トークン・受領通知 sink を設定する。
 *   5. close() 付きのハンドルを返す。
 * 呼び出し元: packages/harness/cli/src/startup/crossSessionMessaging.ts
 */
export async function startUdsMessaging(
  socketPath: string,
  options: StartUdsMessagingOptions,
): Promise<UdsMessagingHandle | undefined> {
  if (!isLocalIpcPath(socketPath)) {
    runLogger.error(`[uds-messaging] Refusing non-local socket path: ${socketPath}`);
    return undefined;
  }

  const directory = path.dirname(socketPath);
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await ensureOwnPrivateDirectory(directory);
  } catch (error) {
    runLogger.error(
      `[uds-messaging] Cannot prepare socket directory ${directory}: ${error}`,
    );
    return undefined;
  }

  const inboundContext: InboundContext = {
    getSessionId: options.getSessionId,
    ownAddress: toUdsAddress(socketPath),
  };
  // 【補足】開いている接続を追跡し、close() 時にまとめて破棄できるようにする。
  const openConnections = new Set<net.Socket>();
  const onConnection = (connection: net.Socket) => {
    openConnections.add(connection);
    connection.on('close', () => openConnections.delete(connection));
    attachLineReader(connection, inboundContext);
  };

  // A fresh server per attempt: a `net.Server` whose listen failed is not
  // documented to be reusable, and the retry below needs one either way.
  // （試行ごとに新しいサーバーを作る。listen に失敗した `net.Server` が再利用できるとは
  // ドキュメントされておらず、下の再試行ではどのみち新しいものが必要になる）
  // 【補足】コールバック式の listen を Promise に変換している。'error' が先に来れば reject。
  const bindOnce = async (): Promise<net.Server> => {
    const candidate = net.createServer({ allowHalfOpen: true }, onConnection);
    await new Promise<void>((resolve, reject) => {
      candidate.once('error', reject);
      candidate.listen(socketPath, () => {
        candidate.removeListener('error', reject);
        resolve();
      });
    });
    return candidate;
  };

  // 【補足】bind 失敗をログに出して undefined を返す。パスが長すぎる場合は対処のヒントを付ける。
  const reportBindFailure = (error: unknown): undefined => {
    const code = (error as NodeJS.ErrnoException)?.code;
    const hint =
      code === 'ENAMETOOLONG'
        ? ' — the socket path exceeds the platform limit; set XDG_RUNTIME_DIR to a shorter directory'
        : '';
    runLogger.error(`[uds-messaging] Bind failed for ${socketPath}: ${error}${hint}`);
    return undefined;
  };

  let server: net.Server;
  try {
    server = await bindOnce();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EADDRINUSE') {
      return reportBindFailure(error);
    }

    // Binding used to start by unlinking the path unconditionally, which let an
    // explicit --messaging-socket-path delete a live session's socket: that
    // session stayed listening on an inode no peer could reach, and every
    // message for it arrived here instead. Same reasoning as
    // ensureOwnPrivateDirectory above — against something that is not ours to
    // remove, refuse rather than force.
    //
    // 日本語
    // 以前は bind の最初に無条件でパスを unlink していたため、明示的な --messaging-socket-path が
    // 生きているセッションのソケットを削除できてしまった。そのセッションはどのピアも到達できない
    // inode で待ち受け続け、そのセッション宛てのメッセージはすべてここに届いていた。
    // 上の ensureOwnPrivateDirectory と同じ考え方で、自分が消してよいものでなければ、
    // 強行せず拒否する。
    if (await probeSocket(socketPath)) {
      runLogger.error(
        options.isExplicit
          ? `[uds-messaging] --messaging-socket-path is already served by a live session: ${socketPath}`
          : `[uds-messaging] ${socketPath} is served by a live session; not binding`,
      );
      return undefined;
    }

    // An explicit path may name something that is not a socket at all. A default
    // path lives in the directory verified above, where nothing but our own
    // sockets belongs, so only this case needs asking.
    // （明示パスはソケットでも何でもないものを指している可能性がある。既定パスは上で検証した
    // ディレクトリ内にあり、そこには自分たちのソケットしか置かれないので、確認が必要なのはこの場合だけ）
    if (options.isExplicit) {
      const stats = await fs.lstat(socketPath).catch(() => undefined);
      if (stats && !stats.isSocket()) {
        runLogger.error(
          `[uds-messaging] --messaging-socket-path exists and is not a socket; refusing to remove it: ${socketPath}`,
        );
        return undefined;
      }
    }

    // Nobody is listening: a leftover from a crashed session, and reclaiming it
    // is the whole point.
    // （誰も待ち受けていない: クラッシュしたセッションの残骸であり、それを取り戻すのがこの処理の目的）
    await fs.unlink(socketPath).catch(() => {});
    try {
      server = await bindOnce();
    } catch (retryError) {
      // One retry only. A second EADDRINUSE means someone won the race between
      // our probe and our bind, and taking the path from them is exactly what
      // this is here to stop.
      // （再試行は 1 回だけ。2 度目の EADDRINUSE は、probe と bind の間の競争に誰かが勝ったという
      // ことで、そこからパスを奪うことこそ、この処理が防ごうとしているもの）
      return reportBindFailure(retryError);
    }
  }

  // Never hold the process open for the listener alone.
  // （リスナーだけのためにプロセスを生かし続けない。unref() でイベントループの終了を妨げないようにする）
  server.unref();
  server.on('error', (error) =>
    runLogger.debug(`[uds-messaging] Server error: ${error}`),
  );

  // 【補足】ソケットファイルを本人のみ読み書き可（0600）にする。他ユーザーからの接続を防ぐ
  // 唯一の隔離手段なので、失敗したら待ち受けをやめる。
  try {
    await fs.chmod(socketPath, 0o600);
  } catch (error) {
    runLogger.error(
      `[uds-messaging] Cannot restrict socket permissions, refusing to listen: ${error}`,
    );
    server.close();
    await fs.unlink(socketPath).catch(() => {});
    return undefined;
  }

  // Published for our descendants, which inherit it: it tells a child where the
  // session that spawned it listens. Deliberately not read back as this
  // process's own address — a child that never bound inherits this value and no
  // bind-failure path clears it, so `boundMessagingSocket()` is the only honest
  // answer to "where do I listen?". See bound-socket.ts.
  //
  // 日本語
  // 継承する子孫プロセスのために公開する: 子に「自分を起動したセッションがどこで待ち受けて
  // いるか」を伝える。このプロセス自身のアドレスとしては意図的に読み戻さない。bind しなかった
  // 子もこの値を継承し、bind 失敗の経路はどれもこれをクリアしないので、「自分はどこで
  // 待ち受けているか」への正直な答えは `boundMessagingSocket()` だけ。bound-socket.ts を参照。
  process.env[ENV_MESSAGING_SOCKET] = socketPath;
  setBoundMessagingSocket(socketPath);
  ensureSelfToken();
  setPeerReceiptSink(makeReceiptSink(socketPath));
  runLogger.debug(`[uds-messaging] Listening on ${socketPath}`);

  // 【補足】close() は二重呼び出しされても 1 回だけ実行する（closed フラグ）。
  // 設定したグローバル状態を逆順に解除し、接続を破棄、サーバーを閉じてソケットファイルを消す。
  let closed = false;
  return {
    socketPath,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      setPeerReceiptSink(undefined);
      delete process.env[ENV_MESSAGING_SOCKET];
      setBoundMessagingSocket(undefined);
      // A peer mid-write would otherwise keep server.close() pending.
      // （これをしないと、書き込み途中のピアのせいで server.close() が完了しない）
      for (const connection of openConnections) connection.destroy();
      openConnections.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.unlink(socketPath).catch(() => {});
    },
  };
}

/** Exposed for the send path, which stamps its own mode class on the envelope. （送信側のために公開。送信側は自分のモード分類をエンベロープに記載する） */
export { currentModeClass };
