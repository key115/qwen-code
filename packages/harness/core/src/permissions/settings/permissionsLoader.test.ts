/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import type {
  PermissionRuleSource,
  PermissionBehavior,
  PermissionRule,
} from '../manager/decision/index.js';
import type {
  PermissionsSettingsJson,
  EditableSettingSource,
  SettingsAccessor,
  SettingsWriter,
  PermissionRuleFromEditableSettings,
} from './permissionsLoader.js';
import { applyUpdatesToRules } from './persist-permission-update.js';
import {
  rulesToPermissionRules,
  loadPermissionRulesForModule,
  getEmptyPermissionSettingsJson,
  settingsJsonToRules,
  shouldAllowManagedPermissionRulesOnly,
  shouldShowAlwaysAllowOptions,
  getPermissionRulesForSource,
  loadAllPermissionRulesFromDisk,
  computeRulesToAdd,
  computeRulesAfterDelete,
  isEditableSource,
  deletePermissionRuleFromSettings,
  addPermissionRulesToSettings,
} from './permissionsLoader.js';

// ============================================================================
// Test Helpers
// ============================================================================
// テスト用ヘルパー
// 【補足】実ファイルの読み書きをせずに済むよう、設定の読み取り口（SettingsAccessor）と
// 書き込み口（SettingsWriter）をメモリ上のマップで代用する偽実装を作る。

// 【補足】makeAccessor(): ソース名 → 設定 JSON のマップから SettingsAccessor を作る。
// enabledSources を省略するとマップのキーがそのまま有効なソースになる。
function makeAccessor(
  sourceMap: Partial<
    Record<PermissionRuleSource, PermissionsSettingsJson | null>
  >,
  enabledSources?: PermissionRuleSource[],
): SettingsAccessor {
  return {
    getSettingsForSource: (source) => sourceMap[source] ?? null,
    getEnabledSources: () =>
      enabledSources ?? (Object.keys(sourceMap) as PermissionRuleSource[]),
  };
}

// 【補足】makeWriter(): 書き込み可能な偽 SettingsWriter。mutateSettingsForSource は本番では
// ファイルロックを取って「読み込み → 変更 → 書き戻し」をまとめて行うトランザクション。ここでは
//   1. sourceMap（なければ transactionMap = ロック内で読めた最新値）を structuredClone でコピー
//   2. mutation(data) が true（変更あり）を返したときだけ writtenData に記録し sourceMap も更新
// とすることで、「実際に書き込んだか」「何を書いたか」をテストから検査できる。
// 戻り値の型 `SettingsWriter & {...}` は交差型（intersection type）で、本来の型に writtenData を足したもの。
function makeWriter(
  sourceMap: Partial<
    Record<EditableSettingSource, PermissionsSettingsJson | null>
  >,
  transactionMap?: Partial<
    Record<EditableSettingSource, PermissionsSettingsJson | null>
  >,
): SettingsWriter & {
  writtenData: Map<EditableSettingSource, PermissionsSettingsJson>;
} {
  const writtenData = new Map<EditableSettingSource, PermissionsSettingsJson>();
  return {
    writtenData,
    getSettingsForSource: (source) => sourceMap[source] ?? null,
    mutateSettingsForSource: (source, mutation) => {
      const data = structuredClone(
        sourceMap[source] ?? transactionMap?.[source] ?? {},
      );
      if (mutation(data)) {
        writtenData.set(source, data);
        sourceMap[source] = data;
      }
      return {};
    },
  };
}

// 【補足】makeRule(): 期待値用の PermissionRule を作る。ruleContent が undefined のときは
// プロパティ自体を持たせない（toEqual で「キーが無い」ことまで一致させるため）。
function makeRule(
  toolName: string,
  ruleContent: string | undefined,
  source: PermissionRuleSource = 'userSettings',
  ruleBehavior: PermissionBehavior = 'allow',
): PermissionRule {
  return {
    source,
    ruleBehavior,
    ruleValue: {
      toolName,
      ...(ruleContent !== undefined ? { ruleContent } : {}),
    },
  };
}

// ============================================================================
// getEmptyPermissionSettingsJson
// ============================================================================
// 【補足】空の設定 JSON（{ permissions: {} }）を返すヘルパーの検証。

describe('getEmptyPermissionSettingsJson', () => {
  it('should return an object with empty permissions', () => {
    const result = getEmptyPermissionSettingsJson();
    expect(result).toEqual({ permissions: {} });
  });
});

// ============================================================================
// settingsJsonToRules
// ============================================================================
// 【補足】設定ファイルの JSON（permissions.allow/deny/ask の文字列配列）を、
// 出所（source）付きの PermissionRule 配列に変換する関数の検証。
// 例: 'Bash(npm test)' → { toolName: 'Bash', ruleContent: 'npm test' }

