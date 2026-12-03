/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 配置类能力：`get_settings` / `apply_flag_settings` / `reload_plugins` /
 * `reload_skills` / `set_proxy`。
 *
 * 只产产品语义：入参已由宿主解析，结果用返回值交回，失败抛 `ThreadCapabilityError`，不读帧、不装帧。
 *
 * 日本語
 * 設定系の機能: `get_settings` / `apply_flag_settings` / `reload_plugins` /
 * `reload_skills` / `set_proxy`。
 *
 * プロダクト上の意味だけを扱う: 引数はホストが解析済みで、結果は戻り値で返し、失敗時は
 * `ThreadCapabilityError` を投げる。フレームを読むことも組み立てることもしない。
 *
 * 【補足】このファイルの役割: ThreadSession（threadSession.ts）から委譲される設定関連の機能群。
 * 設定（settings）は user / project(workspace) / local / flag の複数の出どころ（source）を
 * マージしたもので、flag 層は SDK などから実行時に渡される上書き層。
 */

import {
  normalizeProxyUrl,
  refreshActivePlugins,
  runLogger,
} from '@qwen-code/core';
import {
  getModelPreference,
  getPreferredReasoningEffort,
} from '../../../utils/modelPreference.js';
import { loadFlagSettings } from '../../../config/settings.js';
import { requireSettingsDefinition } from '../../../config/settings-validation.js';
import {
  buildSdkCommandSnapshot,
  buildSdkSkillSnapshot,
} from '../../../sdkCommandCatalog.js';
import { normalizeProtocolError } from '../../support/protocolError.js';
import type { ThreadCallContext } from '../contract/hostContext.js';
import type {
  ThreadAppliedFlagSettings,
  ThreadProxyResult,
} from '../contract/threadSessionTypes.js';
import {
  ThreadCapabilityError,
  type ThreadSessionInternals,
} from '../contract/handlerContract.js';

// 【補足】セッションごとの apply_flag_settings の改訂番号。await 中に新しい apply が来たら古い方を
// 取り消すために使う。WeakMap はキー（セッション）が GC されれば自動で消えるので、明示的な掃除が不要。
const flagSettingsRevisions = new WeakMap<ThreadSessionInternals, number>();

/**
 * `get_settings`：回传各来源设置、合并结果与已生效的 effort / ultracode。
 *
 * 快照读本会话的 LoadedSettings 与 Config（ultracode / effort 均为会话态），不触进程级状态；
 * `sources` / `effective` / `applied` 是 wire 键名，宿主按原样透出，不做键名改写。
 *
 * 日本語
 * `get_settings`: 各出どころの設定、マージ結果、実際に効いている effort / ultracode を返す。
 *
 * スナップショットはこのセッションの LoadedSettings と Config を読み（ultracode / effort はいずれも
 * セッション状態）、プロセス単位の状態には触れない。`sources` / `effective` / `applied` は wire の
 * キー名で、ホストはキー名を書き換えずにそのまま出す。
 * 【補足】await の後でセッション/モデルが変わっていたら、中国語メッセージ「会话目标已变化，设置查询已取消。」
 * （セッションの対象が変わったため設定の照会を取り消した）で失敗させる。
 */
export async function getSettings(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
): Promise<Record<string, unknown>> {
  const config = session.requireConfig();
  const model = config.getModel();
  const identity = config.getModelRequestIdentity();
  const listed = await config.getModelProviderManager().getModel(model);
  if (
    session.isTerminated() ||
    session.signal.aborted ||
    session.requireConfig() !== config ||
    model !== config.getModel() ||
    identity !== config.getModelRequestIdentity()
  )
    throw new ThreadCapabilityError('会话目标已变化，设置查询已取消。');
  const snapshot = session.getCurrentSettings().getSnapshot();
  return {
    sources: {
      user: snapshot.user.settings,
      // workspace 是 wire 键名，映射自 project 层。
      // workspace は wire のキー名で、project 層から写像する。
      workspace: snapshot.project.settings,
      local: snapshot.local.settings,
      flag: snapshot.flag.settings,
    },
    effective: {
      ...snapshot.merged,
      ultracode: config.getUltracode(),
    },
    applied: {
      effort: getPreferredReasoningEffort(config, listed) ?? null,
      ultracode: config.isUltracodeActive(listed),
    },
  };
}

