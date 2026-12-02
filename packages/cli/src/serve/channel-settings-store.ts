/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ChannelConfigFieldDescriptor } from '@qwen-code/channel-base';
import {
  CHANNEL_OUTPUT_MODE_FIELD,
  parseChannelOutputMode,
} from '@qwen-code/channel-base';
import {
  getPlugin,
  UNSAFE_OBJECT_KEYS,
} from '../commands/channel/channel-registry.js';
import {
  effectiveSessionScope,
  multiSessionCompatibilityError,
  parseMessageRoutingConfig,
  parseSessionRotationConfig,
} from '../commands/channel/config-utils.js';
import {
  loadSettings,
  saveSettings,
  type SettingsFile,
} from '../config/settings.js';

// 【補足】このファイルの役割: ワークスペースの settings.json にあるチャネル設定
// （`channels.<name>` と、起動時に自動復元するチャネル名一覧 `serve.channels`）を、
// Web UI / 管理 API から安全に読み書きするためのストア（WorkspaceChannelSettingsStore）。
// 主な呼び出し元:
//   - channel-management-service.ts（upsert / remove / setStartupNames を、変更レーンで直列化して呼ぶ）
//   - routes/workspace-channel-management.ts（HTTP 入力の secrets を assertValidChannelSecretUpdates で事前検証）
// 設計上の要点:
//   1. 楽観的排他制御（optimistic concurrency）: snapshot の revision（内容の SHA-256）を
//      クライアントが expectedRevision として送り返し、不一致なら conflict エラーにする。
//   2. 秘密情報（secret）は値を直接受け取らず、preserve / replace / clear の操作で更新する
//      （GET で秘密の値を返さずに済み、編集画面から誤って上書きすることもない）。
//   3. `$VAR` 形式の環境変数参照を保存時に実値へ置き換えてしまわない（平文の秘密がディスクに残るのを防ぐ）。
//   4. プラグインの管理メタデータ（management.fields）に基づく検証と、`__proto__` 等の危険キー拒否。
//
// 【補足】秘密フィールドの更新操作。判別可能ユニオン（discriminated union）で、
// operation の値によって value の有無が型レベルで決まる:
//   preserve = 現在値を維持 / replace = value で置換 / clear = 削除
export type ChannelSecretUpdate =
  | { operation: 'preserve' }
  | { operation: 'replace'; value: string }
  | { operation: 'clear' };

// 【補足】ある時点のチャネル設定のスナップショット。revision は変更検知用のハッシュ、
// channels は環境変数解決済みの設定、startupNames は `serve.channels` の内容。
export interface ChannelSettingsSnapshot {
  revision: string;
  channels: Record<string, Record<string, unknown>>;
  startupNames: string[];
}

// 【補足】すべての変更操作に必須の楽観ロック用リビジョン。
export interface ChannelSettingsMutationOptions {
  expectedRevision: string;
}

// 【補足】追加・更新（upsert）時の入力。config は type を必須とする任意のオブジェクト
// （`Record<...> & { type: string }` は交差型 intersection type）。secrets は秘密フィールドごとの更新操作。
export interface ChannelSettingsUpsertOptions
  extends ChannelSettingsMutationOptions {
  config: Record<string, unknown> & { type: string };
  secrets?: Record<string, ChannelSecretUpdate>;
}

// 【補足】設定操作のエラー。code（例: channel_settings_conflict / _invalid_config / _invalid_secret /
// _invalid_name / _unmanageable）は上位の管理サービス・ルートで HTTP ステータスへ変換される。
export class ChannelSettingsError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ChannelSettingsError';
  }
}

// 【補足】channels と startupNames を JSON 化して SHA-256 を取り、リビジョン文字列にする。
// 内容が同じなら同じ値になるため、バージョン番号を別途保存しなくても変更を検知できる。
function revisionOf(
  channels: unknown,
  startupNames: readonly string[],
): string {
  return createHash('sha256')
    .update(JSON.stringify({ channels, startupNames }))
    .digest('hex');
}

// 【補足】1 つの秘密フィールドに更新操作を適用した結果の値を返す（undefined は「削除」）。
function applySecretUpdate(
  current: unknown,
  update: ChannelSecretUpdate,
): unknown {
  validateSecretUpdate(update);
  if (update.operation === 'preserve') return current;
  if (update.operation === 'clear') return undefined;
  if (typeof update.value !== 'string' || update.value.length === 0) {
    throw invalidSecret('Secret replacements must be non-empty strings.');
  }
  return update.value;
}

function invalidSecret(message: string): ChannelSettingsError {
  return new ChannelSettingsError('channel_settings_invalid_secret', message);
}

function invalidConfig(message: string): ChannelSettingsError {
  return new ChannelSettingsError('channel_settings_invalid_config', message);
}

// 【補足】チャネル名が `__proto__` / `constructor` / `prototype` でないことを確認する。
// これらをオブジェクトのキーとして代入するとプロトタイプ汚染（prototype pollution）につながる。
function assertSafeChannelName(name: string): void {
  if (UNSAFE_OBJECT_KEYS.has(name)) {
    throw new ChannelSettingsError(
      'channel_settings_invalid_name',
      `Channel name ${JSON.stringify(name)} is not allowed.`,
    );
  }
}

