/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Startup wiring for cross-session peer messaging.
 *
 * Binds this session's socket, publishes its registry entry, and connects the
 * inbound gate to the CLI's settings and permission mode. Every failure here is
 * non-fatal: a session that cannot bind simply has no peers.
 */
// セッション間のピアメッセージングを起動時に接続する処理。
// このセッションのソケットをバインドしてレジストリに公開し、
// 受信判定を CLI の設定と権限モードにつなぐ。ここでの失敗は致命的ではなく、
// バインドできないセッションはピアを使えないだけ。
//
// 【補足】このファイルの役割: 同じマシン上で動く複数の CLI セッション同士がメッセージを
// 送り合う「セッション間メッセージング」を、起動時に開始し終了時に停止する配線処理。
// 通信路は UDS（Unix Domain Socket、ローカル専用のソケット）で、各セッションは
// (1) 自分のソケットをバインドし、(2) セッションレジストリ（他セッションから見えるアドレス帳
// ファイル）に自分の情報を書き込み、(3) 受信メッセージの受け入れ可否を判定する「ゲート」を
// 設定と権限モードにつなぐ。実際の通信・判定ロジックは @qwen-code/core 側にある。
// 呼び出し元: packages/harness/cli/src/startup/rootCommandHandler.ts（対話モード起動時と、
// rebuildProject によるプロジェクト切替時）。

import {
  CoreEvent,
  PEER_PROTOCOL_VERSION,
  coreEvents,
  getDefaultUdsSocketPath,
  getProcessStartMs,
  currentModeClass,
  isCrossSessionMessagingEnabled,
  probeSocket,
  reevaluateHeldMessages,
  refreshSessionRegistryEntry,
  removeSessionRegistryEntry,
  runLogger,
  setCrossSessionInboundResolver,
  setPermissionModeGetter,
  setReviewSurfaceAvailable,
  settleHeldMessagesOnShutdown,
  startUdsMessaging,
  writeSessionRegistryEntry,
  type Config,
  type UdsMessagingHandle,
} from '@qwen-code/core';
import { resolveCrossSessionInbound } from '../config/crossSessionInbound.js';
import type { LoadedSettings } from '../config/settings.js';

export interface StartCrossSessionMessagingParams {
  config: Config;
  settings: LoadedSettings;
  /** Explicit socket path from `--messaging-socket-path`. */
  // `--messaging-socket-path` で明示したソケットパス。
  explicitSocketPath?: string;
}

/** Undo function, or undefined when nothing was started. */
// 取り消し用の関数。何も起動していなければ undefined。
export type StopCrossSessionMessaging = () => Promise<void>;

/**
 * Only long-lived sessions are worth advertising. A one-shot headless run exits
 * before a peer could plausibly reach it, and binding would leave a registry
 * entry behind for a process that is already gone.
 */
// 公開するのは長く動くセッションだけ。単発のヘッドレス実行は
// ピアが接続する前に終了してしまい、バインドすると
// 終了済みプロセスの登録だけが残る。
function shouldBind(config: Config, explicitSocketPath?: string): boolean {
  return explicitSocketPath !== undefined || config.isInteractive();
}

/**
 * Warns a session that will refuse every peer message it receives.
 *
 * A non-interactive session cannot show an approval prompt, so a parity hold
 * there is resolved to a refusal rather than parked where nobody will find it.
 * With no sender declaring a mode class — the default — a bypass-class headless
 * session therefore refuses everything, which is correct but silent enough to
 * look like a transport failure.
 *
 * Logged rather than surfaced through `coreEvents.emitFeedback`, because the
 * defining property of this session is that no one is reading its history. The
 * sending model is told separately: a refusal sends a `denied` receipt.
 */