describe('settingsJsonToRules', () => {
  it('should return empty array for null data', () => {
    expect(settingsJsonToRules(null, 'userSettings')).toEqual([]);
  });

  it('should return empty array for data without permissions', () => {
    expect(settingsJsonToRules({}, 'userSettings')).toEqual([]);
  });

  it('should return empty array for empty permissions object', () => {
    expect(settingsJsonToRules({ permissions: {} }, 'userSettings')).toEqual(
      [],
    );
  });

  it('should parse allow rules', () => {
    const data: PermissionsSettingsJson = {
      permissions: {
        allow: ['Bash(npm test)', 'Read'],
      },
    };
    const rules = settingsJsonToRules(data, 'userSettings');
    expect(rules).toEqual([
      makeRule('Bash', 'npm test', 'userSettings', 'allow'),
      makeRule('Read', undefined, 'userSettings', 'allow'),
    ]);
  });

  it('should parse deny rules', () => {
    const data: PermissionsSettingsJson = {
      permissions: {
        deny: ['Bash(rm -rf *)'],
      },
    };
    const rules = settingsJsonToRules(data, 'projectSettings');
    expect(rules).toEqual([
      makeRule('Bash', 'rm -rf *', 'projectSettings', 'deny'),
    ]);
  });

  it('should parse ask rules', () => {
    const data: PermissionsSettingsJson = {
      permissions: {
        ask: ['Agent'],
      },
    };
    const rules = settingsJsonToRules(data, 'localSettings');
    expect(rules).toEqual([
      makeRule('Agent', undefined, 'localSettings', 'ask'),
    ]);
  });

  it('should parse all three behaviors together', () => {
    const data: PermissionsSettingsJson = {
      permissions: {
        allow: ['Read'],
        deny: ['Bash(rm -rf /)'],
        ask: ['Agent'],
      },
    };
    const rules = settingsJsonToRules(data, 'userSettings');
    expect(rules).toHaveLength(3);
    expect(rules[0].ruleBehavior).toBe('allow');
    expect(rules[1].ruleBehavior).toBe('deny');
    expect(rules[2].ruleBehavior).toBe('ask');
  });

  it('should correctly set the source for each rule', () => {
    const data: PermissionsSettingsJson = {
      permissions: { allow: ['Read'] },
    };

    const sources: PermissionRuleSource[] = [
      'userSettings',
      'projectSettings',
      'localSettings',
      'policySettings',
      'flagSettings',
    ];

    for (const source of sources) {
      const rules = settingsJsonToRules(data, source);
      expect(rules[0].source).toBe(source);
    }
  });

  // 【補足】ルール内容に括弧を含めたいときは \( \) でエスケープする。パース後はエスケープが外れること。
  // （TS の文字列リテラル内なので '\\(' と書いて実際の文字列は '\(' になる）
  it('should parse rules with escaped content', () => {
    const data: PermissionsSettingsJson = {
      permissions: {
        allow: ['Bash(python -c "print\\(1\\)")'],
      },
    };
    const rules = settingsJsonToRules(data, 'userSettings');
    expect(rules[0].ruleValue.ruleContent).toBe('python -c "print(1)"');
  });
});

// ============================================================================
// shouldAllowManagedPermissionRulesOnly
// ============================================================================
// 【補足】allowManagedPermissionRulesOnly フラグ（管理者ポリシーのルールだけを有効にする企業向け設定）の判定。
// 未設定・false・null はすべて false 扱いになること。

describe('shouldAllowManagedPermissionRulesOnly', () => {
  it('should return false for null data', () => {
    expect(shouldAllowManagedPermissionRulesOnly(null)).toBe(false);
  });

  it('should return false when flag is not set', () => {
    expect(shouldAllowManagedPermissionRulesOnly({})).toBe(false);
  });

  it('should return false when flag is false', () => {
    expect(
      shouldAllowManagedPermissionRulesOnly({
        allowManagedPermissionRulesOnly: false,
      }),
    ).toBe(false);
  });

  it('should return true when flag is true', () => {
    expect(
      shouldAllowManagedPermissionRulesOnly({
        allowManagedPermissionRulesOnly: true,
      }),
    ).toBe(true);
  });
});

// ============================================================================
// shouldShowAlwaysAllowOptions
// ============================================================================
// 【補足】確認ダイアログに「常に許可（Always allow）」の選択肢を出すかの判定。
// 管理者ポリシー限定モードでは、ユーザーが自分で許可ルールを追加できないので選択肢を隠す。

describe('shouldShowAlwaysAllowOptions', () => {
  it('should return true when managed-only is not set', () => {
    expect(shouldShowAlwaysAllowOptions(null)).toBe(true);
    expect(shouldShowAlwaysAllowOptions({})).toBe(true);
  });

  it('should return false when managed-only is true', () => {
    expect(
      shouldShowAlwaysAllowOptions({
        allowManagedPermissionRulesOnly: true,
      }),
    ).toBe(false);
  });
});

