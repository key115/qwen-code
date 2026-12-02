// 【補足】このファイルの役割: settings.json の `channels.<name>` に書かれた生の設定（unknown 型の JSON）を
// 検証・正規化し、チャネル実装（@qwen-code/channel-base の ChannelBase と各アダプター）が使う
// ChannelConfig に変換する。主な処理は parseChannelConfig()。
//   - parseChannelConfig の呼び出し元: start.ts（qwen channel start）、runtime.ts（daemon-worker 等のランタイム構築）
//   - 個別のヘルパーの利用元: packages/cli/src/serve/channel-settings-store.ts（設定保存時の検証で
//     multiSessionCompatibilityError / effectiveSessionScope / parseMessageRoutingConfig /
//     parseSessionRotationConfig を使う）、packages/cli/src/serve/server.ts
//     （parseChannelWebhookConfigLenient による webhook 設定の寛容な読み込み）
//   - "$VAR" 形式の値を環境変数で展開する（"$$" で始まればリテラルの "$" としてエスケープ）。
//   - 設定ミスは「起動時に」分かりやすいエラーで止めるのが一貫した方針。黙って既定値にすると
//     アクセス範囲が広がる（セキュリティ上の問題）か、実行時に不可解なエラーになるため。
import type {
  ChannelConfig,
  ChannelWebhookConfig,
  ChannelWebhookSourceConfig,
  ChannelWebhookTargetConfig,
  GroupSenderPolicy,
} from '@qwen-code/channel-base';
import {
  parseChannelOutputMode,
  resolvePrivatePolicy,
} from '@qwen-code/channel-base';
import {
  APPROVAL_MODES,
  isInternalSecretEnvVar,
} from '@qwen-code/qwen-code-core';
import { resolveChannelCwd } from './channel-cwd.js';
import { getPlugin, supportedTypes } from './channel-registry.js';

// 【補足】環境変数名として許可する形式（大文字・数字・アンダースコア、先頭は数字以外）。
// 承認モード（approvalMode）と、グループ内発言者ポリシー（open=誰でも / allowlist=許可リストのみ）の
// 許可値を Set にしておき、高速に含有判定する。
const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const CHANNEL_APPROVAL_MODES = new Set<string>(APPROVAL_MODES);
const GROUP_SENDER_POLICIES = new Set<GroupSenderPolicy>(['open', 'allowlist']);
/** Top-level group speaker keys that moved into `groups`, with their new home. */
// 最上位から groups に移ったグループの発言者設定のキーと、その移動先。
const MOVED_GROUP_SPEAKER_KEYS: Record<string, string> = {
  groupSenderPolicy: 'groups["*"].senders',
  allowedGroupUsers: 'groups["*"].allowedUsers',
};

export { findCliEntryPath } from './cli-entry-path.js';

type WebhookEnvironment = Readonly<Record<string, string | undefined>>;

/**
 * Channel config is loaded from merged settings, which a trusted repository
 * contributes to, and the resolved values are sent as credentials to
 * repo-configured endpoints — so Qwen-internal secrets are never resolved
 * here. Throwing matches this module's contract for every other unusable
 * reference (unset, empty), instead of silently yielding a literal.
 */
// チャネル設定は信頼済みリポジトリの内容を含む統合済み設定から読み、解決した値をリポジトリ指定のエンドポイントへ認証情報として送る。
// そのため Qwen 内部の秘密情報はここで解決しない。
// 未設定や空の参照と同じく例外にし、解決できない値を黙ってリテラルとして返さない。
function assertNotInternalSecret(envName: string, reference: string): void {
  if (isInternalSecretEnvVar(envName)) {
    throw new Error(
      `Environment variable ${envName} is a Qwen-internal secret and is never resolved into channel configuration (referenced as ${reference})`,
    );
  }
}

