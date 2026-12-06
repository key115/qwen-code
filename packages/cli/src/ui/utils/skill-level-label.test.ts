/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./skill-level-label.ts の単体テスト。
// levelLabel() はスキルのレベル（project/user/extension/bundled）を表示名に変換し、
// skillOriginLabel() はスキル一覧などで名前の横に出す「(Extension: Rust)」「(User)」のような
// 出どころ表示を作る。利用元は /skills コマンド（ui/commands/skillsCommand.ts）や
// SkillsManagerDialog.tsx など。テストでは i18n の翻訳が読み込まれないため t() は英語原文を返す。
import { describe, it, expect } from 'vitest';
import { levelLabel, skillOriginLabel } from './skill-level-label.js';

describe('levelLabel', () => {
  // 【補足】4 種類のレベルそれぞれが期待どおりの表示名になるかを確認する。
  it('names each level', () => {
    expect(levelLabel('project')).toBe('Project');
    expect(levelLabel('user')).toBe('User');
    expect(levelLabel('extension')).toBe('Extension');
    expect(levelLabel('bundled')).toBe('Bundled');
  });
});

describe('skillOriginLabel', () => {
  it('names the owning extension for an extension skill', () => {
    // 【補足】拡張機能スキルではレベル名ではなく「どの拡張機能か」を表示することを検証する。
    // 表示名（extensionDisplayName）があればそれが優先される。
    expect(
      skillOriginLabel({
        level: 'extension',
        extensionDisplayName: 'Rust',
        extensionName: 'rust',
      }),
    ).toBe('(Extension: Rust)');
  });

  it('falls back to the extension id when no display name is set', () => {
    // 【補足】表示名が無い場合は拡張機能の ID（extensionName）にフォールバックする。
    expect(
      skillOriginLabel({ level: 'extension', extensionName: 'rust' }),
    ).toBe('(Extension: rust)');
  });

  it('keeps the level word for every other level', () => {
    // The level is what tells the reader the prefix was assigned by the loader
    // rather than authored by a human.
    // 日本語
    // レベル名があることで、読み手は「この接頭辞は人が書いたものではなくローダー（loader）が
    // 付けたもの」だと分かる。
    expect(skillOriginLabel({ level: 'bundled' })).toBe('(Bundled)');
    expect(skillOriginLabel({ level: 'project' })).toBe('(Project)');
    expect(skillOriginLabel({ level: 'user' })).toBe('(User)');
  });

  it('does not name an owner for a skill that has no extension', () => {
    // A stale `extensionDisplayName` on a non-extension row must not leak into
    // the label — the level, not the presence of the field, decides.
    // 日本語
    // 拡張機能以外の行に古い `extensionDisplayName` が残っていても、ラベルに漏れ出してはならない。
    // 判断するのはフィールドの有無ではなくレベルである。
    expect(
      skillOriginLabel({
        level: 'user',
        extensionName: 'rust',
        extensionDisplayName: 'Rust',
      }),
    ).toBe('(User)');
  });

  it('never recovers the owner from the skill name', () => {
    // `:` is legal inside an authored skill name, so `rust:chat` inside the
    // `rust` extension has no owner to reparse; only the stored fields count.
    // 日本語
    // `:` は人が書くスキル名にも使える文字なので、`rust` 拡張機能内の `rust:chat` から所有者を
    // 逆算（再パース）してはいけない。参照するのは保存済みフィールドだけ。
    // 【補足】所有者情報が無い拡張機能スキルは「unknown」と表示される。
    expect(skillOriginLabel({ level: 'extension', name: 'rust:chat' })).toBe(
      '(Extension: unknown)',
    );
  });
});