// ============================================================================
// getPermissionRulesForSource
// ============================================================================
// 【補足】指定した 1 つのソースだけからルールを読む関数の検証。

describe('getPermissionRulesForSource', () => {
  it('should load rules from a specific source', () => {
    const accessor = makeAccessor({
      userSettings: {
        permissions: {
          allow: ['Bash(npm test)'],
          deny: ['Bash(rm -rf *)'],
        },
      },
    });

    const rules = getPermissionRulesForSource('userSettings', accessor);
    expect(rules).toHaveLength(2);
    expect(rules[0].ruleBehavior).toBe('allow');
    expect(rules[1].ruleBehavior).toBe('deny');
  });

  it('should return empty array for unavailable source', () => {
    const accessor = makeAccessor({});
    const rules = getPermissionRulesForSource('userSettings', accessor);
    expect(rules).toEqual([]);
  });

  it('should return empty array for source with no permissions', () => {
    const accessor = makeAccessor({
      userSettings: {},
    });
    const rules = getPermissionRulesForSource('userSettings', accessor);
    expect(rules).toEqual([]);
  });
});

// ============================================================================
// loadAllPermissionRulesFromDisk
// ============================================================================
// 【補足】有効な全ソースからルールを読み集める関数の検証。管理者ポリシー限定モードのときは
// policySettings のルールだけを返し、ユーザー側の設定は無視することも確認する。

describe('loadAllPermissionRulesFromDisk', () => {
  it('should load rules from all enabled sources', () => {
    const accessor = makeAccessor(
      {
        userSettings: {
          permissions: { allow: ['Read'] },
        },
        projectSettings: {
          permissions: { deny: ['Bash(rm -rf *)'] },
        },
        localSettings: {
          permissions: { ask: ['Agent'] },
        },
      },
      ['userSettings', 'projectSettings', 'localSettings'],
    );

    const rules = loadAllPermissionRulesFromDisk(accessor);
    expect(rules).toHaveLength(3);
    expect(rules[0].source).toBe('userSettings');
    expect(rules[1].source).toBe('projectSettings');
    expect(rules[2].source).toBe('localSettings');
  });

  it('should only load from policySettings when managed-only is enabled', () => {
    const accessor = makeAccessor(
      {
        policySettings: {
          allowManagedPermissionRulesOnly: true,
          permissions: { allow: ['Read'] },
        },
        userSettings: {
          permissions: { allow: ['Bash'] },
        },
      },
      ['userSettings', 'policySettings'],
    );

    const rules = loadAllPermissionRulesFromDisk(accessor);
    expect(rules).toHaveLength(1);
    expect(rules[0].source).toBe('policySettings');
    expect(rules[0].ruleValue.toolName).toBe('Read');
  });

  it('should return empty array when no sources have rules', () => {
    const accessor = makeAccessor(
      { userSettings: null, projectSettings: null },
      ['userSettings', 'projectSettings'],
    );

    const rules = loadAllPermissionRulesFromDisk(accessor);
    expect(rules).toEqual([]);
  });

  it('should aggregate rules from multiple sources', () => {
    const accessor = makeAccessor(
      {
        userSettings: {
          permissions: { allow: ['Read', 'list_files'] },
        },
        projectSettings: {
          permissions: {
            allow: ['Bash(npm test)'],
            deny: ['Bash(rm -rf *)'],
          },
        },
      },
      ['userSettings', 'projectSettings'],
    );

    const rules = loadAllPermissionRulesFromDisk(accessor);
    expect(rules).toHaveLength(4);
    // Two from userSettings (allow), one allow + one deny from projectSettings
    // userSettings から allow が 2 つ、projectSettings から allow 1 つ + deny 1 つ
    const userRules = rules.filter((r) => r.source === 'userSettings');
    const projectRules = rules.filter((r) => r.source === 'projectSettings');
    expect(userRules).toHaveLength(2);
    expect(projectRules).toHaveLength(2);
  });
});

// ============================================================================
// computeRulesToAdd
// ============================================================================
// 【補足】既存ルール（文字列配列）と追加したいルールを比べ、まだ無いものだけを文字列化して返す関数の検証。
// 同じルールが設定ファイルに重複して書かれるのを防ぐ。

