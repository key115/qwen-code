/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { SettingScope } from './settings.js';
import {
  buildHigherDisabled,
  computeWorkspaceSkillListUpdates,
  lookupSkillDisablement,
  resolveSkillSettings,
  type SkillDisablement,
  skillToggleBlockForName,
  updateWorkspaceSkillSettingLists,
  updateUserSkillSettingLists,
} from './skill-settings.js';

// 【補足】このファイルの役割: スキル（エージェントが使う手順書・機能パッケージ）の有効/無効設定を扱う
// skill-settings.ts の単体テスト。設定は skills.disabled / skills.defaultDisabled / skills.enabled の 3 つのリストで表す:
//   - disabled: 強制的な無効化（hard）。enabled に書いても解除できない
//   - defaultDisabled: 既定で無効（default）。enabled に同じ名前を書けば有効にできる（opt-in）
//   - enabled: 明示的な有効化
// スキル名は大文字小文字・前後空白を無視して比較する。拡張機能（extension）由来のスキルは 'rust:pdf' のような
// 接頭辞付きのレジストリ名（name）と、接頭辞の無い定義時の名前（authoredName: 'pdf'）の 2 つの表記を持ち、
// 古い設定は後者で書かれている場合があるため、両方を考慮する必要がある。
// 呼び出し元: ui/components/skills/SkillsManagerDialog.tsx（スキルのピッカー画面）、serve/workspace-skills-status.ts など。

// 【補足】LoadedSettings の簡易スタブ。merged（全スコープをマージ済みの skills 設定）と、スコープごとの
// skills 設定（forScope の戻り値）を個別に指定できる。どのスコープが制限の原因かを判定するテストで使う。
// `as never` は戻り値の型チェックを事実上無効にしてどの型にも代入できるようにするテスト用の手法。
function fakeSettings({
  merged,
  system = {},
  systemDefaults = {},
  user = {},
  workspace = {},
  trusted = true,
}: {
  merged: Record<string, unknown>;
  system?: Record<string, unknown>;
  systemDefaults?: Record<string, unknown>;
  user?: Record<string, unknown>;
  workspace?: Record<string, unknown>;
  trusted?: boolean;
}) {
  const byScope = {
    [SettingScope.System]: system,
    [SettingScope.SystemDefaults]: systemDefaults,
    [SettingScope.User]: user,
    [SettingScope.Workspace]: workspace,
  };
  return {
    merged: { skills: merged },
    isTrusted: trusted,
    forScope: (scope: SettingScope) => ({
      settings: { skills: byScope[scope] },
    }),
  } as never;
}

// 【補足】ユーザースコープのリスト更新。指定した 1 つの名前（大文字小文字違いを含む）だけを目的のリストへ移し、
// 接頭辞無しの 'pdf' や別拡張の 'go:pdf' など、似ているが別のエントリには触れないことを確認する。
// 入力の lists 自体は変更せず新しいオブジェクトを返す（イミュータブル）ことも確認している。
describe('updateUserSkillSettingLists', () => {
  it.each([
    [{ state: 'enabled' }, 'enabled'],
    [{ state: 'disabled' }, 'disabled'],
    [{ state: 'disabled', mode: 'default' }, 'defaultDisabled'],
  ] as const)('moves only the explicit name for %j', (activation, target) => {
    const lists = {
      enabled: ['RUST:PDF', 'other-enabled'],
      disabled: ['pdf', 'rust:pdf', 'go:pdf'],
      defaultDisabled: ['rust:pdf', 'other-default'],
    };
    const result = updateUserSkillSettingLists(lists, ' rust:PDF ', activation);
    expect(result.disabled).toContain('pdf');
    expect(result.disabled).toContain('go:pdf');
    expect(result.enabled).toContain('other-enabled');
    expect(result.defaultDisabled).toContain('other-default');
    for (const key of ['enabled', 'disabled', 'defaultDisabled'] as const) {
      expect(
        result[key].filter((name) => name.toLowerCase() === 'rust:pdf'),
      ).toHaveLength(key === target ? 1 : 0);
    }
    expect(lists.enabled).toEqual(['RUST:PDF', 'other-enabled']);
  });

  it('retains an existing target spelling and supports names not yet installed', () => {
    const lists = {
      enabled: ['RUST:PDF'],
      disabled: ['pdf'],
      defaultDisabled: [],
    };
    expect(
      updateUserSkillSettingLists(lists, 'rust:pdf', { state: 'enabled' }),
    ).toEqual(lists);
    expect(
      updateUserSkillSettingLists(lists, 'future', { state: 'enabled' }),
    ).toEqual({ ...lists, enabled: ['RUST:PDF', 'future'] });
  });

  it('preserves bare-name and System restrictions after a qualified enable', () => {
    const user = updateUserSkillSettingLists(
      { enabled: [], disabled: ['pdf', 'rust:pdf'], defaultDisabled: [] },
      'rust:pdf',
      { state: 'enabled' },
    );
    const resolved = resolveSkillSettings(
      fakeSettings({
        merged: { ...user, disabled: [...user.disabled, 'system-skill'] },
        user,
        system: { disabled: ['system-skill'] },
      }),
    );
    expect(resolved.disabledNames.has('pdf')).toBe(true);
    expect(resolved.disabledNames.has('system-skill')).toBe(true);
    expect(user.disabled).toEqual(['pdf']);
  });
});

