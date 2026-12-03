/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI settings dialog reproduces the original ink
 * SettingsDialog data logic: tab labels, the schema-sourced settings list,
 * the search filter, the toggle/cycle value transitions, and the inline
 * edit buffer operations.
 *
 * 日本語
 * OpenTUI 版の設定（settings）ダイアログが、元の Ink 版 SettingsDialog のデータ処理を再現しているかを検証する:
 * タブのラベル、設定スキーマ（schema）から作る設定一覧、検索フィルター、トグル／循環（cycle）による値の遷移、
 * インライン編集バッファの操作。
 */

// 【補足】このファイルの役割: dialogs-settings.tsx が export する描画非依存のヘルパー関数を単体テストする。
// /settings ダイアログの一覧は packages/cli/src/config/settingsSchema.ts のスキーマから生成されるため、
// スキーマ側の変更（キー追加・並び順）がダイアログにどう現れるかもここで固定している。
// また補助モデル（fastModel / visionModel）の値に含まれる URL の認証情報を画面に出さない（秘匿化 redact）ことも検証する。
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 【補足】@opentui/core はネイティブ依存を含むため、import 時に参照される定数だけのスタブに置き換える。
vi.mock('@opentui/core', () => ({
  SyntaxStyle: { fromStyles: () => ({}) },
  MouseButton: { LEFT: 0 },
}));

import { getSettingDefinition } from '../../config/settingsUtils.js';
import {
  buildSettingsListItems,
  editBackspace,
  editDelete,
  editInsert,
  editMoveCursor,
  filterSettingsItems,
  formatSettingRowValue,
  isSubDialogSetting,
  nextToggleValue,
  parseEditCommit,
  SETTINGS_LIST_MAX_ITEMS,
  settingsTabLabel,
  SETTINGS_TAB_ORDER,
  SUB_DIALOG_SETTING_KEYS,
} from './dialogs-settings.js';

// 【補足】3 つのタブ（Settings / Status / Stats）のラベル・順序と、一覧の表示行数（8 行）が Ink 版と同じであること。
describe('settingsTabLabel', () => {
  it('labels the three original tabs', () => {
    expect(settingsTabLabel('settings')).toBe('Settings');
    expect(settingsTabLabel('status')).toBe('Status');
    expect(settingsTabLabel('stats')).toBe('Stats');
  });

  it('keeps the original tab order', () => {
    expect([...SETTINGS_TAB_ORDER]).toEqual(['settings', 'status', 'stats']);
  });

  it('keeps the original list window height', () => {
    expect(SETTINGS_LIST_MAX_ITEMS).toBe(8);
  });
});

// 【補足】Enter で値を直接切り替えず、別の選択ダイアログ（サブダイアログ）を開く設定キーの一覧を検証する。
describe('sub-dialog settings', () => {
  it('matches the four rows that open a picker', () => {
    expect([...SUB_DIALOG_SETTING_KEYS]).toEqual([
      'ui.theme',
      'general.preferredEditor',
      'fastModel',
      'visionModel',
    ]);
    expect(isSubDialogSetting('ui.theme')).toBe(true);
    expect(isSubDialogSetting('general.vimMode')).toBe(false);
  });
});

describe('formatSettingRowValue', () => {
  // The picker persists `authType:id\0baseUrl`; the suffix can carry userinfo.
  // 日本語: モデル選択ダイアログは `authType:id\0baseUrl` 形式で保存する。後半の URL にはユーザー情報（user:password@）が含まれ得る。
  // 【補足】\0 は NUL 文字（区切り記号として使用）。ここでは URL に API キー風の値（sk-secret）を埋め込み、画面に漏れないかを試す。
  const credentialSelector = 'o:f\0https://user:sk-secret@h.example/v1';

  it('redacts userinfo from an aux-model selector row', () => {
    for (const key of ['fastModel', 'visionModel']) {
      const rendered = formatSettingRowValue(key, credentialSelector);
      expect(rendered).toBe('o:f (https://h.example/v1)');
      expect(rendered).not.toContain('sk-secret');
    }
  });

  it('drops an unpublishable suffix instead of echoing it', () => {
    expect(formatSettingRowValue('fastModel', 'o:f\0not-a-url')).toBe('o:f');
  });

  it('leaves clean selectors and non-aux rows on the legacy String() path', () => {
    expect(
      formatSettingRowValue('fastModel', 'o:f\0https://h.example/v1'),
    ).toBe('o:f (https://h.example/v1)');
    expect(formatSettingRowValue('fastModel', 'o:f')).toBe('o:f');
    expect(formatSettingRowValue('general.preferredEditor', 'nvim')).toBe(
      'nvim',
    );
    expect(formatSettingRowValue('ui.someNumber', 42)).toBe('42');
  });
});

