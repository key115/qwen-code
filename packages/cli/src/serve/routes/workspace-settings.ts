/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// qwen serve デーモンの「設定（settings.json）の読み書き」API を登録する。主に Web Shell の設定パネルが使う。
// - GET  /workspace/settings, /workspaces/:workspace/settings
//     … 公開を許可した設定キーごとに、型・ラベル・既定値・選択肢と、実効値/ユーザー値/ワークスペース値を返す
// - POST /workspace/settings … body: { scope: 'user'|'workspace', key, value, mcpServerMutation? } で 1 キーを書き込む
// - POST /workspaces/:workspace/settings … 同上だが workspace スコープのみ（信頼済みワークスペース限定）
// - POST /workspaces/:workspace/settings/vision-bridge … visionModel と visionBridgeTimeoutMs を同時に書き込む
// 公開・書き込みできるキーは許可リスト（ダイアログ表示対象 + WEB_SHELL_SETTINGS − TUI 専用 − セキュリティ上重要なもの）
// で制限する。秘密情報（MCP サーバーの環境変数・ヘッダー、URL 内の認証情報）は応答・通知の前に伏せる。
// `experimental.sessionWorkflow` は書き込み後に稼働中セッションへ即時反映（live push）する特別扱いがある。
// 呼び出し元: packages/cli/src/serve/server.ts の registerWorkspaceSettingsRoutes() /
// registerWorkspaceQualifiedSettingsRoutes()。export された prepareSettingWrite() /
// withMcpServerMutationLock() は routes/workspace-mcp-config.ts でも使われる。
// 関連: config/settingsSchema.ts（設定スキーマ）、config/settingsUtils.ts（キー一覧・検証）。

import type { Application, Request, Response } from 'express';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { resolveModelId } from '@qwen-code/qwen-code-core/utils/modelId.js';
import { loadSettings, SettingScope } from '../../config/settings.js';
import {
  redactMcpServersSetting,
  restoreRedactedMcpServersSetting,
} from '../../config/mcp-server-secrets.js';
import {
  getSettingsSchema,
  type SettingEnumOption,
  type SettingsType,
  type SettingsValue,
} from '../../config/settingsSchema.js';
import {
  getDialogSettingKeys,
  getNestedProperty,
  getSettingDefinition,
  validateSettingValue,
  WORKSPACE_RESTRICTED_ROOT_SETTINGS,
  WORKSPACE_RESTRICTED_SETTING_KEYS,
} from '../../config/settingsUtils.js';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import { SUPPORTED_LANGUAGES } from '../../i18n/languages.js';
import { parseAndValidateWorkspaceClientId } from '../server/request-helpers.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import {
  isAuxModelSelectorSettingKey,
  publicAuxModelSelectorValue,
} from '../../utils/aux-model-selector.js';
import {
  requireTrustedWorkspaceRuntime,
  resolveWorkspaceRuntimeFromParam,
  sendGenerationClosedError,
} from '../workspace-route-runtime.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import {
  WorkspaceSettingsPartialPersistError,
  type WorkspaceSettingsWrite,
} from '../workspace-service/types.js';
import {
  ACP_ROUTE_ID_PREFIX,
  parseAcpModelOption,
  resolveAcpFastModelSelector,
} from '../../utils/acpModelUtils.js';

// 【補足】ターミナル UI（TUI）でしか意味のない設定。Web Shell には公開しない。
const TUI_ONLY_SETTINGS = new Set([
  'general.vimMode',
  'general.terminalBell',
  'general.notificationMode',
  'general.preferredEditor',
  'general.outputLanguage',
  'ide.enabled',
  'ui.showLineNumbers',
  'ui.showToolCallArgs',
  'ui.renderMode',
  'ui.useTerminalBuffer',
  'ui.mouseTracking',
  'ui.arrowKeysScrollTranscript',
  'ui.showScrollbar',
  'ui.hideBanner',
  'ui.enableWelcomeBack',
]);

// Served to hosts so they can display the effective value, but never written
// here: persisting this key alone would leave `output-language.md` and running
// sessions stale. The language command (`/language output`) is the only
// supported write path.
// ホストが実効値を表示できるよう提供はするが、ここでは決して書き込まない: このキーだけを保存すると
// `output-language.md` と稼働中のセッションが古いまま取り残される。サポートされる書き込み経路は
// 言語コマンド（`/language output`）だけ。
const READ_ONLY_SETTINGS = new Set(['general.outputLanguage']);

// Suggestions for the output-language row. Values are the full names
// `normalizeOutputLanguage` persists; hosts still accept free-form input
// because the setting supports any language name.
// 出力言語の行に表示する候補。値は `normalizeOutputLanguage` が保存する正式名（フルネーム）。
// この設定は任意の言語名を受け付けるので、ホストは自由入力も引き続き受け付ける。
const OUTPUT_LANGUAGE_OPTIONS = SUPPORTED_LANGUAGES.map(
  ({ fullName, nativeName }) => ({
    value: fullName,
    label:
      nativeName && nativeName !== fullName
        ? `${nativeName} (${fullName})`
        : fullName,
  }),
);

// `voiceModel`, `imageModel`, `advisorModel`, and `visionBridgeTimeoutMs` are
// `showInDialog: false` (so not in the dialog allowlist), but the Web Shell
// settings panel still renders their rows and needs to read + persist them
// (`visionBridgeTimeoutMs` is also written by Web Shell's
// `/model --vision --timeout`); for `voiceModel` the daemon `/voice/stream`
// then reads it back via `loadSettings`.
// `voiceModel`・`imageModel`・`advisorModel`・`visionBridgeTimeoutMs` は `showInDialog: false`
// （つまりダイアログの許可リストに含まれない）だが、Web Shell の設定パネルはこれらの行を表示し、
// 読み取りと保存を行う必要がある（`visionBridgeTimeoutMs` は Web Shell の `/model --vision --timeout`
// からも書き込まれる）。`voiceModel` については、デーモンの `/voice/stream` が `loadSettings` で読み戻す。
// 【補足】実際のセットには上記以外にも ui.allowedApprovalModes / mcpServers / worktree.* などが含まれる。
const WEB_SHELL_SETTINGS = new Set([
  'ui.allowedApprovalModes',
  'ui.compactMode',
  'serve.maxSessions',
  'voiceModel',
  'imageModel',
  'advisorModel',
  'visionBridgeTimeoutMs',
  'mcpServers',
  'worktree.defaultForNewSessions',
  'worktree.root',
  'worktree.maxRetained',
]);

// 【補足】Live（リアルタイム音声）機能の設定。GET では公開できる（includeLiveVoice 時）が、
// この API からは書き込めず、Live setup API（routes/live-setup.ts）経由でのみ変更する。
// 実効値はユーザースコープの値だけを見る（ワークスペース値は無視）。
const LIVE_WEB_SHELL_SETTINGS = [
  'experimental.liveVoice.enabled',
  'experimental.liveVoice.shortcut',
] as const;

