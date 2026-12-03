/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  PermissionBehavior,
  PermissionRule,
  PermissionRules,
  PermissionRuleSource,
  PermissionRuleValue,
} from '../manager/decision/index.js';
import { normalizeMcpRuleName } from '../../mcp/tools/mcp-names.js';
import {
  permissionRuleValueFromString,
  permissionRuleValueToString,
} from '../manager/decision/index.js';

// 【補足】このファイルの役割: settings.json の `permissions: { allow, deny, ask }`（ルール文字列の配列）
// と、権限モジュール内部のルール表現（PermissionRule / PermissionRules）との相互変換、
// およびルールの読み込み・追加・削除を担う。
// - ファイル I/O は SettingsAccessor / SettingsWriter として外から注入（DI）するので、
//   ここ自体は純粋なロジックに近く、テストではファイルシステムなしで検証できる。
// - 実際のアクセサは settingsAccessorFactory.ts の createSettingsAccessor() が作る。
// - 主な呼び出し元: persist-permission-update.ts（ルールの永続化）、
//   packages/harness/cli/src/ui/components/permissions/PermissionRuleList.tsx（ルール削除 UI）。
// ルール文字列の例: "Bash(npm test:*)"、"Read"、"mcp__server__tool"

// ============================================================================
// Types
// ============================================================================
// 型定義

/**
 * The subset of a settings JSON file that contains permission rules.
 * Matches the SettingsJson permission format.
 *
 * 日本語
 * settings JSON ファイルのうち、権限ルールを含む部分だけを表す型。
 * SettingsJson の権限フォーマットと一致する。
 */
export type PermissionsSettingsJson = {
  permissions?: {
    allow?: string[];
    deny?: string[];
    ask?: string[];
  };
  /**
   * When true, only policy-managed permission rules are respected.
   * Set in organizational policy settings to enforce managed-only mode.
   *
   * 日本語
   * true のとき、ポリシー（組織管理）のルールだけが有効になる。
   * 組織のポリシー設定でこれを指定し、「管理ルールのみ」モードを強制する。
   */
  allowManagedPermissionRulesOnly?: boolean;
};

/**
 * Settings sources that support write operations (add/delete rules).
 * Policy and flag settings are read-only; CLI arg, command, and session
 * are transient.
 *
 * 日本語
 * 書き込み（ルールの追加/削除）ができる設定ソース。ポリシー設定とフラグ設定は読み取り専用で、
 * CLI 引数・コマンド・セッションのルールは一時的なもの（ファイルに保存しない）。
 * 【補足】userSettings=~/.qwen/settings.json、projectSettings=<プロジェクト>/.qwen/settings.json、
 * localSettings=プロジェクトのローカル（git 管理外を想定）設定、という対応。【推測】
 */
export type EditableSettingSource =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings';

/**
 * A permission rule from an editable settings source.
 * Used by deletePermissionRuleFromSettings to ensure only editable
 * sources are modified.
 *
 * 日本語
 * 編集可能な設定ソース由来の権限ルール。deletePermissionRuleFromSettings で、
 * 編集可能なソースだけを変更対象にするために使う。
 * 【補足】`A & { ... }` は交差型（intersection type）。PermissionRule の source を
 * EditableSettingSource に絞り込んだ型になる。
 */
export type PermissionRuleFromEditableSettings = PermissionRule & {
  source: EditableSettingSource;
};

/**
 * Interface for settings access. Injected into I/O functions to allow
 * testing without filesystem access and to support bridge-layer delegation.
 *
 * 日本語
 * 設定を読むためのインターフェース。I/O 関数に注入することで、ファイルシステムなしでの
 * テストや、ブリッジ層への処理委譲を可能にする。
 * 【補足】Java のインターフェースに相当するが、TypeScript では関数プロパティを持つ
 * オブジェクト型として定義している（構造的型付けなので implements 宣言は不要）。
 */