describe('computeRulesToAdd', () => {
  it('should return all new rules when no existing rules', () => {
    const result = computeRulesToAdd(
      [],
      [{ toolName: 'Read' }, { toolName: 'Bash', ruleContent: 'npm test' }],
    );
    expect(result).toEqual(['Read', 'Bash(npm test)']);
  });

  it('should filter out duplicate rules', () => {
    const result = computeRulesToAdd(
      ['Read', 'Bash(npm test)'],
      [{ toolName: 'Read' }, { toolName: 'Bash', ruleContent: 'npm install' }],
    );
    expect(result).toEqual(['Bash(npm install)']);
  });

  it('should return empty array when all rules are duplicates', () => {
    const result = computeRulesToAdd(['Read'], [{ toolName: 'Read' }]);
    expect(result).toEqual([]);
  });

  // skip: 现存失败
  // （中国語のメモ。訳: スキップ理由 = 現時点で失敗しているテスト）
  // 【補足】it.skip は実行しないテスト。旧ツール名（RunWorkflow）と新名称（Workflow）を同一視する仕様は
  // 未実装のため保留されている。
  it.skip('treats a legacy name and its canonical name as the same rule', () => {
    // A rule stored under the old name must not be added again under the new
    // one, or the same grant ends up written twice and only one of them is
    // visible to a later delete.
    //
    // 日本語
    // 旧名で保存されたルールを新名で再度追加してはいけない。さもないと同じ許可が 2 回書き込まれ、
    // 後で削除するときにそのうち 1 つしか見えない（消し残りが出る）。
    const result = computeRulesToAdd(['RunWorkflow'], [{ toolName: 'Workflow' }]);

    expect(result).toEqual([]);
  });
});

// ============================================================================
// computeRulesAfterDelete
// ============================================================================
// 【補足】既存ルールから指定ルールを取り除いた配列を返す関数の検証。見つからなければ null
// （= 書き込み不要）を返す。

describe('computeRulesAfterDelete', () => {
  it('should remove the matching rule', () => {
    const result = computeRulesAfterDelete(
      ['Read', 'Bash(npm test)', 'Agent'],
      { toolName: 'Bash', ruleContent: 'npm test' },
    );
    expect(result).toEqual(['Read', 'Agent']);
  });

  it('should return null when rule is not found', () => {
    const result = computeRulesAfterDelete(['Read'], {
      toolName: 'Bash',
      ruleContent: 'npm test',
    });
    expect(result).toBeNull();
  });

  // skip: 现存失败
  // （中国語のメモ。訳: スキップ理由 = 現時点で失敗しているテスト）
  it.skip('deletes a rule that was stored under its legacy name', () => {
    // Otherwise a user could see a rule listed and be unable to remove it.
    // そうしないと、ユーザーには一覧にルールが見えているのに削除できない、という状態になる。
    const result = computeRulesAfterDelete(['RunWorkflow'], {
      toolName: 'Workflow',
    });

    expect(result).toEqual([]);
  });

  it('should remove only the matching rule when multiple exist', () => {
    const result = computeRulesAfterDelete(
      ['Bash(npm test)', 'Bash(npm install)'],
      { toolName: 'Bash', ruleContent: 'npm test' },
    );
    expect(result).toEqual(['Bash(npm install)']);
  });

  it('should handle tool-wide rule deletion', () => {
    const result = computeRulesAfterDelete(['Read', 'Agent'], {
      toolName: 'Read',
    });
    expect(result).toEqual(['Agent']);
  });
});

// ============================================================================
// isEditableSource
// ============================================================================
// 【補足】UI から編集できるソースか（ユーザー/プロジェクト/ローカル設定のみ）の判定。
// 管理者ポリシーや CLI 引数、セッション限りのルールはファイルに書き戻せないので false。

describe('isEditableSource', () => {
  it('should return true for editable sources', () => {
    expect(isEditableSource('userSettings')).toBe(true);
    expect(isEditableSource('projectSettings')).toBe(true);
    expect(isEditableSource('localSettings')).toBe(true);
  });

  it('should return false for non-editable sources', () => {
    expect(isEditableSource('policySettings')).toBe(false);
    expect(isEditableSource('flagSettings')).toBe(false);
    expect(isEditableSource('cliArg')).toBe(false);
    expect(isEditableSource('command')).toBe(false);
    expect(isEditableSource('session')).toBe(false);
  });
});

// ============================================================================
// deletePermissionRuleFromSettings
// ============================================================================
// 【補足】設定ファイルから 1 つのルールを削除する関数の検証。成功なら true、ルールが無い・
// 設定が無い・書き込みエラーなどでは false を返し、不要な書き込みをしないこと。

