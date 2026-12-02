/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { skillRestrictionNames } from '@qwen-code/qwen-code-core';
import { SettingScope, type LoadedSettings } from './settings.js';

export interface SkillDisablement {
  reason: 'hard' | 'default';
  lockedScope?: 'system' | 'user' | 'systemDefaults';
}

export type SkillSettingListKey = 'disabled' | 'defaultDisabled' | 'enabled';

export type UserSkillActivation =
  | { state: 'enabled' }
  | { state: 'disabled'; mode?: 'hard' | 'default' };

export interface ResolvedSkillSettings {
  disabledNames: ReadonlySet<string>;
  defaultDisabledNames: ReadonlySet<string>;
  enabledNames: ReadonlySet<string>;
  disablements: ReadonlyMap<string, SkillDisablement>;
}

interface WorkspaceSkillSettingLists {
  disabled: string[];
  enabled: string[];
}

export function normalizeSkillNames(value: unknown): Set<string> {
  if (!Array.isArray(value)) return new Set();
  return new Set(
    value
      .filter((name): name is string => typeof name === 'string')
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function skillSettingStrings(
  settings: LoadedSettings,
  scope: SettingScope,
  key: SkillSettingListKey,
): string[] {
  const value = settings.forScope(scope).settings.skills?.[key];
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === 'string')
    : [];
}

export function resolveSkillSettings(
  settings: LoadedSettings,
): ResolvedSkillSettings {
  const hardDisabled = normalizeSkillNames(settings.merged.skills?.disabled);
  const defaultDisabled = normalizeSkillNames(
    settings.merged.skills?.defaultDisabled,
  );
  const enabled = normalizeSkillNames(settings.merged.skills?.enabled);
  const disablements = new Map<string, SkillDisablement>();

  for (const name of defaultDisabled) {
    if (!enabled.has(name)) disablements.set(name, { reason: 'default' });
  }

  const lockedScopes = [
    [SettingScope.SystemDefaults, 'systemDefaults'],
    [SettingScope.User, 'user'],
    [SettingScope.System, 'system'],
  ] as const;
  const lockedByName = new Map<
    string,
    NonNullable<SkillDisablement['lockedScope']>
  >();
  for (const [scope, label] of lockedScopes) {
    for (const name of normalizeSkillNames(
      skillSettingStrings(settings, scope, 'disabled'),
    )) {
      lockedByName.set(name, label);
    }
  }

  for (const name of hardDisabled) {
    const lockedScope = lockedByName.get(name);
    disablements.set(name, {
      reason: 'hard',
      ...(lockedScope ? { lockedScope } : {}),
    });
  }

  return {
    disabledNames: new Set(disablements.keys()),
    defaultDisabledNames: defaultDisabled,
    enabledNames: enabled,
    disablements,
  };
}

/**
 * Finds the settings entry a surface should blame for a skill, in a map keyed
 * by settings-entry name.
 *
 * A restriction blocks a skill under either spelling — `name` is the registry
 * identity and carries the extension prefix, `authoredName` is what an existing
 * entry may hold from before that prefix existed — so a lookup that keys on one
 * of them silently reports "nothing blocks this". The wrong reason, or no
 * reason, on a row the config has already gated: the picker then offers a
 * toggle that appears to do nothing. `skillRestrictionNames` already returns
 * both spellings normalized and registry-first, so there is nothing to
 * re-normalize here and the registry-name entry wins a tie.
 *
 * 日本語
 * 設定項目名で引けるマップから、スキルが制限された理由として画面に示す項目を探す。
 * 制限はどちらの名前でもスキルに適用する。`name` は拡張機能の接頭辞を含むレジストリ上の識別子、`authoredName` はその接頭辞の導入前に設定項目に残っている可能性がある名前。一方だけを検索すると「制限なし」と誤って返し、すでに制限された行に原因を表示できなかったり、効かないトグルを表示したりする。`skillRestrictionNames` は両方を正規化し、レジストリ名を先に返す。ここで再度正規化する必要はなく、同条件ならレジストリ名の項目を優先する。
 */
export function lookupSkillSetting<T>(
  entries: ReadonlyMap<string, T>,
  skill: { name: string; authoredName?: string },
): T | undefined {
  for (const name of skillRestrictionNames(skill)) {
    const found = entries.get(name);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function lookupSkillDisablement(
  disablements: ReadonlyMap<string, SkillDisablement>,
  skill: { name: string; authoredName?: string },
): SkillDisablement | undefined {
  // A hard block beats a default one whichever spelling carries it; the
  // registry-first walk would otherwise report the weaker entry in
  // mixed-spelling states. Among hard entries, one carrying lockedScope
  // names the scope the user has to edit, so it wins over an unlocked
  // hard entry either spelling holds.
  //
  // 日本語
  // 強制ブロックは、どちらの名前に指定されていても既定のブロックより優先する。
  // 単にレジストリ名から順に探索すると、名前の表記が混在する場合に
  // 弱い方の項目を返してしまう。強制ブロックどうしでは、lockedScope があれば
  // ユーザーが編集すべきスコープを示せるため、
  // どちらの名前にあってもスコープ情報のない強制ブロックより優先する。
  let fallback: SkillDisablement | undefined;
  let hard: SkillDisablement | undefined;
  for (const name of skillRestrictionNames(skill)) {
    const found = disablements.get(name);
    if (found?.reason === 'hard') {
      if (found.lockedScope) return found;
      hard ??= found;
      continue;
    }
    fallback ??= found;
  }
  return hard ?? fallback;
}

export interface SkillToggleBlock {
  reason: 'hard' | 'default';
  list: 'disabled' | 'defaultDisabled';
  entry: string;
  scope: 'SystemDefaults' | 'User' | 'Workspace' | 'System';
}

/**
 * Decides whether a workspace toggle can change a skill's state at all, and
 * names the entry that forbids it when it cannot.
 *
 * A skill's registry identity carries its extension prefix while an entry
 * written before that prefix existed holds the authored spelling, so both
 * are checked — a miss here renders a locked skill as a toggleable row, or
 * lets a surface that writes settings report an enable the config still
 * forbids. Entries the toggle cannot cancel lock the row the same way a
 * higher scope does: a bare disablement keeps gating under either spelling,
 * and only an `enabled` entry identical to a `defaultDisabled` one cancels
 * it at resolve time. `lockedIn` labels the block for the picker row;
 * `blockIn` returns the same decision structured, for callers that persist
 * settings and must answer with more than a label. Workspace entries join
 * the inputs only while the workspace is trusted — the merge drops it
 * otherwise, so an untrusted repo's stale entries disable nothing.
 *
 * 日本語
 * ワークスペースのトグルでスキルの状態を変更できるか判定し、できない場合は制限している項目を示す。
 * レジストリ上の識別子は拡張機能の接頭辞を含むが、接頭辞が導入される前の項目は定義時の名前を使う。この両方を確認しないと、ロック中のスキルにトグルを表示したり、設定への書き込み側で実際には禁止された有効化を成功と扱ったりする。トグルで取り消せない項目は、上位スコープと同じように行をロックする。無条件の無効化はどちらの名前でも有効で、`defaultDisabled` と全く同じ名前の `enabled` 項目だけが解決時にその既定の無効化を取り消す。`lockedIn` はピッカーの行に制限の理由を出し、`blockIn` は設定を永続化する側がラベル以上の情報を返せるよう、同じ判定を構造化して返す。ワークスペースの項目は信頼されているときだけ入力に加える。信頼されていなければマージ時に除かれるため、そのリポジトリの古い項目では何も無効にならない。
 */
export function buildHigherDisabled(settings: LoadedSettings): {
  lockedIn: (skill: { name: string; authoredName?: string }) => string | null;
  blockIn: (skill: {
    name: string;
    authoredName?: string;
  }) => SkillToggleBlock | null;
} {
  // Inserted lowest-precedence first so the highest scope that names an
  // entry wins. SystemDefaults < User < Workspace < System matches the
  // merge order in `settings.ts`.
  //
  // 日本語
  // 優先度の低いスコープから追加し、項目を指定する最上位のスコープを優先する。
  // SystemDefaults、User、Workspace、System の順で、
  // `settings.ts` のマージ順に合わせる。
  const scopeOfEntry = new Map<string, SkillToggleBlock['scope']>();
  for (const [scope, label] of [
    [SettingScope.SystemDefaults, 'SystemDefaults'],
    [SettingScope.User, 'User'],
    [SettingScope.System, 'System'],
  ] as const) {
    for (const name of normalizeSkillNames(
      skillSettingStrings(settings, scope, 'disabled'),
    )) {
      scopeOfEntry.set(name, label);
    }
  }
  const hardEntries = new Map<string, SkillToggleBlock['scope']>();
  const defaultEntries = new Map<string, SkillToggleBlock['scope']>();
  for (const [scope, label] of [
    [SettingScope.SystemDefaults, 'SystemDefaults'],
    [SettingScope.User, 'User'],
    [SettingScope.Workspace, 'Workspace'],
    [SettingScope.System, 'System'],
  ] as const) {
    if (scope === SettingScope.Workspace && !settings.isTrusted) continue;
    for (const name of normalizeSkillNames(
      skillSettingStrings(settings, scope, 'disabled'),
    )) {
      hardEntries.set(name, label);
    }
    for (const name of normalizeSkillNames(
      skillSettingStrings(settings, scope, 'defaultDisabled'),
    )) {
      defaultEntries.set(name, label);
    }
  }
  const enabledEntries = new Set(
    (
      [
        SettingScope.SystemDefaults,
        SettingScope.User,
        SettingScope.System,
        ...(settings.isTrusted ? [SettingScope.Workspace] : []),
      ] as SettingScope[]
    ).flatMap((scope) => [
      ...normalizeSkillNames(skillSettingStrings(settings, scope, 'enabled')),
    ]),
  );
  const workspaceDisabled = new Set(
    settings.isTrusted
      ? normalizeSkillNames(
          skillSettingStrings(settings, SettingScope.Workspace, 'disabled'),
        )
      : [],
  );
  const blockIn = (skill: {
    name: string;
    authoredName?: string;
  }): SkillToggleBlock | null => {
    const registry = skill.name.trim().toLowerCase();
    const spellings = skillRestrictionNames(skill);
    // A higher-scope hard entry wins the blame before any nearer one:
    // deleting the workspace file's copy cannot unlock while it stands.
    //
    // 日本語
    // 上位スコープの強制ブロックが身近なスコープより優先して理由になる。
    // 上位の項目が残る限り、ワークスペースの項目を削除しても解除できない。
    for (const spelling of spellings) {
      const scope = scopeOfEntry.get(spelling);
      if (scope) {
        return { reason: 'hard', list: 'disabled', entry: spelling, scope };
      }
    }
    for (const spelling of spellings) {
      const hard = hardEntries.get(spelling);
      if (hard) {
        // The toggle removes an exact-spelling workspace entry itself.
        //
        // 日本語
        // トグルがワークスペースから直接取り除くのは、名前が完全に一致する項目。
        if (spelling === registry && workspaceDisabled.has(spelling)) {
          continue;
        }
        return {
          reason: 'hard',
          list: 'disabled',
          entry: spelling,
          scope: hard,
        };
      }
      const def = defaultEntries.get(spelling);
      if (def) {
        // A grant identical to the entry cancels it at resolve time — the
        // persisted qualified one, or any identical-spelling bare one.
        //
        // 日本語
        // 許可項目の名前が制限項目と一致すれば、解決時に制限を取り消す。
        // 保存済みの修飾名でも、同一表記の修飾なしの名前でもよい。
        if (spelling === registry || enabledEntries.has(spelling)) continue;
        return {
          reason: 'default',
          list: 'defaultDisabled',
          entry: spelling,
          scope: def,
        };
      }
    }
    return null;
  };
  return {
    blockIn,
    lockedIn: (skill) => {
      const block = blockIn(skill);
      if (!block) return null;
      // A higher-scope hard block labels as the scope alone: the entry
      // name adds nothing the user can act on in another file's list.
      //
      // 日本語
      // 上位スコープの強制ブロックでは、理由のラベルにスコープ名だけを表示する。
      // 別ファイルの一覧にある項目名を表示しても、ユーザーがここで取れる操作は増えない。
      if (block.reason === 'hard' && block.scope !== 'Workspace') {
        return block.scope;
      }
      return `skills.${block.list} '${block.entry}' (${block.scope})`;
    },
  };
}

export function skillToggleBlockForName(
  settings: LoadedSettings,
  skill: { name: string; authoredName?: string },
): SkillToggleBlock | null {
  return buildHigherDisabled(settings).blockIn(skill);
}

function updateTarget(
  names: string[],
  skillName: string,
  include: boolean,
): string[] {
  const normalizedName = skillName.trim().toLowerCase();
  const next: string[] = [];
  let found = false;
  for (const name of names) {
    if (name.trim().toLowerCase() !== normalizedName) {
      next.push(name);
    } else if (include && !found) {
      next.push(skillName);
      found = true;
    }
  }
  if (include && !found) next.push(skillName);
  return next;
}

export function updateWorkspaceSkillSettingLists(
  lists: WorkspaceSkillSettingLists,
  skillName: string,
  enabled: boolean,
): WorkspaceSkillSettingLists {
  if (enabled) {
    return {
      disabled: updateTarget(lists.disabled, skillName, false),
      enabled: updateTarget(lists.enabled, skillName, true),
    };
  }

  return {
    disabled: updateTarget(lists.disabled, skillName, true),
    enabled: updateTarget(lists.enabled, skillName, false),
  };
}

export function updateUserSkillSettingLists(
  lists: Record<SkillSettingListKey, string[]>,
  skillName: string,
  activation: UserSkillActivation,
): Record<SkillSettingListKey, string[]> {
  const target =
    activation.state === 'enabled'
      ? 'enabled'
      : activation.mode === 'default'
        ? 'defaultDisabled'
        : 'disabled';
  const normalized = skillName.trim().toLowerCase();
  const spelling =
    lists[target].find((name) => name.trim().toLowerCase() === normalized) ??
    skillName.trim();
  return {
    disabled: updateTarget(lists.disabled, spelling, target === 'disabled'),
    defaultDisabled: updateTarget(
      lists.defaultDisabled,
      spelling,
      target === 'defaultDisabled',
    ),
    enabled: updateTarget(lists.enabled, spelling, target === 'enabled'),
  };
}

export interface WorkspaceSkillListToggle {
  name: string;
  wasEnabled: boolean;
  isEnabled: boolean;
}

export interface WorkspaceSkillListUpdates {
  disabled: string[];
  enabled: string[];
  disabledChanged: boolean;
  enabledChanged: boolean;
}

/**
 * Computes the workspace `skills.disabled` / `skills.enabled` lists the skills
 * picker should persist after a set of toggle changes.
 *
 * The seed lists are the workspace's current entries. Orphaned entries and
 * declarations duplicated at a higher scope are preserved verbatim: only the
 * toggled, currently-loaded skills passed in `toggles` mutate the lists.
 *
 * 日本語
 * 一連のトグル操作の後、スキルピッカーがワークスペースへ保存する `skills.disabled` と `skills.enabled` の一覧を作る。
 * ワークスペースの現在の項目を初期値にする。対応するスキルがない項目や上位スコープと重複する宣言はそのまま保持する。`toggles` に含まれ、現在読み込まれているスキルだけを一覧上で変更する。
 */
export function computeWorkspaceSkillListUpdates(
  workspaceDisabled: readonly string[],
  workspaceEnabled: readonly string[],
  toggles: readonly WorkspaceSkillListToggle[],
): WorkspaceSkillListUpdates {
  const previousDisabled = [...workspaceDisabled];
  const previousEnabled = [...workspaceEnabled];
  let next: WorkspaceSkillSettingLists = {
    disabled: previousDisabled,
    enabled: previousEnabled,
  };
  for (const toggle of toggles) {
    if (toggle.wasEnabled === toggle.isEnabled) continue;
    next = updateWorkspaceSkillSettingLists(
      next,
      toggle.name,
      toggle.isEnabled,
    );
  }
  return {
    disabled: next.disabled,
    enabled: next.enabled,
    disabledChanged:
      JSON.stringify(previousDisabled) !== JSON.stringify(next.disabled),
    enabledChanged:
      JSON.stringify(previousEnabled) !== JSON.stringify(next.enabled),
  };
}