// 【補足】マージ済み設定から「最終的にどのスキルが無効か（disabledNames）」「なぜ無効か（disablements: hard/default と
// どのスコープでロックされているか）」を解決する。hard の無効化が opt-in より常に優先されること、
// 不正な値（文字列 'all' や null、数値）を無視して落ちないことを検証する。
describe('resolveSkillSettings', () => {
  it('makes Browser Use and Computer Use available by default', () => {
    const result = resolveSkillSettings(fakeSettings({ merged: {} }));

    expect(result.disabledNames).toEqual(new Set());
    expect(result.disablements.has('browser-use')).toBe(false);
    expect(result.disabledNames.has('computer-use')).toBe(false);
  });

  it('lets the skills picker enable, disable, and re-enable Browser Use', () => {
    let lists = { disabled: [] as string[], enabled: [] as string[] };
    for (const enabled of [true, false, true]) {
      lists = updateWorkspaceSkillSettingLists(lists, 'browser-use', enabled);
      const result = resolveSkillSettings(fakeSettings({ merged: lists }));
      expect(result.disabledNames.has('browser-use')).toBe(!enabled);
    }
  });

  it('keeps a hard Browser Use disable authoritative over an explicit opt-in', () => {
    const result = resolveSkillSettings(
      fakeSettings({
        merged: { disabled: ['browser-use'], enabled: [' BROWSER-USE '] },
        user: { disabled: ['browser-use'] },
      }),
    );
    expect(result.disablements.get('browser-use')).toEqual({
      reason: 'hard',
      lockedScope: 'user',
    });
  });

  it('lets a workspace opt-in override a user default case-insensitively', () => {
    const result = resolveSkillSettings(
      fakeSettings({
        merged: {
          defaultDisabled: [' Review ', 'plan'],
          enabled: ['REVIEW'],
        },
        user: { defaultDisabled: [' Review ', 'plan'] },
        workspace: { enabled: ['REVIEW'] },
      }),
    );

    expect(result.disabledNames).toEqual(new Set(['plan']));
    expect(result.enabledNames).toEqual(new Set(['review']));
    expect(result.disablements.get('plan')).toEqual({ reason: 'default' });
    expect(result.disablements.has('review')).toBe(false);
  });

  it('keeps hard disables authoritative and reports their lock scope', () => {
    const result = resolveSkillSettings(
      fakeSettings({
        merged: {
          disabled: ['review'],
          defaultDisabled: ['review'],
          enabled: ['REVIEW'],
        },
        user: { disabled: ['Review'] },
      }),
    );

    expect(result.disabledNames).toEqual(new Set(['review']));
    expect(result.disablements.get('review')).toEqual({
      reason: 'hard',
      lockedScope: 'user',
    });
  });

  it('ignores malformed and empty list entries', () => {
    const result = resolveSkillSettings(
      fakeSettings({
        merged: {
          disabled: 'all',
          defaultDisabled: [null, 42, '  ', 'Valid'],
          enabled: false,
        },
      }),
    );

    expect(result.disabledNames).toEqual(new Set(['valid']));
  });
});