export type SettingsAccessor = {
  /**
   * Read settings data for a given source.
   * Returns null if the source is not available or cannot be read.
   *
   * 日本語
   * 指定したソースの設定データを読む。ソースが存在しない、または読めない場合は null を返す。
   */
  getSettingsForSource: (
    source: PermissionRuleSource,
  ) => PermissionsSettingsJson | null;

  /**
   * Get the list of enabled setting sources, in load order.
   * Typically: userSettings, projectSettings, localSettings, flagSettings, policySettings.
   *
   * 日本語
   * 有効な設定ソースの一覧を読み込み順で返す。
   * 通常は userSettings, projectSettings, localSettings, flagSettings, policySettings の順。
   */
  getEnabledSources: () => PermissionRuleSource[];
};

/**
 * Interface for settings write operations. Injected into persistence functions.
 *
 * 日本語
 * 設定の書き込み用インターフェース。永続化を行う関数に注入される。
 */
export type SettingsWriter = {
  /**
   * Read settings for an editable source (strict validation).
   *
   * 日本語
   * 編集可能なソースの設定を読む（厳密な検証付き）。
   */
  getSettingsForSource: (
    source: EditableSettingSource,
  ) => PermissionsSettingsJson | null;

  /** Read、compute and persist must run in one host-provided transaction. （読み込み・計算・保存はホストが用意する 1 つのトランザクション内で行う必要がある） */
  // 【補足】mutation コールバックは読み込んだ設定オブジェクトを直接書き換え、変更があれば true を返す。
  // false なら保存はスキップされる。途中で別プロセスが同じファイルを書いて内容が失われるのを防ぐ設計。
  mutateSettingsForSource: (
    source: EditableSettingSource,
    mutation: (data: PermissionsSettingsJson) => boolean,
  ) => { error?: Error };
};

// ============================================================================
// Constants
// ============================================================================
// 定数（サポートする振る舞い・編集可能ソース）

// 【補足】`as const satisfies X` は「リテラル型として固定しつつ、X の型に合っているかだけ検査する」書き方。
// 型を X に広げずに済むので、要素は 'allow' | 'deny' | 'ask' のリテラル型のまま扱える。
const SUPPORTED_RULE_BEHAVIORS = [
  'allow',
  'deny',
  'ask',
] as const satisfies PermissionBehavior[];

/** Sources that can be modified via add/delete operations. （追加/削除操作で変更できるソース） */
const EDITABLE_SOURCES: EditableSettingSource[] = [
  'userSettings',
  'projectSettings',
  'localSettings',
];

// ============================================================================
// Pure Conversion Functions
// ============================================================================
// 純粋な変換関数（副作用なし）

/**
 * Returns an empty settings object with the permissions structure initialized.
 * Used as fallback when creating new settings files.
 *
 * 日本語
 * permissions 構造だけを初期化した空の設定オブジェクトを返す。
 * 新しい設定ファイルを作るときのフォールバックとして使う。
 */
export function getEmptyPermissionSettingsJson(): PermissionsSettingsJson {
  return {
    permissions: {},
  };
}

/**
 * Converts a settings JSON object's `permissions` field into an array
 * of PermissionRule objects.
 *
 * Iterates over the three supported behaviors (allow, deny, ask) and
 * parses each rule string via `permissionRuleValueFromString`.
 *
 * 日本語
 * 設定 JSON の `permissions` フィールドを PermissionRule オブジェクトの配列に変換する。
 * サポートする 3 つの振る舞い（allow, deny, ask）を順に走査し、各ルール文字列を
 * `permissionRuleValueFromString` でパースする。
 * 【補足】例: { permissions: { allow: ["Bash(git status)"] } } →
 * [{ source, ruleBehavior: 'allow', ruleValue: { toolName: 'Bash', ruleContent: 'git status' } }]
 *
 * @param data The parsed settings JSON (may be null) （パース済みの設定 JSON。null の場合もある）
 * @param source The source these rules came from （これらのルールの出所）
 * @returns Array of PermissionRule objects (empty if no permissions found) （PermissionRule の配列。権限設定がなければ空）
 */