// 【補足】値の "$VAR" 参照を環境変数の値に置き換える。
//   "$$abc" → "$abc"（先頭の $ を 1 つ外したリテラル）
//   "$TOKEN" → process.env.TOKEN の値（未設定・空・Qwen 内部の秘密情報なら例外）
//   それ以外 → そのまま
// env 引数はテスト時に差し替えられるよう既定値付きの引数になっている。
export function resolveEnvVars(
  value: string,
  env: WebhookEnvironment = process.env,
): string {
  if (value.startsWith('$$')) {
    return value.substring(1);
  }
  if (value.startsWith('$')) {
    const envName = value.substring(1);
    assertNotInternalSecret(envName, value);
    const envValue = env[envName];
    if (envValue === undefined) {
      throw new Error(
        `Environment variable ${envName} is not set (referenced as ${value})`,
      );
    }
    if (envValue === '') {
      throw new Error(
        `Environment variable ${envName} is empty (referenced as ${value})`,
      );
    }
    return envValue;
  }
  return value;
}

// 【補足】token / clientId / clientSecret のような任意の認証情報フィールドを読み、
// 未指定なら undefined、文字列なら環境変数展開した値を返す。文字列以外は設定ミスとして例外。
function resolveOptionalStringField(
  channelName: string,
  rawConfig: Record<string, unknown>,
  field: 'token' | 'clientId' | 'clientSecret',
  envResolution: EnvResolution,
): string | undefined {
  const value = rawConfig[field];
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(
      `Channel "${channelName}" field "${field}" must be a string.`,
    );
  }
  return resolveConfigEnvVar(value, envResolution);
}

/**
 * false: leave string values unchanged.
 * true: resolve $VAR references with the legacy generic not-set error.
 * 'available': resolve $VAR references with explicit unset vs empty errors.
 */
// false なら文字列をそのまま残す。
// true なら $VAR を展開し、値がなければ従来の一般的な未設定エラーにする。
// available なら $VAR を展開し、未設定と空の値で違うエラーを返す。
type EnvResolution = boolean | 'available';
const KNOWN_CREDENTIAL_FIELDS = new Set(['token', 'clientId', 'clientSecret']);

// 【補足】multiSession（デーモン管理モードで、所有者ごとに名前付きセッションの一覧を保持する機能。
// channel-base の types.ts 参照）と
// 同時に使えない設定項目を判定するための入力。parseChannelConfig と channel-settings-store.ts の
// 両方から同じ判定を使うために関数として切り出されている。
interface MultiSessionCompatibilityConfig {
  multiSession?: boolean;
  sessionRotation?: ChannelConfig['sessionRotation'];
  sessionScope: ChannelConfig['sessionScope'];
  groupHistoryLimit?: unknown;
  groups?: Record<string, unknown>;
  webhooks?: unknown;
}

// 【補足】multiSession が有効なときに矛盾する設定があれば、そのエラーメッセージを返す（問題なければ undefined）。
// 例外ではなく文字列を返すのは、呼び出し側（パーサー/設定ストア）がエラーの扱い方を選べるようにするため【推測】。
// 禁止される組み合わせ: sessionRotation、sessionScope が user 以外、0 以外の groupHistoryLimit（全体/グループ別）、webhooks。
export function multiSessionCompatibilityError(
  name: string,
  config: MultiSessionCompatibilityConfig,
): string | undefined {
  if (!config.multiSession) return undefined;
  if (config.sessionRotation) {
    return `Channel "${name}" cannot use sessionRotation when multiSession is enabled.`;
  }
  if (config.sessionScope !== 'user') {
    return `Channel "${name}" requires sessionScope "user" when multiSession is enabled.`;
  }
  if (
    typeof config.groupHistoryLimit === 'number' &&
    config.groupHistoryLimit !== 0
  ) {
    return `Channel "${name}" cannot use groupHistoryLimit when multiSession is enabled.`;
  }
  for (const [groupId, group] of Object.entries(config.groups ?? {})) {
    const groupHistoryLimit =
      group !== null && typeof group === 'object' && !Array.isArray(group)
        ? (group as Record<string, unknown>)['groupHistoryLimit']
        : undefined;
    if (typeof groupHistoryLimit === 'number' && groupHistoryLimit !== 0) {
      return `Channel "${name}" group "${groupId}" cannot use groupHistoryLimit when multiSession is enabled.`;
    }
  }
  if (config.webhooks !== undefined && config.webhooks !== null) {
    return `Channel "${name}" cannot use webhooks when multiSession is enabled.`;
  }
  return undefined;
}

