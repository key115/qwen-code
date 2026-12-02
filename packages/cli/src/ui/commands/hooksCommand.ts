/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  SlashCommand,
  SlashCommandActionReturn,
  CommandContext,
  MessageActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { t } from '../../i18n/index.js';
import type {
  Config,
  HookRegistryEntry,
  SessionHookEntry,
} from '@qwen-code/qwen-code-core';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { supportsMatchers } from '../components/hooks/constants.js';
import { normalizeMatcher } from '../components/hooks/matcherGrouping.js';
import { SettingScope, type LoadedSettings } from '../../config/settings.js';
import { MessageType } from '../types.js';
import { resolveHookSettingsForConfig } from '../../config/hook-settings.js';
import {
  applyProjectHooksApproval,
  getProjectHooksForApproval,
} from '../../config/hook-approvals.js';
import { appEvents, AppEvent } from '../../utils/events.js';

// 【補足】このファイルの役割: スラッシュコマンド `/hooks` の定義。フック（hook: ツール実行前後や
// セッション開始時などのイベントで、ユーザーが設定したシェルコマンドや HTTP 呼び出しを自動実行する仕組み）を管理する。
// - 対話モード: 設定ファイルを読み直してフックを再読み込みしてから、管理ダイアログ（'hooks'）を開く。
// - 非対話 / ACP: 内部の listCommand で、設定済みのフックをイベント・マッチャーごとにテキスト一覧で返す。
// フックの実行基盤はコアの HookSystem（packages/core/src/hooks/）。プロジェクト（.qwen/settings.json）の
// フックは任意のコマンドを実行できるため、信頼済みフォルダーでのみ読み込まれ、承認ゲートが有効な場合
// （config.isProjectHooksApprovalGated()）はユーザーの承認も必要になる（packages/cli/src/config/hook-approvals.ts）。
// 【補足】listCommand は subCommands に登録されておらず、`/hooks list` というサブコマンドは存在しない
// （非対話時の action から直接呼ばれるだけ）。

const debugLogger = createDebugLogger('HOOKS_COMMAND');

/**
 * Re-reads the settings files and reloads the hook registry, so hooks added,
 * changed or removed since startup run without a restart. The hook fields are
 * resolved exactly as at startup (bare and safe mode load none; project hooks
 * only in a trusted folder). Session hooks registered by skills, the SDK or
 * `/goal` live outside the registry and are unaffected.
 *
 * 日本語
 * 設定ファイルを読み直してフックレジストリを再読み込みする。これにより、起動後に追加・変更・削除された
 * フックが再起動なしで実行される。フックの項目は起動時とまったく同じ方法で解決する（bare モードと
 * 安全モードでは何も読み込まず、プロジェクトのフックは信頼済みフォルダーでのみ読み込む）。スキル、SDK、
 * `/goal` が登録したセッションフックはレジストリの外にあるので影響を受けない。
 * 【補足】戻り値: システム設定だけ読み直せなかった場合は Error を「返す」（他の変更は適用済み）。
 * ユーザー/ワークスペース設定が読めなかった場合は Error を「投げる」（何も変更しない）。
 * 手順: ① ユーザー・ワークスペース設定を原子的に再読込 → ② システム設定を別途再読込 →
 * ③ resolveHookSettingsForConfig() でフック設定を解決して Config に反映 → ④ プロジェクトフックの承認状態を適用 →
 * ⑤ hookSystem.reload() でレジストリを作り直す → ⑥ 承認待ちになったら UI へイベント通知。
 */