// 【補足】ワークスペーススコープのリスト更新（ピッカーでのトグル 1 回分）。enabled=true なら disabled から除いて
// enabled に追加、false なら逆。関係の無いエントリと既存の並び順は保ち、同じスキルの重複・表記揺れは正規化する。
describe('updateWorkspaceSkillSettingLists', () => {
  it('persists a canonical opt-in for a default-disabled skill', () => {
    expect(
      updateWorkspaceSkillSettingLists(
        { disabled: ['orphan'], enabled: [] },
        'Review',
        true,
      ),
    ).toEqual({ disabled: ['orphan'], enabled: ['Review'] });
  });

  it('keeps unrelated entries and canonicalizes matching entries', () => {
    expect(
      updateWorkspaceSkillSettingLists(
        {
          disabled: ['orphan', ' REVIEW ', 'review'],
          enabled: ['other', 'ReViEw'],
        },
        'review',
        false,
      ),
    ).toEqual({ disabled: ['orphan', 'review'], enabled: ['other'] });
  });

  it('records an explicit opt-in even without a default disable', () => {
    expect(
      updateWorkspaceSkillSettingLists(
        { disabled: ['review'], enabled: [] },
        'review',
        true,
      ),
    ).toEqual({ disabled: [], enabled: ['review'] });
  });

  it('does not reorder an already canonical hard disable', () => {
    expect(
      updateWorkspaceSkillSettingLists(
        { disabled: ['review', 'orphan'], enabled: [] },
        'review',
        false,
      ),
    ).toEqual({ disabled: ['review', 'orphan'], enabled: [] });
  });
});

// 【補足】ピッカーで複数のトグルをまとめて保存するときの計算。toggles には読み込み済みスキルの変更前後
// （wasEnabled / isEnabled）が入る。現在読み込まれていないスキルのエントリ（orphan）は消さずに残し、
// 変更有無（disabledChanged / enabledChanged）を返して、不要なファイル書き込みを避けられるようにする。
describe('computeWorkspaceSkillListUpdates', () => {
  it('preserves orphaned workspace disables the picker does not manage', () => {
    // 'orphan' is not a loaded skill (different branch, uninstalled extension,
    // deleted skills dir), so it must survive untouched even though only
    // 'review' is toggled.
    //
    // 日本語
    // 'orphan' は読み込まれたスキルではない。別ブランチにある、拡張機能が解除された、
    // スキルディレクトリが削除された、などが該当する。
    // 'review' だけを切り替えても、'orphan' の項目はそのまま残す。
    const result = computeWorkspaceSkillListUpdates(
      ['orphan', 'review'],
      [],
      [
        {
          name: 'review',
          wasEnabled: false,
          isEnabled: true,
        },
      ],
    );

    expect(result.disabled).toEqual(['orphan']);
    expect(result.disabledChanged).toBe(true);
    expect(result.enabled).toEqual(['review']);
    expect(result.enabledChanged).toBe(true);
  });

  it('preserves workspace declarations that duplicate higher-scope entries', () => {
    const result = computeWorkspaceSkillListUpdates(
      ['locked', 'orphan', 'review'],
      [],
      [
        {
          name: 'review',
          wasEnabled: false,
          isEnabled: true,
        },
      ],
    );

    expect(result.disabled).toEqual(['locked', 'orphan']);
    expect(result.disabledChanged).toBe(true);
  });

  it('reports no change when nothing toggled and lists already match', () => {
    const result = computeWorkspaceSkillListUpdates(
      ['orphan'],
      [],
      [
        {
          name: 'review',
          wasEnabled: true,
          isEnabled: true,
        },
      ],
    );

    expect(result.disabled).toEqual(['orphan']);
    expect(result.disabledChanged).toBe(false);
    expect(result.enabledChanged).toBe(false);
  });

  it('records an explicit opt-in when enabling a default-disabled skill', () => {
    const result = computeWorkspaceSkillListUpdates(
      [],
      [],
      [
        {
          name: 'Review',
          wasEnabled: false,
          isEnabled: true,
        },
      ],
    );

    expect(result.enabled).toEqual(['Review']);
    expect(result.enabledChanged).toBe(true);
  });

  it('writes the registry name and clears only that entry', () => {
    const updates = computeWorkspaceSkillListUpdates(
      ['pdf', 'other'],
      [],
      [{ name: 'rust:pdf', wasEnabled: false, isEnabled: true }],
    );
    // `pdf` is a different skill's legacy entry and must survive untouched:
    // enabling one skill can never clear a broader disablement.
    //
    // 日本語
    // `pdf` は別のスキルの旧形式の項目なので、そのまま残す。
    // 一つのスキルを有効にしても、より広い無効化設定は解除しない。
    expect(updates.disabled).toEqual(['pdf', 'other']);
    expect(updates.enabled).toEqual(['rust:pdf']);
  });

  it('disabling writes the registry name, not the authored one', () => {
    const updates = computeWorkspaceSkillListUpdates(
      [],
      ['rust:pdf'],
      [{ name: 'rust:pdf', wasEnabled: true, isEnabled: false }],
    );

    expect(updates.disabled).toEqual(['rust:pdf']);
    expect(updates.enabled).toEqual([]);
  });
});