// 【補足】sessionRotation（一定ターン数/経過時間でセッションを新しくする設定）を検証する。
// 例: { "maxTurns": 50, "maxAgeHours": 24 }。未知のキー・上限の未指定・正でない値はエラー。
// 戻り値は条件付きスプレッド（`...(cond ? {k: v} : {})`）で、指定されたキーだけを持つオブジェクトになる。
export function parseSessionRotationConfig(
  name: string,
  value: unknown,
): ChannelConfig['sessionRotation'] {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      `Channel "${name}" field "sessionRotation" must be an object.`,
    );
  }
  const rotation = value as Record<string, unknown>;
  if (
    Object.keys(rotation).some(
      (key) => !['maxTurns', 'maxAgeHours'].includes(key),
    )
  ) {
    throw new Error(
      `Channel "${name}" field "sessionRotation" has an unknown bound.`,
    );
  }
  const maxTurns = rotation['maxTurns'];
  const maxAgeHours = rotation['maxAgeHours'];
  if (maxTurns === undefined && maxAgeHours === undefined) {
    throw new Error(`Channel "${name}" field "sessionRotation" needs a bound.`);
  }
  if (
    maxTurns !== undefined &&
    (!Number.isSafeInteger(maxTurns) || Number(maxTurns) <= 0)
  ) {
    throw new Error(
      `Channel "${name}" field "sessionRotation.maxTurns" must be a positive integer.`,
    );
  }
  if (
    maxAgeHours !== undefined &&
    (typeof maxAgeHours !== 'number' ||
      !Number.isFinite(maxAgeHours) ||
      maxAgeHours <= 0)
  ) {
    throw new Error(
      `Channel "${name}" field "sessionRotation.maxAgeHours" must be a positive number.`,
    );
  }
  return {
    ...(maxTurns !== undefined ? { maxTurns: maxTurns as number } : {}),
    ...(maxAgeHours !== undefined
      ? { maxAgeHours: maxAgeHours as number }
      : {}),
  };
}

// 【補足】EnvResolution モードに応じて "$VAR" を展開する。'available' モードは start.ts / runtime.ts から
// 指定され、「未設定」と「空」を区別した、対処方法つきのエラーメッセージを出す。
// true（既定）は従来どおり resolveEnvVars に任せる。
function resolveConfigEnvVar(value: string, mode: EnvResolution): string {
  if (mode === false) return value;
  if (value.startsWith('$$')) return value.substring(1);
  if (mode === 'available' && value.startsWith('$')) {
    const envName = value.substring(1);
    assertNotInternalSecret(envName, value);
    const envValue = process.env[envName];
    if (envValue === undefined) {
      throw new Error(
        `Environment variable ${envName} is not set (referenced as ${value}). ` +
          'Set the variable or remove the $ prefix to use a literal value.',
      );
    }
    if (envValue === '') {
      throw new Error(
        `Environment variable ${envName} is empty (referenced as ${value})`,
      );
    }
    return envValue;
  }
  return resolveEnvVars(value);
}

/**
 * Validate identity/memoryScope shape at parse time. settings.json is
 * hand-edited; a malformed value would otherwise surface as an opaque
 * TypeError on the first prompt of every session instead of at startup.
 */
