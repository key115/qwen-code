/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Web Shell（ブラウザ UI）の設定画面用ロケール表
// （packages/web-shell/client/settings/messages.ts の SETTINGS_MESSAGES_ZH / SETTINGS_MESSAGES_RU）が、
// デーモンが提供する設定キー（./workspace-settings.ts の getAllowedKeys(true)）を漏れなく翻訳しているかを
// 検査する「網羅性テスト」。設定スキーマ（../../config/settingsUtils.ts の getSettingDefinition() で参照）に
// 項目が増えたのに翻訳を足し忘れると、ここで失敗して気付ける。逆に、スキーマから消えたキーの翻訳が
// 残っていないか（孤児エントリ）も検査する。messages.ts は TS として import せず、テキストとして読んで
// 文字列検索する（Web Shell 側のビルド依存を持ち込まないため【推測】）。

/** @vitest-environment node */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getAllowedKeys } from './workspace-settings.js';
import { getSettingDefinition } from '../../config/settingsUtils.js';

// The Web Shell settings page renders the schema's English label/description
// when `settings.label.<key>` / `settings.description.<key>` are absent from
// the locale table in packages/web-shell/client/settings/messages.ts.
// These assertions keep zh-CN and ru coverage complete as the schema grows.
//
// 日本語
// Web Shell の設定ページは、packages/web-shell/client/settings/messages.ts のロケール表に
// `settings.label.<key>` / `settings.description.<key>` が無い場合、スキーマの英語ラベル・説明を表示する。
// 以下のアサーションは、スキーマが増えても zh-CN と ru の翻訳カバレッジが完全であることを保証する。

const I18N_PATH = fileURLToPath(
  new URL('../../../../web-shell/client/settings/messages.ts', import.meta.url),
);

// Settings rendered by the Web Shell frontend itself, with no schema entry.
// Web Shell のフロントエンド自身が描画する設定で、スキーマに項目が無いもの。
// 【補足】孤児エントリ検査（最後の describe）で誤検知しないよう除外する。
const FRONTEND_ONLY_KEYS = new Set(['ui.chatWidth']);

// 【補足】検査対象のロケールと、messages.ts 内でその翻訳表を export している定数名の対応。
// `as const` で各要素を読み取り専用のリテラル型にしている。
const SETTINGS_LOCALES = [
  { name: 'zh-CN', exportName: 'SETTINGS_MESSAGES_ZH' },
  { name: 'ru', exportName: 'SETTINGS_MESSAGES_RU' },
] as const;

// 【補足】messages.ts のソーステキストから `export const <exportName>` の開始位置から
// 次の行頭 `};`（オブジェクトリテラルの終端）までを切り出す。見つからなければ例外でテストを失敗させる
// （ファイル構造が変わったことを黙って見逃さないため）。
function localeTableSource(exportName: string): string {
  const source = readFileSync(I18N_PATH, 'utf8');
  const start = source.indexOf(`export const ${exportName}`);
  const end = source.indexOf('\n};', start);
  if (start === -1 || end === -1) {
    throw new Error(`Cannot locate ${exportName} in settings/messages.ts`);
  }
  return source.slice(start, end);
}

// 【補足】describe.each でロケールごとに同じ検査を行う（`$name` はテスト名にオブジェクトの name を埋め込む記法）。
describe.each(SETTINGS_LOCALES)(
  'Web Shell settings $name coverage',
  ({ exportName }) => {
    // 【補足】提供される全キーにラベルの翻訳があり、スキーマに説明がある場合は説明の翻訳もあることを検証する。
    // 足りないキーを配列に集めて最後に toEqual([]) と比べるので、失敗時に不足キーの一覧が表示される。
    it('every served setting has label and description entries', () => {
      const table = localeTableSource(exportName);
      const missing: string[] = [];
      for (const key of getAllowedKeys(true)) {
        if (!table.includes(`'settings.label.${key}'`)) {
          missing.push(`settings.label.${key}`);
        }
        const def = getSettingDefinition(key);
        if (
          def?.description &&
          !table.includes(`'settings.description.${key}'`)
        ) {
          missing.push(`settings.description.${key}`);
        }
      }
      expect(missing).toEqual([]);
    });

    // 【補足】提供される設定が属するカテゴリ（設定画面の見出し）すべてに翻訳があることを検証する。
    it('every category of a served setting has an entry', () => {
      const table = localeTableSource(exportName);
      const missing = new Set<string>();
      for (const key of getAllowedKeys(true)) {
        const category = getSettingDefinition(key)?.category;
        if (category && !table.includes(`'settings.category.${category}'`)) {
          missing.add(`settings.category.${category}`);
        }
      }
      expect([...missing]).toEqual([]);
    });
  },
);

describe('Web Shell settings locale tables', () => {
  // 【補足】ファイル全体（全ロケール）から `'settings.label.X'` / `'settings.description.X'` を正規表現で拾い、
  // スキーマに存在しないキー（フロント専用キーを除く）の翻訳が残っていないことを検証する。
  // match[1] は label/description、match[2] はキー名（正規表現のキャプチャグループ）。
  it('has no settings entries unknown to the schema', () => {
    const source = readFileSync(I18N_PATH, 'utf8');
    const orphans = new Set<string>();
    for (const match of source.matchAll(
      /'settings\.(label|description)\.([^']+)'/g,
    )) {
      const key = match[2];
      if (!FRONTEND_ONLY_KEYS.has(key) && !getSettingDefinition(key)) {
        orphans.add(`settings.${match[1]}.${key}`);
      }
    }
    expect([...orphans]).toEqual([]);
  });
});