// 【補足】あるスキルの無効化理由を、レジストリ名（'rust:pdf'）と定義時の名前（'pdf'）の両方で検索する。
// 両方にある場合の優先順位: hard を default より優先し、hard 同士ならロック元スコープ（lockedScope）を持つ方を優先する。
// これにより画面に「どのスコープのどの設定を編集すれば解除できるか」を正しく表示できる。
describe('lookupSkillDisablement', () => {
  const hard: SkillDisablement = { reason: 'hard', lockedScope: 'user' };
  const byAuthored = new Map<string, SkillDisablement>([['pdf', hard]]);
  const byRegistry = new Map<string, SkillDisablement>([['rust:pdf', hard]]);
  const prefixed = { name: 'rust:pdf', authoredName: 'pdf' };

  it('finds the entry written under the registry name', () => {
    expect(lookupSkillDisablement(byRegistry, prefixed)).toBe(hard);
  });

  it('finds the legacy entry written under the authored name', () => {
    expect(lookupSkillDisablement(byAuthored, prefixed)).toBe(hard);
  });

  it('prefers the registry-name entry when both spellings are present', () => {
    const entries = new Map<string, SkillDisablement>([
      ['pdf', { reason: 'default' }],
      ['rust:pdf', hard],
    ]);

    expect(lookupSkillDisablement(entries, prefixed)).toBe(hard);
  });

  it('prefers the hard entry even when the registry spelling carries the weaker one', () => {
    const entries = new Map<string, SkillDisablement>([
      ['rust:pdf', { reason: 'default' }],
      ['pdf', hard],
    ]);

    expect(lookupSkillDisablement(entries, prefixed)).toBe(hard);
  });

  it('prefers the hard entry carrying lockedScope over an unlocked one', () => {
    // The registry-spelling hard block carries no attribution; the authored
    // one names the scope the user has to edit, so wire surfaces must surface
    // it even though the registry spelling is walked first.
    //
    // 日本語
    // レジストリ名による強制ブロックには由来の情報がなく、定義時の名前による項目には
    // ユーザーが編集するスコープが記録されている。
    // レジストリ名を先に調べる場合でも、通信インターフェースには後者の情報を返す。
    const entries = new Map<string, SkillDisablement>([
      ['rust:pdf', { reason: 'hard' }],
      ['pdf', hard],
    ]);

    expect(lookupSkillDisablement(entries, prefixed)).toBe(hard);
  });

  it('normalizes the skill name it is given', () => {
    expect(
      lookupSkillDisablement(byRegistry, {
        name: ' RUST:Pdf ',
        authoredName: ' PDF ',
      }),
    ).toBe(hard);
  });

  it('finds the registry-name entry for a skill with no authored spelling', () => {
    // Registration omits `authoredName` whenever the two spellings coincide, so
    // the registry name is the only key this lookup can be handed.
    //
    // 日本語
    // 二つの名前が同じ場合、登録時に `authoredName` を省略する。
    // その場合、この検索が受け取るキーはレジストリ名だけである。
    expect(lookupSkillDisablement(byRegistry, { name: 'rust:pdf' })).toBe(hard);
  });

  it('does not match another extension skill that shares the authored name', () => {
    // A restriction on `other:pdf` says nothing about `rust:pdf`: the authored
    // spelling is shared across extensions, the registry identity is not.
    //
    // 日本語
    // `other:pdf` にかかる制限は `rust:pdf` には及ばない。
    // 定義時の名前は拡張機能をまたいで共通するが、レジストリ上の識別子は異なる。
    expect(
      lookupSkillDisablement(
        new Map<string, SkillDisablement>([['other:pdf', hard]]),
        { name: 'rust:pdf', authoredName: 'pdf' },
      ),
    ).toBeUndefined();
  });

  it('still matches a skill that has one spelling', () => {
    expect(
      lookupSkillDisablement(
        new Map<string, SkillDisablement>([['review', hard]]),
        { name: 'review' },
      ),
    ).toBe(hard);
    expect(
      lookupSkillDisablement(byAuthored, { name: 'review', authoredName: '' }),
    ).toBeUndefined();
  });
});

