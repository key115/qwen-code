/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）のブリッジが ACP エージェント子プロセスと
// 通信するための「チャネル」の型定義だけを置く（実装は持たない）。
// - 本番実装: spawnChannel.ts の defaultSpawnChannelFactory / createSpawnChannelFactory（子プロセスを起動）。
// - プロセス内実装: inMemoryChannel.ts（テストや in-process 実行用）。
// - 利用側: channel-startup.ts（起動・初期化）、channel-transport.ts（終了待ち・強制終了）、
//   session-control-plane.ts（セッション管理）など。
// Java で言えば interface 群と関数型インターフェース（ChannelFactory）だけをまとめたファイル。
import type { Stream } from '@agentclientprotocol/sdk';

// 【補足】デーモンが起動する「上限付き」通信路だけが持つ流量ガード。
// channel-connection.ts が受信ハンドラーの同時実行数・バイト数や送信の予約/解放に使い、
// 上限超過時は fail() で通信路自体を失敗扱いにする（暴走した子プロセスからデーモンを守るため）。
// reserveOutboundOperation() は予約を解放する関数を返す（呼び出し側が完了時に呼ぶ）。
export interface AcpChannelTransportGuard {
  maxActiveHandlers: number;
  maxActiveHandlerBytes: number;
  reserveOutboundOperation(value: unknown): () => void;
  reservePreparedResponse(value: unknown): void;
  fail(error: unknown): void;
}

/**
 * One ACP NDJSON channel to a single agent. Tests inject a fake by
 * replacing the channel factory; production uses
 * `defaultSpawnChannelFactory` (in `./spawnChannel.ts`).
 *
 * This contract is consumed by the daemon HTTP bridge and is available
 * for `packages/channels/base/AcpBridge.ts` and the VSCode IDE
 * companion's `acpConnection.ts` to consume directly via
 * `@qwen-code/acp-bridge/spawnChannel` instead of each reimplementing
 * the child lifecycle. The adapter migrations land separately.
 *
 * 日本語
 * 単一エージェントへの ACP NDJSON（改行区切り JSON）チャネル 1 本を表す。テストはチャネル
 * ファクトリを差し替えて偽物を注入し、本番は `defaultSpawnChannelFactory`
 * （`./spawnChannel.ts` 内）を使う。
 *
 * この契約はデーモンの HTTP ブリッジが利用しており、`packages/channels/base/AcpBridge.ts` や
 * VSCode IDE コンパニオンの `acpConnection.ts` も、それぞれが子プロセスのライフサイクルを
 * 再実装する代わりに `@qwen-code/acp-bridge/spawnChannel` 経由で直接使えるようになっている。
 * 各アダプターの移行は別途行われる。
 */