export function settingsJsonToRules(
  data: PermissionsSettingsJson | null,
  source: PermissionRuleSource,
): PermissionRule[] {
  if (!data || !data.permissions) {
    return [];
  }

  const { permissions } = data;
  const rules: PermissionRule[] = [];
  for (const behavior of SUPPORTED_RULE_BEHAVIORS) {
    const behaviorArray = permissions[behavior];
    if (behaviorArray) {
      for (const ruleString of behaviorArray) {
        rules.push({
          source,
          ruleBehavior: behavior,
          ruleValue: permissionRuleValueFromString(ruleString),
        });
      }
    }
  }
  return rules;
}

// ============================================================================
// Managed Permission Rules Policy
// ============================================================================
// 管理ルールのみ（managed-only）ポリシー

/**
 * Returns true if `allowManagedPermissionRulesOnly` is enabled in
 * the given policy settings data.
 *
 * When enabled, only permission rules from managed (policy) settings
 * are respected. User/project/local settings rules are ignored.
 *
 * 日本語
 * 与えられたポリシー設定で `allowManagedPermissionRulesOnly` が有効なら true を返す。
 * 有効な場合、管理（ポリシー）設定のルールだけが尊重され、ユーザー/プロジェクト/ローカル
 * 設定のルールは無視される。
 *
 * @param policySettingsData The policy settings data (or null if unavailable) （ポリシー設定データ。取得できなければ null）
 */
export function shouldAllowManagedPermissionRulesOnly(
  policySettingsData: PermissionsSettingsJson | null,
): boolean {
  return policySettingsData?.allowManagedPermissionRulesOnly === true;
}

/**
 * Returns true if "always allow" options should be shown in permission
 * prompts. When managed-only mode is active, these options are hidden
 * since users cannot persist their own rules.
 *
 * 日本語
 * 権限確認プロンプトに「常に許可（always allow）」の選択肢を表示すべきなら true を返す。
 * 管理ルールのみモードではユーザーが自分のルールを保存できないため、この選択肢は隠す。
 *
 * @param policySettingsData The policy settings data (or null if unavailable) （ポリシー設定データ。取得できなければ null）
 */
export function shouldShowAlwaysAllowOptions(
  policySettingsData: PermissionsSettingsJson | null,
): boolean {
  return !shouldAllowManagedPermissionRulesOnly(policySettingsData);
}

// ============================================================================
// Rule Loading (with injected I/O)
// ============================================================================
// ルールの読み込み（I/O は注入）

/**
 * Loads permission rules from a specific settings source.
 *
 * 日本語
 * 特定の設定ソースから権限ルールを読み込む。
 * 【補足】`Pick<T, K>` は T から K のプロパティだけを取り出した型。必要なメソッドだけを要求する。
 *
 * @param source The source to load from （読み込み元のソース）
 * @param accessor Settings reader (injected for testability) （設定の読み取り役。テスト容易性のため注入）
 * @returns Array of permission rules from that source （そのソースの権限ルール配列）
 */
export function getPermissionRulesForSource(
  source: PermissionRuleSource,
  accessor: Pick<SettingsAccessor, 'getSettingsForSource'>,
): PermissionRule[] {
  const settingsData = accessor.getSettingsForSource(source);
  return settingsJsonToRules(settingsData, source);
}

/**
 * Loads all permission rules from all relevant sources.
 *
 * If `allowManagedPermissionRulesOnly` is enabled in policy settings,
 * only rules from 'policySettings' are returned. Otherwise, rules from
 * all enabled sources are loaded and concatenated.
 *
 * 日本語
 * 関係するすべてのソースから権限ルールを読み込む。
 * ポリシー設定で `allowManagedPermissionRulesOnly` が有効なら 'policySettings' のルールだけを返し、
 * そうでなければ有効なすべてのソースのルールを読み込んで連結する。
 *
 * @param accessor Settings reader (injected for testability) （設定の読み取り役。テスト容易性のため注入）
 * @returns Array of all permission rules from enabled sources （有効な全ソースの権限ルール配列）
 */
