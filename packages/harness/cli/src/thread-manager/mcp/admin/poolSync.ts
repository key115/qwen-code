/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import {
  clearAllPluginCaches,
  mcpServerKeyId,
  runLogger,
  type McpManager,
  type McpServerRegistration,
  type PluginManagerFactory,
} from '@qwen-code/core';
import type { LoadedSettings } from '../../../config/settings.js';
import { collectDaemonUserMcpRegistrations } from '../../../mcp/framework.js';
import { requireManager } from './context.js';
import { DaemonMcpError } from './errors.js';
import { serverIdOf } from './serverIds.js';
import { requireReadable } from './userSettings.js';
import { waitAtMost } from './waitAtMost.js';

// 【補足】このファイルの役割: デーモンのプロセス共通 MCP 接続プール（McpManager）のうち、
// 「ユーザーレベル」の集合（ユーザー設定の mcpServers ＋ ユーザープラグインの MCP ＋ 企業管理
// サーバー）を、設定ファイルの内容に追従させる同期クラス UserPoolSync を提供する。
// 設定の書き込み（writes.ts）や再読み込み要求の後に呼ばれ、差分（追加/削除/変更/不変）を
// 計算してプールに再登録し、必要な接続だけを一定時間（waitMs）待つ。
// 生成・利用元: 同ディレクトリの daemonMcpService.ts。

/** Server ids by what a reload changed in the pool's user-level set. */
// 再読み込みでプールのユーザースコープの集合にどんな変更が生じたかで分類したサーバー ID。
export interface McpPoolDiff {
  readonly added: string[];
  readonly removed: string[];
  readonly changed: string[];
  readonly unchanged: string[];
}

export interface UserPoolSyncDeps {
  getMcpManager(): McpManager | undefined;
  readUserSettings(): LoadedSettings;
  /** What the pool was given at startup: the baseline of the first diff. */
  // 起動時にプールが受け取った値。最初の差分の基準にする。
  startupServers(): readonly McpServerRegistration[];
  /** How long a caller waits for the pool to connect what changed. */
  // 変更分のプール接続を呼び出し側が待つ時間。
  readonly waitMs: number;
  /** The product's plugin manager factory; without it, product plugins are skipped. */
  // 製品のプラグインマネージャー生成関数。なければ製品プラグインを処理しない。
  readonly pluginManagerFactory?: PluginManagerFactory;
}

/**
 * Keeps the pool's user-level set (user settings entries and the MCP of
 * user-level plugins) in line with the settings: added or enabled servers
 * connect, changed ones reconnect, removed or disabled ones are released once
 * no session uses them, unchanged ones are left alone. Syncs run one after
 * another.
 */
// プールのユーザースコープの集合（ユーザー設定の項目とユーザープラグ
// インの MCP）を設定と同期する。追加・有効化したサーバーは接続し、
// 変更したものは再接続する。削除・無効化したものはどのセッションも
// 使わなくなった時点で解放し、変更のないものは維持する。同期は順番に
// 実行する。
// 【補足】queue は「前回の同期が終わってから次を始める」ための Promise チェーン
// （非同期処理の直列化。Java の単一スレッド Executor に近い役割）。
// enterprise は直近に渡された企業管理サーバー、applied は最後にプールへ渡した登録一覧。
export class UserPoolSync {
  private queue: Promise<unknown> = Promise.resolve();
  private enterprise: readonly McpServerRegistration[] = [];
  private applied: readonly McpServerRegistration[] | undefined;

  constructor(private readonly deps: UserPoolSyncDeps) {}

  /** The latest coordinated user-level registrations, possibly still connecting. */
  // 調整済みの最新のユーザースコープ登録。接続中のものもあり得る。
  registrations(): readonly McpServerRegistration[] {
    return this.applied ?? this.deps.startupServers();
  }

  // 【補足】企業管理サーバー一覧を差し替えてプールに反映する。キーの source が
  // 'managed-admin:' で始まるもの（enterprise.ts の registration() が付ける）を古い企業分として除き、
  // 通常分と新しい企業分を合わせて送る。connectOnly は接続（待機）対象のキー ID。
  submitEnterprise(
    servers: readonly McpServerRegistration[],
    connectOnly: ReadonlySet<string>,
  ): Promise<void> {
    this.enterprise = servers;
    const ordinary = this.registrations().filter(
      (r) => !r.key.source.startsWith('managed-admin:'),
    );
    return this.submit([...ordinary, ...servers], connectOnly);
  }