// 【補足】追加・更新時はさらに `all` を禁止する。`serve.channels` の `all` は
// 「全チャネルを起動」を意味する予約語なので、同名のチャネルがあると曖昧になる。
function assertUpsertChannelName(name: string): void {
  assertSafeChannelName(name);
  if (isAllStartupName(name)) {
    throw new ChannelSettingsError(
      'channel_settings_invalid_name',
      `Channel name ${JSON.stringify(name)} is reserved for startup selection.`,
    );
  }
}

function isAllStartupName(name: string): boolean {
  return name.trim() === 'all';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 【補足】値が `$VAR_NAME` 形式の環境変数参照かを判定する（settings ローダーが読み込み時に実値へ解決する）。
function isEnvironmentReference(value: string): boolean {
  return /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

// 【補足】value が、許可されたキーだけを持ち値がすべて文字列のオブジェクトであることを検証する。
function assertStringRecord(
  key: string,
  value: unknown,
  allowedKeys: ReadonlySet<string>,
): void {
  if (!isRecord(value)) {
    throw invalidConfig(`Channel field "${key}" must be an object.`);
  }
  for (const [nestedKey, nestedValue] of Object.entries(value)) {
    if (!allowedKeys.has(nestedKey) || typeof nestedValue !== 'string') {
      throw invalidConfig(`Channel field "${key}.${nestedKey}" is invalid.`);
    }
  }
}

// 【補足】プラグイン固有ではなく全チャネル共通のフィールド（ポリシー、セッション設定、groups 等）を検証する。
// 戻り値: true = 共通フィールドとして検証済み / false = 共通フィールドではない（呼び出し元で別扱い）。
// 不正なら invalidConfig を投げる。previous は保存済みの値で、「旧ルールでは有効だった値が
// 未変更のまま再送された」場合に新ルールで弾かないための比較に使う。
// channelType はグループキーの大文字小文字を同一視するプラットフォームかの判定に使う。
function assertSharedField(
  key: string,
  value: unknown,
  previous?: unknown,
  channelType?: unknown,
): boolean {
  // 【補足】ルーティング設定は後段の parseMessageRoutingConfig() でまとめて検証するので、ここでは通す。
  if (key === 'messageRoutes' || key === 'defaultMessageRoute') {
    return true;
  }
  if (key === 'multiSession') {
    if (typeof value !== 'boolean') {
      throw invalidConfig(`Channel field "${key}" must be a boolean.`);
    }
    return true;
  }
  if (key === 'sessionRotation') {
    try {
      parseSessionRotationConfig('settings', value);
    } catch (error) {
      throw invalidConfig(
        error instanceof Error ? error.message : String(error),
      );
    }
    return true;
  }
  // 【補足】旧形式のフィールド。新しい場所（groups["*"] 配下）へ移ったことをエラーメッセージで案内する。
  if (key === 'groupSenderPolicy' || key === 'allowedGroupUsers') {
    throw invalidConfig(
      `Channel field "${key}" moved to groups["*"].${key === 'groupSenderPolicy' ? 'senders' : 'allowedUsers'}.`,
    );
  }
  const enumValues: Record<string, ReadonlySet<string>> = {
    privatePolicy: new Set(['disabled', 'allowlist', 'pairing', 'open']),
    senderPolicy: new Set(['allowlist', 'pairing', 'open']),
    dmPolicy: new Set(['open', 'disabled']),
    groupPolicy: new Set(['disabled', 'allowlist', 'pairing', 'open']),
    sessionScope: new Set(['user', 'thread', 'chat_thread', 'single']),
    dispatchMode: new Set(['steer', 'followup', 'collect', 'inject']),
  };
  if (Object.hasOwn(enumValues, key)) {
    if (typeof value !== 'string' || !enumValues[key]!.has(value)) {
      throw invalidConfig(`Channel field "${key}" has an invalid value.`);
    }
    return true;
  }
  if (['model', 'cwd', 'approvalMode', 'instructions'].includes(key)) {
    if (typeof value !== 'string') {
      throw invalidConfig(`Channel field "${key}" must be a string.`);
    }
    return true;
  }
  if (key === 'allowedUsers' || key === 'operators') {
    if (
      !Array.isArray(value) ||
      value.some((item) => typeof item !== 'string')
    ) {
      throw invalidConfig(`Channel field "${key}" must be a string array.`);
    }
    return true;
  }
  // 【補足】groups: グループ ID → グループ設定。各グループの既知キーを型検証し、未知キーは
  // 「保存済みの値と同じ」場合だけ許す（assertPreservedUnknownField）。
  if (key === 'groups') {
    if (!isRecord(value)) {
      if (
        containsUnsafeObjectKey(value) ||
        !isDeepStrictEqual(previous, value)
      ) {
        throw invalidConfig(`Channel field "${key}" must be an object.`);
      }
      return true;
    }
    const previousGroups = isRecord(previous) ? previous : {};
    for (const [groupId, groupConfig] of Object.entries(value)) {
      if (UNSAFE_OBJECT_KEYS.has(groupId) || !isRecord(groupConfig)) {
        throw invalidConfig(`Channel field "${key}.${groupId}" is invalid.`);
      }
      let previousGroup = isRecord(previousGroups[groupId])
        ? previousGroups[groupId]
        : undefined;
      // Only the GitHub and GitLab adapters fold group-key case
      // (normalizeGroupId); the other platforms treat case-variant keys as
      // distinct groups, so the fallback must not borrow tolerance across them.
      // グループキーの大文字小文字を畳み込む（normalizeGroupId）のは GitHub と GitLab のアダプターだけ。
      // 他のプラットフォームは大文字小文字違いのキーを別グループとして扱うため、
      // フォールバックでそれらの間の「未変更値の許容」を流用してはならない。
      const foldsGroupKeyCase =
        channelType === 'github' || channelType === 'gitlab';
      if (previousGroup === undefined && foldsGroupKeyCase) {
        // A repository-only editor normalizes group-key case on save, so the
        // entry may arrive under a different spelling than it was stored.
        // Follow it across the case rewrite so the unchanged-value tolerance
        // below is not lost, mirroring GroupGate's exact-then-normalized
        // lookup. The exact spelling above always wins.
        // リポジトリ専用エディタは保存時にグループキーの大文字小文字を正規化するので、
        // 保存時とは異なる綴りで届くことがある。大文字小文字の書き換えをまたいで保存済みの
        // エントリを辿り、下の「未変更値の許容」が失われないようにする（GroupGate の
        // 「完全一致 → 正規化後一致」の検索順と同じ）。上の完全一致の綴りが常に優先される。
        const normalizedId = groupId.toLowerCase();
        for (const [storedId, storedConfig] of Object.entries(previousGroups)) {
          if (
            storedId.toLowerCase() === normalizedId &&
            isRecord(storedConfig)
          ) {
            previousGroup = storedConfig;
            break;
          }
        }
      }
      const previousGroupRecord = previousGroup ?? {};
      for (const [nestedKey, nestedValue] of Object.entries(groupConfig)) {
        const known = [
          'requireMention',
          'dispatchMode',
          'groupHistoryLimit',
          'senders',
          'allowedUsers',
        ].includes(nestedKey);
        const valid =
          (nestedKey === 'requireMention' &&
            typeof nestedValue === 'boolean') ||
          (nestedKey === 'dispatchMode' &&
            typeof nestedValue === 'string' &&
            ['collect', 'steer', 'followup', 'inject'].includes(nestedValue)) ||
          (nestedKey === 'groupHistoryLimit' &&
            typeof nestedValue === 'number' &&
            Number.isFinite(nestedValue)) ||
          (nestedKey === 'senders' &&
            typeof nestedValue === 'string' &&
            ['open', 'allowlist'].includes(nestedValue)) ||
          (nestedKey === 'allowedUsers' &&
            Array.isArray(nestedValue) &&
            nestedValue.every((item) => typeof item === 'string'));
        // 【補足】既知キーで値が不正でも、保存済みの値と完全に同じ（未変更の再送）なら許す。
        // ただし senders は除外（アクセス制御に関わるため常に厳格に検証する）。
        if (
          known &&
          !valid &&
          !(
            nestedKey !== 'senders' &&
            Object.hasOwn(previousGroupRecord, nestedKey) &&
            isDeepStrictEqual(previousGroupRecord[nestedKey], nestedValue) &&
            !containsUnsafeObjectKey(nestedValue)
          )
        ) {
          throw invalidConfig(
            `Channel field "${key}.${groupId}.${nestedKey}" is invalid.`,
          );
        }
        if (!known) {
          assertPreservedUnknownField(
            `${key}.${groupId}`,
            nestedKey,
            nestedValue,
            previousGroupRecord,
          );
        }
      }
    }
    return true;
  }
  if (key === 'groupHistoryLimit') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw invalidConfig(`Channel field "${key}" must be a number.`);
    }
    return true;
  }
  if (key === 'identity') {
    assertStringRecord(
      key,
      value,
      new Set(['id', 'displayName', 'description']),
    );
    return true;
  }
  if (key === 'memoryScope') {
    if (!isRecord(value)) {
      throw invalidConfig(`Channel field "${key}" must be an object.`);
    }
    for (const [nestedKey, nestedValue] of Object.entries(value)) {
      const valid =
        (nestedKey === 'namespace' && typeof nestedValue === 'string') ||
        (nestedKey === 'mode' && nestedValue === 'metadata-only');
      if (!valid) {
        throw invalidConfig(`Channel field "${key}.${nestedKey}" is invalid.`);
      }
    }
    return true;
  }
  return false;
}