export function loadAllPermissionRulesFromDisk(
  accessor: SettingsAccessor,
): PermissionRule[] {
  // Check if managed-only mode is active
  // 管理ルールのみモードが有効か確認する
  const policyData = accessor.getSettingsForSource('policySettings');
  if (shouldAllowManagedPermissionRulesOnly(policyData)) {
    return getPermissionRulesForSource('policySettings', accessor);
  }

  // Load from all enabled sources
  // 有効なすべてのソースから読み込む
  const rules: PermissionRule[] = [];
  for (const source of accessor.getEnabledSources()) {
    rules.push(...getPermissionRulesForSource(source, accessor));
  }
  return rules;
}

// ============================================================================
// Pure Computation Helpers (for persistence operations)
// ============================================================================
// 純粋な計算ヘルパー（永続化処理用）

/**
 * Normalizes a raw rule string via roundtrip parse→serialize.
 * This ensures legacy tool names (e.g., "search_file_content") are
 * normalized to their canonical form (e.g., "Grep") for
 * consistent comparison.
 *
 * 日本語
 * 生のルール文字列を「パース→シリアライズ」の往復で正規化する。
 * これにより旧ツール名（例: "search_file_content"）が正式名（例: "Grep"）に揃い、
 * 一貫した比較ができる。
 */
function normalizeRuleEntry(raw: string): string {
  return permissionRuleValueToString(permissionRuleValueFromString(raw));
}

/**
 * Computes the new rule strings to add to a behavior array, deduplicating
 * against existing entries. Both existing and new entries are normalized
 * via roundtrip parse→serialize before comparison.
 *
 * 日本語
 * 振る舞い配列（allow 等）に追加する新しいルール文字列を、既存エントリとの重複を除いて求める。
 * 既存・新規ともに「パース→シリアライズ」で正規化してから比較する。
 *
 * @param existingRules Current rule strings in the behavior array （振る舞い配列内の現在のルール文字列）
 * @param newRuleValues New rule values to add （追加したいルール値）
 * @returns Array of new rule strings not already present (empty if all duplicates) （まだ存在しない新規ルール文字列。すべて重複なら空）
 */
export function computeRulesToAdd(
  existingRules: string[],
  newRuleValues: PermissionRuleValue[],
): string[] {
  const existingNormalized = new Set(existingRules.map(normalizeRuleEntry));
  const newRuleStrings = newRuleValues.map(permissionRuleValueToString);

  return newRuleStrings.filter((rule) => !existingNormalized.has(rule));
}

/**
 * Computes the updated behavior array after removing a rule.
 * Uses normalized comparison so legacy tool names match their canonical form.
 *
 * 日本語
 * ルールを削除した後の振る舞い配列を計算する。旧ツール名も正式名と一致するよう、正規化して比較する。
 * 【補足】null（見つからない）と空配列（削除の結果空になった）を区別するため、戻り値は string[] | null。
 *
 * @param existingRules Current rule strings in the behavior array （振る舞い配列内の現在のルール文字列）
 * @param ruleToRemove The rule value to remove （削除するルール値）
 * @returns Updated array with the rule removed, or null if not found （削除後の配列。見つからなければ null）
 */
export function computeRulesAfterDelete(
  existingRules: string[],
  ruleToRemove: PermissionRuleValue,
): string[] | null {
  const targetString = permissionRuleValueToString(ruleToRemove);

  const hasMatch = existingRules.some(
    (raw) => normalizeRuleEntry(raw) === targetString,
  );
  if (!hasMatch) {
    return null;
  }

  return existingRules.filter(
    (raw) => normalizeRuleEntry(raw) !== targetString,
  );
}