  // 【補足】プールへ登録一覧を渡す。失敗は警告ログに残しつつ、同じ Promise を呼び出し側にも返す。
  private submit(
    servers: readonly McpServerRegistration[],
    connectOnly: ReadonlySet<string>,
  ): Promise<void> {
    this.applied = servers;
    const applying = requireManager(this.deps)
      .reloadUserMcpServers(servers, undefined, connectOnly, connectOnly)
      .then(() => {});
    void applying.catch((error) =>
      runLogger.warn('[daemon-mcp] pool sync failed', error),
    );
    return applying;
  }

  /** Resolves once the pool has followed, or after the wait bound. */
  // プールへの反映が終わるか、待ち時間の上限に達すると解決する。
  async sync(): Promise<void> {
    await this.waitForConnections(
      this.enqueue(false).then(({ applying }) => applying),
    );
  }

  /**
   * The same sync from fresh plugin data, reporting what changed against what
   * the pool was last given. The diff is final even if connecting is still
   * under way when the wait bound passes.
   */
  // 最新のプラグインデータから同じ同期を行い、前回プールに
  // 渡した内容との差分を報告する。待ち時間の上限でまだ接続中でも、
  // 差分自体は確定している。
  async reload(targets?: readonly string[]): Promise<McpPoolDiff> {
    const { diff, applying } = await this.prepareReload(targets);
    await this.waitForConnections(applying);
    return diff;
  }

  prepareSync(): Promise<{ diff: McpPoolDiff; applying: Promise<void> }> {
    return this.enqueue(false);
  }

  prepareReload(
    targets?: readonly string[],
  ): Promise<{ diff: McpPoolDiff; applying: Promise<void> }> {
    const targetIds =
      targets !== undefined && targets.length > 0
        ? new Set(targets)
        : undefined;
    return this.enqueue(true, targetIds);
  }

  /**
   * Queues one sync. Settles once the diff is known; `applying` settles when
   * the pool has followed. Only actual connection mutations wait for it.
   */
  // 同期を１件キューに積み、差分が分かった時点で決着する。`applying` は
  // プールへの反映後に決着する。これを待つのは、実際に接続を変更する処理だけ。
  private enqueue(
    fresh: boolean,
    targets?: ReadonlySet<string>,
  ): Promise<{ diff: McpPoolDiff; applying: Promise<void> }> {
    // 【補足】手順: (1) MCP 稼働確認 (2) fresh ならプラグインキャッシュを破棄 (3) 設定を読む
    // (4) 次の登録一覧を収集 (5) 前回との差分を計算 (6) 接続を待つ対象を決めてプールへ反映。
    const run = this.queue.then(async () => {
      requireManager(this.deps);
      if (fresh) clearAllPluginCaches();
      // A file that cannot be read never tears servers down.
      // ファイルが読み取れないことを理由にサーバーを切断しない。
      const settings = requireReadable(this.deps.readUserSettings());
      const next = await collectDaemonUserMcpRegistrations(settings, {
        factory: this.deps.pluginManagerFactory,
      });
      // Syncing without the plugins would release their servers.
      // プラグインなしで同期すると、それらのサーバーが解放されてしまう。
      if (!next) {
        throw new DaemonMcpError(
          'RELOAD_FAILED',
          'User-level plugins could not be loaded; nothing was changed.',
        );
      }
      const diff = diffRegistrations(
        this.registrations().filter(
          (r) => !r.key.source.startsWith('managed-admin:'),
        ),
        next,
      );
      // Daemon server ids are not pool ids; map the requested targets onto
      // the pool keys so only those connections are awaited.
      // デーモンのサーバー ID とプールの ID は異なる。
      // 要求対象をプールのキーに対応付け、該当する接続だけを待つ。
      const waitFor =
        targets === undefined
          ? undefined
          : new Set(
              next
                .filter((registration) => targets.has(serverIdOf(registration)))
                .map((registration) => mcpServerKeyId(registration.key)),
            );
      // Computing the next view must not wait for a previous connection.
      // The pool serializes each key; publishing ownership cannot wait for a slow connection.
      // A write sync only applies what the diff names. Re-awaiting an
      // unchanged server would queue behind another caller's in-flight
      // handshake and make a single toggle wait on an unrelated connection.
      // 次の状態の算出を、以前の接続完了まで待たせない。
      // プールがキーごとに処理を直列化する。所有情報の公開は遅い接続を待たずに進める。
      // 書き込み後の同期は差分にある変更だけを適用する。
      // 変更のないサーバーを待ち直すと、別の呼び出しで進行中のハンドシェイクの
      // 後に並び、１つの切り替えが無関係な接続を待つことになる。
      const connectIds =
        targets !== undefined
          ? (waitFor ?? new Set<string>())
          : fresh
            ? new Set(next.map((r) => mcpServerKeyId(r.key)))
            : new Set(
                next
                  .filter(
                    (registration) =>
                      diff.added.includes(serverIdOf(registration)) ||
                      diff.changed.includes(serverIdOf(registration)),
                  )
                  .map((registration) => mcpServerKeyId(registration.key)),
              );
      const applying = this.submit(
        [...next, ...this.enterprise],
        connectIds,
      );
      runLogger.log(
        `[daemon-mcp] pool sync prepared fresh=${fresh} targets=${targets?.size ?? 'none'} added=${diff.added.length} changed=${diff.changed.length} removed=${diff.removed.length} connect=${connectIds.size}`,
      );
      return { diff, applying };
    });
    // 【補足】キューには失敗を握りつぶした Promise を入れ、1 回の失敗で後続の同期が
    // 止まらないようにする。呼び出し側には失敗を含む run をそのまま返す。
    this.queue = run.catch((error: unknown) => {
      runLogger.warn('[daemon-mcp] pool preparation failed', error);
    });
    return run;
  }

