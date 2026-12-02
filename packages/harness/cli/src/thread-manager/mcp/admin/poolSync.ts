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
    this.queue = run.catch((error: unknown) => {
      runLogger.warn('[daemon-mcp] pool preparation failed', error);
    });
    return run;
  }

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