const LIVE_MANAGED_SETTINGS = new Set<string>(LIVE_WEB_SHELL_SETTINGS);

// The primary /workspace/settings route may write the global user scope
// (~/.qwen/settings.json). The trust-gated workspace-qualified route stays
// workspace-only by design.
// primary の /workspace/settings ルートは、グローバルなユーザースコープ（~/.qwen/settings.json）にも
// 書き込める。信頼ゲート付きのワークスペース指定ルートは、設計上ワークスペーススコープのみ。
// 【補足】mcpServerMutationQueues は「ワークスペース×スコープ」ごとの MCP 設定書き込みの待ち行列
// （withMcpServerMutationLock() が使う、モジュール全体で共有される状態）。
const VALID_WRITE_SCOPES = new Set(['workspace', 'user']);
const QUALIFIED_WRITE_SCOPES = new Set(['workspace']);
const mcpServerMutationQueues = new Map<string, Promise<void>>();

// 【補足】mcpServers 設定を丸ごと置き換えるのではなく、サーバー 1 件だけを追加/更新（set）または削除（remove）する指示。
export interface McpServerSettingMutation {
  operation: 'set' | 'remove';
  name: string;
}

// 【補足】GET 応答の 1 設定分。values.effective はマージ後（または既定値）の値、user / workspace は
// 各スコープに明示的に書かれている値（無ければキー自体を省略）。unsetToggleValue は未設定時に
// トグルをどちらとして表示するかのヒント【推測】。
interface SettingDescriptor {
  key: string;
  type: SettingsType;
  label: string;
  category: string;
  description?: string;
  requiresRestart: boolean;
  default: SettingsValue;
  unsetToggleValue?: boolean;
  options?: readonly SettingEnumOption[];
  values: {
    effective: unknown;
    user?: unknown;
    workspace?: unknown;
  };
}

interface SettingsResponse {
  v: 1;
  warnings?: Array<{
    type: 'corrupted';
    recovered: boolean;
  }>;
  settings: SettingDescriptor[];
}

// 【補足】セキュリティ上重要なので、この汎用 API からは公開も書き込みもしない設定（承認モードは別経路で扱う）。
const SECURITY_SENSITIVE_SETTINGS = new Set(['tools.approvalMode']);

/** Both restriction lists, for the membership test the write guard needs. （書き込みガードが所属判定に使う、2 つの制限リストを合わせたもの） */
const WORKSPACE_RESTRICTED_KEYS = new Set<string>([
  ...WORKSPACE_RESTRICTED_SETTING_KEYS,
  ...WORKSPACE_RESTRICTED_ROOT_SETTINGS,
]);

/**
 * Refuse a workspace-scope write of a setting the merge strips anyway.
 *
 * R8-1: `stripWorkspaceRestrictedSettings` drops these before every merge, so
 * persisting one at workspace scope writes a committable dead entry into the
 * repo's `.qwen/settings.json` and answers 200 + `requiresRestart: true` while
 * the feature never turns on — GET then reports `workspace: true` beside
 * `effective: false`, and the warnings channel carries only `corrupted`, so the
 * client never learns the write was inert. `tools.workflowsEnabled` is the
 * first restricted key with `showInDialog: true`, which is what puts it in
 * `getAllowedKeys()` and made this reachable. The TUI dialog already filters
 * these; this is the same trap one layer over.
 *
 * User scope is untouched — that scope honors the key.
 *
 * Returns true when the request was answered and the caller must stop.
 *
 * 日本語
 * マージ時にどうせ取り除かれる設定を、ワークスペーススコープへ書き込もうとする要求を拒否する。
 *
 * R8-1: `stripWorkspaceRestrictedSettings` はマージのたびにこれらを取り除くため、ワークスペーススコープに
 * 保存すると、リポジトリの `.qwen/settings.json` にコミット可能な死んだエントリを書き込み、
 * 200 + `requiresRestart: true` を返すのに機能は決して有効にならない — その後の GET は `effective: false` の横に
 * `workspace: true` を報告し、警告チャネルは `corrupted` しか運ばないので、クライアントは書き込みが無効だったことを
 * 知る手段がない。`tools.workflowsEnabled` は `showInDialog: true` を持つ最初の制限キーで、それが
 * `getAllowedKeys()` に含まれる原因となり、この問題を到達可能にした。TUI のダイアログは既にこれらを除外しており、
 * これは同じ落とし穴の 1 層外側版。
 *
 * ユーザースコープには手を付けない — そのスコープではこのキーが尊重される。
 *
 * リクエストに応答済みで、呼び出し側が処理を止めなければならない場合に true を返す。
 * 【補足】ワークスペース制限キーは、未信頼リポジトリが設定ファイル経由で危険な機能を有効にできないよう、
 * ワークスペーススコープでは無視される設定（config/settingsUtils.ts で定義）。
 */
function rejectWorkspaceRestrictedWrite(
  res: Response,
  scope: string,
  key: string,
): boolean {
  if (scope !== 'workspace') return false;
  if (WORKSPACE_RESTRICTED_KEYS.has(key)) {
    res.status(400).json({
      error: `Setting "${key}" is not honored from workspace scope; set it at user scope instead`,
      code: 'workspace_restricted_setting',
    });
    return true;
  }
  return false;
}

/** Keys the daemon may serve to Web Shell clients; exported for tests. （デーモンが Web Shell クライアントへ提供してよいキー。テスト用に export） */
export function getAllowedKeys(includeLiveVoice = false): Set<string> {
  const keys = new Set(
    getDialogSettingKeys().filter(
      (k) => !TUI_ONLY_SETTINGS.has(k) && !SECURITY_SENSITIVE_SETTINGS.has(k),
    ),
  );
  for (const key of WEB_SHELL_SETTINGS) {
    keys.add(key);
  }
  if (includeLiveVoice) {
    for (const key of LIVE_WEB_SHELL_SETTINGS) keys.add(key);
  }
  return keys;
}

/**
 * Keys served by GET: the writable set plus read-only keys, in the settings
 * dialog's order so a read-only row sits next to its siblings instead of at
 * the end of the category.
 *
 * 日本語
 * GET で提供するキー: 書き込み可能なキー集合に読み取り専用キーを加えたもの。設定ダイアログの順序に従うので、
 * 読み取り専用の行はカテゴリの末尾ではなく兄弟キーの隣に並ぶ。
 * 【補足】JavaScript の Set は挿入順を保持するので、ダイアログ順に先に追加し、残り（WEB_SHELL_SETTINGS 等）を後ろに足している。
 */