  // 【補足】接続処理を最大 waitMs だけ待つ。成功でも失敗でも待ち終わり扱い（then の両方で
  // true）で、時間切れなら待つのをやめてログだけ残す（例外にはしない）。
  async waitForConnections(work: Promise<void>): Promise<void> {
    const startedAt = Date.now();
    const done = await waitAtMost(
      work.then(
        () => true,
        () => true,
      ),
      this.deps.waitMs,
    );
    runLogger.log(
      `[daemon-mcp] pool wait finished settled=${done} durationMs=${Date.now() - startedAt}`,
    );
    if (!done) {
      runLogger.log(
        `[daemon-mcp] pool sync still running after ${this.deps.waitMs}ms; not waiting`,
      );
    }
  }
}

/**
 * What changed between two user-level sets, by `serverId`: a plugin server
 * whose config changed has a new pool key but is the same server. `scope` is
 * runtime-only metadata and is ignored, as the pool does.
 */
// ２つのユーザースコープの集合を `serverId` 単位で比べた差分。
// プラグインサーバーは設定変更でプールのキーが変わっても同じサーバーとして扱う。
// `scope` は実行時専用のメタデータなので、プールと同様に無視する。
function diffRegistrations(
  previous: readonly McpServerRegistration[],
  next: readonly McpServerRegistration[],
): McpPoolDiff {
  const before = new Map(previous.map((r) => [serverIdOf(r), r]));
  const after = new Set(next.map(serverIdOf));
  const diff: McpPoolDiff = {
    added: [],
    removed: [],
    changed: [],
    unchanged: [],
  };
  for (const registration of next) {
    const serverId = serverIdOf(registration);
    const old = before.get(serverId);
    const bucket = !old
      ? diff.added
      : sameRegistration(old, registration)
        ? diff.unchanged
        : diff.changed;
    bucket.push(serverId);
  }
  for (const serverId of before.keys()) {
    if (!after.has(serverId)) diff.removed.push(serverId);
  }
  return diff;
}

// 【補足】分割代入の残余（rest）構文 `{ scope: _left, ...leftConfig }` で scope だけを除いた
// 残りを取り出し、rootsDir と残りの設定が深く等しいかで「同じ登録」かを判定する。
function sameRegistration(
  left: McpServerRegistration,
  right: McpServerRegistration,
): boolean {
  const { scope: _left, ...leftConfig } = left.config;
  const { scope: _right, ...rightConfig } = right.config;
  return (
    left.rootsDir === right.rootsDir &&
    isDeepStrictEqual(leftConfig, rightConfig)
  );
}