// 只替换本会话的 flag 层。
// このセッションの flag 層だけを置き換える。

/**
 * `apply_flag_settings`：用请求覆盖本会话的 flag 层设置；`ultracode` 属会话态，单独处理，不写回 flag 源。
 *
 * 错误文本即契约、均不带 code：settings 缺失或非对象抛 `'missing or invalid settings'`，
 * ultracode 非法抛 `'ultracode must be true, false, or null'`，其余取 `err.message`。
 *
 * 日本語
 * `apply_flag_settings`: リクエストの内容でこのセッションの flag 層の設定を上書きする。`ultracode` は
 * セッション状態なので別扱いにし、flag の出どころへは書き戻さない。
 *
 * エラー文言がそのまま契約で、いずれも code は付けない: settings が無い / オブジェクトでなければ
 * `'missing or invalid settings'`、ultracode が不正なら `'ultracode must be true, false, or null'`、
 * それ以外は `err.message` を使う。
 *
 * 【補足】処理手順:
 * 1. 改訂番号を進め、stillCurrent() で「後から来た apply やモデル変更に追い越されていないか」を判定できるようにする。
 * 2. ultracode 以外のキーを flag 層として検証・反映し、hooks と skills を再読み込み（失敗はログのみ）。
 * 3. ultracode が指定されていれば true / false / null（上書き解除）に応じて設定し、true なら effort を 'xhigh' にする。
 * 4. モデル設定が変わったら runner の実行時コンテキストを更新する。
 * Promise.allSettled は全 Promise の成否を待つ（1 つが失敗しても他を待つ）点が Promise.all と異なる。
 */
export async function applyFlagSettings(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  settings: Record<string, unknown>,
): Promise<ThreadAppliedFlagSettings> {
  if (!settings || typeof settings !== 'object') {
    throw new ThreadCapabilityError('missing or invalid settings');
  }
  const config = session.requireConfig();
  const model = config.getModel();
  const identity = config.getModelRequestIdentity();
  const revision = (flagSettingsRevisions.get(session) ?? 0) + 1;
  flagSettingsRevisions.set(session, revision);
  const stillCurrent = () =>
    !session.isTerminated() &&
    !session.signal.aborted &&
    session.requireConfig() === config &&
    revision === flagSettingsRevisions.get(session) &&
    model === config.getModel() &&
    identity === config.getModelRequestIdentity();
  try {
    const hasUltracode = Object.prototype.hasOwnProperty.call(
      settings,
      'ultracode',
    );
    const ultracode = settings['ultracode'];
    if (
      hasUltracode &&
      ultracode !== true &&
      ultracode !== false &&
      ultracode !== null
    ) {
      throw new Error('ultracode must be true, false, or null');
    }

    // ultracode 是会话态：只处理超频请求，不改写 flag 源。
    // ultracode はセッション状態: 高負荷モード（ultracode）の要求だけを処理し、flag の出どころは書き換えない。
    const remainingSettings = Object.fromEntries(
      Object.entries(settings).filter(([key]) => key !== 'ultracode'),
    );
    if (Object.keys(remainingSettings).length > 0) {
      const loadedSettings = session.getCurrentSettings();
      const { validation } = requireSettingsDefinition(
        loadedSettings.getSettingsService() ?? config.getSettingsService(),
      );
      const refreshed = loadFlagSettings(remainingSettings, validation);
      loadedSettings.setFlagSettings(refreshed.flag, refreshed.errors);
      const reloadResults = await Promise.allSettled([
        config.reloadHooks('settings-event'),
        config.reloadSkills(),
      ]);
      const reloadLabels = ['hooks', 'skills'];
      for (const [index, result] of reloadResults.entries()) {
        if (result.status === 'rejected') {
          runLogger.error(
            `[thread-session] Failed to reload ${reloadLabels[index]} after flag settings update: ${
              result.reason instanceof Error
                ? result.reason.message
                : String(result.reason)
            }`,
          );
        }
      }
    }

    const listed = await config.getModelProviderManager().getModel(model);
    if (!stillCurrent())
      throw new ThreadCapabilityError('会话目标已变化，设置更新已取消。');
    if (hasUltracode) {
      const previousPreference = JSON.stringify(
        getModelPreference(config, listed),
      );
      const applyUltracodeEffort = () => {
        if (!listed) return;
        config.getModelProviderManager().setModelConfig(listed, {
          reasoning: { effort: 'xhigh' },
        });
      };
      if (ultracode === true) {
        applyUltracodeEffort();
        config.setUltracode(true);
      } else if (ultracode === false) {
        config.setUltracode(false);
      } else {
        config.clearUltracodeOverride();
        if (config.getUltracode()) {
          applyUltracodeEffort();
        }
      }
      if (
        JSON.stringify(getModelPreference(config, listed)) !==
        previousPreference
      ) {
        // runner 是可替换绑定，必须经 getter 读当前值（handlerContract 纪律）。
        // runner は差し替え可能な束縛なので、必ず getter で現在値を読む（handlerContract の規律）。
        session
          .peekQueryRunner()
          ?.refreshRuntimeContext({ resetModelRouting: true });
      }
    }

    return {
      applied: {
        effort: getPreferredReasoningEffort(config, listed) ?? null,
        ultracode: config.isUltracodeActive(listed),
      },
    };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'apply_flag_settings failed',
    );
  }
}