// 【補足】配列・オブジェクトを再帰的に辿り、どこかに危険キー（__proto__ 等）が含まれるかを判定する。
function containsUnsafeObjectKey(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some((item) => containsUnsafeObjectKey(item));
  }
  if (!isRecord(value)) return false;
  return Object.entries(value).some(
    ([key, nested]) =>
      UNSAFE_OBJECT_KEYS.has(key) || containsUnsafeObjectKey(nested),
  );
}

// 【補足】プラグインが宣言したフィールド記述子（descriptor: kind / required / minimum / options 等）に
// 従って 1 つの値を検証する。kind === 'object' のときは properties ごとに再帰する。
// path はエラーメッセージ用のドット区切りパス（例: "foo.bar"）。`path = field.key` は
// デフォルト引数（Java にはない構文で、省略時に他の引数を使った式で初期化できる）。
function assertDescriptorValue(
  field: ChannelConfigFieldDescriptor,
  value: unknown,
  path = field.key,
  previous?: unknown,
): void {
  if (field.kind === 'object') {
    // The web editor cannot edit object fields and re-sends the stored value
    // verbatim on every save; an unchanged stored object keeps its values even
    // if a newer rule would reject them. Reserved keys stay rejected.
    // Web エディタはオブジェクト型フィールドを編集できず、保存のたびに保存済みの値をそのまま再送してくる。
    // 保存済みのオブジェクトが未変更なら、より新しいルールで弾かれる値であっても保持する。
    // ただし予約キー（__proto__ 等）は引き続き拒否する。
    if (isDeepStrictEqual(previous, value) && !containsUnsafeObjectKey(value)) {
      return;
    }
    if (!isRecord(value)) {
      throw invalidConfig(`Channel field "${path}" has an invalid value.`);
    }
    const previousRecord = isRecord(previous) ? previous : {};
    const properties = new Map(
      field.properties.map((property) => [property.key, property]),
    );
    for (const [key, nestedValue] of Object.entries(value)) {
      const property = properties.get(key);
      if (!property) {
        assertPreservedUnknownField(path, key, nestedValue, previousRecord);
        continue;
      }
      assertDescriptorValue(
        property,
        nestedValue,
        `${path}.${key}`,
        Object.hasOwn(previousRecord, key) ? previousRecord[key] : undefined,
      );
    }
    assertRequiredFields(field.properties, value, path);
    return;
  }
  // 【補足】`$VAR` 参照は、記述子が envResolvable を宣言したフィールドでしか許可しない。
  const invalidEnvironment =
    typeof value === 'string' &&
    isEnvironmentReference(value) &&
    !field.envResolvable;
  if (invalidEnvironment) {
    throw invalidConfig(
      `Channel field "${path}" does not support environment references.`,
    );
  }
  const valid =
    ((field.kind === 'string' || field.kind === 'secret') &&
      typeof value === 'string' &&
      value.length > 0) ||
    (field.kind === 'boolean' && typeof value === 'boolean') ||
    (field.kind === 'number' &&
      typeof value === 'number' &&
      Number.isFinite(value) &&
      (((field.exclusiveMinimum === undefined ||
        value > field.exclusiveMinimum) &&
        (field.minimum === undefined || value >= field.minimum) &&
        (field.maximum === undefined || value <= field.maximum)) ||
        // A newly declared bound must not strand an unrelated edit: the editor
        // re-sends the stored number verbatim, and the runtime already tolerates
        // it (a non-positive poll interval falls back to the default). Only the
        // range is forgiven — a wrong type is still rejected, unchanged or not.
        // 新たに宣言された範囲制約によって無関係な編集が保存できなくなってはならない: エディタは
        // 保存済みの数値をそのまま再送し、ランタイムもすでにその値を許容している（正でないポーリング間隔は
        // 既定値にフォールバックする）。許すのは範囲だけ — 型が違えば、未変更かどうかに関係なく拒否する。
        isDeepStrictEqual(previous, value))) ||
    (field.kind === 'enum' &&
      typeof value === 'string' &&
      (field.options?.some((option) => option.value === value) === true ||
        // Same forgiveness as the number branch above: a channel that narrows
        // its own option list must not strand an unrelated edit. The editor
        // re-sends the stored value verbatim and the runtime already tolerates
        // it. Only the option set is forgiven — a non-string still fails.
        // 上の数値分岐と同じ救済措置: 選択肢リストを狭めたチャネルで、無関係な編集が保存できなくなっては
        // ならない。エディタは保存済みの値をそのまま再送し、ランタイムもそれを許容している。
        // 許すのは選択肢集合だけ — 文字列でなければ引き続き失敗する。
        isDeepStrictEqual(previous, value))) ||
    (field.kind === 'string-list' &&
      Array.isArray(value) &&
      value.every((item) => typeof item === 'string')) ||
    (field.kind === 'record' &&
      isRecord(value) &&
      Object.values(value).every((v) => typeof v === 'string') &&
      !containsUnsafeObjectKey(value));
  if (!valid) {
    throw invalidConfig(`Channel field "${path}" has an invalid value.`);
  }
}