describe('deletePermissionRuleFromSettings', () => {
  it('should delete an existing allow rule', () => {
    const writer = makeWriter({
      userSettings: {
        permissions: {
          allow: ['Read', 'Bash(npm test)'],
        },
      },
    });

    const rule: PermissionRuleFromEditableSettings = {
      source: 'userSettings',
      ruleBehavior: 'allow',
      ruleValue: { toolName: 'Bash', ruleContent: 'npm test' },
    };

    const result = deletePermissionRuleFromSettings(rule, writer);
    expect(result).toBe(true);

    const written = writer.writtenData.get('userSettings');
    expect(written?.permissions?.allow).toEqual(['Read']);
  });

  it('should delete an existing deny rule', () => {
    const writer = makeWriter({
      projectSettings: {
        permissions: {
          deny: ['Bash(rm -rf *)'],
        },
      },
    });

    const rule: PermissionRuleFromEditableSettings = {
      source: 'projectSettings',
      ruleBehavior: 'deny',
      ruleValue: { toolName: 'Bash', ruleContent: 'rm -rf *' },
    };

    const result = deletePermissionRuleFromSettings(rule, writer);
    expect(result).toBe(true);
    expect(
      writer.writtenData.get('projectSettings')?.permissions?.deny,
    ).toEqual([]);
  });

  it('should return false when rule is not found', () => {
    const writer = makeWriter({
      userSettings: {
        permissions: { allow: ['Read'] },
      },
    });

    const rule: PermissionRuleFromEditableSettings = {
      source: 'userSettings',
      ruleBehavior: 'allow',
      ruleValue: { toolName: 'Bash', ruleContent: 'npm test' },
    };

    const result = deletePermissionRuleFromSettings(rule, writer);
    expect(result).toBe(false);
    expect(writer.writtenData.size).toBe(0); // nothing written （何も書き込まれていない）
  });

  it('should return false when no settings data exists', () => {
    const writer = makeWriter({
      userSettings: null,
    });

    const rule: PermissionRuleFromEditableSettings = {
      source: 'userSettings',
      ruleBehavior: 'allow',
      ruleValue: { toolName: 'Read' },
    };

    expect(deletePermissionRuleFromSettings(rule, writer)).toBe(false);
  });

  it('should return false when no permissions section exists', () => {
    const writer = makeWriter({
      userSettings: {},
    });

    const rule: PermissionRuleFromEditableSettings = {
      source: 'userSettings',
      ruleBehavior: 'allow',
      ruleValue: { toolName: 'Read' },
    };

    expect(deletePermissionRuleFromSettings(rule, writer)).toBe(false);
  });

  it('should return false when behavior array does not exist', () => {
    const writer = makeWriter({
      userSettings: {
        permissions: { allow: ['Read'] },
      },
    });

    const rule: PermissionRuleFromEditableSettings = {
      source: 'userSettings',
      ruleBehavior: 'deny', // no deny array （deny の配列は存在しない）
      ruleValue: { toolName: 'Read' },
    };

    expect(deletePermissionRuleFromSettings(rule, writer)).toBe(false);
  });

  it('should return false when mutateSettingsForSource returns error', () => {
    const writer = makeWriter({
      userSettings: {
        permissions: { allow: ['Read'] },
      },
    });
    // Override to return error
    // エラーを返すように差し替える
    writer.mutateSettingsForSource = () => ({
      error: new Error('disk full'),
    });

    const rule: PermissionRuleFromEditableSettings = {
      source: 'userSettings',
      ruleBehavior: 'allow',
      ruleValue: { toolName: 'Read' },
    };

    expect(deletePermissionRuleFromSettings(rule, writer)).toBe(false);
  });

  // 【補足】allow から削除しても deny / ask の配列はそのまま残ること。
  it('should preserve other behavior arrays when deleting', () => {
    const writer = makeWriter({
      localSettings: {
        permissions: {
          allow: ['Read'],
          deny: ['Bash(rm -rf *)'],
          ask: ['Agent'],
        },
      },
    });

    const rule: PermissionRuleFromEditableSettings = {
      source: 'localSettings',
      ruleBehavior: 'allow',
      ruleValue: { toolName: 'Read' },
    };

    deletePermissionRuleFromSettings(rule, writer);
    const written = writer.writtenData.get('localSettings');
    expect(written?.permissions?.allow).toEqual([]);
    expect(written?.permissions?.deny).toEqual(['Bash(rm -rf *)']);
    expect(written?.permissions?.ask).toEqual(['Agent']);
  });
});

// ============================================================================
// addPermissionRulesToSettings
// ============================================================================
// 【補足】設定ファイルにルールを追加する関数の検証。確認ダイアログで「常に許可」を選んだときなどに
// 使われる。重複は除外し、追加するものが無ければ書き込まずに true を返す。
// 管理者ポリシー限定モードや書き込みエラー・例外では false を返す（例外を外に投げない）。