function getReadableKeys(allowedKeys: ReadonlySet<string>): Set<string> {
  const keys = new Set<string>();
  for (const key of getDialogSettingKeys()) {
    if (allowedKeys.has(key) || READ_ONLY_SETTINGS.has(key)) keys.add(key);
  }
  for (const key of allowedKeys) keys.add(key);
  return keys;
}

// 【補足】GET 応答を組み立てる。設定ファイルを読み込み、各キーについて
// マージ後の値・ユーザー値・ワークスペース値をドット区切りのキー（例: 'ui.compactMode'）で取り出す。
// 未信頼ならワークスペース設定を読まない。設定ファイルが壊れていた場合は warnings に corrupted を入れる。
function buildSettingsResponse(
  boundWorkspace: string,
  keys: ReadonlySet<string>,
  workspaceTrusted = true,
): SettingsResponse {
  const loaded = loadSettings(boundWorkspace, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: !workspaceTrusted,
    workspaceTrusted,
  });
  const settings: SettingDescriptor[] = [];
  for (const key of keys) {
    const def = getSettingDefinition(key);
    if (!def) continue;

    const mergedEffective = getNestedProperty(
      loaded.merged as Record<string, unknown>,
      key,
    );
    const userVal = getNestedProperty(
      loaded.user.settings as Record<string, unknown>,
      key,
    );
    const wsVal = getNestedProperty(
      loaded.workspace.settings as Record<string, unknown>,
      key,
    );

    // Aux-model selectors persist as `authType:id\0baseUrl`; the suffix can
    // embed userinfo credentials, so the served value is the scrubbed one.
    // 補助モデルのセレクターは `authType:id\0baseUrl` 形式で保存され、その後半部分にはユーザー情報
    // （userinfo: URL 中の user:password@）の認証情報が埋め込まれうるので、提供する値は伏せたものにする。
    // 【補足】mcpServers は環境変数・ヘッダー等の秘密値を redactMcpServersSetting() で伏せる。
    const publicValue = (value: unknown) =>
      key === 'mcpServers'
        ? redactMcpServersSetting(value)
        : typeof value === 'string' && isAuxModelSelectorSettingKey(key)
          ? publicAuxModelSelectorValue(value)
          : value;
    const effective = LIVE_MANAGED_SETTINGS.has(key)
      ? (userVal ?? def.default)
      : (mergedEffective ?? def.default);
    const values: SettingDescriptor['values'] = {
      effective: publicValue(effective),
    };
    if (userVal !== undefined) values.user = publicValue(userVal);
    if (wsVal !== undefined && !LIVE_MANAGED_SETTINGS.has(key)) {
      values.workspace = publicValue(wsVal);
    }

    // `general.outputLanguage` declares no schema options, but hosts render a
    // combobox, so it ships the supported language names as suggestions.
    // `general.outputLanguage` はスキーマに選択肢を宣言していないが、ホストはコンボボックスを表示するので、
    // サポートする言語名を候補として送る。
    const options = def.options?.length
      ? def.options
      : key === 'general.outputLanguage'
        ? OUTPUT_LANGUAGE_OPTIONS
        : undefined;

    settings.push({
      key,
      type: def.type,
      label: def.label,
      category: def.category,
      ...(def.description ? { description: def.description } : {}),
      requiresRestart: def.requiresRestart,
      default: def.default,
      ...(def.unsetToggleValue !== undefined
        ? { unsetToggleValue: def.unsetToggleValue }
        : {}),
      ...(options?.length ? { options } : {}),
      values,
    });
  }

  const warnings: SettingsResponse['warnings'] = [];
  if (loaded.corruptedPath) {
    warnings.push({
      type: 'corrupted',
      recovered: loaded.wasRecovered,
    });
  }

  return {
    v: 1,
    ...(warnings.length ? { warnings } : {}),
    settings,
  };
}

// 【補足】リクエストのスコープ文字列から SettingScope 列挙値への対応表。
// `Record<string, SettingScope>` は「任意の文字列キー → 値」のマップ型（Java の Map<String, SettingScope> 相当だが実体は普通のオブジェクト）。
const SCOPE_MAP: Record<string, SettingScope> = {
  user: SettingScope.User,
  workspace: SettingScope.Workspace,
};

// 【補足】設定 1 キーを書き込む直前の値の変換を行い、保存用の値（persistedValue）と
// クライアントへ返す・通知する値（publicValue）の組を返す。
// - fastModel が ACP のルート ID 形式などで指定された場合、設定済みモデル一覧から実際のセレクターに解決する
//   （解決できなければ例外 → 呼び出し側で 500）
// - 補助モデルのセレクターは保存値に URL を残し、公開値からは認証情報を除く
// - mcpServers は、mcpServerMutation があれば既存定義に 1 件だけ反映（set/remove）し、
//   クライアントから送られた伏せ字（redacted）の値を既存の実際の秘密値に戻してから保存する
//   （GET で伏せた値をそのまま送り返されても秘密値が消えないようにするため）
export function prepareSettingWrite(
  workspace: string,
  scope: SettingScope,
  key: string,
  value: unknown,
  mcpServerMutation?: McpServerSettingMutation,
  workspaceTrusted = true,
): { persistedValue: unknown; publicValue: unknown } {
  if (key !== 'mcpServers') {
    let persistedValue = value;
    if (
      key === 'fastModel' &&
      typeof value === 'string' &&
      (value.startsWith(ACP_ROUTE_ID_PREFIX) ||
        parseAcpModelOption(value).authType)
    ) {
      const { merged } = loadSettings(workspace, {
        skipLoadEnvironment: true,
        skipWorkspaceSettings: !workspaceTrusted,
        workspaceTrusted,
      });
      const models = new ModelsConfig({
        modelProvidersConfig: merged.modelProviders,
        providerProtocolConfig: merged.providerProtocol,
      });
      persistedValue = resolveAcpFastModelSelector(
        value,
        models.getAllConfiguredModels(),
      );
      if (persistedValue === null) {
        throw new Error('Fast model ACP route is unavailable');
      }
    }
    return {
      persistedValue,
      // Aux-model selectors persist with their endpoint suffix (runtime
      // routing resolves against it), but the value answered to and
      // broadcast to clients must not carry userinfo credentials.
      // 補助モデルのセレクターはエンドポイントの接尾部付きで保存する（ランタイムのルーティングがそれを使って
      // 解決するため）が、クライアントへの応答や通知に使う値にはユーザー情報の認証情報を含めてはならない。
      publicValue:
        typeof persistedValue === 'string' && isAuxModelSelectorSettingKey(key)
          ? publicAuxModelSelectorValue(persistedValue)
          : persistedValue,
    };
  }
  const existing =
    loadSettings(workspace, {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: !workspaceTrusted,
      workspaceTrusted,
    }).forScope(scope).settings.mcpServers ?? {};
  let nextValue = value;
  if (mcpServerMutation) {
    const servers = { ...existing };
    if (mcpServerMutation.operation === 'set') {
      servers[mcpServerMutation.name] = value as (typeof servers)[string];
    } else {
      delete servers[mcpServerMutation.name];
    }
    nextValue = servers;
  }
  const persistedValue = restoreRedactedMcpServersSetting(nextValue, existing);
  return {
    persistedValue,
    publicValue: redactMcpServersSetting(persistedValue),
  };
}