// 解析時に identity と memoryScope の形式を検証する。
// settings.json は手編集できるので、不正な値が各セッションの最初のプロンプトで分かりにくい TypeError を起こす前に、起動時に知らせる。
function parseObjectStringFields<Field extends string>(
  channelName: string,
  rawConfig: Record<string, unknown>,
  key: 'identity' | 'memoryScope',
  fields: readonly Field[],
): Record<string, string> | undefined {
  const value = rawConfig[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      `Channel "${channelName}" field "${key}" must be an object.`,
    );
  }
  const record = value as Record<string, unknown>;
  const result: Record<string, string> = {};
  for (const field of fields) {
    const fieldValue = record[field];
    if (fieldValue === undefined || fieldValue === null || fieldValue === '') {
      continue;
    }
    if (typeof fieldValue !== 'string') {
      throw new Error(
        `Channel "${channelName}" field "${key}.${field}" must be a string.`,
      );
    }
    result[field] = fieldValue;
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

// 【補足】messageRoutes（メッセージ先頭のプレフィックスに応じて、セッション最初のターンに与える指示を切り替える設定）を検証する。
// 例: { "messageRoutes": { "#review": "コードレビューとして答える" }, "defaultMessageRoute": "#review" }
// '__proto__' 等を禁止するのはプロトタイプ汚染（prototype pollution）対策。Object.hasOwn は
// 継承プロパティを無視した自前キーの判定（Java の Map.containsKey 相当）。
// multiSession との併用、存在しないルートを defaultMessageRoute に指定することはエラー。
export function parseMessageRoutingConfig(
  name: string,
  rawConfig: Record<string, unknown>,
): { messageRoutes?: Record<string, string>; defaultMessageRoute?: string } {
  const value = rawConfig['messageRoutes'];
  let messageRoutes: Record<string, string> | undefined;
  if (value !== undefined) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(
        `Channel "${name}" field "messageRoutes" must be an object.`,
      );
    }
    messageRoutes = {};
    for (const [rawPrefix, instructions] of Object.entries(value)) {
      const prefix = rawPrefix.trim();
      if (!prefix) {
        throw new Error(
          `Channel "${name}" field "messageRoutes" contains an empty prefix.`,
        );
      }
      if (['__proto__', 'constructor', 'prototype'].includes(prefix)) {
        throw new Error(
          `Channel "${name}" field "messageRoutes" contains a reserved prefix.`,
        );
      }
      if (typeof instructions !== 'string') {
        throw new Error(
          `Channel "${name}" field "messageRoutes.${prefix}" must be a string.`,
        );
      }
      if (Object.hasOwn(messageRoutes, prefix)) {
        throw new Error(
          `Channel "${name}" field "messageRoutes" contains duplicate prefix "${prefix}".`,
        );
      }
      messageRoutes[prefix] = instructions.trim();
    }
    if (Object.keys(messageRoutes).length === 0) {
      throw new Error(
        `Channel "${name}" field "messageRoutes" must not be empty.`,
      );
    }
    if (rawConfig['multiSession'] === true) {
      throw new Error(
        `Channel "${name}" cannot use "messageRoutes" with "multiSession".`,
      );
    }
  }
  const rawDefault = rawConfig['defaultMessageRoute'];
  let defaultMessageRoute: string | undefined;
  if (rawDefault !== undefined) {
    if (typeof rawDefault !== 'string' || !rawDefault.trim()) {
      throw new Error(
        `Channel "${name}" field "defaultMessageRoute" must be a non-empty string.`,
      );
    }
    defaultMessageRoute = rawDefault.trim();
    if (!Object.hasOwn(messageRoutes ?? {}, defaultMessageRoute)) {
      throw new Error(
        `Channel "${name}" field "defaultMessageRoute" must name a configured message route.`,
      );
    }
  }
  return { messageRoutes, defaultMessageRoute };
}

// 【補足】memoryScope（チャネルのメモリ保存範囲）を検証する。mode は現状 'metadata-only' のみ許可。
function parseMemoryScopeConfig(
  channelName: string,
  rawConfig: Record<string, unknown>,
): ChannelConfig['memoryScope'] {
  const parsed = parseObjectStringFields(
    channelName,
    rawConfig,
    'memoryScope',
    ['namespace', 'mode'] as const,
  );
  if (parsed?.['mode'] !== undefined && parsed['mode'] !== 'metadata-only') {
    throw new Error(
      `Channel "${channelName}" field "memoryScope.mode" must be "metadata-only".`,
    );
  }
  return parsed as ChannelConfig['memoryScope'];
}

// 【補足】以下の require*/optional* 系は webhooks 設定の各フィールドの型検証ヘルパー。
// path（例: "webhooks.sources.gh.targets.main.chatId"）はエラーメッセージで設定箇所を示すために使う。
function requireStringField(
  channelName: string,
  path: string,
  value: unknown,
): string {
  if (typeof value !== 'string' || value === '') {
    throw new Error(
      `Channel "${channelName}" field "${path}" must be a string.`,
    );
  }
  return value;
}

function optionalBooleanField(
  channelName: string,
  path: string,
  value: unknown,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new Error(
      `Channel "${channelName}" field "${path}" must be a boolean.`,
    );
  }
  return value;
}

function requireObjectField(
  channelName: string,
  path: string,
  value: unknown,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(
      `Channel "${channelName}" field "${path}" must be an object.`,
    );
  }
  return value as Record<string, unknown>;
}

