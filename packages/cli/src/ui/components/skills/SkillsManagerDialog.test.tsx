/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: `/skills` ダイアログ（SkillsManagerDialog.tsx）とその補助関数の単体テスト。
// - buildHigherDisabled(): 上位スコープ（User / System など）の settings.json に書かれた
//   `skills.disabled` / `skills.defaultDisabled` によって、そのスキルが「ワークスペースでは切り替えられない
//   （ロック済み）」かどうか、ロック理由のラベルを返す。実体は config/skill-settings.ts にあり、
//   SkillsManagerDialog.tsx が再エクスポートしている。
// - skillItemValue(): MultiSelect の行に持たせる値。Enter（選択）時のロック判定がこの値を読む。
// - skillRowLabel(): 行に表示する文字列（どの拡張機能のスキルかを示す）。
// 【補足】背景知識: 拡張機能（extension）が提供するスキルは、作者が付けた名前（authoredName、例: `pdf`）に
// 拡張機能名を前置した登録名（例: `demo:pdf`）で登録される。古い設定には前置なしの `pdf` が残っている
// 可能性があるため、両方の綴りでロック判定できることを多くのテストで確認している。
//
import { afterEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import type { Config, SkillConfig } from '@qwen-code/qwen-code-core';
import { SettingScope, type LoadedSettings } from '../../../config/settings.js';
import { renderWithProviders } from '../../../test-utils/render.js';
import {
  buildHigherDisabled,
  skillItemValue,
  skillRowLabel,
  SkillsManagerDialog,
} from './SkillsManagerDialog.js';

/**
 * The row the dialog renders for a skill the extension authored as `pdf` and
 * which registers as `demo:pdf`.
 *
 * 日本語
 * 拡張機能が `pdf` という名前で作成し、`demo:pdf` として登録されたスキルについて、
 * ダイアログが描画する行（を表すデータ）。
 */
const prefixed = { name: 'demo:pdf', authoredName: 'pdf' };

// 【補足】LoadedSettings（読み込み済み設定）の最小限の偽物を作るテスト用ヘルパー。
// スコープごとに `skills.disabled` / `skills.defaultDisabled` / `skills.enabled` の値を与えられる。
// 値の型を unknown にしているのは、設定ファイルが壊れている（配列でない）ケースも試すため。
// `as unknown as LoadedSettings` は Java のダウンキャストに近い「型チェックを無視した強制変換」で、
// テストで必要なメンバー（isTrusted と forScope）だけを持つオブジェクトを本物の型として扱わせている。
function fakeSettings(
  byScope: Partial<Record<SettingScope, unknown>>,
  defaultsByScope: Partial<Record<SettingScope, unknown>> = {},
  enabledByScope: Partial<Record<SettingScope, unknown>> = {},
  isTrusted = true,
): LoadedSettings {
  return {
    isTrusted,
    forScope: (scope: SettingScope) => ({
      settings: {
        skills: {
          disabled: byScope[scope],
          defaultDisabled: defaultsByScope[scope],
          enabled: enabledByScope[scope],
        },
      },
    }),
  } as unknown as LoadedSettings;
}

// 【補足】ロック判定 buildHigherDisabled() のテスト群。lockedIn() は、ロックされていれば理由ラベル
// （スコープ名や 'skills.defaultDisabled ... (Workspace)' のような文字列）、されていなければ null を返す。
describe('buildHigherDisabled', () => {
  it('locks a prefixed skill on the legacy bare entry', () => {
    // `user: { disabled: ['pdf'] }` predates the prefix. The row must still
    // render as locked, or the dialog offers a toggle that does nothing.
    //
    // 日本語
    // `user: { disabled: ['pdf'] }` は前置（prefix）導入以前の書き方。それでも行はロック表示されねばならない。
    // そうしないと、押しても何も起きないトグルをダイアログが提示してしまう。
    expect(
      buildHigherDisabled(
        fakeSettings({ [SettingScope.User]: ['pdf'] }),
      ).lockedIn(prefixed),
    ).toBe('User');
  });

  it('locks a prefixed skill on the registry-name entry', () => {
    expect(
      buildHigherDisabled(
        fakeSettings({ [SettingScope.System]: ['demo:pdf'] }),
      ).lockedIn(prefixed),
    ).toBe('System');
  });

  it('names the highest-precedence scope holding the same entry', () => {
    const higher = buildHigherDisabled(
      fakeSettings({
        [SettingScope.SystemDefaults]: ['pdf'],
        [SettingScope.User]: ['pdf'],
        [SettingScope.System]: ['pdf'],
      }),
    );

    expect(higher.lockedIn(prefixed)).toBe('System');
  });

  it('names System over Workspace when both hold the same defaultDisabled entry', () => {
    // Workspace inserts below System in merge precedence, so a System entry
    // must win the label even though the workspace file is the nearer one:
    // deleting the workspace entry cannot unlock while System holds it.
    //
    // 日本語
    // マージの優先順位で Workspace は System より下に入る。そのためワークスペースのファイルの方が
    // 「近い」設定であっても、ラベルは System の項目が勝たなければならない。
    // System が保持している限り、ワークスペースの項目を消してもロックは解除されないからである。
    const higher = buildHigherDisabled(
      fakeSettings(
        {},
        {
          [SettingScope.Workspace]: ['pdf'],
          [SettingScope.System]: ['pdf'],
        },
      ),
    );

    expect(higher.lockedIn(prefixed)).toBe(
      "skills.defaultDisabled 'pdf' (System)",
    );
  });

  it('blames the registry-name entry first when scopes hold one spelling each', () => {
    // Which label a tie between the two spellings reports follows the
    // lookup's documented registry-first order, not scope precedence. Both
    // entries lock the row, so only the name the user is pointed at differs.
    //
    // 日本語
    // 2 つの綴り（前置なし/登録名）が別々のスコープにある場合、どちらのラベルを報告するかは
    // スコープの優先順位ではなく、検索処理が文書化している「登録名を先に見る」順序に従う。
    // どちらの項目でも行はロックされるので、違うのはユーザーに案内する名前だけである。
    const registryHeld = buildHigherDisabled(
      fakeSettings({
        [SettingScope.User]: ['pdf'],
        [SettingScope.System]: ['demo:pdf'],
      }),
    );
    const legacyHeld = buildHigherDisabled(
      fakeSettings({
        [SettingScope.User]: ['demo:pdf'],
        [SettingScope.System]: ['pdf'],
      }),
    );

    expect(registryHeld.lockedIn(prefixed)).toBe('System');
    expect(legacyHeld.lockedIn(prefixed)).toBe('User');
  });

  it('does not lock on another extension skill sharing the authored name', () => {
    const higher = buildHigherDisabled(
      fakeSettings({ [SettingScope.User]: ['other:pdf'] }),
    );

    expect(higher.lockedIn(prefixed)).toBeNull();
    expect(higher.lockedIn({ name: 'review' })).toBeNull();
  });

  it('locks on a bare workspace defaultDisabled entry the toggle cannot cancel, naming the entry', () => {
    const higher = buildHigherDisabled(
      fakeSettings({}, { [SettingScope.Workspace]: ['pdf'] }),
    );

    expect(higher.lockedIn(prefixed)).toBe(
      "skills.defaultDisabled 'pdf' (Workspace)",
    );
  });

  it('does not lock on a registry-spelling defaultDisabled entry the qualified grant cancels', () => {
    const higher = buildHigherDisabled(
      fakeSettings({}, { [SettingScope.Workspace]: ['demo:pdf'] }),
    );

    expect(higher.lockedIn(prefixed)).toBeNull();
  });

  it('locks on a bare workspace hard entry, naming the entry', () => {
    const higher = buildHigherDisabled(
      fakeSettings({ [SettingScope.Workspace]: ['pdf'] }),
    );

    expect(higher.lockedIn(prefixed)).toBe("skills.disabled 'pdf' (Workspace)");
  });

  it('does not lock on an exact-spelling workspace hard entry the toggle removes', () => {
    const higher = buildHigherDisabled(
      fakeSettings({ [SettingScope.Workspace]: ['demo:pdf'] }),
    );

    expect(higher.lockedIn(prefixed)).toBeNull();
  });

  it('does not lock on workspace entries while the workspace is untrusted', () => {
    // The merge drops an untrusted workspace wholesale, so its stale entries
    // disable nothing — locking on them would dim rows for live skills.
    //
    // 日本語
    // 信頼されていない（untrusted）ワークスペースの設定はマージ時に丸ごと捨てられるので、
    // そこに残っている古い項目は何も無効化しない。それでロックすると、実際には有効なスキルの行を
    // 誤って淡色表示（ロック表示）してしまう。
    const higher = buildHigherDisabled(
      fakeSettings({ [SettingScope.Workspace]: ['pdf'] }, {}, {}, false),
    );

    expect(higher.lockedIn(prefixed)).toBeNull();
  });

  it('does not lock when an identical-spelling grant cancels the defaultDisabled entry', () => {
    // resolveSkillSettings cancels entry-vs-entry on identical spelling; the
    // skill stays live and the toggle that could change state must survive.
    //
    // 日本語
    // resolveSkillSettings は、同じ綴りの項目同士（defaultDisabled と enabled）を打ち消し合わせる。
    // その場合スキルは有効のままなので、状態を変えられるトグルは残さなければならない。
    const cancelled = buildHigherDisabled(
      fakeSettings(
        {},
        { [SettingScope.Workspace]: ['pdf'] },
        { [SettingScope.Workspace]: ['pdf'] },
      ),
    );

    expect(cancelled.lockedIn(prefixed)).toBeNull();
    // A registry-spelling grant does not cancel an authored-spelling entry.
    // 登録名の綴りの許可（enabled）は、作者名の綴りの項目（defaultDisabled）を打ち消さない。
    const notCancelled = buildHigherDisabled(
      fakeSettings(
        {},
        { [SettingScope.Workspace]: ['pdf'] },
        { [SettingScope.Workspace]: ['demo:pdf'] },
      ),
    );

    expect(notCancelled.lockedIn(prefixed)).toBe(
      "skills.defaultDisabled 'pdf' (Workspace)",
    );
  });

  it('names the scope holding a higher-scope defaultDisabled entry', () => {
    const higher = buildHigherDisabled(
      fakeSettings({}, { [SettingScope.User]: ['pdf'] }),
    );

    expect(higher.lockedIn(prefixed)).toBe(
      "skills.defaultDisabled 'pdf' (User)",
    );
  });

  it('tolerates a malformed list from the settings file', () => {
    expect(
      buildHigherDisabled(
        fakeSettings({ [SettingScope.User]: 'all' }),
      ).lockedIn(prefixed),
    ).toBeNull();
  });
});

/**
 * `handlePick`'s lock guard does not receive a `SkillConfig` — it receives the
 * MultiSelect row value, which is built separately. Pinning that value's shape
 * is the only thing standing between the guard and a silently narrower match:
 * the type system lets a row value without `authoredName` through
 * `lockedIn({ name, authoredName? })`, and the guard then reads a skill that a
 * legacy bare entry blocks as pickable — the exact bail this guard exists for.
 *
 * 日本語
 * `handlePick`（Enter で選択したときの処理）のロック確認は `SkillConfig` を受け取らず、
 * 別途組み立てられる MultiSelect の行の値を受け取る。その値の形を固定することだけが、
 * 確認処理が知らないうちに狭い一致しかしなくなるのを防ぐ手段である。
 * 型システムは `authoredName` を持たない行の値でも `lockedIn({ name, authoredName? })` に通してしまい、
 * その場合、前置なしの古い項目でブロックされているスキルを「選択可能」と判定してしまう。
 * それこそがこの確認処理が防ぐべき状況である。
 */
describe('skillItemValue — the shape the pick guard reads', () => {
  /** What `listSkills()` returns for a skill `demo` authors as `pdf`. （拡張機能 `demo` が `pdf` として作成したスキルについて `listSkills()` が返す値） */
  const prefixedSkill: SkillConfig = {
    name: 'demo:pdf',
    description: 'Read PDFs',
    level: 'extension',
    authoredName: 'pdf',
  } as SkillConfig;
  /** A skill with one spelling: `authoredName` is absent, not empty. （綴りが 1 つだけのスキル。`authoredName` は空文字ではなく「存在しない」） */
  const plainSkill: SkillConfig = {
    name: 'review',
    description: 'Review code',
    level: 'user',
  } as SkillConfig;

  it('carries the authored spelling of a prefixed skill', () => {
    expect(skillItemValue(prefixedSkill)).toStrictEqual({
      name: 'demo:pdf',
      description: 'Read PDFs',
      level: 'extension',
      authoredName: 'pdf',
    });
  });

  it('agrees with the row classification under both spellings', () => {
    // The row list and the guard consult the same `lockedIn`; if the row value
    // lost a spelling they would disagree and the dialog would persist, close,
    // and prefill `/demo:pdf` for a skill the config already blocks.
    //
    // 日本語
    // 行の一覧と Enter 時の確認処理は同じ `lockedIn` を参照する。行の値が綴りの片方を失うと
    // 両者の判定が食い違い、設定で既にブロックされたスキルに対して、ダイアログが保存して閉じ、
    // 入力欄に `/demo:pdf` を流し込んでしまう。
    const legacyEntry = buildHigherDisabled(
      fakeSettings({ [SettingScope.User]: ['pdf'] }),
    );
    const registryEntry = buildHigherDisabled(
      fakeSettings({ [SettingScope.System]: ['demo:pdf'] }),
    );

    expect(legacyEntry.lockedIn(skillItemValue(prefixedSkill))).toBe('User');
    expect(registryEntry.lockedIn(skillItemValue(prefixedSkill))).toBe(
      'System',
    );
    // And it must not invent a block: an entry naming a different extension's
    // skill leaves the row pickable under either spelling.
    //
    // 日本語
    // 逆に、ありもしないブロックを作り出してもいけない。別の拡張機能のスキル名を指す項目では、
    // どちらの綴りでも行は選択可能のままであること。
    expect(
      buildHigherDisabled(
        fakeSettings({ [SettingScope.User]: ['other:pdf'] }),
      ).lockedIn(skillItemValue(prefixedSkill)),
    ).toBeNull();
  });

  it('stays a single-spelling value for a skill with one spelling', () => {
    const value = skillItemValue(plainSkill);

    expect(value.authoredName).toBeUndefined();
    expect(
      buildHigherDisabled(
        fakeSettings({ [SettingScope.User]: ['review'] }),
      ).lockedIn(value),
    ).toBe('User');
  });
});

/**
 * The row text is what Goal A is made of: a user scanning the dialog has to
 * see whose skill each row is.
 *
 * 日本語
 * 行のテキストは Goal A（どのスキルが誰のものか分かるようにする目標）そのものである。
 * ダイアログを眺めるユーザーが、各行がどのスキル（どの拡張機能のもの）かを見分けられなければならない。
 */
describe('skillRowLabel', () => {
  it('names the owning extension for an extension row', () => {
    const label = skillRowLabel({
      name: 'rust:functions',
      description: 'Rust review',
      level: 'extension',
      extensionName: 'rust',
      extensionDisplayName: 'Rust',
    } as SkillConfig);

    expect(label).toContain('(Extension: Rust)');
    expect(label).not.toContain('(Extension)');
  });

  it('falls back to the extension id when the row has no display name', () => {
    expect(
      skillRowLabel({
        name: 'rust:functions',
        description: 'Rust review',
        level: 'extension',
        extensionName: 'rust',
      } as SkillConfig),
    ).toContain('(Extension: rust)');
  });

  it('keeps the level word on a non-extension row', () => {
    // There the level is already the whole answer to "where did this come
    // from", so naming an owner would be noise.
    //
    // 日本語
    // 拡張機能以外の行では、レベル（User など）だけで「どこから来たか」の答えになるので、
    // 所有者名を付けるのはノイズになる。
    expect(
      skillRowLabel({
        name: 'review',
        description: 'Review code',
        level: 'user',
      } as SkillConfig),
    ).toContain('(User)');
  });
});

/**
 * The locked section is where naming the owner pays for itself: the user
 * cannot toggle these rows, so their next action is editing a settings scope
 * for one specific extension. Rendered, not unit-tested, because the branch
 * only exists in the JSX — the helpers above never see it.
 *
 * 日本語
 * ロック済みセクションこそ所有者名を表示する価値がある場所である。ユーザーはこれらの行を
 * 切り替えられないので、次の行動は特定の拡張機能のために設定スコープを編集することになる。
 * この分岐は JSX の中にしか存在せず上の補助関数からは見えないため、単体テストではなく
 * 実際に描画して検証する。
 */
describe('the locked section names the owner', () => {
  let cleanup: (() => void) | undefined;
  afterEach(() => cleanup?.());

  it('prints the owning extension on a row the dialog cannot toggle', async () => {
    // The only skill present, and it is locked at user scope: the MultiSelect
    // renders no rows, so `(Extension: Rust)` can only come from the locked
    // row.
    //
    // 日本語
    // 存在するスキルはこれ 1 つだけで、しかも User スコープでロックされている。MultiSelect は
    // 行を 1 つも描画しないので、`(Extension: Rust)` はロック行から来たものとしか考えられない。
    // 【補足】Config はスキル一覧を返す getSkillManager() と isSkillEnabled() だけを持つ最小の偽物。
    // renderWithProviders()（test-utils/render.js）は Ink コンポーネントを仮想端末に描画し、
    // lastFrame() で最後に描画された画面文字列を取得できる。スキル一覧の読み込みは非同期なので waitFor で待つ。
    const rustSkill = {
      name: 'rust:functions',
      description: 'Review Rust function signatures',
      level: 'extension',
      authoredName: 'functions',
      extensionName: 'rust',
      extensionDisplayName: 'Rust',
    } as SkillConfig;
    const config = {
      getSkillManager: () => ({ listSkills: async () => [rustSkill] }),
      isSkillEnabled: () => true,
    } as unknown as Config;

    const { lastFrame, cleanup: unmount } = renderWithProviders(
      <SkillsManagerDialog
        settings={fakeSettings({ [SettingScope.User]: ['rust:functions'] })}
        config={config}
        addItem={vi.fn()}
        onClose={vi.fn()}
        reloadCommands={vi.fn()}
        setInputBuffer={vi.fn()}
      />,
    );
    cleanup = unmount;

    await waitFor(() => expect(lastFrame()).toContain('[locked: User]'));
    expect(lastFrame()).toContain('(Extension: Rust)');
  });
});
