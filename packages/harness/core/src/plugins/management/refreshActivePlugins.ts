/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import type { McpPluginOwner } from '../../mcp/mcpServerConfig.js';
import { CoreEvent, coreEvents } from '../../utils/events.js';
import { runLogger } from '../../utils/runLogger.js';
import stableStringify from 'json-stable-stringify';
import { clearAllPluginCaches } from '../refresh.js';
import type { LoadedPlugin, PluginError } from '../types.js';
import { getLoadedPluginId } from './pluginDependencies.js';

// 【補足】このファイルの役割: 実行中のセッションでプラグインを「再読み込み」する。
// /reload-plugins コマンドやインストール直後の同期（sync-install）から呼ばれ、
//   1. プラグイン関連キャッシュの消去 → 2. config.reloadPlugins() で再ロード →
//   3. 差分に応じて MCP サーバーを停止/起動 → 4. スキル・フック・サブエージェントの再読み込み
// を行う。主な呼び出し元: packages/harness/cli/src/ui/commands/pluginsCommand.ts、
// packages/harness/cli/src/thread-manager/thread-session/handlers/configurationHandlers.ts、
// packages/harness/cli/src/thread-manager/mcp/sessionControl.ts。

// 【補足】reason: 'reload-command'（ユーザーが明示的に再読み込み）か 'sync-install'（インストール直後の反映）。
// emitToFeed: フック再初期化の結果を UI のフィード（メッセージ欄）に流すか。
export interface RefreshActivePluginsOptions {
  config: Config;
  reason: 'reload-command' | 'sync-install';
  emitToFeed?: boolean;
  /** Restart only these plugins' MCP servers; nothing else is refreshed. （指定したプラグインの MCP サーバーだけを再起動し、他は何も再読み込みしない） */
  pluginIds?: readonly string[];
}

export interface RefreshActivePluginsResult {
  enabled: LoadedPlugin[];
  errors: PluginError[];
}

// 【補足】LoadedPlugin を MCP クライアントマネージャーが扱う「所有者（owner）」情報に変換する。
// MCP サーバーはどのプラグインが起動したかで束ねて管理され、停止もこの単位で行う。
function toMcpPluginOwner(plugin: LoadedPlugin): McpPluginOwner {
  return {
    name: plugin.name,
    path: plugin.path,
    mcpServers: plugin.mcpServers,
    id: getLoadedPluginId(plugin),
  };
}

function mcpSignature(plugin: LoadedPlugin): string {
  // Key order changes across reloads are not a config change; JSON.stringify
  // would restart an unchanged (possibly failed) MCP for no reason.
  // 再読み込みでキーの順番が変わっただけなら設定変更ではない。JSON.stringify で比較すると、
  // 変更されていない（失敗中かもしれない）MCP を理由もなく再起動してしまう。
  // 【補足】そこでキー順を固定して文字列化する json-stable-stringify を使い、MCP 設定の「署名」とする。
  return stableStringify(plugin.mcpServers ?? {}) ?? '';
}

// 【補足】`void promise.catch(...)` は「結果を待たない（fire-and-forget）」ことを明示する書き方。
// 失敗は警告ログに残すだけで、未処理の Promise 拒否（unhandled rejection）にはしない。
/** Start a plugin's MCP without making the caller wait for each connection. （各接続の完了を呼び出し元に待たせずに、プラグインの MCP を起動する） */
function startPluginInBackground(
  mcp: NonNullable<ReturnType<Config['getMcpClientManager']>>,
  plugin: LoadedPlugin,
): void {
  void mcp
    .startPlugin(toMcpPluginOwner(plugin), { waitForConnections: false })
    .catch((e: unknown) => {
      runLogger.warn(
        `[Plugin Refresh] Failed to start MCP for "${plugin.name}": ${e instanceof Error ? e.message : String(e)}`,
      );
    });
}

/**
 * 在途刷新去重槽，**按 Config 键控**。
 *
 * 同一个 Config 的并发重载（连点 reload）共享一次执行；不同 Config 各自执行。
 * 键必须按 Config 收敛：模块级单槽会让会话 B 的 reload 拿到会话 A 的 promise，
 * 回包里 plugins 与 commands/agents 来自不同快照；企业插件补加载（root Config）
 * 与 reload_plugins（会话 Config）也会被错误地做成互斥。
 *
 * 日本語
 * 実行中のリフレッシュを重複排除するための枠で、**Config ごとにキーを分ける**。
 *
 * 同じ Config に対する同時の再読み込み（reload の連打など）は 1 回の実行を共有し、異なる Config は
 * それぞれ独立に実行する。キーは必ず Config 単位でなければならない。モジュール全体で 1 枠にすると、
 * セッション B の reload がセッション A の Promise を受け取ってしまい、返される plugins と
 * commands/agents が別々のスナップショット由来になる。また、エンタープライズプラグインの追加ロード
 * （ルート Config）と reload_plugins（セッション Config）が誤って排他になってしまう。
 *
 * 依然としてプロセス全体で共有される部分（clearAllPluginCaches が消す marketplace / orphan の除外情報、
 * installedPlugins のディスク状態）はこのキーの影響を受けない。それらは「1 プロセス 1 セッション」
 * という前提の名残のキャッシュであり、分割したり GlobalState にぶら下げたりするのは別課題
 * （configurationHandlers の reload_plugins のコメント参照）。
 *
 * 【補足】WeakMap はキー（Config）が他から参照されなくなれば自動的にエントリが GC される Map。
 * セッション終了後に Config が残り続けるメモリリークを防ぐ（Java の WeakHashMap に相当）。
 *
 * 仍属进程级的部分（clearAllPluginCaches 的 marketplace / orphan exclusions、
 * installedPlugins 磁盘状态）不受这把键影响：那是「单进程单会话」假设的遗留缓存，
 * 分片或挂 GlobalState 是另案待办，见 configurationHandlers 的 reload_plugins 注释。
 */