// 【補足】body.mcpServerMutation を検証する。未指定なら undefined。mcpServers 以外のキーで指定されたり、
// operation/name が不正なら例外（呼び出し側で 400）。
function parseMcpServerMutation(
  key: string,
  value: unknown,
): McpServerSettingMutation | undefined {
  if (value === undefined) return undefined;
  if (key !== 'mcpServers' || typeof value !== 'object' || value === null) {
    throw new Error('mcpServerMutation is only valid for mcpServers');
  }
  const operation = (value as Record<string, unknown>)['operation'];
  const name = (value as Record<string, unknown>)['name'];
  if (
    (operation !== 'set' && operation !== 'remove') ||
    typeof name !== 'string' ||
    !name.trim()
  ) {
    throw new Error('mcpServerMutation requires a valid operation and name');
  }
  return { operation, name };
}

// 【補足】「ワークスペース×スコープ」ごとに MCP 設定の変更を直列化する非同期ロック。
// Promise チェーンによる簡易キュー: 直前の処理（previous）の完了を待ってから operation を実行する。
// 1. previous.catch(() => undefined) で前の処理の失敗を無視して順番だけ守る
// 2. tail（成否に関係なく解決する Promise）を Map に登録し、次の待ち手が待てるようにする
// 3. 自分が最後尾のまま終わったら Map から削除してメモリを解放する
// 読み込み → マージ → 書き込みの間に別の変更が割り込み、片方の更新が失われるのを防ぐ。
// Java の synchronized / ReentrantLock に相当するが、スレッドではなくイベントループ上の非同期処理の順序を制御する。
export async function withMcpServerMutationLock<T>(
  workspace: string,
  scope: SettingScope,
  operation: () => Promise<T>,
): Promise<T> {
  const key = `${workspace}\0${scope}`;
  const previous = mcpServerMutationQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  mcpServerMutationQueues.set(key, tail);
  try {
    return await run;
  } finally {
    if (mcpServerMutationQueues.get(key) === tail) {
      mcpServerMutationQueues.delete(key);
    }
  }
}

// The daemon-side settings lock serializes the disk persist only; it is
// released before these routes sample the post-write effective value and
// push it to live sessions. Two concurrent Session Workflow writes could
// then read back each other's state and push out of persist order, leaving
// live sessions on a gate value that contradicts the file. Chain the whole
// persist → readback → push critical section per workspace so each push
// reflects its own write and pushes land in persist order. This nests
// inside (never around) the daemon lock via persistSetting, so there is no
// lock-ordering cycle. Same promise-chain pattern as
// withMcpServerMutationLock above.
//
// 日本語
// デーモン側の設定ロックはディスクへの保存だけを直列化する。これらのルートが書き込み後の実効値を読み取り、
// 稼働中セッションへ送る前にロックは解放される。そのため、Session Workflow の同時書き込みが 2 つあると、
// 互いの状態を読み戻して保存順とは異なる順序で送ってしまい、稼働中セッションのゲート値がファイルと
// 矛盾したままになりうる。そこで、保存 → 読み戻し → 送信のクリティカルセクション全体をワークスペースごとに
// チェーンし、各送信が自分の書き込みを反映し、保存順に届くようにする。これは persistSetting を通じて
// デーモンロックの内側に入れ子になる（外側に被せることはない）ので、ロック順序の循環は起きない。
// 上の withMcpServerMutationLock と同じ Promise チェーンのパターン。
// 【補足】実際のロック取得順は「このチェーン（外側）→ persistSetting 内のデーモン設定ロック（内側）」で、
// 常にこの順序なので循環しない。server.ts の updateSiblingSessionWorkflows（兄弟ランタイムへの展開）からも使われる。
const sessionWorkflowWriteQueues = new Map<string, Promise<void>>();
export async function withSessionWorkflowWriteLock<T>(
  workspace: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous =
    sessionWorkflowWriteQueues.get(workspace) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(operation);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  sessionWorkflowWriteQueues.set(workspace, tail);
  try {
    return await run;
  } finally {
    if (sessionWorkflowWriteQueues.get(workspace) === tail) {
      sessionWorkflowWriteQueues.delete(workspace);
    }
  }
}

// 【補足】単数形ルートの依存（server.ts から注入）。
// - persistSetting: 設定 1 キーをファイルへ保存（設定ロック付き）
// - syncImageModel: imageModel 変更時にランタイムへモデル定義を再読み込みさせる
// - updateSessionWorkflow: primary ランタイムの稼働中セッションへ Session Workflow の有効/無効を送る
// - broadcastSettingsChanged: settings_changed イベントをクライアントへ通知
// - includeLiveVoice: Live 音声設定を GET に含めるか
export interface WorkspaceSettingsRouteDeps {
  boundWorkspace: string;
  isWorkspaceTrusted?: () => boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  mutate: (opts?: { strict?: boolean }) => import('express').RequestHandler;
  safeBody: (req: Request) => Record<string, unknown>;
  persistSetting: (
    workspace: string,
    scope: SettingScope,
    key: string,
    value: unknown,
    assertGenerationOpen?: () => void,
  ) => Promise<void>;
  syncImageModel?: (
    scope: SettingScope,
  ) => Promise<{ status: 'applied' | 'deferred' | 'failed' }>;
  updateSessionWorkflow: (enabled: boolean) => Promise<unknown>;
  /**
   * Fan a user-scope Session Workflow write out to the non-primary workspace
   * runtimes. A user-scope write persists to the global user file and flips
   * the effective gate for every workspace, but `updateSessionWorkflow` only
   * reaches the primary bridge; each sibling runtime owns its own bridge and
   * would otherwise keep deriving the stale gate. Best-effort by contract:
   * implementations must not throw for an unreachable sibling.
   *
   * 日本語
   * ユーザースコープの Session Workflow 書き込みを、primary 以外のワークスペースランタイムへ展開する。
   * ユーザースコープの書き込みはグローバルなユーザーファイルに保存され、すべてのワークスペースで実効的な
   * ゲートを切り替えるが、`updateSessionWorkflow` は primary のブリッジにしか届かない。各兄弟ランタイムは
   * 自分のブリッジを持つので、そうしないと古いゲート値を導出し続けてしまう。契約上ベストエフォート:
   * 実装は到達できない兄弟ランタイムに対して例外を投げてはならない。
   */
  updateSiblingSessionWorkflows?: () => Promise<void>;
  broadcastSettingsChanged: (
    key: string,
    value: unknown,
    scope: string,
    clientId: string | undefined,
  ) => void;
  parseAndValidateClientId: (
    req: Request,
    res: Response,
  ) => string | undefined | null;
  includeLiveVoice?: boolean;
}