// 【補足】webhook を受けたときにエージェントへメッセージを届ける宛先（どのチャット/送信者として扱うか）を解析する。
function parseWebhookTarget(
  channelName: string,
  path: string,
  raw: unknown,
): ChannelWebhookTargetConfig {
  const record = requireObjectField(channelName, path, raw);
  const target: ChannelWebhookTargetConfig = {
    chatId: requireStringField(channelName, `${path}.chatId`, record['chatId']),
    senderId: requireStringField(
      channelName,
      `${path}.senderId`,
      record['senderId'],
    ),
  };
  if (record['threadId'] !== undefined) {
    target.threadId = requireStringField(
      channelName,
      `${path}.threadId`,
      record['threadId'],
    );
  }
  const isGroup = optionalBooleanField(
    channelName,
    `${path}.isGroup`,
    record['isGroup'],
  );
  if (isGroup !== undefined) {
    target.isGroup = isGroup;
  }
  return target;
}

// 【補足】webhook の送信元 1 件分を解析する。署名検証用の秘密値は "secret"（値の直書き or $VAR）と
// "secretEnv"（環境変数名）のちょうど一方で指定させる（両方/どちらも無しはエラー）。空の秘密値も拒否する
// （空だと署名検証が実質無効になるため）。
function parseWebhookSource(
  channelName: string,
  path: string,
  raw: unknown,
  env: WebhookEnvironment,
): ChannelWebhookSourceConfig {
  const record = requireObjectField(channelName, path, raw);
  const rawTargets = requireObjectField(
    channelName,
    `${path}.targets`,
    record['targets'],
  );
  const targets: Record<string, ChannelWebhookTargetConfig> = {};
  for (const [targetRef, targetConfig] of Object.entries(rawTargets)) {
    targets[targetRef] = parseWebhookTarget(
      channelName,
      `${path}.targets.${targetRef}`,
      targetConfig,
    );
  }

  const hasSecret = record['secret'] !== undefined && record['secret'] !== null;
  const hasSecretEnv =
    record['secretEnv'] !== undefined && record['secretEnv'] !== null;
  if (hasSecret === hasSecretEnv) {
    throw new Error(
      `Channel "${channelName}" field "${path}" must define exactly one of "secret" or "secretEnv".`,
    );
  }

  const secret = hasSecret
    ? resolveEnvVars(
        requireStringField(channelName, `${path}.secret`, record['secret']),
        env,
      )
    : resolveWebhookSecretEnv(
        channelName,
        path,
        requireStringField(
          channelName,
          `${path}.secretEnv`,
          record['secretEnv'],
        ),
        env,
      );
  if (secret.length === 0) {
    throw new Error(
      `Channel "${channelName}" field "${path}" webhook secret must be non-empty.`,
    );
  }

  return { secret, targets };
}

// 【補足】secretEnv の環境変数名（"$" 付きでも可）を検証し、その値を返す。
function resolveWebhookSecretEnv(
  channelName: string,
  path: string,
  secretEnv: string,
  env: WebhookEnvironment,
): string {
  const envName = secretEnv.startsWith('$')
    ? secretEnv.substring(1)
    : secretEnv;
  if (!ENV_VAR_NAME_PATTERN.test(envName)) {
    throw new Error(
      `Channel "${channelName}" field "${path}.secretEnv" must be an environment variable name or $-prefixed reference.`,
    );
  }
  assertNotInternalSecret(envName, `${path}.secretEnv`);
  const envValue = env[envName];
  if (envValue === undefined) {
    throw new Error(
      `Channel "${channelName}" field "${path}.secretEnv" references an unset environment variable.`,
    );
  }
  if (envValue === '') {
    throw new Error(
      `Channel "${channelName}" field "${path}.secretEnv" references an empty environment variable.`,
    );
  }
  return envValue;
}

function parseWebhookConfig(
  channelName: string,
  rawConfig: Record<string, unknown>,
  env: WebhookEnvironment = process.env,
): ChannelWebhookConfig | undefined {
  const raw = rawConfig['webhooks'];
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const record = requireObjectField(channelName, 'webhooks', raw);
  const rawSources = requireObjectField(
    channelName,
    'webhooks.sources',
    record['sources'],
  );
  const sources: Record<string, ChannelWebhookSourceConfig> = {};
  for (const [source, sourceConfig] of Object.entries(rawSources)) {
    sources[source] = parseWebhookSource(
      channelName,
      `webhooks.sources.${source}`,
      sourceConfig,
      env,
    );
  }
  return { sources };
}