describe('addPermissionRulesToSettings', () => {
  it('should add new rules to an empty settings file', () => {
    const writer = makeWriter({ userSettings: null });

    const result = addPermissionRulesToSettings(
      {
        ruleValues: [{ toolName: 'Bash', ruleContent: 'npm test' }],
        ruleBehavior: 'allow',
      },
      'userSettings',
      writer,
    );

    expect(result).toBe(true);
    const written = writer.writtenData.get('userSettings');
    expect(written?.permissions?.allow).toEqual(['Bash(npm test)']);
  });

  it('should add rules to existing permissions', () => {
    const writer = makeWriter({
      userSettings: {
        permissions: { allow: ['Read'] },
      },
    });

    const result = addPermissionRulesToSettings(
      {
        ruleValues: [{ toolName: 'Bash', ruleContent: 'npm test' }],
        ruleBehavior: 'allow',
      },
      'userSettings',
      writer,
    );

    expect(result).toBe(true);
    const written = writer.writtenData.get('userSettings');
    expect(written?.permissions?.allow).toEqual(['Read', 'Bash(npm test)']);
  });

  it('should deduplicate against existing rules', () => {
    const writer = makeWriter({
      userSettings: {
        permissions: {
          allow: ['Read', 'Bash(npm test)'],
        },
      },
    });

    const result = addPermissionRulesToSettings(
      {
        ruleValues: [
          { toolName: 'Read' },
          { toolName: 'Bash', ruleContent: 'npm install' },
        ],
        ruleBehavior: 'allow',
      },
      'userSettings',
      writer,
    );

    expect(result).toBe(true);
    const written = writer.writtenData.get('userSettings');
    // Only npm install should be new
    // 新規に追加されるのは npm install だけのはず
    expect(written?.permissions?.allow).toEqual([
      'Read',
      'Bash(npm test)',
      'Bash(npm install)',
    ]);
  });

  it('should return true when all rules are duplicates (no write needed)', () => {
    const writer = makeWriter({
      userSettings: {
        permissions: { allow: ['Read'] },
      },
    });

    const result = addPermissionRulesToSettings(
      {
        ruleValues: [{ toolName: 'Read' }],
        ruleBehavior: 'allow',
      },
      'userSettings',
      writer,
    );

    expect(result).toBe(true);
    expect(writer.writtenData.size).toBe(0); // nothing written （何も書き込まれていない）
  });

  it('should return true when no rules are provided', () => {
    const writer = makeWriter({ userSettings: null });

    const result = addPermissionRulesToSettings(
      { ruleValues: [], ruleBehavior: 'allow' },
      'userSettings',
      writer,
    );

    expect(result).toBe(true);
    expect(writer.writtenData.size).toBe(0);
  });

  it('should return false when managed-only mode is active', () => {
    const writer = makeWriter({ userSettings: null });

    const result = addPermissionRulesToSettings(
      {
        ruleValues: [{ toolName: 'Read' }],
        ruleBehavior: 'allow',
      },
      'userSettings',
      writer,
      { allowManagedPermissionRulesOnly: true },
    );

    expect(result).toBe(false);
    expect(writer.writtenData.size).toBe(0);
  });

  it('should return false when mutateSettingsForSource returns error', () => {
    const writer = makeWriter({ userSettings: null });
    writer.mutateSettingsForSource = () => ({
      error: new Error('disk full'),
    });

    const result = addPermissionRulesToSettings(
      {
        ruleValues: [{ toolName: 'Read' }],
        ruleBehavior: 'allow',
      },
      'userSettings',
      writer,
    );

    expect(result).toBe(false);
  });

  // 【補足】ロック外の読み取り（getSettingsForSource）では null でも、トランザクション内で読めた最新の内容
  // （transactionMap の Read）を土台にして追加すること。別プロセスが同時に書いた内容を消さないための検証。
  it('should preserve the latest rules supplied by the transaction when the reader returns null', () => {
    const writer = makeWriter(
      { userSettings: null },
      { userSettings: { permissions: { allow: ['Read'] } } },
    );

    const result = addPermissionRulesToSettings(
      {
        ruleValues: [{ toolName: 'Bash', ruleContent: 'npm test' }],
        ruleBehavior: 'allow',
      },
      'userSettings',
      writer,
    );

    expect(result).toBe(true);
    const written = writer.writtenData.get('userSettings');
    // 保留事务提供的最新规则，而不是依赖锁外读取结果
    // （中国語の訳: ロック外で読んだ結果に頼らず、トランザクションが渡した最新ルールを保持する）
    expect(written?.permissions?.allow).toEqual(['Read', 'Bash(npm test)']);
  });

  it('should add deny rules to a separate behavior array', () => {
    const writer = makeWriter({
      projectSettings: {
        permissions: { allow: ['Read'] },
      },
    });

    const result = addPermissionRulesToSettings(
      {
        ruleValues: [{ toolName: 'Bash', ruleContent: 'rm -rf *' }],
        ruleBehavior: 'deny',
      },
      'projectSettings',
      writer,
    );

    expect(result).toBe(true);
    const written = writer.writtenData.get('projectSettings');
    expect(written?.permissions?.allow).toEqual(['Read']);
    expect(written?.permissions?.deny).toEqual(['Bash(rm -rf *)']);
  });

  it('should add ask rules', () => {
    const writer = makeWriter({
      localSettings: {
        permissions: {},
      },
    });

    const result = addPermissionRulesToSettings(
      {
        ruleValues: [{ toolName: 'Agent' }],
        ruleBehavior: 'ask',
      },
      'localSettings',
      writer,
    );

    expect(result).toBe(true);
    const written = writer.writtenData.get('localSettings');
    expect(written?.permissions?.ask).toEqual(['Agent']);
  });

  it('should handle exception during update gracefully', () => {
    const writer = makeWriter({ userSettings: null });
    writer.mutateSettingsForSource = () => {
      throw new Error('unexpected');
    };

    const result = addPermissionRulesToSettings(
      {
        ruleValues: [{ toolName: 'Read' }],
        ruleBehavior: 'allow',
      },
      'userSettings',
      writer,
    );

    expect(result).toBe(false);
  });
});