// 【補足】required な記述子について値が存在する（undefined / null / 空文字でない）ことを確認する。
function assertRequiredFields(
  fields: ReadonlyArray<Pick<ChannelConfigFieldDescriptor, 'key' | 'required'>>,
  values: Record<string, unknown>,
  path?: string,
): void {
  for (const field of fields) {
    if (!field.required) continue;
    const value = Object.hasOwn(values, field.key)
      ? values[field.key]
      : undefined;
    if (value === undefined || value === null || value === '') {
      const fieldPath = path ? `${path}.${field.key}` : field.key;
      throw invalidConfig(`Channel field "${fieldPath}" is required.`);
    }
  }
}

// 【補足】記述子にも共通フィールドにもない「未知のフィールド」を検証する。管理 API からは新しい
// 未知フィールドを追加・変更できず、手書きで保存済みの値がそのまま再送された場合だけ許す
// （ユーザーが settings.json に直接書いた設定を、Web UI での保存が消さないようにするため）。
function assertPreservedUnknownField(
  path: string | undefined,
  key: string,
  value: unknown,
  previous: Record<string, unknown>,
): void {
  const fieldPath = path ? `${path}.${key}` : key;
  if (UNSAFE_OBJECT_KEYS.has(key)) {
    throw invalidConfig(`Channel field "${fieldPath}" is not manageable.`);
  }
  if (containsUnsafeObjectKey(value)) {
    throw invalidConfig(
      `Channel field "${fieldPath}" cannot use a reserved key.`,
    );
  }
  if (Object.hasOwn(previous, key) && isDeepStrictEqual(previous[key], value)) {
    return;
  }
  throw invalidConfig(`Channel field "${fieldPath}" is not manageable.`);
}