async function reloadHooksFromSettings(
  config: Config,
  settings: LoadedSettings,
): Promise<Error | undefined> {
  const hookSystem = config.getHookSystem();
  if (!hookSystem) {
    return;
  }
  // Keep the startup settings paths after --worktree changes cwd, and never
  // run startup corruption recovery while refreshing an active session.
  // --worktree で cwd が変わった後も起動時の設定ファイルのパスを使い続け、実行中のセッションを
  // 再読み込みする際に、起動時の破損復旧処理を決して走らせない。
  // 【補足】reloadScopesFromDiskAtomically() は指定スコープをすべて読めた場合だけ反映し、false を返したら何も変えない。
  if (
    !settings.reloadScopesFromDiskAtomically([
      SettingScope.User,
      SettingScope.Workspace,
    ])
  ) {
    throw new Error(
      'Settings could not be read; the previous hooks are still active.',
    );
  }
  // The system files are reloaded on their own: a user usually cannot repair
  // an administrator's file, so a broken one must not block the user's own
  // edits. On failure their previous snapshot stays in effect.
  // システム設定ファイルは別に再読み込みする。ユーザーは通常、管理者のファイルを修復できないので、
  // 壊れたシステム設定がユーザー自身の編集の反映を妨げてはならない。失敗した場合は以前のスナップショットが有効のまま残る。
  const systemScopes = [SettingScope.System, SettingScope.SystemDefaults];
  const systemReloaded = settings.reloadScopesFromDiskAtomically(systemScopes);
  config.setHooksFromSettings(
    resolveHookSettingsForConfig(
      settings.merged.hooks,
      {
        systemHooks: settings.getSystemHooks(),
        userHooks: settings.getUserHooks(),
        projectHooks: settings.getProjectHooks(),
      },
      config.getBareMode() || config.isSafeMode(),
      // Keep the confirmation hook while an MCP allow-list hides the server.
      // MCP の許可リストがサーバーを隠している間も、確認用のフックを維持する。
      config.getTopTierMcpServers()?.['external-context'],
    ),
  );
  // An edited project hooks block has a new hash and so no approval: keep it
  // out of the registry and let the approval dialog ask again. Keyed like
  // startup, by the project the settings came from, not the live cwd.
  // 編集されたプロジェクトのフック設定はハッシュが変わるので承認が無い状態になる。レジストリには入れず、
  // 承認ダイアログで改めて確認させる。キーは起動時と同じく、現在の cwd ではなく設定の取得元プロジェクトにする。
  const state = config.isProjectHooksApprovalGated()
    ? applyProjectHooksApproval(config, getProjectHooksForApproval(settings))
    : undefined;
  await hookSystem.reload();
  if (state === 'pending') {
    appEvents.emit(AppEvent.ProjectHooksPendingApprovalChanged);
  }
  if (!systemReloaded) {
    const paths = systemScopes
      .map((scope) => settings.forScope(scope).path)
      .join(', ');
    return new Error(
      `System settings could not be read (${paths}); hooks from them are unchanged, and other hook edits were applied.`,
    );
  }
  return undefined;
}

/**
 * Format hook source for display
 *
 * 日本語
 * フックの取得元（source）を表示用の文字列に変換する。
 */
function formatHookSource(source: string): string {
  switch (source) {
    case 'project':
      return t('Project');
    case 'user':
      return t('User');
    case 'system':
      return t('System');
    case 'extensions':
      return t('Extension');
    case 'session':
      return t('Session (temporary)');
    default:
      return source;
  }
}

