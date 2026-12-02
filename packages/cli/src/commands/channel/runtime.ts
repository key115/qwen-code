// 【補足】このファイルの役割: チャネル（Telegram/Slack/DingTalk 等の外部チャット連携）の実行時に共通で使う部品集。
// - 設定: settings.json の channels セクション読み込み（loadChannelsConfig）と解析（parseConfiguredChannels）。
// - 保存先パス: ~/.qwen/channels/ 以下のセッション・cron・デーモン用状態ファイルのパス計算。
// - プラグイン: 拡張機能（extension）が提供するチャネルプラグインの読み込みと生成（createChannel）。
// - イベント中継: エージェントブリッジ（ChannelAgentBridge）のイベント（ツール呼び出し、権限要求、
//   バックグラウンド応答、セッション終了）を、セッションに対応するチャネルへ振り分ける register* 関数群。
// 主な呼び出し元: start.ts（`qwen channel start`）と daemon-worker.ts（`qwen serve` 配下のワーカー）。
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hashDaemonWorkspace, Storage } from '@qwen-code/qwen-code-core';
import type {
  SessionRouter,
  ChannelAgentBridge,
  ChannelBase,
  ChannelBaseOptions,
  ChannelPlugin,
  BackgroundResponseContext,
  PermissionRequestEvent,
  PermissionResolvedEvent,
  ToolCallEvent,
} from '@qwen-code/channel-base';
import { sanitizeLogText } from '@qwen-code/channel-base';
import { loadSettings, type LoadedSettings } from '../../config/settings.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';
import { getExtensionManager } from '../extensions/utils.js';
import { getPlugin, registerPlugin } from './channel-registry.js';
import { parseChannelConfig } from './config-utils.js';

// 【補足】parseChannelConfig() の戻り値（Promise）の中身の型を取り出している。
// ReturnType<typeof f> は関数の戻り値型、Awaited<T> は Promise<X> から X を取り出す型演算子。
export type ParsedChannelConfig = Awaited<
  ReturnType<typeof parseChannelConfig>
>;

export interface ParsedChannel {
  name: string;
  config: ParsedChannelConfig;
  /**
   * The pre-parse channel entry. parseChannelConfig injects policy defaults
   * (privatePolicy/senderPolicy/groupPolicy) into `config`, so a provider that
   * must tell an operator's explicit choice from an injected default reads the
   * raw entry here.
   */
  // 解析前のチャネル設定。
  // parseChannelConfig は config に privatePolicy、senderPolicy、groupPolicy の既定値を補うので、明示指定と既定値を区別するプロバイダーはここから生の項目を読む。
  rawConfig?: Record<string, unknown>;
}

export { resolveChannelLocale } from '../../utils/channel-locale.js';

export function sessionsPath(): string {
  return path.join(Storage.getGlobalQwenDir(), 'channels', 'sessions.json');
}

// 【補足】デーモン（qwen serve）配下のチャネル状態は、ワークスペースのパスをハッシュ化したディレクトリ
// ~/.qwen/channels/daemon/<hash>/ に分けて保存する。ワークスペースごとに状態が混ざらないようにするため。
function daemonChannelStatePath(
  workspaceCwd: string,
  fileName: string,
): string {
  return path.join(
    Storage.getGlobalQwenDir(),
    'channels',
    'daemon',
    hashDaemonWorkspace(workspaceCwd),
    fileName,
  );
}

export function daemonSessionRoutesPath(workspaceCwd: string): string {
  return daemonChannelStatePath(workspaceCwd, 'routes.json');
}

export function daemonObservedContactsPath(workspaceCwd: string): string {
  return daemonChannelStatePath(workspaceCwd, 'observed-contacts.json');
}

export function daemonChannelLoopPath(workspaceCwd: string): string {
  return daemonChannelStatePath(workspaceCwd, 'cron.json');
}