// 【補足】行の描画契約（contract）: 認証情報を含み得る補助モデルのキーは文字列行として表示され、
// 表示値は必ず秘匿化対応のフォーマッター（formatSettingRowValue）を通ること。
describe('settings row rendering contract', () => {
  it('lists the credential-bearing aux keys as inline string rows', () => {
    const items = buildSettingsListItems();
    for (const key of ['fastModel', 'visionModel']) {
      expect(items.find((item) => item.key === key)?.type).toBe('string');
    }
  });

  it('routes the inline number/string row value through the aux-aware formatter', () => {
    // 【補足】ソースコード文字列そのものを読んで検査する「構造テスト」。描画経路で生の String() に戻されると
    // 秘匿化がすり抜けるため、その退行を静的に検出する。
    const source = readFileSync(
      fileURLToPath(new URL('./dialogs-settings.tsx', import.meta.url)),
      'utf8',
    );
    expect(source).toContain('displayValue = formatSettingRowValue(');
    // Reverting the row to the raw string re-opens the credential egress.
    // 日本語: 行の表示を生の文字列に戻すと、認証情報の外部流出（egress）経路が再び開いてしまう。
    expect(source).not.toContain(
      'displayValue = String(effectiveCurrentValue)',
    );
  });
});

// 【補足】スキーマから組み立てた一覧について、検索でキーが見つかること・並び順・非表示キー（tools.freeform）を検証する。
describe('buildSettingsListItems', () => {
  it('finds the experimental Mods toggle by label and setting key', () => {
    const items = buildSettingsListItems();
    for (const query of ['Mods', 'experimental.mods']) {
      expect(filterSettingsItems(items, query, () => '')).toEqual([
        expect.objectContaining({
          key: 'experimental.mods',
          label: 'Mods (Experimental)',
          type: 'boolean',
        }),
      ]);
    }
  });

  it('sources rows from the settings schema, in dialog order', () => {
    const items = buildSettingsListItems();
    expect(items.length).toBeGreaterThan(0);
    const keys = items.map((item) => item.key);
    expect(keys).toContain('ui.theme');
    expect(keys.indexOf('tools.codeModeOnly')).toBe(
      keys.indexOf('tools.approvalMode') + 1,
    );
    expect(keys).not.toContain('tools.freeform');
    // Labels are resolved from the schema definitions.
    // 日本語: ラベルはスキーマ定義から解決される。
    const themeItem = items.find((item) => item.key === 'ui.theme');
    expect(themeItem?.label).toBeTruthy();
    expect(themeItem?.type).toBeDefined();
  });
});

// 【補足】検索フィルターはキー・ラベル・説明文・スコープメッセージ（第 3 引数のコールバックが返す文字列）のいずれかに
// 大文字小文字を区別せず一致すれば残す。
describe('filterSettingsItems', () => {
  const items = [
    {
      key: 'general.vimMode',
      label: 'Vim Mode',
      description: 'Configure vim mode',
      type: 'boolean' as const,
    },
    { key: 'ui.theme', label: 'Theme', description: undefined },
  ];

  it('returns everything for an empty query', () => {
    expect(filterSettingsItems(items, '', () => '')).toHaveLength(2);
  });

  it('matches key, label, description, and scope message', () => {
    expect(filterSettingsItems(items, 'vimmode', () => '')).toHaveLength(1);
    expect(filterSettingsItems(items, 'VIM', () => '')).toHaveLength(1);
    expect(filterSettingsItems(items, 'configure', () => '')).toHaveLength(1);
    expect(
      filterSettingsItems(items, 'workspace', () => 'workspace only'),
    ).toHaveLength(2);
    expect(filterSettingsItems(items, 'zzz', () => '')).toHaveLength(0);
  });
});