// 【補足】設定オブジェクト全体を検証する入口。各キーを
//   1. プラグイン記述子（assertDescriptorValue） → 2. 共通フィールド（assertSharedField）
//   → 3. 未知フィールド（assertPreservedUnknownField）
// の順に振り分け、最後に必須フィールドの有無を確認する。
function assertManagedConfig(
  config: Record<string, unknown>,
  previous: Record<string, unknown>,
  fields: readonly ChannelConfigFieldDescriptor[],
): void {
  const descriptorFields = new Map(fields.map((field) => [field.key, field]));
  for (const [key, value] of Object.entries(config)) {
    if (key === 'type') continue;
    const field = descriptorFields.get(key);
    if (field) {
      assertDescriptorValue(
        field,
        value,
        field.key,
        Object.hasOwn(previous, key) ? previous[key] : undefined,
      );
      continue;
    }
    if (
      assertSharedField(
        key,
        value,
        Object.hasOwn(previous, key) ? previous[key] : undefined,
        config['type'],
      )
    ) {
      continue;
    }
    assertPreservedUnknownField(undefined, key, value, previous);
  }
  assertRequiredFields(fields, config);
}

// 【補足】1 件の秘密更新操作の形を厳格に検証する。余分なキーがあれば不正とする。
// 戻り値型 `asserts update is ChannelSecretUpdate` はアサーション関数（assertion function）で、
// 例外を投げずに戻れば、以降 update がその型であるとコンパイラが扱う（Java にはない仕組み）。
function validateSecretUpdate(
  update: unknown,
): asserts update is ChannelSecretUpdate {
  if (!isRecord(update)) {
    throw invalidSecret('Secret updates must be objects.');
  }
  const operation = update['operation'];
  const keys = Object.keys(update).sort();
  const valid =
    ((operation === 'preserve' || operation === 'clear') &&
      keys.length === 1 &&
      keys[0] === 'operation') ||
    (operation === 'replace' &&
      keys.length === 2 &&
      keys[0] === 'operation' &&
      keys[1] === 'value' &&
      typeof update['value'] === 'string' &&
      update['value'].length > 0);
  if (!valid) {
    throw invalidSecret('Secret updates contain an invalid operation.');
  }
}

// 【補足】秘密更新操作のマップ全体を検証する。routes/workspace-channel-management.ts から
// HTTP 入力の早期検証として、また upsert() の冒頭からも呼ばれる。
export function assertValidChannelSecretUpdates(
  updates: unknown,
): asserts updates is Record<string, ChannelSecretUpdate> {
  if (!isRecord(updates)) {
    throw invalidSecret('Secret updates must be objects.');
  }
  for (const [key, update] of Object.entries(updates)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) {
      throw invalidSecret(`Secret update ${JSON.stringify(key)} is invalid.`);
    }
    validateSecretUpdate(update);
  }
}

/**
 * Resolve the settings scope that owns channel configs for a workspace.
 *
 * When the workspace directory is the user's home directory, the settings
 * loader disables the workspace scope and attributes the shared settings file
 * to the user scope. Reads and writes must resolve the same scope: otherwise a
 * redirected `QWEN_HOME` makes reads come from the user file while writes land
 * in `<workspace>/.qwen/settings.json`, a file no scope reads.
 *
 * 日本語
 * ワークスペースのチャネル設定を所有する設定スコープ（settings scope）を決定する。
 *
 * ワークスペースのディレクトリがユーザーのホームディレクトリそのものである場合、設定ローダーは
 * ワークスペーススコープを無効化し、共有される設定ファイルをユーザースコープのものとして扱う。
 * 読み取りと書き込みは同じスコープに解決されなければならない: そうでないと、`QWEN_HOME` を
 * 別の場所へ向けている場合に、読み取りはユーザーファイルから行われるのに書き込みは
 * `<workspace>/.qwen/settings.json`（どのスコープも読まないファイル）に入ってしまう。
 */
function channelSettingsScope(workspaceCwd: string): SettingsFile {
  const loaded = loadSettings(workspaceCwd, { skipLoadEnvironment: true });
  return loaded.workspaceSettingsActive ? loaded.workspace : loaded.user;
}

// 【補足】settings の `channels` 値から、値がオブジェクトであるチャネル設定だけを抽出した新しいマップを作る。
function channelRecordMap(
  value: unknown,
): Record<string, Record<string, unknown>> {
  const rawChannels = isRecord(value) ? value : {};
  const channels: Record<string, Record<string, unknown>> = {};
  for (const [name, config] of Object.entries(rawChannels)) {
    // A settings file keeps these keys as own keys through JSON.parse, and
    // assigning them here would set this map's prototype (`__proto__`) or list
    // a planted channel the read view never validated and hash it into the
    // revision (`constructor`/`prototype`). The write path already rejects
    // these names, so the read side skips the same set.
    // 設定ファイルでは、これらのキーも JSON.parse を経て自身のプロパティ（own key）として残る。
    // ここで代入すると、このマップのプロトタイプ（`__proto__`）を設定してしまったり、
    // 読み取り側で検証されていない仕込まれたチャネルを列挙してリビジョンのハッシュに含めてしまう
    // （`constructor`/`prototype`）。書き込み側はすでにこれらの名前を拒否しているので、読み取り側も同じ集合を飛ばす。
    if (UNSAFE_OBJECT_KEYS.has(name)) continue;
    if (isRecord(config)) channels[name] = config;
  }
  return channels;
}

