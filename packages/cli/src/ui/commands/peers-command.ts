/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `/peers` — review messages other sessions sent this one.
 *
 * A held message is invisible to the model by design, so this is the only
 * place it can be seen and released. Kept as a text command rather than a
 * modal dialog: a message can be held while the session is mid-turn, and
 * interrupting the user with a blocking prompt for something a peer chose
 * to send would be the wrong trade.
 *
 * 日本語
 * `/peers` — 他のセッションがこのセッションに送ってきたメッセージを確認する。
 *
 * 保留（held）されたメッセージは設計上モデルからは見えないので、それを見て解放できるのはここだけである。
 * モーダルダイアログではなくテキストコマンドにしているのは、メッセージはセッションのターン実行中にも
 * 保留されうるからで、相手（peer）が勝手に送ってきたもののためにユーザーをブロッキングな確認で
 * 中断させるのは割に合わない。
 */

// 【補足】このファイルの役割: スラッシュコマンド `/peers` の定義（セッション間メッセージングの受信審査 UI）。
// 同じマシン上の他の Qwen Code セッションから届き、ポリシーにより「保留」になったメッセージを
//   - `/peers`（または `list`）: 一覧表示
//   - `/peers accept <id|all>`: 解放してこのセッションに投入（次のターンでモデルが読む）
//   - `/peers deny <id|all>`: 破棄し、送信元に通知
// する。さらに信頼済みコントローラー（審査なしで受け付けるトークン）の
//   - `/peers controllers`: 一覧、`/peers revoke <id>`: 取り消し
// も扱う。受信処理本体は packages/cli/src/peerMessaging/peer-messaging.ts（PeerMessaging クラス）と
// packages/core 側の InboundGate。メッセージ本文や送信者名は相手が自由に決められる「信頼できない入力」なので、
// 表示前に必ず flattenPeerLabel() で端末制御文字や改行を除去している点が重要。
// 登録先: packages/cli/src/services/BuiltinCommandLoader.ts

import {
  canonicalizeMsgId,
  describeHoldCause,
  describePeerInboxFailure,
  flattenPeerLabel,
  getLastPeerInboxFailure,
  type HeldMessage,
  listPeerControllers,
  type PeerControllerRecord,
  removePeerController,
} from '@qwen-code/qwen-code-core';
import type { SlashCommand, SlashCommandActionReturn } from './types.js';
import {
  crossSessionMessagingOffScope,
  type CrossSessionMessagingOffScope,
  crossSessionMessagingSuppression,
  type CrossSessionMessagingSuppression,
  isCrossSessionMessagingActive,
  isCrossSessionMessagingEnabled,
} from '../../peerMessaging/enabled.js';
import { t } from '../../i18n/index.js';
import { CommandKind } from './types.js';

/** Short handle shown to the user, so nobody has to type a full UUID. （ユーザーに見せる短い識別子。UUID 全体を入力しなくて済むようにする。） */
// 【補足】ハイフンを除いた先頭 6 文字。
export function shortId(msgId: string): string {
  return msgId.replace(/-/g, '').slice(0, 6);
}

/**
 * The shortest canonicalized prefix that distinguishes this id from every
 * other held id, at least the short handle long. The list must print a
 * handle the user can type back to decide exactly this message: two ids
 * sharing their first six characters would otherwise be a dead end only
 * `all` can act on.
 *
 * 日本語
 * この ID を他のすべての保留中 ID と区別できる、正規化済み ID の最短の接頭辞（ただし短い識別子の長さ以上）。
 * 一覧には、ユーザーが打ち返せばまさにこのメッセージを決定できる識別子を表示しなければならない。
 * さもないと、先頭 6 文字が同じ 2 つの ID は、`all` でしか操作できない行き止まりになってしまう。
 * 【補足】6 文字から始めて、他の ID と衝突する間は 1 文字ずつ伸ばす。
 */
function displayHandle(
  entry: HeldMessage,
  held: readonly HeldMessage[],
): string {
  const own = canonicalizeMsgId(entry.frame.msgId);
  let length = Math.min(shortId(entry.frame.msgId).length, own.length);
  const collides = (len: number) =>
    held.some(
      (other) =>
        other !== entry &&
        canonicalizeMsgId(other.frame.msgId).startsWith(own.slice(0, len)),
    );
  while (length < own.length && collides(length)) {
    length += 1;
  }
  return own.slice(0, length);
}