// A user-scoped write can be shadowed by a workspace-scoped value (workspace
// wins the merge), so live sessions must follow the post-write effective value
// rather than the raw value that was just written.
// ユーザースコープの書き込みはワークスペーススコープの値に隠されうる（マージではワークスペースが勝つ）ので、
// 稼働中セッションは書き込んだ生の値ではなく、書き込み後の実効値に従わなければならない。
export function readEffectiveSessionWorkflow(
  boundWorkspace: string,
  workspaceTrusted: boolean,
): boolean {
  const loaded = loadSettings(boundWorkspace, {
    skipLoadEnvironment: true,
    skipWorkspaceSettings: !workspaceTrusted,
    workspaceTrusted,
  });
  return (
    getNestedProperty(
      loaded.merged as Record<string, unknown>,
      'experimental.sessionWorkflow',
    ) === true
  );
}

// 【補足】稼働中セッションへ Session Workflow の値を送る。成功（または対象セッションが無い
// SessionNotFoundError）なら true。その他の失敗はログを出し 500 を返したうえで false。
async function updateLiveSessionWorkflow(
  update: (enabled: boolean) => Promise<unknown>,
  enabled: boolean,
  workspace: string,
  res: Response,
): Promise<boolean> {
  try {
    await update(enabled);
    return true;
  } catch (err) {
    if (err instanceof SessionNotFoundError) return true;
    writeStderrLine(
      `qwen serve: failed to update the live Session Workflow setting for ${workspace}: ${err instanceof Error ? err.message : String(err)}`,
    );
    res.status(500).json({
      error: 'Failed to update the live Session Workflow setting',
      code: 'runtime_update_error',
    });
    return false;
  }
}

/**
 * Outcome of a settings write that may include a live Session Workflow push,
 * split so the caller can decide whether change notifications must still go
 * out:
 * - 'ok': persist (and the live push, when applicable) succeeded; the caller
 *   sends the 200 and the change notification.
 * - 'unchanged_failure': the request failed before the on-disk value changed
 *   (persist error, or the runtime generation closed around the persist); an
 *   error response was already sent and no change notification may go out.
 * - 'disk_changed_push_failed': the on-disk value changed but the live push
 *   failed afterwards (e.g. bridge channel closed, push timeout). An error
 *   response was already sent to the requester, but the file DID change, so
 *   observers must still receive the change notification instead of staying
 *   stale until daemon restart.
 *
 * 日本語
 * Session Workflow の即時反映（live push）を含みうる設定書き込みの結果。変更通知をまだ送るべきかを
 * 呼び出し側が判断できるよう分けている:
 * - 'ok': 保存（該当する場合は即時反映も）が成功。呼び出し側が 200 と変更通知を送る。
 * - 'unchanged_failure': ディスク上の値が変わる前に失敗した（保存エラー、または保存の前後でランタイム世代が
 *   閉じた）。エラー応答は送信済みで、変更通知は送ってはならない。
 * - 'disk_changed_push_failed': ディスク上の値は変わったが、その後の即時反映に失敗した（例: ブリッジの
 *   チャネルが閉じた、送信タイムアウト）。要求元にはエラー応答を送信済みだが、ファイルは確かに変わったので、
 *   他の観測者がデーモン再起動まで古い値のままにならないよう、変更通知は送らなければならない。
 * 【補足】文字列リテラルのユニオン型で、Java の enum に近い使い方（実行時は単なる文字列）。
 */
type SettingsWriteOutcome =
  | 'ok'
  | 'unchanged_failure'
  | 'disk_changed_push_failed';

