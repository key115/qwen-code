/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションに適用する拡張機能（extension）パッケージ群から、
// MCP サーバーのマニフェストとフックカタログのマニフェストを組み立てる（「ステージング」= 適用前の準備）。
// 各パッケージの貢献物（contributions: mcpServers / hooks / settings）を、既存の基底設定
// （baseMcpServers / baseHookCatalog）に足し合わせ、ManagedMcpRuntime / ManagedHookRuntime の
// コンストラクタに一度通して検証してから返す。実際の MCP 接続やフック実行はここでは行わない。
// 呼び出し元: managed-context-worker.ts の拡張機能適用処理（stage コールバック）。
import { createHash } from 'node:crypto';
import type { ManagedPackageContributions } from '@qwen-code/qwen-code-core/extension/managed-package.js';
import { parseManagedMcpRecipe } from '@qwen-code/qwen-code-core/extension/managed-mcp-recipe.js';
import {
  HookEventName,
  HooksConfigSource,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  ManagedExtensionApplyCommand,
  ManagedExtensionMcpPin,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-package.js';
import type { ManagedHookCatalogPin } from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import {
  ManagedHookRuntime,
  type ManagedHookDefinition,
  type ManagedHookManifest,
} from './managed-hook-runtime.js';
import {
  ManagedMcpRuntime,
  type ManagedMcpDefinition,
  type ManagedMcpManifest,
} from './managed-mcp-runtime.js';
import type { ManagedRuntimeExtensionPackage } from './managed-extension-runtime.js';

// 【補足】JSON 化した値の SHA-256（16 進）。定義の同一性判定（definitionDigest）に使う。
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid extension recipe.');
  return value as Record<string, unknown>;
}