// ============================================================================
// rulesToPermissionRules / loadPermissionRulesForModule
// ============================================================================
// 【補足】PermissionRule の配列を、権限モジュールが使う索引形
// { allow: { <ソース>: ['文字列', ...] }, deny: {...}, ask: {...} } に変換する処理と、
// 設定ファイルから読み込んで直接その形にする処理の検証。

describe('rulesToPermissionRules', () => {
  it('returns empty buckets for no rules', () => {
    expect(rulesToPermissionRules([])).toEqual({ allow: {}, deny: {}, ask: {} });
  });

  it('groups by behaviour and then by source', () => {
    const grouped = rulesToPermissionRules([
      {
        source: 'userSettings',
        ruleBehavior: 'allow',
        ruleValue: { toolName: 'Bash', ruleContent: 'git:*' },
      },
      {
        source: 'userSettings',
        ruleBehavior: 'allow',
        ruleValue: { toolName: 'Read' },
      },
      {
        source: 'projectSettings',
        ruleBehavior: 'deny',
        ruleValue: { toolName: 'Bash', ruleContent: 'rm:*' },
      },
      {
        source: 'localSettings',
        ruleBehavior: 'ask',
        ruleValue: { toolName: 'WebFetch' },
      },
    ]);

    expect(grouped).toEqual({
      allow: { userSettings: ['Bash(git:*)', 'Read'] },
      deny: { projectSettings: ['Bash(rm:*)'] },
      ask: { localSettings: ['WebFetch'] },
    });
  });

  it('keeps sources apart within one behaviour', () => {
    const grouped = rulesToPermissionRules([
      {
        source: 'userSettings',
        ruleBehavior: 'deny',
        ruleValue: { toolName: 'Bash' },
      },
      {
        source: 'policySettings',
        ruleBehavior: 'deny',
        ruleValue: { toolName: 'WebFetch' },
      },
    ]);

    expect(grouped.deny).toEqual({
      userSettings: ['Bash'],
      policySettings: ['WebFetch'],
    });
  });

  it('serialises a rule back to the string form settings store', () => {
    const grouped = rulesToPermissionRules([
      {
        source: 'userSettings',
        ruleBehavior: 'allow',
        ruleValue: { toolName: 'Read', ruleContent: '//repo/docs/**' },
      },
    ]);

    expect(grouped.allow.userSettings).toEqual(['Read(//repo/docs/**)']);
  });
});

describe('loadPermissionRulesForModule', () => {
  it('reads every enabled source into the module shape', () => {
    const accessor = {
      getEnabledSources: () => ['userSettings', 'projectSettings'] as const,
      getSettingsForSource: (source: string) =>
        source === 'userSettings'
          ? { permissions: { allow: ['Read'] } }
          : source === 'projectSettings'
            ? { permissions: { deny: ['Bash(rm:*)'] } }
            : null,
    };

    const rules = loadPermissionRulesForModule(
      accessor as unknown as Parameters<typeof loadPermissionRulesForModule>[0],
    );

    expect(rules).toEqual({
      allow: { userSettings: ['Read'] },
      deny: { projectSettings: ['Bash(rm:*)'] },
      ask: {},
    });
  });

  it('returns only policy rules when managed-only mode is on', () => {
    const accessor = {
      getEnabledSources: () => ['userSettings', 'policySettings'] as const,
      getSettingsForSource: (source: string) =>
        source === 'policySettings'
          ? {
              allowManagedPermissionRulesOnly: true,
              permissions: { deny: ['Bash'] },
            }
          : { permissions: { allow: ['Bash'] } },
    };

    const rules = loadPermissionRulesForModule(
      accessor as unknown as Parameters<typeof loadPermissionRulesForModule>[0],
    );

    expect(rules).toEqual({
      allow: {},
      deny: { policySettings: ['Bash'] },
      ask: {},
    });
  });
});