/**
 * `reload_plugins`：重载本会话插件，回传命令、agent、插件与 MCP 快照。
 *
 * `mcpServers` 恒为空数组，保留该键是为了不回退 SDK 侧的形状契约。reload 只替换本会话
 * Config 的插件快照，其它会话保持各自快照直到自己 reload；进程级插件缓存与排除表仍是模块单例，
 * 一次 reload 会作用到全进程。错误抛 `<err.message 或 'reload_plugins failed'>`，不带 code。
 *
 * 日本語
 * `reload_plugins`: このセッションのプラグインを再読み込みし、コマンド、agent、プラグイン、MCP の
 * スナップショットを返す。
 *
 * `mcpServers` は常に空配列だが、SDK 側の形の契約を後退させないためにキーを残している。reload は
 * このセッションの Config のプラグインスナップショットだけを置き換え、他のセッションは自分で reload する
 * まで各自のスナップショットを保つ。ただしプロセス単位のプラグインキャッシュと除外表は依然として
 * モジュールのシングルトンなので、1 回の reload がプロセス全体に作用する。エラー時は
 * `<err.message または 'reload_plugins failed'>` を投げ、code は付けない。
 * 【補足】pluginIds は `name@source` 形式で、指定時は既知のプラグインかを先に検証する。
 */
export async function reloadPlugins(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
  options: { readonly pluginIds?: readonly string[] } = {},
): Promise<Record<string, unknown>> {
  const config = session.requireConfig();
  const pluginIds =
    options.pluginIds !== undefined && options.pluginIds.length > 0
      ? options.pluginIds
      : undefined;
  if (pluginIds !== undefined) {
    const known = new Set(
      config.getEnabledPlugins().map((p) => `${p.name}@${p.source}`),
    );
    const unknown = pluginIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new ThreadCapabilityError(`Unknown plugin "${unknown[0]}"`);
    }
  }
  try {
    const { enabled, errors } = await refreshActivePlugins({
      config,
      reason: 'reload-command',
      emitToFeed: false,
      pluginIds,
    });
    // A targeted plugin refresh already restarted those MCPs; re-reading the
    // managed set would retry unrelated servers the caller did not ask for.
    // 対象を絞ったプラグイン更新で該当する MCP は既に再起動済み。
    // 管理対象全体を読み直すと、要求と無関係なサーバーまで再試行してしまう。
    if (pluginIds === undefined) {
      await config.reloadManagedMcpServers();
    }
    const pluginReloadErrorCount = errors.length;

    const commands = await buildSdkCommandSnapshot(config);

    const agentRegistry = config.getAgentRegistry?.();
    const agents =
      agentRegistry?.getAllAgentNames().map((name: string) => {
        // 与 initialize 回包一致：描述取生效定义，而不是可能被拒的发现定义。
        // initialize の応答と揃える: 説明は、拒否され得る発見時の定義ではなく、有効になった定義から取る。
        const definition = agentRegistry.getDefinition(name);
        return {
          name,
          description: definition?.description ?? '',
        };
      }) ?? [];

    const plugins = enabled.map((p) => ({
      name: p.name,
      path: p.path,
      source: p.source,
    }));

    const mcpServers: Array<Record<string, unknown>> = [];

    return {
      commands,
      agents,
      plugins,
      mcpServers,
      error_count: pluginReloadErrorCount,
    };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'reload_plugins failed',
    );
  }
}