// 【補足】引数（1 つのオブジェクトにまとめて渡す）:
// - tenantId / workspaceId / runtimeSessionId: 対象ワークスペースとセッション
// - command: 適用コマンド（expectedRevision + 1 が新しいリビジョンになる）
// - packages: 適用する拡張機能パッケージ（ピン情報と公開用 contributions を持つ）
// - baseMcpServers / baseHookCatalog: 拡張機能以外から来る既存の MCP サーバー・フック定義
// - preparedMcpServers: 事前準備（prepare）で確定済みの MCP サーバーのピン（あればリビジョンを再利用）
// - mcp / hooks: 現行のランタイム（既存定義の解決・セッション上の一致判定に使う）
// - hydrated: 展開済みディレクトリから、環境変数を解決済みの contributions と環境変数を取り出す関数
// 戻り値: MCP マニフェスト、フックマニフェスト、MCP サーバーのピン一覧、フックカタログ（無ければ null）。
export function stageManagedExtensionManifests(input: {
  tenantId: string;
  workspaceId: string;
  runtimeSessionId: string;
  command: ManagedExtensionApplyCommand;
  packages: readonly ManagedRuntimeExtensionPackage[];
  baseMcpServers: readonly ManagedExtensionMcpPin[];
  preparedMcpServers?: readonly ManagedExtensionMcpPin[];
  baseHookCatalog: ManagedHookCatalogPin | null;
  mcp: ManagedMcpRuntime;
  hooks: ManagedHookRuntime;
  hydrated: (assetRoot: string) => {
    contributions: ManagedPackageContributions;
    environment: Readonly<Record<string, string>>;
  };
}) {
  const servers = [...input.mcp.resolvePinnedDefinitions(input.baseMcpServers)];
  const hooks = input.baseHookCatalog
    ? [...input.hooks.resolvePinnedCatalog(input.baseHookCatalog).hooks]
    : [];
  const revision = input.command.expectedRevision + 1;
  // 【補足】パッケージごとに、設定値（settings で宣言され、環境変数に値があるもの）を MCP サーバー・
  // コマンドフックの env に引き継ぐ。
  for (const pkg of input.packages) {
    const { contributions, environment } = input.hydrated(pkg.assetRoot);
    const settings = Object.fromEntries(
      pkg.contributions.settings
        .filter((setting) => Object.hasOwn(environment, setting.envVar))
        .map((setting) => [setting.envVar, environment[setting.envVar]!]),
    );
    // 【補足】MCP サーバー定義の組み立て。command があれば stdio、type が 'sse' なら SSE、それ以外は
    // Streamable HTTP。serverId は "<extensionId>:<サーバー名>"。definitionDigest は公開用 contributions の
    // レシピ（環境変数展開前）とピンから計算するので、秘密値が変わってもダイジェストは変わらない【推測】。
    // リビジョンは「事前準備済みのピン」→「セッションで既に同じ定義が動いているもの」→「新リビジョン」の
    // 優先順で決める。同じ定義なら既存リビジョンを再利用し、不要な MCP サーバーの再起動を避けるため【推測】。
    for (const [name, raw] of Object.entries(contributions.mcpServers)) {
      const recipe = parseManagedMcpRecipe(raw) as unknown as Record<
        string,
        unknown
      >;
      const transport =
        recipe['command'] !== undefined
          ? 'stdio'
          : recipe['type'] === 'sse'
            ? 'sse'
            : 'streamable-http';
      const serverId = `${pkg.pin.extensionId}:${name}`;
      const definition: ManagedMcpDefinition = {
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        serverId,
        serverRevision: revision,
        definitionDigest: digest({
          pin: pkg.pin,
          recipe: pkg.contributions.mcpServers[name],
        }),
        transport,
        ...(transport === 'stdio'
          ? {
              command: recipe['command'] as string,
              args: recipe['args'] as string[] | undefined,
              env: {
                ...settings,
                ...(recipe['env'] === undefined
                  ? {}
                  : (object(recipe['env']) as Record<string, string>)),
              },
            }
          : {
              url: (recipe['httpUrl'] ?? recipe['url']) as string,
              headers: recipe['headers'] as Record<string, string> | undefined,
            }),
        ...(recipe['timeout'] === undefined
          ? {}
          : { timeoutMs: Number(recipe['timeout']) }),
      };
      const unchanged = input.mcp.matchingSessionDefinition(
        input.runtimeSessionId,
        definition.serverId,
        definition.definitionDigest,
      );
      const restored = input.preparedMcpServers?.find(
        (pin) =>
          pin.serverId === definition.serverId &&
          pin.definitionDigest === definition.definitionDigest,
      );
      servers.push(
        restored
          ? { ...definition, serverRevision: restored.serverRevision }
          : unchanged
            ? { ...definition, serverRevision: unchanged.serverRevision }
            : definition,
      );
    }
    // 【補足】フック定義の組み立て。イベント名が既知の HookEventName であること、グループのキーが
    // hooks / matcher / sequential だけであること、フック種別が command / http / prompt であることを検証する。
    // hookId は "<extensionId>:<イベント>:<グループ番号>:<番号>"。once 指定ならその ID を onceKey にする。
    // 拡張機能のフックは failClosed（失敗時は安全側＝ブロック）・信頼済みソースとして登録される。
    // once / async は定義本体（config）からは取り除き、コマンドフックには settings 由来の env を合成する。
    for (const [event, rawGroups] of Object.entries(contributions.hooks)) {
      if (
        !Object.values(HookEventName).includes(event as HookEventName) ||
        !Array.isArray(rawGroups)
      )
        throw new Error('Unsupported extension hook event.');
      for (const [groupIndex, rawGroup] of rawGroups.entries()) {
        const group = object(rawGroup);
        if (
          Object.keys(group).some(
            (key) => !['hooks', 'matcher', 'sequential'].includes(key),
          )
        )
          throw new Error('Unsupported extension Hook group field.');
        if (!Array.isArray(group['hooks']))
          throw new Error('Invalid extension Hook group.');
        for (const [index, rawHook] of group['hooks'].entries()) {
          const config = object(rawHook);
          if (!['command', 'http', 'prompt'].includes(String(config['type'])))
            throw new Error('Unsupported extension Hook type.');
          hooks.push({
            hookId: `${pkg.pin.extensionId}:${event}:${groupIndex}:${index}`,
            eventName: event as HookEventName,
            ...(typeof group['matcher'] === 'string'
              ? { matcher: group['matcher'] }
              : {}),
            sequential: group['sequential'] === true,
            onceKey:
              config['once'] === true
                ? `${pkg.pin.extensionId}:${event}:${groupIndex}:${index}`
                : null,
            failClosed: true,
            async: config['async'] === true,
            source: HooksConfigSource.Extensions,
            sourceTrusted: true,
            enabled: true,
            config: {
              ...Object.fromEntries(
                Object.entries(config).filter(
                  ([key]) => !['once', 'async'].includes(key),
                ),
              ),
              ...(config['type'] === 'command'
                ? {
                    env: {
                      ...settings,
                      ...(config['env'] === undefined
                        ? {}
                        : object(config['env'])),
                    },
                  }
                : {}),
            } as unknown as ManagedHookDefinition['config'],
          });
        }
      }
    }
  }
  // 【補足】MCP サーバーは合計 32 個まで、serverId の重複は不可。
  // フックカタログは、フックが 1 つ以上あるときだけ作る。カタログ ID はセッション ID のダイジェスト先頭
  // 32 文字から作り、定義ダイジェストは基底カタログとフックを持つパッケージ群から計算する。
  if (
    servers.length > 32 ||
    new Set(servers.map((server) => server.serverId)).size !== servers.length
  )
    throw new Error(
      'Extension MCP selection has duplicate identities or exceeds its limit.',
    );
  const mcpManifest: ManagedMcpManifest = { version: 1, servers };
  const hookCatalog = hooks.length
    ? {
        catalogId: `extensions:${digest(input.runtimeSessionId).slice(0, 32)}`,
        catalogRevision: revision,
        definitionDigest: digest({
          base: input.baseHookCatalog,
          packages: input.packages
            .filter((pkg) => Object.keys(pkg.contributions.hooks).length > 0)
            .map((pkg) => ({ pin: pkg.pin, hooks: pkg.contributions.hooks })),
        }),
      }
    : null;
  const hookManifest: ManagedHookManifest = {
    version: 1,
    catalogs: hookCatalog
      ? [
          {
            ...hookCatalog,
            tenantId: input.tenantId,
            workspaceId: input.workspaceId,
            hooks,
          },
        ]
      : [],
  };
  // Constructors validate every recipe during staging, without opening a
  // transport or dispatching a Hook.
  // ステージング中にコンストラクタが全レシピを検証する。トランスポート（MCP 接続）を開いたり
  // フックを実行したりはしない。
  // 【補足】生成したインスタンスは捨てる（検証目的のみ）。第 2 引数はセッションディレクトリ解決関数（sessionDirectory）のダミー。
  const workspace = {
    tenantId: input.tenantId,
    workspaceId: input.workspaceId,
    workspaceGeneration: '1',
  };
  new ManagedMcpRuntime(workspace, async () => undefined, mcpManifest);
  new ManagedHookRuntime(workspace, async () => undefined, hookManifest);
  return {
    mcpManifest,
    hookManifest,
    mcpServers: servers.map(
      ({ serverId, serverRevision, definitionDigest }) => ({
        serverId,
        serverRevision,
        definitionDigest,
      }),
    ),
    hookCatalog,
  };
}