// 【補足】チャネルインスタンスごとの状態ディレクトリ名を「安全な文字だけのラベル（最大 32 文字）-
// 名前の SHA-256 先頭 16 桁」にする。ラベルで人間が識別でき、ハッシュで名前の衝突を避ける。
// daemon-worker.ts から呼ばれる。
export function daemonChannelStateDir(
  workspaceCwd: string,
  channelName: string,
): string {
  const label =
    channelName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32) || 'channel';
  const hash = createHash('sha256')
    .update(channelName)
    .digest('hex')
    .slice(0, 16);
  return daemonChannelStatePath(
    workspaceCwd,
    path.join('instances', `${label}-${hash}`),
  );
}

export function channelLoopPath(): string {
  return path.join(Storage.getGlobalQwenDir(), 'channels', 'cron.json');
}

// 【補足】マージ済み設定（ユーザー・ワークスペース等の settings.json を合成したもの）から channels を取り出す。
// 未設定なら空オブジェクト。キーがチャネル名、値がそのチャネルの生設定。
export function loadChannelsConfig(
  cwd: string = process.cwd(),
  settings: LoadedSettings = loadSettings(cwd),
): Record<string, unknown> {
  const channels = (
    settings.merged as unknown as { channels?: Record<string, unknown> }
  ).channels;
  return channels || {};
}

export function resolveExtensionChannelEntrySpecifier(
  extensionPath: string,
  entry: string,
): string {
  return pathToFileURL(path.join(extensionPath, entry)).href;
}

/**
 * Load channel plugins from active extensions.
 * Extensions declare channels in their qwen-extension.json manifest.
 */