export function registerWorkspaceSettingsRoutes(
  app: Application,
  deps: WorkspaceSettingsRouteDeps,
): void {
  const {
    boundWorkspace,
    mutate,
    safeBody,
    persistSetting,
    broadcastSettingsChanged,
    parseAndValidateClientId,
  } = deps;

  const allowedKeys = getAllowedKeys(deps.includeLiveVoice === true);
  const readableKeys = getReadableKeys(allowedKeys);

  // 【補足】単数形 GET。未信頼ならワークスペース設定を除いて応答する（isWorkspaceTrusted 未注入なら信頼扱い）。
  app.get('/workspace/settings', (_req: Request, res: Response) => {
    try {
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      assertGenerationOpen();
      const response = buildSettingsResponse(
        boundWorkspace,
        readableKeys,
        deps.isWorkspaceTrusted?.() ?? true,
      );
      res.status(200).json(response);
    } catch (err) {
      if (sendGenerationClosedError(res, err)) return;
      writeStderrLine(
        `qwen serve: GET /workspace/settings error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to load settings',
        code: 'internal_error',
      });
    }
  });

  app.post(
    '/workspace/settings',
    mutate({ strict: true }),
    async (req: Request, res: Response) => {
      // 【補足】単数形 POST の流れ:
      // 1. 入力検証: mcpServerMutation → scope（未信頼への workspace 書き込みは 403）→ key（許可リスト、
      //    ワークスペース制限キー、Live 管理キー）→ value（null/undefined 不可、スキーマで型検証）→ clientId
      // 2. persistAndPushSessionWorkflow(): 値を変換して保存し、sessionWorkflow なら稼働中セッションへ反映
      // 3. 結果に応じて変更通知 → imageModel ならランタイム同期 → 200 応答
      const assertGenerationOpen =
        deps.captureGenerationAssertion?.() ?? (() => {});
      const body = safeBody(req);
      const scope = body['scope'];
      const key = body['key'];
      const value = body['value'];
      let mcpServerMutation: McpServerSettingMutation | undefined;
      try {
        mcpServerMutation = parseMcpServerMutation(
          typeof key === 'string' ? key : '',
          body['mcpServerMutation'],
        );
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : String(error),
          code: 'invalid_mcp_server_mutation',
        });
        return;
      }

      if (typeof scope !== 'string' || !VALID_WRITE_SCOPES.has(scope)) {
        res.status(400).json({
          error: `scope must be one of: ${[...VALID_WRITE_SCOPES].join(', ')}`,
          code: 'invalid_scope',
        });
        return;
      }

      if (scope === 'workspace' && deps.isWorkspaceTrusted?.() === false) {
        res.status(403).json({
          error: 'Workspace is not trusted.',
          code: 'untrusted_workspace',
        });
        return;
      }

      if (typeof key !== 'string' || !key) {
        res.status(400).json({
          error: 'key is required and must be a string',
          code: 'invalid_key',
        });
        return;
      }

      if (!allowedKeys.has(key)) {
        res.status(400).json({
          error: `Setting "${key}" is not modifiable via this API`,
          code: 'disallowed_key',
        });
        return;
      }

      if (rejectWorkspaceRestrictedWrite(res, scope, key)) return;

      if (LIVE_MANAGED_SETTINGS.has(key)) {
        res.status(400).json({
          error: `Setting "${key}" must be changed through the Live setup API`,
          code: 'live_managed_setting',
        });
        return;
      }

      if (value === undefined || value === null) {
        res.status(400).json({
          error: 'value is required',
          code: 'missing_value',
        });
        return;
      }

      const def = getSettingDefinition(key);
      if (!def) {
        res.status(400).json({
          error: `Unknown setting: ${key}`,
          code: 'unknown_key',
        });
        return;
      }

      const validationError = validateSettingValue(def, value);
      if (validationError) {
        res.status(400).json({
          error: validationError,
          code: 'invalid_value',
        });
        return;
      }

      const clientId = parseAndValidateClientId(req, res);
      if (clientId === null) return;

      const settingScope = SCOPE_MAP[scope];
      if (!settingScope) {
        res.status(400).json({
          error: `scope must be one of: ${[...VALID_WRITE_SCOPES].join(', ')}`,
          code: 'invalid_scope',
        });
        return;
      }
      // 【補足】保存と即時反映の本体（クロージャ）。publicValue は内部で書き換えられ、後の通知・応答で使う。
      // captureGenerationAssertion が注入されているときだけ世代チェック関数を persistSetting に渡す。
      // mcpServerMutation のときは MCP 用のロックで読み込み〜保存を直列化する。
      let publicValue: unknown = value;
      const persistAndPushSessionWorkflow =
        async (): Promise<SettingsWriteOutcome> => {
          try {
            const persist = async () => {
              const prepared = prepareSettingWrite(
                boundWorkspace,
                settingScope,
                key,
                value,
                mcpServerMutation,
                deps.isWorkspaceTrusted?.() ?? true,
              );
              publicValue = prepared.publicValue;
              if (deps.captureGenerationAssertion) {
                await persistSetting(
                  boundWorkspace,
                  settingScope,
                  key,
                  prepared.persistedValue,
                  assertGenerationOpen,
                );
              } else {
                await persistSetting(
                  boundWorkspace,
                  settingScope,
                  key,
                  prepared.persistedValue,
                );
              }
            };
            if (mcpServerMutation) {
              await withMcpServerMutationLock(
                boundWorkspace,
                settingScope,
                persist,
              );
            } else {
              await persist();
            }
          } catch (err) {
            if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
            writeStderrLine(
              `qwen serve: POST /workspace/settings persist error (key=${key}, scope=${scope}, workspace=${boundWorkspace}): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            res.status(500).json({
              error: 'Failed to persist setting',
              code: 'persist_error',
            });
            return 'unchanged_failure';
          }

          try {
            assertGenerationOpen();
          } catch (err) {
            if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
            throw err;
          }
          if (key === 'experimental.sessionWorkflow') {
            const livePushSucceeded = await updateLiveSessionWorkflow(
              deps.updateSessionWorkflow,
              readEffectiveSessionWorkflow(
                boundWorkspace,
                deps.isWorkspaceTrusted?.() ?? true,
              ),
              boundWorkspace,
              res,
            );
            // A user-scope write lands in the global user file, so the gate
            // flips for every workspace on the host; the primary push above
            // only reached the primary bridge. Fan the re-derivation out to
            // the sibling runtimes (best-effort, non-throwing by contract).
            // A workspace-scope write only touched this workspace's file, so
            // siblings keep their own value and need no push.
            // ユーザースコープの書き込みはグローバルなユーザーファイルに入るので、ホスト上のすべての
            // ワークスペースでゲートが切り替わる。上の primary への送信は primary のブリッジにしか届いていない。
            // 再導出を兄弟ランタイムへ展開する（ベストエフォート、契約上例外を投げない）。
            // ワークスペーススコープの書き込みはこのワークスペースのファイルにしか触れないので、
            // 兄弟ランタイムは自分の値を保ち、送信は不要。
            if (settingScope === SettingScope.User) {
              await deps.updateSiblingSessionWorkflows?.();
            }
            if (!livePushSucceeded) {
              // The persist above already changed the file; only the live
              // push failed. The caller must still emit the change
              // notification so observers converge on the new disk value.
              // 上の保存で既にファイルは変わっており、失敗したのは即時反映だけ。観測者が新しいディスク上の値に
              // 収束するよう、呼び出し側は変更通知を送らなければならない。
              return 'disk_changed_push_failed';
            }
            try {
              assertGenerationOpen();
            } catch (err) {
              if (sendGenerationClosedError(res, err))
                return 'unchanged_failure';
              throw err;
            }
          }
          return 'ok';
        };
      // Session Workflow writes serialize the whole persist → readback →
      // push sequence; other keys keep the plain (persist-only) path.
      // Session Workflow の書き込みは保存 → 読み戻し → 送信の一連の流れ全体を直列化する。
      // それ以外のキーは通常の（保存のみの）経路のまま。
      const writeOutcome: SettingsWriteOutcome =
        key === 'experimental.sessionWorkflow'
          ? await withSessionWorkflowWriteLock(
              boundWorkspace,
              persistAndPushSessionWorkflow,
            )
          : await persistAndPushSessionWorkflow();
      if (writeOutcome === 'unchanged_failure') return;
      // Broadcast whenever the on-disk value changed — including the
      // push-failed case, where the requester already received a 500 but
      // every other observer would otherwise stay stale (file says one thing,
      // their cached settings say another) until the next write or restart.
      // ディスク上の値が変わったときは必ず通知する — 即時反映に失敗したケースも含む。その場合要求元は既に
      // 500 を受け取っているが、そうしないと他の観測者は次の書き込みか再起動まで古いまま
      // （ファイルの内容とキャッシュした設定が食い違う）になってしまう。
      try {
        broadcastSettingsChanged(key, publicValue, scope, clientId);
      } catch (err) {
        writeStderrLine(
          `qwen serve: POST /workspace/settings broadcast error (key=${key}, scope=${scope}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      if (writeOutcome !== 'ok') return;

      // 【補足】imageModel はランタイムのモデル定義に影響するので再読み込みを依頼する。
      // 同期できなかった（未注入・失敗）場合は requiresRestart を true にして再起動を促す。
      let imageSyncFailed = false;
      if (key === 'imageModel') {
        try {
          imageSyncFailed =
            !deps.syncImageModel ||
            (await deps.syncImageModel(settingScope)).status === 'failed';
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          imageSyncFailed = true;
        }
        try {
          assertGenerationOpen();
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
      res.status(200).json({
        key,
        scope,
        value: publicValue,
        requiresRestart: def.requiresRestart || imageSyncFailed,
      });
    },
  );
}

// 【補足】visionModel として受け付けるセレクターか判定する。モデル ID として解決でき、
// かつ `--` で始まるトークン（CLI フラグのような文字列。`/model --vision ...` の誤入力対策【推測】）を含まないもの。
function isVisionModelSelector(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const modelId = resolveModelId(value)?.modelId;
    return modelId !== undefined && !/(?:^|\s)--/.test(modelId);
  } catch {
    return false;
  }
}

// 【補足】複数ワークスペース対応版。単数形との主な違い:
// - 信頼済みワークスペースのみ（未信頼は GET も含めて 403）、書き込みは workspace スコープのみ
// - 世代チェックは runtime.generationGuard、通知は runtime.bridge.publishWorkspaceEvent() を直接使う
// - 通知前に invalidateServeFeaturesCache() で機能情報（capabilities）のキャッシュを無効化する
// - sessionWorkflow の即時反映は ACP の拡張メソッド（workspaceSessionWorkflow）で送る。SSH ワークスペースは対象外
// - persistSettings（複数キー書き込み）が注入されていれば vision-bridge ルートも登録する
export function registerWorkspaceQualifiedSettingsRoutes(
  app: Application,
  deps: Pick<
    WorkspaceSettingsRouteDeps,
    'mutate' | 'safeBody' | 'persistSetting'
  > & {
    workspaceRegistry: WorkspaceRegistry;
    invalidateServeFeaturesCache: () => void;
    persistSettings?: (
      workspace: string,
      writes: WorkspaceSettingsWrite[],
      assertGenerationOpen: () => void,
    ) => Promise<void>;
  },
): void {
  const allowedKeys = getAllowedKeys(false);
  const readableKeys = getReadableKeys(allowedKeys);

  app.get('/workspaces/:workspace/settings', (req: Request, res: Response) => {
    const runtime = resolveWorkspaceRuntimeFromParam(
      deps.workspaceRegistry,
      req,
      res,
    );
    // Legacy /workspace/settings remains primary-only and pre-trust for
    // compatibility; plural workspace-qualified settings intentionally follow
    // the Phase 3 core-route trust gate.
    // 従来の /workspace/settings は互換性のため primary 専用かつ信頼ゲート導入前の挙動のまま。
    // 複数形のワークスペース指定設定ルートは、意図的に Phase 3 のコアルート信頼ゲートに従う。
    if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
    try {
      const response = buildSettingsResponse(
        runtime.workspaceCwd,
        readableKeys,
      );
      res.status(200).json(response);
    } catch (err) {
      writeStderrLine(
        `qwen serve: GET /workspaces/:workspace/settings error: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      res.status(500).json({
        error: 'Failed to load settings',
        code: 'internal_error',
      });
    }
  });

  app.post(
    '/workspaces/:workspace/settings',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const body = deps.safeBody(req);
      const scope = body['scope'];
      const key = body['key'];
      const value = body['value'];
      let mcpServerMutation: McpServerSettingMutation | undefined;
      try {
        mcpServerMutation = parseMcpServerMutation(
          typeof key === 'string' ? key : '',
          body['mcpServerMutation'],
        );
      } catch (error) {
        res.status(400).json({
          error: error instanceof Error ? error.message : String(error),
          code: 'invalid_mcp_server_mutation',
        });
        return;
      }

      if (typeof scope !== 'string' || !QUALIFIED_WRITE_SCOPES.has(scope)) {
        res.status(400).json({
          error: `scope must be one of: ${[...QUALIFIED_WRITE_SCOPES].join(', ')}`,
          code: 'invalid_scope',
        });
        return;
      }
      if (typeof key !== 'string' || !key) {
        res.status(400).json({
          error: 'key is required and must be a string',
          code: 'invalid_key',
        });
        return;
      }
      if (!allowedKeys.has(key)) {
        res.status(400).json({
          error: `Setting "${key}" is not modifiable via this API`,
          code: 'disallowed_key',
        });
        return;
      }

      if (rejectWorkspaceRestrictedWrite(res, scope, key)) return;
      if (LIVE_MANAGED_SETTINGS.has(key)) {
        res.status(400).json({
          error: `Setting "${key}" must be changed through the Live setup API`,
          code: 'live_managed_setting',
        });
        return;
      }
      if (value === undefined || value === null) {
        res.status(400).json({
          error: 'value is required',
          code: 'missing_value',
        });
        return;
      }
      const def = getSettingDefinition(key);
      if (!def) {
        res.status(400).json({
          error: `Unknown setting: ${key}`,
          code: 'unknown_key',
        });
        return;
      }
      const validationError = validateSettingValue(def, value);
      if (validationError) {
        res.status(400).json({
          error: validationError,
          code: 'invalid_value',
        });
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;
      const assertGenerationOpen = () => runtime.generationGuard?.assertOpen();

      // The guard above already rejected any scope outside QUALIFIED_WRITE_SCOPES.
      // 上のガードで QUALIFIED_WRITE_SCOPES 以外のスコープは既に拒否済み。
      // 【補足】それでも SCOPE_MAP の参照結果が undefined になりうるという型上の可能性を潰すための防御的な分岐。
      const settingScope = SCOPE_MAP[scope];
      if (!settingScope) {
        res.status(400).json({
          error: `scope must be one of: ${[...QUALIFIED_WRITE_SCOPES].join(', ')}`,
          code: 'invalid_scope',
        });
        return;
      }
      let publicValue: unknown = value;
      const persistAndPushSessionWorkflow =
        async (): Promise<SettingsWriteOutcome> => {
          try {
            const persist = async () => {
              const prepared = prepareSettingWrite(
                runtime.workspaceCwd,
                settingScope,
                key,
                value,
                mcpServerMutation,
                true,
              );
              publicValue = prepared.publicValue;
              await deps.persistSetting(
                runtime.workspaceCwd,
                settingScope,
                key,
                prepared.persistedValue,
                assertGenerationOpen,
              );
            };
            if (mcpServerMutation) {
              await withMcpServerMutationLock(
                runtime.workspaceCwd,
                settingScope,
                persist,
              );
            } else {
              await persist();
            }
          } catch (err) {
            if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
            writeStderrLine(
              `qwen serve: POST /workspaces/:workspace/settings persist error (key=${key}, scope=${scope}, workspace=${runtime.workspaceCwd}): ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
            res.status(500).json({
              error: 'Failed to persist setting',
              code: 'persist_error',
            });
            return 'unchanged_failure';
          }

          try {
            assertGenerationOpen();
          } catch (err) {
            if (sendGenerationClosedError(res, err)) return 'unchanged_failure';
            throw err;
          }
          if (
            key === 'experimental.sessionWorkflow' &&
            !runtime.routeFileSystemFactory?.sshWorkspace
          ) {
            if (
              !(await updateLiveSessionWorkflow(
                (enabled) =>
                  runtime.bridge.invokeWorkspaceCommand(
                    SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
                    { enabled },
                  ),
                // Push the post-write effective value, not the raw write: a
                // system-scope (fleet) settings file shadows a workspace write in
                // mergeSettings, so even on this workspace-only route the written
                // value is not necessarily the effective one.
                // 生の書き込み値ではなく、書き込み後の実効値を送る: システムスコープ（フリート管理）の設定ファイルは
                // mergeSettings でワークスペースの書き込みを隠すので、このワークスペース専用ルートでも
                // 書き込んだ値が実効値とは限らない。
                readEffectiveSessionWorkflow(runtime.workspaceCwd, true),
                runtime.workspaceCwd,
                res,
              ))
            ) {
              // The persist above already changed the file; only the live
              // push failed. The caller must still emit the change
              // notification so observers converge on the new disk value.
              // 上の保存で既にファイルは変わっており、失敗したのは即時反映だけ。観測者が新しいディスク上の値に
              // 収束するよう、呼び出し側は変更通知を送らなければならない。
              return 'disk_changed_push_failed';
            }
            try {
              assertGenerationOpen();
            } catch (err) {
              if (sendGenerationClosedError(res, err))
                return 'unchanged_failure';
              throw err;
            }
          }
          return 'ok';
        };
      // Session Workflow writes serialize the whole persist → readback →
      // push sequence; other keys keep the plain (persist-only) path.
      // Session Workflow の書き込みは保存 → 読み戻し → 送信の一連の流れ全体を直列化する。
      // それ以外のキーは通常の（保存のみの）経路のまま。
      const writeOutcome: SettingsWriteOutcome =
        key === 'experimental.sessionWorkflow'
          ? await withSessionWorkflowWriteLock(
              runtime.workspaceCwd,
              persistAndPushSessionWorkflow,
            )
          : await persistAndPushSessionWorkflow();
      if (writeOutcome === 'unchanged_failure') return;
      // Notify whenever the on-disk value changed — including the push-failed
      // case, where the requester already received a 500 but every other
      // observer would otherwise stay stale until the next write or restart.
      // ディスク上の値が変わったときは必ず通知する — 即時反映に失敗したケースも含む。その場合要求元は既に
      // 500 を受け取っているが、そうしないと他の観測者は次の書き込みか再起動まで古いままになってしまう。
      deps.invalidateServeFeaturesCache();
      runtime.bridge.publishWorkspaceEvent({
        type: 'settings_changed',
        data: { key, value: publicValue, scope },
        ...(clientId ? { originatorClientId: clientId } : {}),
      });
      if (writeOutcome !== 'ok') return;
      let imageSyncFailed = false;
      if (key === 'imageModel') {
        try {
          imageSyncFailed =
            (
              await runtime.workspaceService.reloadModelProviders({
                route: 'POST /workspaces/:workspace/settings imageModel',
                workspaceCwd: runtime.workspaceCwd,
              })
            ).status === 'failed';
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          imageSyncFailed = true;
        }
        try {
          assertGenerationOpen();
        } catch (error) {
          if (sendGenerationClosedError(res, error)) return;
          throw error;
        }
      }
      res.status(200).json({
        key,
        scope,
        value: publicValue,
        requiresRestart: def.requiresRestart || imageSyncFailed,
      });
    },
  );

  // 【補足】vision-bridge: ビジョン（画像理解）を別モデルに橋渡しする設定。visionModel と
  // visionBridgeTimeoutMs の 2 キーを 1 回の persistSettings() でまとめて書き込み、片方だけ反映される状態を避ける。
  // 部分保存エラー（WorkspaceSettingsPartialPersistError）の場合は原因（cause）を見て世代エラーか判定する。
  // 通知では visionModel の URL から認証情報を除く。
  const { persistSettings } = deps;
  if (!persistSettings) return;

  app.post(
    '/workspaces/:workspace/settings/vision-bridge',
    deps.mutate({ strict: true }),
    async (req: Request, res: Response) => {
      const runtime = resolveWorkspaceRuntimeFromParam(
        deps.workspaceRegistry,
        req,
        res,
      );
      if (!runtime || !requireTrustedWorkspaceRuntime(runtime, res)) return;
      const { model, timeoutMs } = deps.safeBody(req);
      const schema = getSettingsSchema();
      const modelError = isVisionModelSelector(model)
        ? validateSettingValue(schema.visionModel, model)
        : 'Expected a vision model selector';
      const validationError =
        modelError ??
        validateSettingValue(schema.visionBridgeTimeoutMs, timeoutMs);
      if (validationError) {
        res.status(400).json({ error: validationError, code: 'invalid_value' });
        return;
      }
      const clientId = parseAndValidateWorkspaceClientId(
        req,
        res,
        runtime.bridge,
      );
      if (clientId === null) return;

      const scope = SettingScope.Workspace;
      const assertGenerationOpen = () => runtime.generationGuard?.assertOpen();
      const writes = [
        { scope, key: 'visionModel', value: model },
        { scope, key: 'visionBridgeTimeoutMs', value: timeoutMs },
      ];
      try {
        await persistSettings(
          runtime.workspaceCwd,
          writes,
          assertGenerationOpen,
        );
        assertGenerationOpen();
      } catch (err) {
        const cause =
          err instanceof WorkspaceSettingsPartialPersistError ? err.cause : err;
        if (sendGenerationClosedError(res, cause)) return;
        writeStderrLine(
          `qwen serve: POST /workspaces/:workspace/settings/vision-bridge persist error (workspace=${runtime.workspaceCwd}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        res.status(500).json({
          error: 'Failed to persist vision bridge settings',
          code: 'persist_error',
        });
        return;
      }

      deps.invalidateServeFeaturesCache();
      for (const { key, value } of writes) {
        runtime.bridge.publishWorkspaceEvent({
          type: 'settings_changed',
          data: {
            key,
            value:
              key === 'visionModel' && typeof value === 'string'
                ? publicAuxModelSelectorValue(value)
                : value,
            scope: 'workspace',
          },
          ...(clientId ? { originatorClientId: clientId } : {}),
        });
      }
      res.status(200).json({
        key: 'visionBridgeTimeoutMs',
        scope: 'workspace',
        value: timeoutMs,
        requiresRestart: schema.visionBridgeTimeoutMs.requiresRestart,
      });
    },
  );
}