// 【補足】メッセージ本文のプレビュー。制御文字を除去して 1 行にまとめ、max 文字を超えたら「…」で切り詰める。
function preview(text: string, max = 100): string {
  const oneLine = flattenPeerLabel(text).replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/**
 * How much of a message's hold is left, in words.
 *
 * The sender is waiting on this decision and stops waiting when the hold
 * runs out, so the listing has to say how long the user has — a review
 * screen that hides its own deadline invites decisions that arrive too
 * late to mean anything. Rounded up, so "1 minute left" never means
 * "already gone", and floored at "less than a minute" rather than
 * counting seconds nobody can act on.
 *
 * 日本語
 * メッセージの保留期限があとどれだけ残っているかを言葉で表す。
 *
 * 送信者はこの判断を待っており、保留期限が切れると待つのをやめる。そのため一覧には、ユーザーに残された時間を
 * 示さなければならない — 自分の締め切りを隠す審査画面は、遅すぎて意味のない判断を招く。
 * 切り上げで計算するので「残り 1 分」が「もう消えた」を意味することはなく、下限は秒数を数える代わりに
 * 「1 分未満」とする（誰も対応できない秒単位は表示しない）。
 */
function describeRemaining(
  entry: HeldMessage,
  expiryMs: number | null,
): string {
  if (expiryMs === null) return '';
  // Aged the way the gate ages it: `InboundGate.ageOf` takes the larger
  // of the wall-clock and monotonic elapsed times, so reading the wall
  // clock alone here would promise time the gate will not grant. After a
  // backward NTP correction four minutes into a five-minute hold the
  // gate expires the message in about a minute while a wall-only
  // reading prints "61 minutes left".
  //
  // 日本語
  // ゲートと同じ方法で経過時間を数える: `InboundGate.ageOf` は実時間（wall-clock）と単調増加時計（monotonic）の
  // 経過時間のうち大きい方を採るので、ここで実時間だけを読むと、ゲートが与えない時間を約束してしまう。
  // 5 分の保留の 4 分経過時点で NTP が時計を巻き戻すと、ゲートは約 1 分後にメッセージを期限切れにするのに、
  // 実時間だけで読むと「残り 61 分」と表示されてしまう。
  // 【補足】performance.now() はシステム時計の変更の影響を受けない単調増加の時計（Java の System.nanoTime() 相当）。
  const wallAge = Date.now() - entry.heldAt;
  const age =
    entry.monotonicAt === undefined
      ? wallAge
      : Math.max(wallAge, performance.now() - entry.monotonicAt);
  const remaining = expiryMs - age;
  if (remaining <= 0) return ', expiring now';
  const minutes = Math.ceil(remaining / 60_000);
  return remaining < 60_000
    ? ', less than a minute left'
    : `, ${minutes} minute${minutes === 1 ? '' : 's'} left`;
}

// 【補足】保留中メッセージの一覧テキストを組み立てる。各メッセージは
//   1 行目: 識別子・送信元の種別（[controller] / [own process] / [peer]）・送信者名
//   2 行目: 本文のプレビュー
//   3 行目: 保留された理由と残り時間
// の 3 行で表示し、最後に accept / deny の使い方を添える。export されておりテストからも呼ばれる。
export function formatHeldList(
  held: readonly HeldMessage[],
  /**
   * How long the given message has left, asked per message: each is
   * judged on the lifetime configured for the session it is addressed
   * to, and the countdown shown has to be the one that will happen.
   *
   * 日本語
   * 指定メッセージの残り時間を、メッセージごとに問い合わせる関数。各メッセージは宛先セッションに設定された
   * 保持期間で判定されるので、表示するカウントダウンは実際に起きるものと一致していなければならない。
   */
  expiryFor: (entry: HeldMessage) => number | null = () => null,
): string {
  if (held.length === 0) return 'No messages from other sessions are waiting.';

  const lines = held.map((entry) => {
    // Every field below is peer-controlled, and this is the screen where
    // the user decides untrusted messages: a forged listing line or a
    // terminal-rewriting ESC sequence here spoofs the review itself.
    // A controller is named by the label its user gave it, never by the
    // frame's `fromName`: this is the screen where a grant is judged, and
    // a sender that could choose that string could dress itself as one.
    //
    // 日本語
    // 以下のフィールドはすべて相手（peer）が制御できる値であり、しかもこの画面はユーザーが信頼できないメッセージを
    // 判断する場所である: 偽造された一覧行や、端末表示を書き換える ESC シーケンスがここに入ると、審査そのものを偽装できてしまう。
    // コントローラーは、フレームの `fromName` ではなく、ユーザー自身が付けたラベルで表示する:
    // ここは権限付与（grant）を判断する画面であり、その文字列を選べる送信者はコントローラーになりすませてしまうからである。
    const peerLabel = entry.controller
      ? flattenPeerLabel(entry.controller.label)
      : flattenPeerLabel(
          entry.frame.fromName ??
            entry.frame.from ??
            (entry.selfSent ? 'this session' : 'unknown session'),
        );
    const origin = entry.controller
      ? '[controller]'
      : entry.selfSent
        ? '[own process]'
        : '[peer]';
    const who = `${origin} ${peerLabel}`;
    const handle = flattenPeerLabel(displayHandle(entry, held));
    return (
      `  ${handle}  ${who}\n` +
      `      ${preview(entry.frame.message.content)}\n` +
      `      held because ${describeHoldCause(entry.cause, entry.policyScope)}` +
      describeRemaining(entry, expiryFor(entry))
    );
  });

  return [
    `${held.length} message${held.length === 1 ? '' : 's'} waiting for your review:`,
    ...lines,
    '',
    'Release with /peers accept <id|all>, or drop with /peers deny <id|all>.',
  ].join('\n');
}

/**
 * Resolve a user-typed handle against the held set.
 *
 * Accepts the short handle or any unique prefix of the full id. An
 * ambiguous prefix is an error rather than a guess — picking one of two
 * messages to inject into the session is not a coin flip worth taking.
 *
 * 日本語
 * ユーザーが入力した識別子を、保留中のメッセージ集合に対して解決する。
 *
 * 短い識別子、または完全な ID の一意な接頭辞を受け付ける。曖昧な接頭辞は推測せずエラーにする —
 * 2 つのうちどちらのメッセージをセッションに投入するかを運任せにする価値はない。
 * 【補足】戻り値は kind で種類を区別する判別可能なユニオン型（'one' のときだけ msgId を持つ）。
 */
export function resolveHeld(
  held: readonly HeldMessage[],
  token: string,
): { kind: 'one'; msgId: string } | { kind: 'none' } | { kind: 'ambiguous' } {
  // Lowercased on both sides: a peer picks its own msgId, so the handle
  // printed by /peers can contain uppercase, and a handle the user
  // cannot retype is a dead end. Canonicalized (dashes stripped) on both
  // sides for the same reason: the printed handles have no dashes.
  //
  // 日本語
  // 両側とも小文字化する: msgId は相手が自分で決めるので /peers が表示する識別子に大文字が含まれることがあり、
  // ユーザーが打ち直せない識別子は行き止まりになる。同じ理由で両側とも正規化（ハイフン除去）する:
  // 表示される識別子にはハイフンが無いからである。
  const needle = token.toLowerCase();

  // An exact match wins outright: it is what lets the user pick the
  // shorter of two ids where one canonicalized id extends the other.
  // 完全一致は無条件で優先する: これにより、一方の正規化 ID がもう一方の延長になっている場合でも、
  // ユーザーは短い方の ID を選べる。
  const exact = held.filter(
    (entry) => canonicalizeMsgId(entry.frame.msgId) === needle,
  );
  if (exact.length === 1) return { kind: 'one', msgId: exact[0]!.frame.msgId };

  const matches = held.filter(
    (entry) =>
      canonicalizeMsgId(entry.frame.msgId).startsWith(needle) ||
      entry.frame.msgId.toLowerCase().startsWith(needle),
  );
  if (matches.length === 0) return { kind: 'none' };
  if (matches.length > 1) return { kind: 'ambiguous' };
  return { kind: 'one', msgId: matches[0]!.frame.msgId };
}

/**
 * Read the grants, reporting a failure as a line rather than throwing:
 * a listing that cannot be produced is information, and `/peers` has
 * nowhere to throw to.
 *
 * 日本語
 * 権限付与（grant）の一覧を読み込む。失敗は例外として投げず、1 行の情報として報告する:
 * 一覧を作れなかったこと自体が情報であり、`/peers` には例外を投げる先が無いからである。
 * 【補足】戻り値は「レコード配列」または「{ error }」。呼び出し側は Array.isArray で判別する。
 */
async function listControllers(): Promise<
  PeerControllerRecord[] | { error: string }
> {
  try {
    return await listPeerControllers();
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

// 【補足】信頼済みコントローラーの一覧テキストを組み立てる。0 件のときは、既定の受信ポリシーの説明と
// 追加方法（`qwen sessions controllers add`）を案内する。送信者の自己申告（review class）は認証されないので、
// すべてを審査したい場合は agents.crossSessionInbound を "hold" にするよう注意書きも含める。
export function formatControllerList(
  controllers: PeerControllerRecord[] | { error: string },
): string {
  if (!Array.isArray(controllers)) {
    return `Could not read the trusted controllers: ${controllers.error}`;
  }
  if (controllers.length === 0) {
    return (
      'No trusted controllers. Without an explicit "accept" setting, a message that asserts no review class is held for your review, except one from a process this session started, which is always accepted. A sender\'s own review-class claim is not authenticated; set agents.crossSessionInbound to "hold" to review every inbound message.\n' +
      'Add one with: qwen sessions controllers add --label <name>'
    );
  }
  const lines = controllers.map(
    (record) =>
      `  ${record.id}  ${flattenPeerLabel(record.label)}  added ${formatCreated(
        record.createdAt,
      )}`,
  );
  return [
    `${controllers.length} trusted controller${
      controllers.length === 1 ? '' : 's'
    }. Messages presenting one of these tokens are delivered without per-message review unless crossSessionInbound is "hold" or "refuse". A process this session started is always accepted; other senders' review-class claims are not authenticated, so set crossSessionInbound to "hold" to review every inbound message:`,
    ...lines,
    '',
    'Revoke with /peers revoke <id>.',
  ].join('\n');
}

// 【補足】作成日時（エポックミリ秒）を "YYYY-MM-DD HH:MM"（UTC）に整形する。不正な値なら 'unknown'。
function formatCreated(createdAt: number): string {
  const date = new Date(createdAt);
  return Number.isNaN(date.getTime())
    ? 'unknown'
    : date.toISOString().replace('T', ' ').slice(0, 16);
}

export const peersCommand: SlashCommand = {
  name: 'peers',
  kind: CommandKind.BUILT_IN,
  get description() {
    return t(
      'Review messages held from other Qwen Code sessions (accept | deny), and manage trusted controllers (controllers | revoke)',
    );
  },
  action: async (context, args): Promise<SlashCommandActionReturn> => {
    const [verb, ...rest] = args.trim().split(/\s+/).filter(Boolean);

    // Controller grants live in the Qwen home, independently of whether
    // this session managed to start a peer inbox.
    // コントローラーの権限付与は Qwen のホームディレクトリに保存されており、
    // このセッションが受信箱（peer inbox）を起動できたかどうかとは無関係に扱える。
    if (verb === 'controllers') {
      return {
        type: 'message',
        messageType: 'info',
        content: formatControllerList(await listControllers()),
      };
    }

    if (verb === 'revoke') {
      const id = rest[0];
      if (id === undefined) {
        return {
          type: 'message',
          messageType: 'error',
          content:
            'Which controller? Use /peers revoke <id> — /peers controllers lists the ids.',
        };
      }
      let removed: PeerControllerRecord | null;
      try {
        removed = await removePeerController(id);
      } catch (error) {
        return {
          type: 'message',
          messageType: 'error',
          content: `Could not revoke that controller: ${
            error instanceof Error ? error.message : String(error)
          }`,
        };
      }
      if (!removed) {
        return {
          type: 'message',
          messageType: 'error',
          content: `No controller has the id "${flattenPeerLabel(id)}". Run /peers controllers to see them.`,
        };
      }
      // 【補足】このセッションで、取り消したコントローラー経由で保留されていたメッセージを
      // 「通常の peer メッセージ」扱いに戻す。戻した件数が返る（受信箱が無ければ 0）。
      const forgotten =
        context.services.peerMessaging?.forgetController(removed.id) ?? 0;
      const backlog =
        forgotten === 0
          ? 'No held messages in this session used that grant.'
          : `${forgotten} held message${forgotten === 1 ? '' : 's'} from it ${
              forgotten === 1 ? 'remains' : 'remain'
            } parked for review as ${
              forgotten === 1
                ? 'an ordinary peer message'
                : 'ordinary peer messages'
            }.`;
      return {
        type: 'message',
        messageType: 'info',
        content:
          `Revoked the controller "${flattenPeerLabel(removed.label)}" (${removed.id}). ` +
          `Running sessions revalidate active connections, and new connections can no longer use its token. ${backlog}`,
      };
    }

    const peerMessaging = context.services.peerMessaging;
    if (!peerMessaging) {
      // Absent for two different reasons, and telling a user to enable a
      // setting they already enabled sends them nowhere: the inbox is also
      // absent when the session failed to register or the socket failed to
      // bind (path too long, unwritable runtime dir).
      //
      // 日本語
      // 受信箱が無い理由は 2 通りあり、すでに有効にしている設定を「有効にしてください」と案内しても何の助けにもならない:
      // セッションの登録に失敗した場合や、ソケットのバインドに失敗した場合（パスが長すぎる、ランタイムディレクトリに
      // 書き込めない等）にも受信箱は存在しない。
      const settings = context.services.settings;
      const runtime = context.services.config;
      // The setting is not the whole gate: `--bare` and `--safe-mode` turn
      // messaging off for the session whatever it says, and the same
      // predicate is what interactive startup binds the inbox on. Reading
      // the setting alone would call a deliberately off session "on, no
      // inbox" and hand it a bind failure to explain.
      //
      // 日本語
      // 設定だけが判定条件ではない: `--bare` と `--safe-mode` は設定値に関係なくこのセッションのメッセージングを無効にし、
      // 対話モードの起動処理が受信箱をバインドするかどうかも同じ判定関数で決めている。設定だけを見ると、
      // 意図的に無効にしたセッションを「有効だが受信箱が無い」と呼び、説明すべきでないバインド失敗を説明させてしまう。
      if (!isCrossSessionMessagingActive(settings?.merged, runtime)) {
        // Name every cause that actually fired instead of guessing: a
        // suppression is a startup flag no settings edit can undo, while the
        // setting being off has a scope-shaped remedy. When both are in
        // force, naming only the flag sends the user to a restart that
        // leaves messaging off and never names the cause that outlives it.
        //
        // 日本語
        // 推測せず、実際に該当した原因をすべて挙げる: 抑止（suppression）は起動フラグであり設定の編集では解除できない。
        // 一方、設定がオフになっているのはスコープに応じた対処法がある。両方が効いているときにフラグだけを挙げると、
        // ユーザーは再起動しても無効のままで、残り続ける原因は一度も示されないことになる。
        const suppression = crossSessionMessagingSuppression(runtime);
        const offScope = settings
          ? crossSessionMessagingOffScope(settings)
          : undefined;
        const off = describeMessagingOff(offScope);
        let content: string;
        if (!suppression) {
          content = off;
        } else if (isCrossSessionMessagingEnabled(settings?.merged)) {
          content = describeMessagingSuppressed(suppression);
        } else {
          // The setting leads: it is the cause a settings edit can fix.
          // 設定の説明を先に置く: 設定の編集で直せる原因だからである。
          content = `${off} ${describeSuppressionAlso(suppression)}`;
        }
        return { type: 'message', messageType: 'info', content };
      }
      const failure = getLastPeerInboxFailure();
      // A platform with no inbox transport is not a fault in this session,
      // and the switch is on by default, so most people who see this never
      // turned anything on: say what is true, as information, without the
      // failure's own advice to disable a setting they never enabled.
      //
      // 日本語
      // 受信箱の転送手段が無いプラットフォームは、このセッションの不具合ではない。しかもこの機能は既定でオンなので、
      // これを目にする人の多くは何も有効にしていない: 事実を情報として伝え、有効にした覚えのない設定を
      // 無効にせよという失敗メッセージ側の助言は付けない。
      if (failure?.cause === 'unsupported_platform') {
        return {
          type: 'message',
          messageType: 'info',
          content:
            'Cross-session messaging is not available on this platform, so this session has no inbox and other sessions cannot reach it.',
        };
      }
      return {
        type: 'message',
        messageType: 'error',
        content: failure
          ? `Cross-session messaging is on, but this session has no inbox — it failed to bind its socket: ${describePeerInboxFailure(failure)}`
          : 'Cross-session messaging is on, but this session has no inbox: it failed to register in the session registry, or the inbox is still starting. Re-run with DEBUG=1 to see the registration error.',
      };
    }

    const held = peerMessaging.getHeld();

    if (verb === undefined || verb === 'list') {
      // Decisions bind to this listing: record exactly which messages
      // the user is reviewing so a later accept/deny can refuse when the
      // set has shifted underneath.
      // 判断はこの一覧に結び付ける: ユーザーがどのメッセージを確認しているかを正確に記録し、
      // その後の accept/deny の時点で集合が変わっていたら拒否できるようにする。
      // 【補足】楽観的ロックに似た仕組み。下の heldSetChangedSinceListing() が記録との差分を判定する。
      peerMessaging.recordHeldListing(held);
      return {
        type: 'message',
        messageType: 'info',
        content: formatHeldList(held, (entry) =>
          peerMessaging.getHeldExpiryMs(entry.frame.toSessionId),
        ),
      };
    }

    if (verb !== 'accept' && verb !== 'deny') {
      return {
        type: 'message',
        messageType: 'error',
        content: `Unknown subcommand "${verb}". Use /peers, /peers accept <id|all>, /peers deny <id|all>, /peers controllers, or /peers revoke <id>.`,
      };
    }

    // 【補足】ユーザー向けの動詞（accept/deny）を、ゲート側の判断値（approve/deny）に変換する。
    const decision = verb === 'accept' ? 'approve' : 'deny';
    const target = rest[0];

    if (target === undefined) {
      return {
        type: 'message',
        messageType: 'error',
        content: `Which message? Use /peers ${verb} <id|all> — /peers lists the ids.`,
      };
    }

    // The held set moves between listing and decision (arrivals,
    // evictions, releases): a handle that uniquely named the message the
    // user reviewed can resolve to a different one by now. Refuse
    // instead of deciding on a stale review.
    //
    // 日本語
    // 保留中の集合は、一覧表示から判断までの間に変化する（新着、追い出し、解放）: ユーザーが確認したメッセージを
    // 一意に指していた識別子が、今では別のメッセージに解決されることがありうる。古い確認に基づいて判断せず拒否する。
    if (peerMessaging.heldSetChangedSinceListing()) {
      return {
        type: 'message',
        messageType: 'error',
        content:
          'The waiting list changed since you listed it — run /peers again to review what is waiting now.',
      };
    }

    if (held.length === 0) {
      return {
        type: 'message',
        messageType: 'info',
        content: 'No messages from other sessions are waiting.',
      };
    }

    // Lowercased: the keyword and id resolution both fold case, so an
    // uppercase ALL must still mean every message, not degrade into an
    // id-prefix lookup that silently decides one of them.
    // 小文字化する: キーワードと ID 解決の両方が大文字小文字を区別しないので、大文字の ALL も「全メッセージ」を
    // 意味しなければならず、黙ってどれか 1 件を決めてしまう ID 接頭辞検索に格下げされてはならない。
    if (target.toLowerCase() === 'all') {
      // Snapshot first: deciding mutates the held list underneath us.
      // 先にスナップショットを取る: 判断を下すと、足元の保留リストが変更されるため。
      const ids = held.map((entry) => entry.frame.msgId);
      let count = 0;
      let failed = 0;
      // Counted separately, never folded into `failed`: a message that
      // expired is settled and its sender already has an `expired`
      // receipt, while a failed release is still waiting. `getHeld()`
      // does not sweep, so a listing can show entries as "expiring now"
      // and the first `decide()` then sweeps the whole overdue backlog --
      // which makes every remaining id come back 'gone'. Without this the
      // user reads "Released 0 messages." and is told nothing at all.
      //
      // 日本語
      // `failed` とは別に数え、決して合算しない: 期限切れになったメッセージは決着済みで送信者はすでに `expired` の
      // 受領通知を受け取っているが、解放に失敗したメッセージはまだ待機中である。`getHeld()` は期限切れの掃除をしないので、
      // 一覧には「expiring now」と表示されたエントリが残りうるし、最初の `decide()` が期限超過分をまとめて掃除すると、
      // 残りの ID はすべて 'gone' で返ってくる。これを数えないと、ユーザーは「Released 0 messages.」と読むだけで
      // 何の説明も得られない。
      // 【補足】decide() の結果: 'done'（成功）/ 'failed'（投入できず、まだ待機中）/ 'gone'（もう存在しない）。
      let gone = 0;
      for (const msgId of ids) {
        const outcome = peerMessaging.decide(msgId, decision);
        if (outcome === 'done') count += 1;
        else if (outcome === 'failed') failed += 1;
        else if (outcome === 'gone') gone += 1;
      }
      // The user now knows what remains; bind later decisions to it.
      // ユーザーは残っているものを把握したので、以降の判断はそれに結び付ける。
      peerMessaging.recordHeldListing(peerMessaging.getHeld());
      return {
        type: 'message',
        messageType: 'info',
        content:
          `${verb === 'accept' ? 'Released' : 'Dropped'} ${count} message${
            count === 1 ? '' : 's'
          }.` +
          (failed > 0
            ? ` ${failed} could not be delivered and ${
                failed === 1 ? 'is' : 'are'
              } still waiting — try again once the session catches up.`
            : '') +
          (gone > 0
            ? ` ${gone} had already expired or been decided — run /peers to see what is waiting now.`
            : ''),
      };
    }

    const resolved = resolveHeld(held, target);
    if (resolved.kind === 'none') {
      return {
        type: 'message',
        messageType: 'error',
        content: `No held message matches "${target}". Run /peers to see what is waiting.`,
      };
    }
    if (resolved.kind === 'ambiguous') {
      return {
        type: 'message',
        messageType: 'error',
        content: `"${target}" matches more than one held message. Use more characters of the id.`,
      };
    }

    const outcome = peerMessaging.decide(resolved.msgId, decision);
    // The user now knows what remains; bind later decisions to it.
    // ユーザーは残っているものを把握したので、以降の判断はそれに結び付ける。
    peerMessaging.recordHeldListing(peerMessaging.getHeld());
    if (outcome === 'gone') {
      return {
        type: 'message',
        messageType: 'info',
        content:
          'That message is no longer waiting — it may have expired or already been decided.',
      };
    }
    if (outcome === 'failed') {
      return {
        type: 'message',
        messageType: 'error',
        content:
          'The session could not take the message just now — its input queue is full, or it could not confirm it still holds the session. It is still waiting; try again in a moment.',
      };
    }

    return {
      type: 'message',
      messageType: 'info',
      content:
        verb === 'accept'
          ? 'Released to this session. It will be picked up on the next turn.'
          : 'Dropped. The sending session has been told.',
    };
  },
};

/**
 * Why messaging is off, with the remedy that works for the scope that
 * turned it off. Never states the value itself: anything but `true` or an
 * unset key reads as off, so "set to false" would be a claim about a file
 * the user may open and find something else in.
 *
 * 日本語
 * メッセージングが無効になっている理由と、それを無効にしたスコープに応じて実際に効く対処法を返す。
 * 設定値そのものは決して書かない: `true` か未設定以外はすべて無効として扱われるので、「false に設定されている」と
 * 書くと、ユーザーが開いてみたら別の値が入っているファイルについて誤った主張をすることになる。
 * 【補足】スコープの優先関係: system > workspace > user > system-defaults。workspace は設定を厳しくする方向にしか
 * 変えられない（user 設定で再び有効にはできない）。
 */
function describeMessagingOff(
  scope: CrossSessionMessagingOffScope | undefined,
): string {
  switch (scope) {
    case 'workspace':
      return 'Cross-session messaging is off: this repository\'s .qwen/settings.json turns "agents.crossSessionMessaging" off. A workspace may only make that setting stricter, so your user settings cannot turn it back on here. Remove the entry from that file, then restart.';
    case 'system':
      return 'Cross-session messaging is off: system settings set "agents.crossSessionMessaging", and system settings override every other scope. Whoever manages them can remove the entry.';
    case 'system-defaults':
      return 'Cross-session messaging is off: the system defaults turn "agents.crossSessionMessaging" off. Set it to true in your user settings, then restart.';
    case 'user':
      return 'Cross-session messaging is off: your user settings turn "agents.crossSessionMessaging" off (only true, or leaving it unset, turns it on). Remove that entry, then restart.';
    default:
      return 'Cross-session messaging is off because of the "agents.crossSessionMessaging" setting (only true, or leaving it unset, turns it on). Remove that entry, then restart.';
  }
}

/**
 * The user-visible name of each suppression, with both channels that reach
 * it: the flag and the environment variable are named together because a
 * user who only set the latter would otherwise not recognize the cause.
 *
 * 日本語
 * 各抑止（suppression）の、ユーザーに見せる名前と、それに至る両方の経路。フラグと環境変数を一緒に挙げるのは、
 * 環境変数だけを設定したユーザーが原因に気づけなくなるのを防ぐためである。
 */
const SUPPRESSION_PROSE = {
  'safe-mode': {
    mode: 'safe mode',
    channels: '--safe-mode, or QWEN_CODE_SAFE_MODE',
    effect: 'which closes the surfaces other processes can reach',
  },
  bare: {
    mode: 'bare mode',
    channels: '--bare, or QWEN_CODE_SIMPLE',
    effect: 'which skips implicit startup work',
  },
} as const;

/**
 * Why a session whose setting is on still has no inbox: a startup flag
 * closed the surface, and no settings edit can undo it.
 *
 * Kept apart from {@link describeMessagingOff} rather than folded into its
 * scope union: that one answers "which settings file turned it off", and a
 * startup flag is not a file.
 *
 * 日本語
 * 設定はオンなのに受信箱が無いセッションについて、その理由を返す: 起動フラグが受信口を閉じており、
 * 設定を編集しても解除できない。
 *
 * {@link describeMessagingOff} のスコープのユニオン型に混ぜ込まず、別関数にしている:
 * あちらは「どの設定ファイルが無効にしたか」に答えるもので、起動フラグはファイルではないからである。
 */
function describeMessagingSuppressed(
  suppression: CrossSessionMessagingSuppression,
): string {
  const { mode, channels, effect } = SUPPRESSION_PROSE[suppression];
  return `Cross-session messaging is off: this session runs in ${mode} (${channels}), ${effect}. The "agents.crossSessionMessaging" setting cannot turn it back on; restart without ${mode}.`;
}

/**
 * The same suppression as a *second* cause, for a session whose setting is
 * off too — a follow-on sentence, not another {@link describeMessagingOff}
 * lead-in.
 *
 * Its remedy has to differ from the single-cause one: "restart without the
 * flag" is precisely the restart that leaves this user with messaging still
 * off, because their own settings entry is the cause that survives it. So
 * the sentence says both fixes are needed instead of naming one.
 *
 * 日本語
 * 設定もオフになっているセッション向けに、同じ抑止を「2 つ目の原因」として述べる —
 * {@link describeMessagingOff} の書き出しをもう一度繰り返すのではなく、続きの 1 文として。
 *
 * その対処法は原因が 1 つのときとは変えなければならない: 「フラグなしで再起動する」はまさに、このユーザーにとって
 * メッセージングが無効のまま残る再起動である。本人の設定項目が、再起動後も残る原因だからだ。
 * そのため、どちらか一方ではなく、両方の対処が必要だと述べる。
 */
function describeSuppressionAlso(
  suppression: CrossSessionMessagingSuppression,
): string {
  const { mode, channels, effect } = SUPPRESSION_PROSE[suppression];
  return `This session also runs in ${mode} (${channels}), ${effect}, so fixing the setting alone will not bring messaging back: restart without ${mode} as well.`;
}