export interface AcpChannel {
  stream: Stream;
  /**
   * OS pid of the owned agent child, when the transport spawns one; absent
   * for in-process channels. The liveness monitor samples it to tell a busy
   * agent from a dead one and to record failure evidence before the kill.
   *
   * 日本語
   * トランスポートが子プロセスを起動する場合の、所有しているエージェント子プロセスの OS pid。
   * プロセス内チャネルでは存在しない。生存監視（channel-liveness.ts）がこれをサンプリングし、
   * 「忙しいだけのエージェント」と「死んだエージェント」を見分け、kill する前に障害の証拠を記録する。
   */
  pid?: number;
  /**
   * Resolves once when the transport becomes permanently unusable before the
   * underlying process has exited. The bridge uses this to stop admitting work
   * to a child that is still inside its termination grace period. Providers
   * that expose this signal are also responsible for starting teardown.
   *
   * 日本語
   * 下層のプロセスが終了する前に、トランスポートが恒久的に使用不能になった時点で一度だけ
   * resolve する。ブリッジはこれを使って、終了猶予期間中の子プロセスに新しい作業を
   * 受け付けないようにする。このシグナルを公開する実装は、後始末（teardown）の開始にも責任を持つ。
   * 【補足】channel-transport.ts の channelUnavailable() などで `exited` と Promise.race される。
   */
  transportFailed?: Promise<unknown>;
  /** Present only on daemon-owned bounded transports. （デーモンが所有する上限付きトランスポートにのみ存在する） */
  transportGuard?: AcpChannelTransportGuard;
  /** Best-effort terminate; resolves when owned teardown is complete. （ベストエフォートで終了させる。所有する後始末が完了したら resolve する） */
  kill(): Promise<void>;
  /** Resolves only after this owned child leaves process-registry accounting. （所有する子プロセスがプロセスレジストリ（process-registry.ts）の集計から外れた後にのみ resolve する） */
  registryReleased?: Promise<void>;
  /**
   * Synchronous force-kill for the second-signal force-exit path.
   * Force-kills the owned process tree (or equivalent in-process tear-down)
   * and returns immediately — no Promise. The daemon's
   * signal handler can call this before `process.exit(1)` so that
   * double-Ctrl+C doesn't leave the agent child running after the
   * daemon vanishes.
   *
   * 日本語
   * 2 回目のシグナルによる強制終了経路のための同期的な強制 kill。
   * 所有するプロセスツリーを強制 kill し（プロセス内実装なら同等の後始末を行い）、
   * Promise を返さず即座に戻る。デーモンのシグナルハンドラーは `process.exit(1)` の前に
   * これを呼べるので、Ctrl+C を 2 回押してもデーモンが消えた後にエージェント子プロセスが
   * 残り続けることがない。
   * 【補足】process.exit 直前では await できない（イベントループが回らない）ため同期版が必要。
   */
  killSync(): void;
  /**
   * Resolves when the channel has terminated for any reason —
   * planned (`kill()` called) OR unexpected (child process crashed,
   * stream closed). The bridge subscribes to this so a SessionEntry
   * whose underlying channel dies between requests is removed from
   * `byId` / `defaultEntry` instead of lingering as a stuck session.
   *
   * Resolves to `{ exitCode, signalCode }` when the spawn factory
   * can capture them (the standard `child.on('exit', code, signal)`
   * path), or `undefined` when termination didn't go through the OS
   * exit path (programmatic kill via the in-process channel,
   * channel-factory error path, etc.). The bridge threads this
   * through the `session_died` event so an operator triaging a
   * crash doesn't need to grep stderr for the pid.
   *
   * 日本語
   * 理由を問わずチャネルが終了したときに resolve する。計画的な終了（`kill()` 呼び出し）も、
   * 予期しない終了（子プロセスのクラッシュ、ストリームのクローズ）も含む。ブリッジはこれを
   * 購読し、リクエストの合間に下層のチャネルが死んだ SessionEntry を、固まったセッションとして
   * 残さずに `byId` / `defaultEntry` から取り除く。
   *
   * spawn ファクトリが終了コードを取得できる場合（標準的な `child.on('exit', code, signal)` 経路）は
   * `{ exitCode, signalCode }` で resolve し、OS の終了経路を通らなかった場合（プロセス内チャネルの
   * プログラム的な kill、チャネルファクトリのエラー経路など）は `undefined` で resolve する。
   * ブリッジはこれを `session_died` イベントに載せるので、クラッシュを調査する運用者が
   * stderr から pid を grep する必要がない。
   * 【補足】「終了の通知」用の Promise。channel-transport.ts などは念のため reject されても終了として扱う。
   */
  exited: Promise<AcpChannelExitInfo | undefined>;
}

// 【補足】子プロセスの終了情報。Node の 'exit' イベントと同じく、通常終了なら exitCode が数値で
// signalCode は null、シグナルで殺された場合は exitCode が null で signalCode が 'SIGKILL' 等になる。
export interface AcpChannelExitInfo {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

export interface ChannelFactoryStartupContext {
  // Report the blocking condition when the bridge startup deadline expires.
  // ブリッジの起動期限が切れたときに、何で止まっていたか（ブロック要因）を報告する。
  // 【補足】ファクトリ側が設定し、channel-startup.ts がタイムアウト時に呼んでエラーを差し替える
  // （単なる「タイムアウト」より具体的な原因をユーザーに見せるため）。
  getTimeoutError?: () => Error;
}

// 【補足】チャネルを生成する関数型（Java の関数型インターフェースに相当）。
// - workspaceCwd: エージェントを起動する作業ディレクトリ。
// - childEnvOverrides: 子プロセスの環境変数への上書き（undefined の値は削除の意）。
//   これを実際に転送するファクトリかどうかは child-env-forwarding.ts で印付けされる。
// - signal: 起動の中断用 AbortSignal。
// - startup: 起動タイムアウト時の原因報告用コンテキスト（上記）。
export type ChannelFactory = (
  workspaceCwd: string,
  childEnvOverrides?: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
  startup?: ChannelFactoryStartupContext,
) => Promise<AcpChannel>;