// 有効な拡張機能からチャネルプラグインを読み込む。
// チャネルは各拡張機能の qwen-extension.json マニフェストで宣言される。
export async function loadChannelsFromExtensions(): Promise<number> {
  // 【補足】手順: 有効な拡張機能を列挙 → マニフェストの channels の各エントリについて
  // (1) 同じ種類が登録済みならスキップ、(2) entry のファイルを file:// URL にして動的 import、
  // (3) plugin オブジェクトと channelType の一致を検証、(4) channel-registry.ts に登録。
  // 1 つ失敗しても他の読み込みは続け、読み込めた件数を返す。
  let loaded = 0;
  try {
    const extensionManager = await getExtensionManager();
    const extensions = extensionManager
      .getLoadedExtensions()
      .filter((e) => e.isActive && e.channels);

    for (const ext of extensions) {
      for (const [channelType, channelDef] of Object.entries(ext.channels!)) {
        if (await getPlugin(channelType)) {
          writeStderrLine(
            `[Extensions] Skipping channel "${channelType}" from "${ext.name}": type already registered`,
          );
          continue;
        }

        const entrySpecifier = resolveExtensionChannelEntrySpecifier(
          ext.path,
          channelDef.entry,
        );
        try {
          const module = (await import(entrySpecifier)) as {
            plugin?: ChannelPlugin;
          };
          const plugin = module.plugin;

          if (!plugin || typeof plugin.createChannel !== 'function') {
            writeStderrLine(
              `[Extensions] "${ext.name}": channel entry point does not export a valid plugin object`,
            );
            continue;
          }

          if (plugin.channelType !== channelType) {
            writeStderrLine(
              `[Extensions] "${ext.name}": channelType mismatch — manifest says "${channelType}", plugin says "${plugin.channelType}"`,
            );
            continue;
          }

          registerPlugin(plugin);
          loaded++;
          writeStdoutLine(
            `[Extensions] Loaded channel "${channelType}" from "${ext.name}"`,
          );
        } catch (err) {
          writeStderrLine(
            `[Extensions] Failed to load channel "${channelType}" from "${ext.name}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  } catch (err) {
    writeStderrLine(
      `[Extensions] Failed to load extensions: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return loaded;
}

// 【補足】チャネル種類（config.type）に対応するプラグインを channel-registry.ts から探し、チャネル実体を生成する。
// 組み込み（telegram 等）も拡張機能由来もこの一つの経路で作る。
export async function createChannel(
  name: string,
  config: ParsedChannelConfig,
  bridge: ChannelAgentBridge,
  options?: ChannelBaseOptions,
): Promise<ChannelBase> {
  const channelPlugin = await getPlugin(config.type);
  if (!channelPlugin) {
    throw new Error(`Unknown channel type: "${config.type}".`);
  }
  return channelPlugin.createChannel(name, config, bridge, options);
}

// 【補足】複数チャネルが 1 つのエージェントブリッジを共有するため、使えるモデルは 1 つだけ。
// 設定されたモデルを重複排除し、複数あれば警告して最初のものを採用する。
export function selectFirstModel(
  parsed: ParsedChannel[],
  bridgeLabel: string,
): string | undefined {
  const models = [
    ...new Set(
      parsed
        .map((channel) => channel.config.model)
        .filter((model): model is string => Boolean(model)),
    ),
  ];
  if (models.length > 1) {
    writeStderrLine(
      `[Channel] Warning: Multiple models configured (${models.join(', ')}). ` +
        `${bridgeLabel} will use "${models[0]}".`,
    );
  }
  return models[0];
}

// 【補足】以下の register* 関数は Node.js の EventEmitter 風の bridge.on() でリスナーを登録する。
// 共通の流れ: イベントの sessionId → router.getTarget() で「どのチャネルのどの会話か」を引く →
// channels Map からチャネル実体を取り出して処理を委譲する。
export function registerToolCallDispatch(
  bridge: ChannelAgentBridge,
  router: SessionRouter,
  channels: Map<string, ChannelBase>,
): void {
  bridge.on('toolCall', (event: ToolCallEvent) => {
    const target = router.getTarget(event.sessionId);
    if (target) {
      const channel = channels.get(target.channelName);
      if (channel) {
        channel.dispatchToolCall(event);
      }
    }
  });
}

export function registerBackgroundResponseRelay(
  bridge: ChannelAgentBridge,
  router: SessionRouter,
  channels: Map<string, ChannelBase>,
): void {
  bridge.on(
    'backgroundResponse',
    (sessionId: string, text: string, context?: BackgroundResponseContext) => {
      const target = router.getTarget(sessionId);
      if (!target) {
        writeStderrLine(
          `[Channel] No route for background response from session ${sanitizeLogText(sessionId, 128)}`,
        );
        return;
      }
      const channel = channels.get(target.channelName);
      if (!channel) {
        writeStderrLine(
          `[Channel] No channel "${sanitizeLogText(target.channelName, 64)}" for background response from session ${sanitizeLogText(sessionId, 128)}`,
        );
        return;
      }
      // 【補足】void は「Promise を待たない（fire-and-forget）」ことを明示する書き方。
      // 待たない代わりに .catch() で失敗をログに出し、未処理の Promise 拒否（unhandled rejection）を防ぐ。
      void channel
        .dispatchBackgroundResponse(sessionId, text, context)
        .catch((err: unknown) => {
          writeStderrLine(
            `[Channel] Background response relay failed for session ${sanitizeLogText(sessionId, 128)}: ${err instanceof Error ? sanitizeLogText(err.message, 512) : sanitizeLogText(String(err), 512)}`,
          );
        });
    },
  );
}

// 【補足】ツール実行の権限要求をチャネル利用者に届けられない場合、'cancelled' で応答して
// エージェントが承認待ちのまま固まらないようにする。
function cancelPermissionRequest(
  bridge: ChannelAgentBridge,
  requestId: string,
): void {
  if (!bridge.respondToPermission) {
    return;
  }
  void bridge
    .respondToPermission(requestId, { outcome: { outcome: 'cancelled' } })
    .catch((err: unknown) => {
      writeStderrLine(
        `[Channel] Permission cancellation failed for ${sanitizeLogText(requestId, 128)}: ${err instanceof Error ? sanitizeLogText(err.message, 512) : sanitizeLogText(String(err), 512)}`,
      );
    });
}

// 【補足】権限要求（例: シェルコマンド実行の承認）をチャネルへ中継する。中継先が無い・中継に失敗した
// 場合は安全側に倒してキャンセルする。permissionResolved（承認・拒否などで要求が決着した）は全チャネルへ通知し、
// 各チャネルは自分が保留中の要求なら保留一覧から取り除く（ChannelBase.dispatchPermissionResolved()）。
export function registerPermissionRelay(
  bridge: ChannelAgentBridge,
  router: SessionRouter,
  channels: Map<string, ChannelBase>,
): void {
  bridge.on('permissionRequest', (event: PermissionRequestEvent) => {
    const target = router.getTarget(event.sessionId);
    if (!target) {
      writeStderrLine(
        `[Channel] No route for session ${sanitizeLogText(event.sessionId, 128)}; cancelling permission ${sanitizeLogText(event.requestId, 128)}`,
      );
      cancelPermissionRequest(bridge, event.requestId);
      return;
    }
    const channel = channels.get(target.channelName);
    if (!channel) {
      writeStderrLine(
        `[Channel] No channel "${sanitizeLogText(target.channelName, 64)}" for session ${sanitizeLogText(event.sessionId, 128)}; cancelling permission ${sanitizeLogText(event.requestId, 128)}`,
      );
      cancelPermissionRequest(bridge, event.requestId);
      return;
    }
    channel.dispatchPermissionRequest(event).catch((err: unknown) => {
      writeStderrLine(
        `[Channel] Permission relay failed for ${sanitizeLogText(event.requestId, 128)}: ${err instanceof Error ? sanitizeLogText(err.message, 512) : sanitizeLogText(String(err), 512)}`,
      );
      cancelPermissionRequest(bridge, event.requestId);
    });
  });

  bridge.on('permissionResolved', (event: PermissionResolvedEvent) => {
    for (const channel of channels.values()) {
      channel.dispatchPermissionResolved(event);
    }
  });
}

// 【補足】エージェントのセッションが異常終了したとき、チャネル側（または直接ルーター）に知らせて
// 会話とセッションの対応付けを更新させる。
export function registerSessionCleanup(
  bridge: ChannelAgentBridge,
  router: SessionRouter,
  channels: Map<string, ChannelBase>,
): void {
  bridge.on('sessionDied', (event: { sessionId: string; reason?: string }) => {
    const safeId = sanitizeLogText(event.sessionId, 128);
    const safeReason = event.reason ? sanitizeLogText(event.reason, 512) : '';
    writeStderrLine(
      `[Channel] Session ${safeId} died${safeReason ? ` (${safeReason})` : ''}, updating routing state`,
    );
    const target = router.getTarget(event.sessionId);
    const channel = target ? channels.get(target.channelName) : undefined;
    if (channel) {
      channel.onSessionDied(event.sessionId);
    } else {
      router.handleSessionDied(event.sessionId);
    }
  });
}

// 【補足】指定された名前のチャネルを順に解析する。未設定・解析失敗はチャネル名付きのエラーで即座に中断。
// resolveEnvVars: 'available' は設定値 "$VAR" を環境変数で展開し、未設定・空なら対処方法付きのエラーにする
// （config-utils.ts の resolveConfigEnvVar()）。
// 呼び出し元: start.ts、daemon-worker.ts、managed-channel-command.ts など。
export async function parseConfiguredChannels(
  channelsConfig: Record<string, unknown>,
  selectedNames: string[],
  opts: { defaultCwd?: string } = {},
): Promise<ParsedChannel[]> {
  const parsed: ParsedChannel[] = [];
  for (const name of selectedNames) {
    const rawConfig = channelsConfig[name];
    if (!rawConfig || typeof rawConfig !== 'object') {
      throw new Error(
        `Error in channel "${name}": channel is not configured. Add a "${name}" entry under "channels" in settings.json.`,
      );
    }
    try {
      parsed.push({
        name,
        config: await parseChannelConfig(
          name,
          rawConfig as Record<string, unknown>,
          opts.defaultCwd,
          { resolveEnvVars: 'available' },
        ),
        rawConfig: rawConfig as Record<string, unknown>,
      });
    } catch (err) {
      throw new Error(
        `Error in channel "${name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return parsed;
}