const refreshInFlightByConfig = new WeakMap<
  Config,
  Promise<RefreshActivePluginsResult>
>();

// 【補足】同じ Config で実行中のリフレッシュがあればその Promise をそのまま返す（重複実行しない）。
// targets（pluginIds 指定時）が定義されていれば、そのプラグインの MCP だけを対象にし、
// スキル・フック・エージェントの再読み込みは行わない。
export async function refreshActivePlugins(
  opts: RefreshActivePluginsOptions,
): Promise<RefreshActivePluginsResult> {
  const existing = refreshInFlightByConfig.get(opts.config);
  if (existing) {
    return existing;
  }

  const doRefresh = async (): Promise<RefreshActivePluginsResult> => {
    const { config, reason, emitToFeed = false, pluginIds } = opts;
    const targets =
      pluginIds !== undefined && pluginIds.length > 0
        ? new Set(pluginIds)
        : undefined;
    const inTargets = (id: string) => targets === undefined || targets.has(id);

    clearAllPluginCaches({
      clearOrphanExclusions: reason === 'reload-command',
    });

    // 【補足】再ロード前のプラグイン一覧と MCP 署名を控えておき、再ロード後との差分で
    // 「削除された」「新規」「設定が変わった」を判定する。ID は `名前@ソース` 形式。
    const oldPlugins = config.getEnabledPlugins();
    const oldSigs = new Map(
      oldPlugins.map((p) => [`${p.name}@${p.source}`, mcpSignature(p)]),
    );

    const result = await config.reloadPlugins?.().catch((error: unknown) => {
      coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
        sessionId: config.getSessionId(),
        failed: true,
      });
      throw error;
    });
    const reloaded = result?.enabled ?? [];
    const errors = result?.errors ?? [];

    const activeReloaded = reloaded.filter((p) => p.enabled !== false);

    const mcp = config.getMcpClientManager();
    if (mcp) {
      const newPluginIds = new Set(
        activeReloaded.map((p) => `${p.name}@${p.source}`),
      );

      // Stop removed plugins
      // 削除された（または無効化された）プラグインの MCP を停止する
      for (const old of oldPlugins) {
        const id = `${old.name}@${old.source}`;
        if (
          inTargets(id) &&
          !newPluginIds.has(id) &&
          old.mcpServers &&
          Object.keys(old.mcpServers).length > 0
        ) {
          try {
            await mcp.stopPlugin(toMcpPluginOwner(old));
          } catch (e) {
            runLogger.warn(
              `[Plugin Refresh] Failed to stop MCP for "${old.name}": ${e instanceof Error ? e.message : String(e)}`,
            );
          }
        }
      }

      // Start new or changed plugins
      // 新規または設定が変わったプラグインの MCP を起動する（署名が同じものは触らない）
      for (const p of activeReloaded) {
        if (!p.mcpServers || Object.keys(p.mcpServers).length === 0) continue;
        const id = `${p.name}@${p.source}`;
        if (!inTargets(id)) continue;
        const oldSig = oldSigs.get(id);
        const newSig = mcpSignature(p);

        if (oldSig === undefined) {
          // New plugin: connections start in the background so an unrelated
          // slow MCP cannot hold this refresh (and the caller) hostage.
          // 新しいプラグイン: 接続はバックグラウンドで開始する。無関係な遅い MCP のせいで、
          // このリフレッシュ（とその呼び出し元）が待たされ続けないようにするため。
          startPluginInBackground(mcp, p);
        } else if (oldSig !== newSig) {
          // Changed plugin — stop then start
          // 設定が変わったプラグイン — いったん停止してから起動する
          const oldPlugin = oldPlugins.find(
            (o) => `${o.name}@${o.source}` === id,
          );
          if (oldPlugin) {
            try {
              await mcp.stopPlugin(toMcpPluginOwner(oldPlugin));
            } catch {
              /* best effort */
              // （ベストエフォート: 停止に失敗しても起動は試みる）
            }
          }
          startPluginInBackground(mcp, p);
        }
      }
    }

    // 【補足】対象プラグインの指定が無い（全体リフレッシュ）場合のみ、スキル・フック・サブエージェントも
    // 読み直す。プラグインはこれらも提供し得るため、MCP だけ更新すると古い定義が残ってしまう。
    if (targets === undefined) {
      await config.reloadSkills?.();

      try {
        await config.getHookSystem()?.initialize({ emitToFeed });
      } catch (e) {
        coreEvents.emit(CoreEvent.HookDiagnosticsChanged, {
          sessionId: config.getSessionId(),
          failed: true,
        });
        runLogger.warn(
          `[Plugin Refresh] Hook reinit failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }

      const agentRegistry = config.getAgentRegistry?.();
      if (agentRegistry) {
        await agentRegistry.reload();
      } else {
        await config.reloadAgents?.();
      }
    }

    return { enabled: activeReloaded, errors };
  };

  const pending = doRefresh().finally(() => {
    // 只清自己这一笔：同 Config 的后续刷新可能已经登记，无条件 delete 会把它摘掉。
    // （自分の登録分だけを消す。同じ Config の後続リフレッシュがすでに登録されている可能性があり、
    // 無条件に delete するとそれまで外してしまう）
    if (refreshInFlightByConfig.get(opts.config) === pending) {
      refreshInFlightByConfig.delete(opts.config);
    }
  });
  refreshInFlightByConfig.set(opts.config, pending);
  return pending;
}