// 【補足】approvalMode（ツール実行の承認モード。core の APPROVAL_MODES と同じ値: plan / default / auto-edit / auto / yolo）を検証する。
function parseApprovalModeConfig(
  channelName: string,
  rawConfig: Record<string, unknown>,
): string | undefined {
  const approvalMode = rawConfig['approvalMode'];
  if (approvalMode === undefined || approvalMode === null) {
    return undefined;
  }
  if (
    typeof approvalMode !== 'string' ||
    !CHANNEL_APPROVAL_MODES.has(approvalMode)
  ) {
    throw new Error(
      `Channel "${channelName}" field "approvalMode" must be one of: ${[
        ...CHANNEL_APPROVAL_MODES,
      ].join(', ')}.`,
    );
  }
  return approvalMode;
}

function parseUserIdList(
  channelName: string,
  field: string,
  value: unknown,
): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(
      `Channel "${channelName}" field "${field}" must be an array of user IDs.`,
    );
  }
  return value as string[];
}

/**
 * `groups` is otherwise passed through as written; the speaker keys are
 * checked here so an unknown value fails at startup instead of widening access.
 */
// groups の他の内容は記述どおりに渡す。
// 発言者のキーはここで検証し、未知の値によって利用範囲を広げず、起動時にエラーにする。
function parseGroups(
  channelName: string,
  rawConfig: Record<string, unknown>,
): ChannelConfig['groups'] {
  for (const [key, newHome] of Object.entries(MOVED_GROUP_SPEAKER_KEYS)) {
    if (rawConfig[key] !== undefined) {
      throw new Error(
        `Channel "${channelName}" field "${key}" moved to ${newHome}.`,
      );
    }
  }
  const groups = (rawConfig['groups'] as ChannelConfig['groups']) || {};
  for (const [groupId, group] of Object.entries(groups)) {
    if (typeof group !== 'object' || group === null) continue;
    const senders = (group as Record<string, unknown>)['senders'];
    if (
      senders !== undefined &&
      (typeof senders !== 'string' ||
        !GROUP_SENDER_POLICIES.has(senders as GroupSenderPolicy))
    ) {
      throw new Error(
        `Channel "${channelName}" field "groups.${groupId}.senders" must be one of: ${[
          ...GROUP_SENDER_POLICIES,
        ].join(', ')}.`,
      );
    }
    parseUserIdList(
      channelName,
      `groups.${groupId}.allowedUsers`,
      (group as Record<string, unknown>)['allowedUsers'],
    );
  }
  return groups;
}

// 【補足】webhooks 設定の厳格版（不正な送信元が 1 つでもあれば例外）。
export function parseChannelWebhookConfig(
  channelName: string,
  rawConfig: Record<string, unknown>,
  env: WebhookEnvironment = process.env,
): ChannelWebhookConfig | undefined {
  return parseWebhookConfig(channelName, rawConfig, env);
}

// 【補足】webhooks 設定の寛容版。不正な送信元はスキップして onSourceError で通知し、残りは有効にする。
// packages/cli/src/serve/server.ts（qwen serve）が使い、1 つの設定ミスでデーモン全体の webhook が
// 止まらないようにしている。`onSourceError?.(...)` はコールバックが渡されたときだけ呼ぶ書き方。
export function parseChannelWebhookConfigLenient(
  channelName: string,
  rawConfig: Record<string, unknown>,
  onSourceError?: (source: string, error: unknown) => void,
  env: WebhookEnvironment = process.env,
): ChannelWebhookConfig | undefined {
  const raw = rawConfig['webhooks'];
  if (raw === undefined || raw === null) {
    return undefined;
  }
  const record = requireObjectField(channelName, 'webhooks', raw);
  const rawSources = requireObjectField(
    channelName,
    'webhooks.sources',
    record['sources'],
  );
  const sources: Record<string, ChannelWebhookSourceConfig> = {};
  for (const [source, sourceConfig] of Object.entries(rawSources)) {
    try {
      sources[source] = parseWebhookSource(
        channelName,
        `webhooks.sources.${source}`,
        sourceConfig,
        env,
      );
    } catch (error) {
      onSourceError?.(source, error);
    }
  }
  return { sources };
}