/**
 * `reload_skills`：重新发现 skill 并回传快照。
 *
 * 失败经 `normalizeProtocolError` 归一后抛 `ThreadCapabilityError(error, code)`：错误可能带
 * `<code>: 正文` 形式，调用方按 code 分支，故 code 不可省略。
 *
 * 日本語
 * `reload_skills`: skill を再発見してスナップショットを返す。
 *
 * 失敗時は `normalizeProtocolError` で正規化してから `ThreadCapabilityError(error, code)` を投げる:
 * エラーは `<code>: 本文` 形式のことがあり、呼び出し側は code で分岐するので、code は省略できない。
 */
export async function reloadSkills(
  session: ThreadSessionInternals,
  _ctx: ThreadCallContext,
): Promise<Record<string, unknown>> {
  const config = session.requireConfig();
  try {
    await config.reloadSkills();
    return { skills: buildSdkSkillSnapshot(config) };
  } catch (err) {
    const normalized = normalizeProtocolError(err);
    throw new ThreadCapabilityError(normalized.error, normalized.code);
  }
}

// 代理是进程级事实：`prepareProxy` 切换整个进程的网络出口，同进程内任一会话 set_proxy
// 都会影响所有会话；`config.setProxy` 只改本会话 Config。
//
// 日本語
// プロキシはプロセス単位の事実: `prepareProxy` はプロセス全体のネットワーク出口を切り替えるので、
// 同じプロセス内のどのセッションが set_proxy しても全セッションに影響する。`config.setProxy` は
// このセッションの Config だけを変更する。

/**
 * `set_proxy` / `set_http_proxy`：两个 wire method 共用实现；先交宿主写进程级代理，再写本会话 Config。
 *
 * 入参归一化由宿主完成（`proxy` → `httpProxy` → `http_proxy` 优先取第一个存在的键，null 视为 clear）；
 * 本函数只做 trim 与 `normalizeProxyUrl` 校验：缺失抛 `'missing proxy'`，其余错误取 `err.message`，均不带 code。
 *
 * 日本語
 * `set_proxy` / `set_http_proxy`: 2 つの wire メソッドで実装を共有する。先にホストにプロセス単位の
 * プロキシを書かせ、その後このセッションの Config に書く。
 *
 * 引数の正規化はホストが行う（`proxy` → `httpProxy` → `http_proxy` の順で最初に存在するキーを使い、
 * null はクリアとみなす）。本関数は trim と `normalizeProxyUrl` による検証だけを行う: 無ければ
 * `'missing proxy'`、それ以外のエラーは `err.message` を使い、いずれも code は付けない。
 * 【補足】空文字列（trim 後）を渡すと normalized は undefined のままになり、プロキシ解除として扱われる。
 */
export async function setProxy(
  session: ThreadSessionInternals,
  ctx: ThreadCallContext,
  proxy: string | undefined,
): Promise<ThreadProxyResult> {
  if (proxy === undefined) {
    throw new ThreadCapabilityError('missing proxy');
  }
  let normalized: string | undefined;
  const trimmed = proxy.trim();
  if (trimmed) {
    try {
      normalized = normalizeProxyUrl(trimmed);
    } catch (err) {
      throw new ThreadCapabilityError(
        err instanceof Error ? err.message : 'invalid proxy',
      );
    }
  }
  const config = session.requireConfig();
  try {
    await ctx.host.requests.prepareProxy?.({
      config,
      ...(normalized === undefined ? {} : { proxy: normalized }),
    });
    config.setProxy(normalized);
    return { proxy: normalized ?? null };
  } catch (err) {
    throw new ThreadCapabilityError(
      err instanceof Error ? err.message : 'set_proxy failed',
    );
  }
}