// ============================================================================
// Rule Persistence (with injected I/O)
// ============================================================================
// ルールの永続化（I/O は注入）

/**
 * Type guard: checks if a source is an editable settings source.
 *
 * 日本語
 * 型ガード（type guard）: ソースが編集可能な設定ソースかを判定する。
 * 【補足】戻り値型 `source is EditableSettingSource` により、true が返った分岐では
 * コンパイラが source をその型に絞り込む（Java の instanceof パターンマッチに近い）。
 */
export function isEditableSource(
  source: PermissionRuleSource,
): source is EditableSettingSource {
  return EDITABLE_SOURCES.includes(source as EditableSettingSource);
}

/**
 * Deletes a permission rule from an editable settings source.
 *
 * Performs normalized comparison (via roundtrip parse→serialize) so legacy
 * tool names match their canonical form when searching for the rule to delete.
 *
 * 日本語
 * 編集可能な設定ソースから権限ルールを削除する。
 * 削除対象を探すとき、旧ツール名も正式名と一致するよう（パース→シリアライズで）正規化して比較する。
 * 【補足】呼び出し元: packages/harness/cli/src/ui/components/permissions/PermissionRuleList.tsx
 * （/permissions 画面でのルール削除）。例外は握りつぶして false を返す。
 *
 * @param rule The rule to delete (must be from an editable source) （削除するルール。編集可能なソース由来であること）
 * @param writer Settings writer (injected for testability) （設定の書き込み役。テスト容易性のため注入）
 * @returns true if the rule was successfully deleted, false otherwise （削除に成功すれば true、それ以外は false）
 */
export function deletePermissionRuleFromSettings(
  rule: PermissionRuleFromEditableSettings,
  writer: SettingsWriter,
): boolean {
  // Runtime check to ensure source is actually editable
  // 型だけでなく実行時にも、ソースが本当に編集可能かを確認する
  if (!isEditableSource(rule.source)) {
    return false;
  }

  try {
    let removed = false;
    const { error } = writer.mutateSettingsForSource(
      rule.source,
      (settingsData) => {
        const behaviorArray = settingsData.permissions?.[rule.ruleBehavior];
        if (!behaviorArray) return false;
        const updatedBehaviorArray = computeRulesAfterDelete(
          behaviorArray,
          rule.ruleValue,
        );
        if (updatedBehaviorArray === null) return false;
        settingsData.permissions = {
          ...settingsData.permissions,
          [rule.ruleBehavior]: updatedBehaviorArray,
        };
        removed = true;
        return true;
      },
    );
    return !error && removed;
  } catch {
    return false;
  }
}

/**
 * Add permission rules to an editable settings source.
 *
 * Deduplicates against existing rules and falls back to lenient loading if
 * strict validation fails. When `allowManagedPermissionRulesOnly` is active,
 * nothing is persisted. Returns true when the rules were added or already
 * present.
 *
 * 日本語
 * 編集可能な設定ソースに権限ルールを追加する。
 * 既存ルールとの重複を除き、厳密な検証に失敗した場合は寛容な読み込みにフォールバックする。
 * `allowManagedPermissionRulesOnly` が有効なときは何も保存しない。ルールを追加できたか、
 * すでに存在していた場合に true を返す。
 * 【補足】【注意: 実装との差異】「寛容な読み込みへのフォールバック」はこの関数内には見当たらず、
 * 注入される SettingsWriter 側の実装に依存する。【推測】
 * 主な呼び出し元: persist-permission-update.ts の addRules 処理。
 */