// 【補足】値からスナップショットを作る。スプレッド構文でコピーして、呼び出し側が内部状態を変更できないようにする。
function snapshotFrom(values: {
  channels: Record<string, Record<string, unknown>>;
  startupNames: string[];
}): ChannelSettingsSnapshot {
  return {
    revision: revisionOf(values.channels, values.startupNames),
    channels: { ...values.channels },
    startupNames: [...values.startupNames],
  };
}

// 【補足】ディスクから現在の設定を読み込む。毎回 loadSettings し直すので、キャッシュはしない
// （他プロセスや手編集による変更もリビジョン比較で検知できる）。
// channels は環境変数解決済み（表示・検証用）、storedChannels はディスク上の生の形（書き込み用）。
function workspaceValues(workspaceCwd: string): {
  channels: Record<string, Record<string, unknown>>;
  storedChannels: Record<string, Record<string, unknown>>;
  startupNames: string[];
} {
  const scope = channelSettingsScope(workspaceCwd);
  const settings = scope.settings;
  const startupNames = Array.isArray(settings.serve?.channels)
    ? settings.serve.channels.filter(
        (name): name is string => typeof name === 'string',
      )
    : [];
  return {
    channels: channelRecordMap(settings.channels),
    // A save replaces the whole `channels` subtree, so the write set has to be
    // built from the stored form. `settings` is env-resolved: deriving the
    // write set from it rewrites every untouched channel's `$VAR` reference as
    // the resolved literal, materializing secrets in plaintext on disk.
    // 保存は `channels` サブツリー全体を置き換えるため、書き込み用の集合は保存されている形から
    // 組み立てる必要がある。`settings` は環境変数解決済みなので、そこから書き込み集合を作ると、
    // 触っていない全チャネルの `$VAR` 参照が解決後のリテラルに書き換わり、秘密情報が平文でディスクに残ってしまう。
    storedChannels: channelRecordMap(scope.originalSettings.channels),
    startupNames,
  };
}

// 【補足】1 つのワークスペースのチャネル設定を読み書きするストア。
// `private readonly workspaceCwd` はパラメータプロパティで、コンストラクタ引数がそのまま
// private final フィールドになる。状態はこのパスだけで、実データは毎回ディスクから読む。
// メソッドは並行実行の排他を自前では行わない。直列化は呼び出し元の channel-management-service.ts
// （inMutationLane）が担い、ここではリビジョン比較で他経路からの変更との競合を検知する。
export class WorkspaceChannelSettingsStore {
  constructor(private readonly workspaceCwd: string) {}

  snapshot(): ChannelSettingsSnapshot {
    return snapshotFrom(workspaceValues(this.workspaceCwd));
  }