// 【補足】Enter/スペースで値を切り替えたときの次の値。boolean は反転、未設定（undefined）は通常 false へ、
// ただしスキーマ上の既定値が別のもの（unifiedAgentLoop）は true へ。enum は次の選択肢へ循環する。
describe('nextToggleValue', () => {
  it('flips booleans', () => {
    expect(nextToggleValue({ type: 'boolean' }, true)).toBe(false);
    expect(nextToggleValue({ type: 'boolean' }, false)).toBe(true);
  });

  it('turns an unset tri-state boolean off', () => {
    expect(nextToggleValue({ type: 'boolean' }, undefined)).toBe(false);
  });

  it('turns the unset unified agent loop setting on', () => {
    expect(
      nextToggleValue(
        getSettingDefinition('experimental.unifiedAgentLoop'),
        undefined,
      ),
    ).toBe(true);
  });

  it('cycles enums and loops back to the first option', () => {
    const def = {
      type: 'enum' as const,
      options: [
        { value: 'a' as const },
        { value: 'b' as const },
        { value: 'c' as const },
      ],
    };
    expect(nextToggleValue(def, 'a')).toBe('b');
    expect(nextToggleValue(def, 'c')).toBe('a');
  });

  it('returns undefined for non-toggle types', () => {
    expect(nextToggleValue({ type: 'string' }, 'x')).toBeUndefined();
    expect(nextToggleValue(undefined, true)).toBeUndefined();
  });
});

// 【補足】文字列・数値設定をその場で編集するためのバッファ操作（純粋関数）。cursor は書記素（grapheme）単位の位置。
// 絵文字のような複数コード単位の文字も 1 文字として移動することを確認する。
describe('inline edit buffer', () => {
  it('inserts at the cursor', () => {
    const state = { buffer: 'ac', cursor: 1 };
    expect(editInsert(state, 'b')).toEqual({ buffer: 'abc', cursor: 2 });
  });

  it('backspaces behind the cursor only', () => {
    expect(editBackspace({ buffer: 'ab', cursor: 1 })).toEqual({
      buffer: 'b',
      cursor: 0,
    });
    expect(editBackspace({ buffer: 'ab', cursor: 0 })).toEqual({
      buffer: 'ab',
      cursor: 0,
    });
  });

  it('deletes at the cursor only', () => {
    expect(editDelete({ buffer: 'ab', cursor: 0 })).toEqual({
      buffer: 'b',
      cursor: 0,
    });
    expect(editDelete({ buffer: 'ab', cursor: 2 })).toEqual({
      buffer: 'ab',
      cursor: 2,
    });
  });

  it('moves the cursor with bounds and counts graphemes', () => {
    const emoji = { buffer: '😀x', cursor: 1 };
    expect(editMoveCursor(emoji, 'left')).toEqual({
      buffer: '😀x',
      cursor: 0,
    });
    expect(editMoveCursor(emoji, 'right')).toEqual({
      buffer: '😀x',
      cursor: 2,
    });
    expect(editMoveCursor(emoji, 'home').cursor).toBe(0);
    expect(editMoveCursor(emoji, 'end').cursor).toBe(2);
    expect(editMoveCursor({ buffer: 'a', cursor: 0 }, 'left').cursor).toBe(0);
  });
});

// 【補足】編集を確定したときの値の変換。outputLanguage は前後空白を除去し空なら 'auto'、
// 数値（number / integer）は数値化し、空や NaN なら null（＝確定をキャンセル）を返す。
describe('parseEditCommit', () => {
  it('commits outputLanguage trimmed, with empty meaning auto', () => {
    expect(parseEditCommit('general.outputLanguage', 'string', '  zh  ')).toBe(
      'zh',
    );
    expect(parseEditCommit('general.outputLanguage', 'string', '   ')).toBe(
      'auto',
    );
  });

  it('keeps the raw buffer for other string keys (ink parity)', () => {
    expect(parseEditCommit('general.telemetry', 'string', ' a ')).toBe(' a ');
  });

  it('parses numbers and cancels empty or NaN input', () => {
    expect(parseEditCommit('general.maxInitEvents', 'number', ' 12 ')).toBe(12);
    expect(parseEditCommit('general.maxInitEvents', 'number', '')).toBeNull();
    expect(parseEditCommit('general.maxInitEvents', 'number', 'x')).toBeNull();
  });

  it('parses integer settings as numbers instead of leaving them uneditable', () => {
    expect(
      parseEditCommit('tools.webSearch.maxPerSession', 'integer', ' 12 '),
    ).toBe(12);
    expect(
      parseEditCommit('tools.webSearch.maxPerSession', 'integer', ''),
    ).toBeNull();
    expect(
      parseEditCommit('tools.webSearch.maxPerSession', 'integer', 'x'),
    ).toBeNull();
  });
});