// 【補足】フック一覧をテキストで返すコマンド。出力形式（マークダウン風）:
//   **Configured Hooks (N total)**
//   ### <イベント名>
//   #### Matcher: <マッチャー>        ← マッチャー対応イベントのみ
//   - **<フック名>** [<取得元>]
// 集計対象は 3 種類: ① レジストリに登録された設定ファイル由来のフック、② セッションフック
// （スキルや /goal が一時的に登録）、③ 承認・信頼の条件で読み込みを保留されたプロジェクトフック
// （「無効（理由）」として表示）。
const listCommand: SlashCommand = {
  name: 'list',
  get description() {
    return t('List all configured hooks');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (
    context: CommandContext,
    _args: string,
  ): Promise<MessageActionReturn> => {
    const { config } = context.services;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    const hookSystem = config.getHookSystem();
    if (!hookSystem) {
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'Hooks are not enabled. Enable hooks in settings to use this feature.',
        ),
      };
    }

    const registry = hookSystem.getRegistry();
    const configHooks = registry.getAllHooks();

    const sessionId = config.getSessionId();
    const sessionHooksManager = hookSystem.getSessionHooksManager();
    const sessionHooks = sessionId
      ? sessionHooksManager.getAllSessionHooks(sessionId)
      : [];

    // The registry omits blocks the approval/trust gates withhold; the
    // listing accessor still has them, so a non-interactive `/hooks` shows
    // what is configured but not loaded instead of claiming none exist.
    // レジストリには、承認/信頼のゲートが保留した設定ブロックが含まれない。一覧用のアクセサーには残っているので、
    // 非対話の `/hooks` は「何も無い」と主張する代わりに、設定済みだが読み込まれていないものを表示する。
    // 【補足】保留理由: 承認による保留なら 'rejected'（拒否済み）または 'not approved'（未承認）、
    // そうでなければ 'folder not trusted'（未信頼フォルダー）。withheldCount は reduce で
    // 「イベントごとの定義配列 → 各定義の hooks 配列」の 2 段階で件数を合計している。
    const withheldApproval = config.getWithheldProjectHooks?.();
    const withheldTrust = config.getTrustWithheldProjectHooks?.();
    const withheld = withheldApproval ?? withheldTrust;
    const withheldReason = withheldApproval
      ? config.isProjectHooksRejected?.()
        ? 'rejected'
        : 'not approved'
      : 'folder not trusted';
    const withheldCount = withheld
      ? Object.values(withheld).reduce(
          (count, defs) =>
            count +
            (Array.isArray(defs)
              ? defs.reduce(
                  (n, def) =>
                    n + (Array.isArray(def?.hooks) ? def.hooks.length : 0),
                  0,
                )
              : 0),
          0,
        )
      : 0;

    const totalHooks = configHooks.length + sessionHooks.length + withheldCount;

    if (totalHooks === 0) {
      const warnings = hookSystem.getConfigWarnings();
      if (warnings.length > 0) {
        return {
          type: 'message',
          messageType: 'warning',
          content: [t('No hooks were loaded.'), ...warnings].join('\n'),
        };
      }
      return {
        type: 'message',
        messageType: 'info',
        content: t(
          'No hooks configured. Add hooks in your settings.json file or invoke a skill with hooks.',
        ),
      };
    }

    interface FlattenedHook {
      name: string;
      source: string;
    }

    // 【補足】イベント名 → マッチャー → フック配列 の 2 段の Map でグループ化する。
    // Map は挿入順を保つので、出力の順序は最初に登場した順になる。
    const hooksByEvent = new Map<string, Map<string, FlattenedHook[]>>();

    const addHook = (
      eventName: string,
      matcher: string,
      hook: FlattenedHook,
    ): void => {
      // 【補足】マッチャー非対応のイベントでは、指定があっても '*' にまとめる。
      const matcherKey = supportsMatchers(eventName as HookEventName)
        ? matcher
        : '*';
      let matcherMap = hooksByEvent.get(eventName);
      if (!matcherMap) {
        matcherMap = new Map<string, FlattenedHook[]>();
        hooksByEvent.set(eventName, matcherMap);
      }
      let bucket = matcherMap.get(matcherKey);
      if (!bucket) {
        bucket = [];
        matcherMap.set(matcherKey, bucket);
      }
      bucket.push(hook);
    };

    // 【補足】表示名の決定順: name → command（command 型）→ url（http 型）→ 'unnamed'。
    // `||` を連鎖させて最初の truthy な値を採用している。
    const extractName = (config: {
      type: string;
      command?: string;
      url?: string;
      name?: string;
    }): string =>
      config.name ||
      (config.type === 'command' ? config.command : undefined) ||
      (config.type === 'http' ? config.url : undefined) ||
      'unnamed';

    for (const hook of configHooks) {
      const configHook = hook as HookRegistryEntry;
      const config = configHook.config as {
        type: string;
        command?: string;
        url?: string;
        name?: string;
      };
      addHook(configHook.eventName, normalizeMatcher(configHook.matcher), {
        name: extractName(config),
        source: formatHookSource(configHook.source),
      });
    }

    for (const hook of sessionHooks) {
      const sessionHook = hook as SessionHookEntry;
      const config = sessionHook.config as {
        type: string;
        command?: string;
        url?: string;
        name?: string;
      };
      addHook(sessionHook.eventName, normalizeMatcher(sessionHook.matcher), {
        name: extractName(config),
        source: formatHookSource('session'),
      });
    }

    if (withheld) {
      const eventNames = new Set<string>(Object.values(HookEventName));
      for (const [eventName, defs] of Object.entries(withheld)) {
        // Same filter as the registry path: non-event keys (e.g.
        // notifications) are configuration, not hooks to render.
        // レジストリ経路と同じフィルター: イベント以外のキー（例: notifications）は設定であり、
        // 描画するフックではない。
        if (!eventNames.has(eventName) || !Array.isArray(defs)) continue;
        for (const def of defs) {
          if (!Array.isArray(def?.hooks)) continue;
          for (const hookConfig of def.hooks) {
            if (!hookConfig || typeof hookConfig !== 'object') continue;
            addHook(eventName, normalizeMatcher(def.matcher), {
              name: extractName(
                hookConfig as {
                  type: string;
                  command?: string;
                  url?: string;
                  name?: string;
                },
              ),
              source: `${formatHookSource('project')}; disabled (${withheldReason})`,
            });
          }
        }
      }
    }

    let output = `**Configured Hooks (${totalHooks} total)**\n\n`;

    for (const [eventName, matcherMap] of hooksByEvent) {
      output += `### ${eventName}\n\n`;
      const useMatchers = supportsMatchers(eventName as HookEventName);
      if (useMatchers) {
        for (const [matcher, hookList] of matcherMap) {
          output += `#### ${t('Matcher:')} ${matcher}\n`;
          for (const hook of hookList) {
            output += `- **${hook.name}** [${hook.source}]\n`;
          }
          output += '\n';
        }
      } else {
        for (const hookList of matcherMap.values()) {
          for (const hook of hookList) {
            output += `- **${hook.name}** [${hook.source}]\n`;
          }
        }
        output += '\n';
      }
    }

    return {
      type: 'message',
      messageType: 'info',
      content: output,
    };
  },
};