  // 【補足】チャネル設定を追加または更新する。処理の流れ:
  //   1. 名前と秘密更新操作を検証し、プラグイン（チャネル種別）の管理メタデータを取得。
  //      management がないプラグインは安全に管理できないので拒否。
  //   2. 秘密フィールドが config に直接含まれていないこと（必ず secrets の操作経由）を確認。
  //   3. リビジョンを照合して現在値を取得（不一致なら conflict）。
  //   4. 秘密の更新を適用し、`$VAR` 参照を保存用に復元する情報（storedReferences）を集める。
  //   5. outputMode・フィールド・multiSession 互換性・ルーティング・プラグイン独自の相互検証を順に実施。
  //   6. ディスク上の生の channels に新しい設定（参照は復元）を差し込み、settings.json に保存。
  // 戻り値は保存後に読み直した新しいスナップショット。
  async upsert(
    name: string,
    options: ChannelSettingsUpsertOptions,
  ): Promise<ChannelSettingsSnapshot> {
    assertUpsertChannelName(name);
    const secretUpdates: unknown =
      options.secrets === undefined ? {} : options.secrets;
    assertValidChannelSecretUpdates(secretUpdates);
    const plugin = await getPlugin(options.config.type);
    if (!plugin?.management) {
      throw new ChannelSettingsError(
        'channel_settings_unmanageable',
        `Channel type "${options.config.type}" does not provide safe management metadata.`,
      );
    }
    const secretKeys = new Set(
      plugin.management.fields
        .filter((field) => field.kind === 'secret')
        .map((field) => field.key),
    );
    // Restoring a stored `$VAR` reference is only legal on a descriptor that
    // declares `envResolvable`: `assertDescriptorValue` rejects a bare reference
    // on any other field, and the restore below runs after that check, so
    // restoring one would persist a value the daemon refuses to read back.
    // 保存済みの `$VAR` 参照を復元してよいのは、`envResolvable` を宣言した記述子だけ:
    // `assertDescriptorValue` は他のフィールドでは裸の参照を拒否し、下の復元はその検証の後に走るため、
    // 復元してしまうとデーモンが読み戻しを拒む値を保存することになる。
    const envResolvableKeys = new Set(
      plugin.management.fields
        .filter((field) => field.envResolvable)
        .map((field) => field.key),
    );
    for (const key of Object.keys(secretUpdates)) {
      if (!secretKeys.has(key)) {
        throw invalidSecret(
          `Channel type "${options.config.type}" does not declare "${key}" as a secret.`,
        );
      }
    }
    for (const key of secretKeys) {
      if (Object.hasOwn(options.config, key)) {
        throw invalidSecret(
          `Secret "${key}" must use an explicit preserve, replace, or clear operation.`,
        );
      }
    }

    const { current, storedChannels } = this.assertRevision(
      options.expectedRevision,
    );
    const storedPrevious = current.channels[name] ?? {};
    // Decide the type match once, from the env-resolved stored config: a stored
    // `type` that is itself an environment reference never equals the resolved
    // type the request carries, so gating the stored-form lookup below on the
    // raw value would disagree with this gate, skip the restore, and persist
    // the resolved secret in plaintext. The gate itself has to stay — on a
    // genuine type change the previous type's stored secret must not carry over.
    // 種別（type）の一致判定は、環境変数解決済みの保存設定から 1 回だけ行う: 保存された `type` 自体が
    // 環境変数参照だと、リクエストが持つ解決済みの type とは一致しない。下の「保存形式の参照」を
    // 生の値で判定すると、この判定と食い違って復元がスキップされ、解決済みの秘密が平文で保存されてしまう。
    // 判定そのものは必要 — 本当に種別が変わった場合、前の種別の保存済み秘密を引き継いではならない。
    const hasPreviousOfType = storedPrevious['type'] === options.config.type;
    const previous = hasPreviousOfType ? storedPrevious : {};
    // The same config as it is stored on disk, without env resolution.
    // 同じ設定の、環境変数を解決していないディスク上の形。
    const storedOnDisk = storedChannels[name] ?? {};
    const previousOnDisk = hasPreviousOfType ? storedOnDisk : {};
    const nextConfig: Record<string, unknown> = { ...options.config };
    const storedReferences: Record<string, unknown> = {};
    for (const key of secretKeys) {
      const update = secretUpdates[key] ?? { operation: 'preserve' };
      const value = applySecretUpdate(previous[key], update);
      if (value !== undefined) nextConfig[key] = value;
      // Validation below runs against the resolved value; what gets persisted
      // keeps the stored reference, so preserving a secret does not bake the
      // resolved literal into the settings file. A field that does not declare
      // `envResolvable` is left out: a hand-written reference there is a value
      // this store's own validator rejects, and writing it back would make
      // every later upsert of the channel fail on a field the caller never sent.
      // 下の検証は解決済みの値に対して行うが、永続化するのは保存済みの参照の方なので、秘密を preserve しても
      // 解決後のリテラルが設定ファイルに焼き込まれない。`envResolvable` を宣言しないフィールドは除外する:
      // そこに手書きされた参照はこのストア自身の検証が拒否する値であり、書き戻すと以後そのチャネルの
      // upsert が、呼び出し側が送ってもいないフィールドのせいで毎回失敗するようになる。
      if (
        update.operation === 'preserve' &&
        previousOnDisk[key] !== undefined &&
        envResolvableKeys.has(key)
      ) {
        storedReferences[key] = previousOnDisk[key];
      }
    }
    // The same restore for the edited channel's non-secret environment
    // references. `GET channels` hands the editor the env-resolved snapshot, so
    // a client can only echo the resolved literal back; without this pass,
    // saving any unrelated field would replace the user's `$VAR` with that
    // literal for this channel while sibling channels keep theirs. Only a value
    // the client returned unchanged is restored, so a deliberate edit still
    // persists what was submitted.
    // 編集対象チャネルの、秘密でない環境変数参照についても同じ復元を行う。`GET channels` はエディタに
    // 環境変数解決済みのスナップショットを渡すので、クライアントは解決後のリテラルしか返せない。
    // この処理がないと、無関係なフィールドを保存しただけで、このチャネルだけユーザーの `$VAR` が
    // そのリテラルに置き換わってしまう（兄弟チャネルは参照のまま）。復元するのはクライアントが
    // 未変更で返した値だけなので、意図的な編集は送信どおりに保存される。
    for (const field of plugin.management.fields) {
      const key = field.key;
      if (!field.envResolvable || secretKeys.has(key)) continue;
      const onDisk = previousOnDisk[key];
      if (typeof onDisk !== 'string' || !isEnvironmentReference(onDisk)) {
        continue;
      }
      if (nextConfig[key] !== previous[key]) continue;
      storedReferences[key] = onDisk;
    }
    try {
      parseChannelOutputMode(
        name,
        nextConfig['outputMode'],
        plugin.supportsOutputMode === true,
      );
    } catch (error) {
      throw invalidConfig(
        error instanceof Error ? error.message : String(error),
      );
    }
    assertManagedConfig(
      nextConfig,
      previous,
      plugin.supportsOutputMode === true
        ? [...plugin.management.fields, CHANNEL_OUTPUT_MODE_FIELD]
        : plugin.management.fields,
    );
    const multiSessionError = multiSessionCompatibilityError(name, {
      multiSession: nextConfig['multiSession'] === true,
      sessionRotation: parseSessionRotationConfig(
        name,
        nextConfig['sessionRotation'],
      ),
      // Same resolution the parser uses, so an existing multiSession channel
      // with no stored scope is not re-scoped to the plugin default and
      // rejected on every save.
      // パーサーと同じ解決方法を使う。これにより、スコープを保存していない既存の multiSession チャネルが
      // プラグインの既定スコープに置き換えられて、保存のたびに拒否されることがない。
      sessionScope: effectiveSessionScope(
        nextConfig,
        nextConfig['multiSession'] === true,
        plugin,
      ),
      groupHistoryLimit: nextConfig['groupHistoryLimit'],
      groups: isRecord(nextConfig['groups']) ? nextConfig['groups'] : {},
      webhooks: nextConfig['webhooks'],
    });
    if (multiSessionError) throw invalidConfig(multiSessionError);
    try {
      const routing = parseMessageRoutingConfig(name, nextConfig);
      if (routing.messageRoutes !== undefined)
        nextConfig['messageRoutes'] = routing.messageRoutes;
      if (routing.defaultMessageRoute !== undefined)
        nextConfig['defaultMessageRoute'] = routing.defaultMessageRoute;
    } catch (error) {
      throw invalidConfig(
        error instanceof Error ? error.message : String(error),
      );
    }
    // 【補足】プラグイン独自の相互フィールド検証（validateConfig）。エラーメッセージ文字列を返せば不正、
    // undefined なら正常。`?.(...)` はオプショナル呼び出しで、関数が未定義なら呼ばずに undefined になる。
    let crossFieldError: unknown;
    try {
      crossFieldError = plugin.management.validateConfig?.(nextConfig);
      if (crossFieldError instanceof Promise) {
        // A non-async validateConfig can still return a rejected Promise; the
        // backstop below throws without awaiting it, so attach a handler to
        // keep the rejection from terminating the daemon.
        // async でない validateConfig でも、reject された Promise を返すことはあり得る。下の安全策は
        // それを await せずに例外を投げるので、ハンドラを付けておき、未処理の reject
        // （unhandled rejection）でデーモンが終了しないようにする。
        void crossFieldError.catch(() => {});
      }
    } catch (error) {
      throw invalidConfig(
        `Channel validateConfig failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (crossFieldError !== undefined) {
      throw invalidConfig(
        typeof crossFieldError === 'string'
          ? crossFieldError
          : 'Channel validateConfig must return a string error message.',
      );
    }

    // 【補足】他のチャネルはディスク上の生の形のまま、対象チャネルだけ差し替える。
    // storedReferences を後ろに展開することで、`$VAR` 参照が解決済みの値を上書きする。
    // saveSettings の第 3 引数 ['channels'] は書き換えるキーパス、throwOnWriteFailure で書き込み失敗を例外にする。
    const channels = {
      ...storedChannels,
      [name]: { ...nextConfig, ...storedReferences },
    };
    saveSettings(
      channelSettingsScope(this.workspaceCwd),
      { channels },
      ['channels'],
      { throwOnWriteFailure: true },
    );
    return this.snapshot();
  }

  // 【補足】チャネル設定を削除し、`serve.channels` からも名前を取り除く。
  // `all` 指定だった場合は、残りのチャネルがあれば ['all'] のまま、なければ空にする。
  async remove(
    name: string,
    options: ChannelSettingsMutationOptions,
  ): Promise<ChannelSettingsSnapshot> {
    assertSafeChannelName(name);
    const { current, storedChannels } = this.assertRevision(
      options.expectedRevision,
    );
    const configured = Object.hasOwn(current.channels, name);
    if (!configured) {
      if (!current.startupNames.includes(name)) return current;
      // The config is already gone from this scope; only a stale startup
      // selection can remain. Write just that selection — replacing the
      // whole `channels` subtree would erase entries the read view filters
      // out (and this delete never touched), such as legacy scalar values.
      // このスコープからは設定がすでに消えており、残り得るのは古い起動時選択だけ。その選択だけを書き込む —
      // `channels` サブツリー全体を置き換えると、読み取りビューが除外している（そしてこの削除が
      // 触れてもいない）エントリ、たとえば旧形式のスカラー値まで消してしまう。
      saveSettings(
        channelSettingsScope(this.workspaceCwd),
        {
          serve: {
            channels: current.startupNames.filter(
              (startupName) => startupName !== name,
            ),
          },
        },
        ['serve', 'channels'],
        { throwOnWriteFailure: true },
      );
      return this.snapshot();
    }
    const channels = { ...storedChannels };
    delete channels[name];
    const hasAllSentinel = current.startupNames.some(isAllStartupName);
    const startupNames = hasAllSentinel
      ? Object.keys(channels).some(
          (channelName) => !isAllStartupName(channelName),
        )
        ? ['all']
        : []
      : current.startupNames.filter((startupName) => startupName !== name);
    saveSettings(
      channelSettingsScope(this.workspaceCwd),
      { channels, serve: { channels: startupNames } },
      ['channels'],
      { throwOnWriteFailure: true },
    );
    return this.snapshot();
  }

  // 【補足】起動時に自動復元するチャネル名一覧（`serve.channels`）を丸ごと置き換える。
  async setStartupNames(
    names: readonly string[],
    options: ChannelSettingsMutationOptions,
  ): Promise<ChannelSettingsSnapshot> {
    for (const name of names) {
      assertSafeChannelName(name);
    }
    this.assertRevision(options.expectedRevision);
    saveSettings(
      channelSettingsScope(this.workspaceCwd),
      { serve: { channels: [...names] } },
      ['serve', 'channels'],
      { throwOnWriteFailure: true },
    );
    return this.snapshot();
  }

  // 【補足】楽観的排他制御の中核。ディスクから現在値を読み、リビジョンが期待値と違えば
  // channel_settings_conflict を投げる（クライアントには「再読み込みしてやり直す」よう促す）。
  // 一致すれば、現在のスナップショットと書き込み用の生データを返す。
  private assertRevision(expectedRevision: string): {
    current: ChannelSettingsSnapshot;
    storedChannels: Record<string, Record<string, unknown>>;
  } {
    const values = workspaceValues(this.workspaceCwd);
    const current = snapshotFrom(values);
    if (current.revision !== expectedRevision) {
      throw new ChannelSettingsError(
        'channel_settings_conflict',
        'Channel settings changed; reload before trying again.',
      );
    }
    return { current, storedChannels: values.storedChannels };
  }
}