export function addPermissionRulesToSettings(
  {
    ruleValues,
    ruleBehavior,
  }: {
    ruleValues: PermissionRuleValue[];
    ruleBehavior: PermissionBehavior;
  },
  source: EditableSettingSource,
  writer: SettingsWriter,
  policySettingsData?: PermissionsSettingsJson | null,
): boolean {
  // When managed-only mode is active, don't persist new permission rules
  // 管理ルールのみモードでは新しいルールを保存しない
  if (shouldAllowManagedPermissionRulesOnly(policySettingsData ?? null)) {
    return false;
  }

  if (ruleValues.length < 1) {
    // No rules to add — trivially successful
    // 追加するルールがない — 自明に成功
    return true;
  }

  try {
    const { error } = writer.mutateSettingsForSource(
      source,
      (settingsData) => {
        const existingPermissions = settingsData.permissions || {};
        const existingRules = existingPermissions[ruleBehavior] || [];
        const newRules = computeRulesToAdd(existingRules, ruleValues);
        if (newRules.length === 0) return false;
        settingsData.permissions = {
          ...existingPermissions,
          [ruleBehavior]: [...existingRules, ...newRules],
        };
        return true;
      },
    );
    return !error;
  } catch {
    return false;
  }
}

// ============================================================================
// Handing rules to the permission module
// ============================================================================
// 権限モジュールへのルールの受け渡し

/**
 * Group a flat rule list into the shape `permission.setRules` takes.
 *
 * The two representations exist for different jobs and neither is redundant:
 * a flat list is what the settings files and the rule-management UI work in
 * (one row per rule, source attached), while the module is asked "what does
 * this tool's deny bucket contain" thousands of times and wants that indexed.
 *
 * This is the only conversion between them, so a rule read from disk and a rule
 * the module judges against cannot drift apart.
 *
 * 日本語
 * フラットなルール一覧を `permission.setRules` が受け取る形にグループ化する。
 *
 * 2 つの表現は役割が異なり、どちらも冗長ではない: フラットな一覧は設定ファイルや
 * ルール管理 UI が扱う形（1 行 1 ルール、出所付き）であり、一方モジュールは
 * 「このツールの deny バケットには何があるか」を何千回も問われるため、索引化された形が必要。
 *
 * 両者の変換はここだけで行うので、ディスクから読んだルールとモジュールが判定に使うルールが
 * 食い違うことはない。
 * 【補足】出力の形: { allow: { userSettings: ["Bash(ls)"], ... }, deny: {...}, ask: {...} }
 */
export function rulesToPermissionRules(rules: PermissionRule[]): PermissionRules {
  const grouped: PermissionRules = { allow: {}, deny: {}, ask: {} };

  for (const rule of rules) {
    const bucket = grouped[rule.ruleBehavior];
    const existing = bucket[rule.source] ?? [];
    existing.push(
      permissionRuleValueToString(normalizePermissionRuleValue(rule.ruleValue)),
    );
    bucket[rule.source] = existing;
  }

  return grouped;
}

/** Keep settings readable while matching Unicode MCP rules against registry IDs. （設定ファイル上は読みやすい表記のまま、Unicode を含む MCP ルール名をレジストリの ID と照合できるよう正規化する） */
export function normalizePermissionRuleValue(
  value: PermissionRuleValue,
): PermissionRuleValue {
  return { ...value, toolName: normalizeMcpRuleName(value.toolName) };
}

/**
 * Read every enabled settings source and return them in the module's shape.
 *
 * This is what a settings-file change handler calls: read, convert, hand to
 * `setRules`. Rules already pending judgement are then re-checked by the module
 * against the new set.
 *
 * 日本語
 * 有効なすべての設定ソースを読み、モジュール用の形で返す。
 *
 * 設定ファイルの変更ハンドラが呼ぶのはこれ: 読む → 変換する → `setRules` に渡す。
 * 判定待ちのリクエストは、その後モジュールが新しいルール集合で再チェックする。
 */
export function loadPermissionRulesForModule(
  accessor: SettingsAccessor,
): PermissionRules {
  return rulesToPermissionRules(loadAllPermissionRulesFromDisk(accessor));
}