/**
 * The session scope a channel runs with: an explicit config value wins, then
 * multiSession forces 'user' (per-sender sessions are the only shape it
 * supports, so a plugin's group-shared default must not be applied over it),
 * then the plugin default, then 'user'.
 *
 * The parser and the settings store must resolve this identically: when the
 * store resolved a plugin default that the parser had overridden for
 * multiSession, an existing channel ran under one scope and every later save
 * of it was rejected by the compatibility check.
 */
// チャネルのセッションスコープは、まず明示設定、次に multiSession が強制する user、プラグインの既定値、最後に user の順で決める。
// multiSession は送信者別セッションにだけ対応するため、グループ共有のプラグイン既定値で上書きできない。
// この順序はパーサーと設定ストアで共通にする。
// 以前はパーサーが multiSession 用に置き換えた値をストアがプラグイン既定値に戻し、チャネルは動くのに後の保存が毎回互換性チェックで拒否されていた。
export function effectiveSessionScope(
  rawConfig: Record<string, unknown>,
  multiSession: boolean | undefined,
  plugin: { defaultSessionScope?: ChannelConfig['sessionScope'] },
): ChannelConfig['sessionScope'] {
  return (
    (rawConfig['sessionScope'] as ChannelConfig['sessionScope']) ||
    (multiSession ? 'user' : plugin.defaultSessionScope) ||
    'user'
  );
}