// 【補足】ワークスペースのトグルで変更できない（ロックされた）スキルを判定する。blockIn は構造化された理由
// （reason / list / entry / scope）を、lockedIn は画面表示用のラベル文字列を返す。null ならロックされていない。
// 例: ワークスペースに接頭辞無しの 'pdf' がある場合、'demo:pdf' をトグルで有効化しても 'pdf' の無効化が残って
// 効かないため、ロックとして扱う。完全に同じ表記のエントリならトグルで取り除けるのでロックしない。
// 未信頼ワークスペースの設定はマージ時に除かれるため、ロックの原因にもしない。
describe('buildHigherDisabled', () => {
  const prefixed = { name: 'demo:pdf', authoredName: 'pdf' };

  it('blocks a qualified grant on the legacy bare workspace entry', () => {
    const higher = buildHigherDisabled(
      fakeSettings({
        merged: {},
        workspace: { disabled: ['pdf'] },
      }),
    );

    expect(higher.blockIn(prefixed)).toEqual({
      reason: 'hard',
      list: 'disabled',
      entry: 'pdf',
      scope: 'Workspace',
    });
    expect(higher.lockedIn(prefixed)).toBe("skills.disabled 'pdf' (Workspace)");
  });

  it('lets the toggle remove an exact-spelling workspace entry', () => {
    const higher = buildHigherDisabled(
      fakeSettings({
        merged: {},
        workspace: { disabled: ['demo:pdf'] },
      }),
    );

    expect(higher.blockIn(prefixed)).toBeNull();
    expect(higher.lockedIn(prefixed)).toBeNull();
  });

  it('blames the higher scope holding the entry over the workspace one', () => {
    const higher = buildHigherDisabled(
      fakeSettings({
        merged: {},
        user: { disabled: ['pdf'] },
        workspace: { disabled: ['pdf'] },
      }),
    );

    expect(higher.blockIn(prefixed)).toEqual({
      reason: 'hard',
      list: 'disabled',
      entry: 'pdf',
      scope: 'User',
    });
    expect(higher.lockedIn(prefixed)).toBe('User');
  });

  it('blocks a grant a bare defaultDisabled entry keeps gating', () => {
    const higher = buildHigherDisabled(
      fakeSettings({
        merged: {},
        workspace: { defaultDisabled: ['pdf'] },
      }),
    );

    expect(higher.blockIn(prefixed)).toEqual({
      reason: 'default',
      list: 'defaultDisabled',
      entry: 'pdf',
      scope: 'Workspace',
    });
  });

  it('lets an identical-spelling grant cancel the defaultDisabled entry', () => {
    const higher = buildHigherDisabled(
      fakeSettings({
        merged: {},
        workspace: { defaultDisabled: ['pdf'], enabled: ['pdf'] },
      }),
    );

    expect(higher.blockIn(prefixed)).toBeNull();
  });

  it('ignores workspace entries while the workspace is untrusted', () => {
    const higher = buildHigherDisabled(
      fakeSettings({
        merged: {},
        workspace: { disabled: ['pdf'] },
        trusted: false,
      }),
    );

    expect(higher.blockIn(prefixed)).toBeNull();
  });
});

// 【補足】API などから名前だけでトグル要求が来た場合のロック判定。修飾名（'demo:pdf'）なら定義時の名前も
// 調べるが、修飾無しの名前（'pdf'）では 'demo:pdf' の制限を引き継がない。
describe('skillToggleBlockForName', () => {
  it('uses the resolved authored spelling for a qualified request name', () => {
    expect(
      skillToggleBlockForName(
        fakeSettings({
          merged: {},
          workspace: { disabled: ['pdf'] },
        }),
        { name: 'demo:pdf', authoredName: 'pdf' },
      ),
    ).toEqual({
      reason: 'hard',
      list: 'disabled',
      entry: 'pdf',
      scope: 'Workspace',
    });
  });

  it('reads a bare request name as its single spelling', () => {
    // A qualified entry blocks only its own registry identity; a bare
    // request must not inherit aliases it cannot name.
    //
    // 日本語
    // 修飾名の項目は自身のレジストリ上の識別子だけをブロックする。
    // 修飾なしの指定は、名前を特定できない別名にかかる制限を引き継がない。
    expect(
      skillToggleBlockForName(
        fakeSettings({
          merged: {},
          workspace: { disabled: ['demo:pdf'] },
        }),
        { name: 'pdf' },
      ),
    ).toBeNull();
  });
});