// 受信するピアメッセージをすべて拒否するセッションに警告する。
// 非対話セッションでは承認プロンプトを表示できない。権限モードの照合で
// 保留になっても、誰も見つけられない場所に残さず、拒否として処理する。
// 送信側がモードの分類を指定しない既定の構成では、バイパスに分類される
// ヘッドレスセッションはすべてを拒否する。意図した動作だが、通知がなければ
// 通信障害と区別しにくい。
// この種のセッションでは履歴を読む人がいないので、
// `coreEvents.emitFeedback` で表示せずログに残す。
// 送信側モデルには拒否時の `denied` 受領通知で別途伝える。
function warnIfInboundRefusesEverything(
  config: Config,
  settings: LoadedSettings,
): void {
  if (config.isInteractive()) return;
  if (resolveCrossSessionInbound(settings) !== undefined) return;
  if (currentModeClass() !== 'bypass') return;

  runLogger.warn(
    '[uds-messaging] This session bypasses permission checks and has no way to ' +
      'show an approval prompt, so inbound peer messages will be refused. Set ' +
      'security.crossSessionInbound to "accept" in your user settings to allow them.',
  );
}

// 【補足】処理手順:
// 1. 機能が無効、または短命セッションなら何もしない（undefined を返す）。
// 2. 受信ゲート（設定解決関数・権限モード取得関数・承認 UI の有無）をプロセス共通の状態に登録。
// 3. 明示ソケットパスが既に稼働中なら衝突としてエラーにし、ゲートを戻して終了。
// 4. UDS をバインド。失敗したらゲートを戻して終了。
// 5. レジストリに自分のエントリーを書き込み、権限モード/設定/タイトルの変更イベントを購読。
// 6. 停止用関数（購読解除 → 保留メッセージの決着 → ゲート解除 → ソケットを閉じる →
//    レジストリ削除）を返す。呼び出し側は registerCleanup() で終了時に実行する。
export async function startCrossSessionMessaging(
  params: StartCrossSessionMessagingParams,
): Promise<StopCrossSessionMessaging | undefined> {
  const { config, settings, explicitSocketPath } = params;

  if (!isCrossSessionMessagingEnabled()) return undefined;
  if (!shouldBind(config, explicitSocketPath)) {
    runLogger.debug('[uds-messaging] Skipped: session is not long-lived');
    return undefined;
  }

  // Wire the gate before binding so a message arriving during startup is judged
  // against real settings rather than defaults.
  // 起動中に届いたメッセージも実際の設定で判定できるよう、
  // バインド前にゲートを接続する。
  // 【補足】ゲートの判定は「関数」として登録するので、毎回その時点の settings を読み直す。
  setCrossSessionInboundResolver(() => {
    const resolved = resolveCrossSessionInbound(settings);
    return resolved
      ? { policy: resolved.policy, source: resolved.source }
      : undefined;
  });
  setPermissionModeGetter(() => config.getPermissionMode());
  // A non-interactive session bound only via an explicit socket path has no one
  // to work through /peers, so parity holds there are refused instead.
  // 明示したソケットパスだけでバインドした非対話セッションでは /peers を
  // 操作する人がいないため、モードの照合による保留を拒否にする。
  setReviewSurfaceAvailable(config.isInteractive());
  warnIfInboundRefusesEverything(config, settings);

  // The gate is wired before the bind so a message arriving during startup is
  // judged against real settings — which makes every path out of here, including
  // the ones that never bind, responsible for putting it back. Without this a
  // failed bind left three process globals holding a closure over this session's
  // config, with no way for them to answer anything they went on to judge.
  // 起動中の受信も実際の設定で判定するためバインド前にゲートを
  // 接続する。そのため、バインドに至らない場合も含め、
  // すべての終了経路でゲートを元に戻す必要がある。
  // 以前はバインド失敗後に３つのプロセス共通変数がこのセッションの設定を参照し
  // 続け、後で届いた要求を判定しても返答できなかった。
  const unwireInboundGate = () => {
    setCrossSessionInboundResolver(undefined);
    setPermissionModeGetter(undefined);
    setReviewSurfaceAvailable(true);
  };

  const startedAt = Date.now();
  const socketPath = explicitSocketPath ?? getDefaultUdsSocketPath();

  // 【補足】明示指定のパスに既に応答するソケットがある＝別プロセスが使用中。上書きしない。
  if (explicitSocketPath !== undefined && (await probeSocket(socketPath))) {
    runLogger.error(
      `[uds-messaging] --messaging-socket-path points at a live socket: ${socketPath}`,
    );
    unwireInboundGate();
    return undefined;
  }

  let handle: UdsMessagingHandle | undefined;
  try {
    handle = await startUdsMessaging(socketPath, {
      isExplicit: explicitSocketPath !== undefined,
      getSessionId: () => config.getSessionId(),
    });
  } catch (error) {
    runLogger.error(`[uds-messaging] Bind threw: ${error}`);
  }

  if (!handle) {
    unwireInboundGate();
    return undefined;
  }

  // 【補足】レジストリ（ピアのアドレス帳）へ自分の情報を登録する。pid と procStart の組で、
  // PID が再利用された別プロセスと区別できる【推測】。kind は対話 or バックグラウンド。
  const topic = config.topicState?.getTopic();
  await writeSessionRegistryEntry({
    pid: process.pid,
    procStart: getProcessStartMs(),
    startedAt,
    cwd: process.cwd(),
    sessionId: config.getSessionId(),
    ...(topic ? { name: topic } : {}),
    kind: config.isInteractive() ? 'interactive' : 'bg',
    status: 'idle',
    messagingSocketPath: handle.socketPath,
    peerProtocol: PEER_PROTOCOL_VERSION,
  });

  // A mode change can turn a held message into a deliverable one (or into a
  // refusal), so the queue is re-judged rather than left stale.
  // モード変更で保留中のメッセージを配信できるようになったり、
  // 拒否すべきものに変わったりするため、キューを再判定する。
  const onPermissionModeChanged = () => reevaluateHeldMessages();
  coreEvents.on(CoreEvent.PermissionModeChanged, onPermissionModeChanged);

  // So can a settings change, and this is the more direct route: a user who
  // sees a held message and decides the sender is trustworthy sets
  // crossSessionInbound to accept. Without this the setting that exists to
  // control the queue would not act on what is already in it.
  // 設定変更でも同じことが起きる。たとえば保留を見たユーザーが送信元を
  // 信頼すると決めて crossSessionInbound を
  // accept に変える。再判定しなければ、キューを
  // 制御する設定が既に入っているメッセージに効かない。
  const onSettingsChanged = () => reevaluateHeldMessages();
  coreEvents.on(CoreEvent.SettingsChanged, onSettingsChanged);

  // The registry entry above is a snapshot, and at bind time the topic is
  // usually still unset: `--name`, a resumed title and the model's own
  // `SetTopic` all land after this point. Republishing on every title change
  // covers all of them, and is what keeps a peer's address book current when a
  // session is renamed mid-run.
  // 上記の登録情報はその時点のスナップショットで、バインド時には
  // 通常トピックが未設定。`--name`、再開時のタイトル、
  // モデル自身の `SetTopic` が反映されるのはこの後になる。
  // タイトルの変更ごとに再公開すればすべてに対応でき、実行中に改名した場合もピアの
  // アドレス帳を最新に保てる。
  const onSessionTitleChanged = ({ title }: { title: string }) =>
    refreshSessionRegistryEntry({ name: title });
  coreEvents.on(CoreEvent.SessionTitleChanged, onSessionTitleChanged);

  // 【補足】ここで返すクロージャ（closure）が停止関数。handle などの変数を捕捉している。
  return async () => {
    coreEvents.off(CoreEvent.PermissionModeChanged, onPermissionModeChanged);
    coreEvents.off(CoreEvent.SettingsChanged, onSettingsChanged);
    coreEvents.off(CoreEvent.SessionTitleChanged, onSessionTitleChanged);
    // Settle before closing: a peer told its message is "awaiting approval"
    // would otherwise never hear that this session went away. Bounded, so an
    // unreachable peer cannot hold up exit.
    // 閉じる前に決着を通知する。さもないと「承認待ち」と知らされたピアは
    // このセッションの終了を知ることができない。到達不能なピアが終了処理を
    // 妨げないよう待ち時間に上限を設ける。
    await settleHeldMessagesOnShutdown();
    unwireInboundGate();
    await handle.close();
    // Cancels any coalesced refresh and drops the published entry, so nothing
    // still in flight can re-create a file for a session that is now gone.
    // まとめて実行する予定だった更新を取り消し、公開済みの登録を削除する。
    // 進行中の処理が終了済みセッションのファイルを再作成するのを防ぐ。
    await removeSessionRegistryEntry();
  };
}