// 【補足】チャネル設定 1 件を検証・正規化するメイン関数。処理の流れ:
//   1. type からチャネルプラグインを取得（channel-registry.ts の getPlugin。未知の type はエラー）
//   2. プラグインの必須フィールドを検証し、文字列なら環境変数を展開
//   3. token / clientId / clientSecret と各種 boolean フラグを検証
//   4. セッションスコープ・ローテーション・groups・webhooks を解析し、multiSession との互換性を確認
//   5. 既定値を補って ChannelConfig を返す。privatePolicy は channel-base の resolvePrivatePolicy で
//      privatePolicy > dmPolicy='disabled' > senderPolicy > 'allowlist' の順に決まり、groupPolicy の既定は 'disabled'。
//      つまり DM もグループも既定では「知らない人のメッセージは受け付けない」安全側に倒している。
//      （senderPolicy='allowlist' と dmPolicy='open' の既定値も補うが、これらは非推奨の旧フィールド）
// async なのはプラグインを動的 import で遅延読み込みするため。
// 戻り値型 `ChannelConfig & Record<string, unknown>` は交差型（intersection type）で、
// 既知のフィールドに加えプラグイン固有の任意フィールドも保持することを表す。
export async function parseChannelConfig(
  name: string,
  rawConfig: Record<string, unknown>,
  defaultCwd: string = process.cwd(),
  options: { resolveEnvVars?: EnvResolution } = {},
): Promise<ChannelConfig & Record<string, unknown>> {
  if (!rawConfig['type']) {
    throw new Error(`Channel "${name}" is missing required field "type".`);
  }

  const channelType = rawConfig['type'] as string;
  const plugin = await getPlugin(channelType);
  if (!plugin) {
    const types = await supportedTypes();
    throw new Error(
      `Channel type "${channelType}" is not supported. Available: ${types.join(', ')}`,
    );
  }

  const resolvedRawConfig = { ...rawConfig };
  const outputMode = parseChannelOutputMode(
    name,
    rawConfig['outputMode'],
    plugin.supportsOutputMode === true,
  );
  const envResolution = options.resolveEnvVars ?? true;
  const resolvedPluginFields = new Set<string>();

  // Validate plugin-required fields
  // プラグインが必須とするフィールドを検証する。
  for (const field of plugin.requiredConfigFields ?? []) {
    const value = rawConfig[field];
    if (value === undefined || value === null || value === '') {
      throw new Error(
        `Channel "${name}" (${channelType}) requires "${field}".`,
      );
    }
    if (typeof value === 'string' && !KNOWN_CREDENTIAL_FIELDS.has(field)) {
      resolvedRawConfig[field] = resolveConfigEnvVar(value, envResolution);
      resolvedPluginFields.add(field);
    }
  }
  for (const field of plugin.envResolvableConfigFields ?? []) {
    if (resolvedPluginFields.has(field)) continue;
    const value = rawConfig[field];
    if (typeof value === 'string' && value !== '') {
      resolvedRawConfig[field] = resolveConfigEnvVar(value, envResolution);
    }
  }

  // Resolve env vars for known credential fields
  // 既知の認証情報フィールドにある環境変数を展開する。
  const token =
    resolveOptionalStringField(name, rawConfig, 'token', envResolution) ?? '';
  const clientId = resolveOptionalStringField(
    name,
    rawConfig,
    'clientId',
    envResolution,
  );
  const clientSecret = resolveOptionalStringField(
    name,
    rawConfig,
    'clientSecret',
    envResolution,
  );
  const multiSession = optionalBooleanField(
    name,
    'multiSession',
    rawConfig['multiSession'],
  );
  // QQ's opt-in purge of legacy session routes. Validated like multiSession so
  // a stringified "true" cannot silently leave the purge off.
  // QQ で以前のセッション経路を明示的に消去するための設定。
  // multiSession と同じように検証し、文字列の "true" が消去を黙って無効にするのを防ぐ。
  const purgeLegacySessions = optionalBooleanField(
    name,
    'purgeLegacySessions',
    rawConfig['purgeLegacySessions'],
  );
  // Validated like multiSession so a stringified "true" cannot silently leave
  // bot-message forwarding off.
  // multiSession と同じように検証し、文字列の "true" がボットメッセージの転送を黙って無効にするのを防ぐ。
  const forwardBotMessages = optionalBooleanField(
    name,
    'forwardBotMessages',
    rawConfig['forwardBotMessages'],
  );
  const configuredSessionScope = effectiveSessionScope(
    rawConfig,
    multiSession,
    plugin,
  );
  const sessionRotation = parseSessionRotationConfig(
    name,
    rawConfig['sessionRotation'],
  );
  const groups = parseGroups(name, rawConfig);
  const webhooks = parseWebhookConfig(name, rawConfig);

  const multiSessionError = multiSessionCompatibilityError(name, {
    multiSession,
    sessionRotation,
    sessionScope: configuredSessionScope,
    groupHistoryLimit: rawConfig['groupHistoryLimit'],
    groups,
    webhooks,
  });
  if (multiSessionError) throw new Error(multiSessionError);

  // 【補足】先頭の `...resolvedRawConfig` で生の設定（プラグイン固有フィールド含む）を全部コピーし、
  // 後続のキーで検証・正規化済みの値に上書きしている（スプレッドは後に書いたキーが勝つ）。
  return {
    ...resolvedRawConfig,
    type: channelType,
    token,
    clientId,
    clientSecret,
    privatePolicy: resolvePrivatePolicy(rawConfig),
    senderPolicy:
      (rawConfig['senderPolicy'] as ChannelConfig['senderPolicy']) ||
      'allowlist',
    allowedUsers: (rawConfig['allowedUsers'] as string[]) || [],
    sessionScope: configuredSessionScope,
    multiSession,
    purgeLegacySessions,
    forwardBotMessages,
    sessionRotation,
    cwd: resolveChannelCwd(rawConfig['cwd'] as string | undefined, defaultCwd),
    approvalMode: parseApprovalModeConfig(name, rawConfig),
    instructions: rawConfig['instructions'] as string | undefined,
    ...parseMessageRoutingConfig(name, rawConfig),
    identity: parseObjectStringFields(name, rawConfig, 'identity', [
      'id',
      'displayName',
      'description',
    ] as const) as ChannelConfig['identity'],
    memoryScope: parseMemoryScopeConfig(name, rawConfig),
    model: rawConfig['model'] as string | undefined,
    outputMode,
    groupPolicy:
      (rawConfig['groupPolicy'] as ChannelConfig['groupPolicy']) || 'disabled',
    dmPolicy: (rawConfig['dmPolicy'] as ChannelConfig['dmPolicy']) || 'open',
    operators: parseUserIdList(name, 'operators', rawConfig['operators']),
    groups,
    webhooks,
  };
}