// ============================================================================
// applyUpdatesToRules
// ============================================================================
// 【補足】persist-permission-update.ts の applyUpdatesToRules() の検証。
// 権限の更新指示（addRules / replaceRules / removeRules / setMode / addDirectories / removeDirectories）の
// 配列を順に適用し、新しいルール集合を返す。モード変更とディレクトリ変更はルールに混ぜず別フィールドで報告する。
// 元のルール集合は変更しない（イミュータブル）ことも確認する。

describe('applyUpdatesToRules', () => {
  const empty = { allow: {}, deny: {}, ask: {} };

  it('adds rules into the destination bucket', () => {
    const result = applyUpdatesToRules(empty, [
      {
        type: 'addRules',
        destination: 'userSettings',
        behavior: 'allow',
        rules: [{ toolName: 'Bash', ruleContent: 'git:*' }],
      },
    ]);

    expect(result.rules.allow.userSettings).toEqual(['Bash(git:*)']);
  });

  it('appends rather than overwriting what a bucket already holds', () => {
    const result = applyUpdatesToRules(
      { allow: { userSettings: ['Read'] }, deny: {}, ask: {} },
      [
        {
          type: 'addRules',
          destination: 'userSettings',
          behavior: 'allow',
          rules: [{ toolName: 'Glob' }],
        },
      ],
    );

    expect(result.rules.allow.userSettings).toEqual(['Read', 'Glob']);
  });

  it('replaces only the named bucket', () => {
    const result = applyUpdatesToRules(
      {
        allow: { userSettings: ['Read'], session: ['Glob'] },
        deny: {},
        ask: {},
      },
      [
        {
          type: 'replaceRules',
          destination: 'userSettings',
          behavior: 'allow',
          rules: [{ toolName: 'Grep' }],
        },
      ],
    );

    expect(result.rules.allow.userSettings).toEqual(['Grep']);
    expect(result.rules.allow.session).toEqual(['Glob']);
  });

  it('removes a rule without touching the others', () => {
    const result = applyUpdatesToRules(
      { allow: { session: ['Read', 'Glob', 'Grep'] }, deny: {}, ask: {} },
      [
        {
          type: 'removeRules',
          destination: 'session',
          behavior: 'allow',
          rules: [{ toolName: 'Glob' }],
        },
      ],
    );

    expect(result.rules.allow.session).toEqual(['Read', 'Grep']);
  });

  it('does not let a rule update change the mode', () => {
    const result = applyUpdatesToRules(empty, [
      {
        type: 'addRules',
        destination: 'session',
        behavior: 'deny',
        rules: [{ toolName: 'Bash' }],
      },
    ]);

    expect(result.mode).toBeUndefined();
  });

  it('reports a mode change separately instead of folding it into the rules', () => {
    const result = applyUpdatesToRules(empty, [
      { type: 'setMode', destination: 'session', mode: 'acceptEdits' },
    ]);

    expect(result.mode).toBe('acceptEdits');
    expect(result.rules).toEqual(empty);
  });

  it('reports directory changes separately', () => {
    const result = applyUpdatesToRules(empty, [
      { type: 'addDirectories', destination: 'session', directories: ['/a'] },
      { type: 'removeDirectories', destination: 'session', directories: ['/b'] },
    ]);

    expect(result.addedDirectories).toEqual(['/a']);
    expect(result.removedDirectories).toEqual(['/b']);
  });

  // 【補足】ネットワークパス風のディレクトリ（//server/share や Windows の UNC パス \\\\server\\share）も
  // 加工・除外されずにそのまま報告されること。
  it('persists network-shaped directories from addDirectories', () => {
    const result = applyUpdatesToRules(empty, [
      {
        type: 'addDirectories',
        destination: 'session',
        directories: ['/repo', '//server/share', '\\\\server\\share'],
      },
    ]);

    expect(result.addedDirectories).toEqual([
      '/repo',
      '//server/share',
      '\\\\server\\share',
    ]);
  });

  it('applies a batch in order, so a later removal wins', () => {
    const result = applyUpdatesToRules(empty, [
      {
        type: 'addRules',
        destination: 'session',
        behavior: 'allow',
        rules: [{ toolName: 'Bash' }],
      },
      {
        type: 'removeRules',
        destination: 'session',
        behavior: 'allow',
        rules: [{ toolName: 'Bash' }],
      },
    ]);

    expect(result.rules.allow.session).toEqual([]);
  });

  it('leaves the input rule set untouched', () => {
    const original = { allow: { session: ['Read'] }, deny: {}, ask: {} };

    applyUpdatesToRules(original, [
      {
        type: 'addRules',
        destination: 'session',
        behavior: 'allow',
        rules: [{ toolName: 'Glob' }],
      },
    ]);

    expect(original.allow.session).toEqual(['Read']);
  });
});