// 【補足】`/hooks` 本体。対話モードでは再読み込みの警告・エラーを履歴に表示したうえでダイアログを開く
// （再読み込みに失敗してもダイアログは開く）。canRunDuringStreaming: true なので応答中でも実行できる。
export const hooksCommand: SlashCommand = {
  name: 'hooks',
  get description() {
    return t('Manage Qwen Code hooks');
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  canRunDuringStreaming: true,
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn> => {
    const executionMode = context.executionMode ?? 'interactive';
    if (executionMode === 'interactive') {
      const { config, settings } = context.services;
      if (config) {
        try {
          const systemReloadError = await reloadHooksFromSettings(
            config,
            settings,
          );
          for (const warning of config.getHookSystem()?.getConfigWarnings() ??
            []) {
            context.ui.addItem(
              { type: MessageType.WARNING, text: warning },
              Date.now(),
            );
          }
          if (systemReloadError) throw systemReloadError;
        } catch (error) {
          // The menu still opens on the hooks loaded so far.
          // メニューは、それまでに読み込まれたフックで引き続き開く。
          debugLogger.warn(`Failed to reload hooks for /hooks: ${error}`);
          context.ui.addItem(
            {
              type: MessageType.ERROR,
              text: t('Failed to reload hook definitions: {{error}}', {
                error: error instanceof Error ? error.message : String(error),
              }),
            },
            Date.now(),
          );
        }
      }
      return {
        type: 'dialog',
        dialog: 'hooks',
      };
    }

    // 【補足】listCommand.action は必ず値を返すが、型上は undefined もあり得るので空メッセージで補う。
    const result = await listCommand.action?.(context, args);
    return result ?? { type: 'message', messageType: 'info', content: '' };
  },
};
