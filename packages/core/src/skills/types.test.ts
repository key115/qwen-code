/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skills/types.ts の拡張機能（extension）スキル名ヘルパーの単体テスト。
// 拡張機能が提供するスキルは `<拡張機能名>:<作者が付けた名前>` という修飾名（qualified name）で登録される。
// - qualifySkillName: 修飾名を組み立てる
// - authoredSkillName: 作者が付けた元の名前を取り出す（無ければ name をそのまま使う）
// - skillRestrictionNames: 設定でスキルを有効/無効にするとき照合に使う名前の一覧を返す
//   （config/config.ts の isSkillEnabled 等から使われ、どちらの綴りで指定しても一致させるため）
import { describe, expect, it } from 'vitest';
import {
  authoredSkillName,
  qualifySkillName,
  skillRestrictionNames,
} from './types.js';

describe('extension skill qualified names', () => {
  it('spells an extension skill as <extensionName>:<authoredName>', () => {
    expect(qualifySkillName('rust', 'functions')).toBe('rust:functions');
    // `rust:chat` authored inside `rust` is concatenated, never parsed:
    // the result is `rust:rust:chat`, not `rust:chat`.
    //
    // 日本語
    // `rust` 内で作られた `rust:chat` は連結されるだけで、解析されない:
    // 結果は `rust:chat` ではなく `rust:rust:chat` になる。
    // 【補足】`:` はスキル名に使える文字なので、分解して解釈し直すと別のスキルと取り違える恐れがある。
    expect(qualifySkillName('rust', 'rust:chat')).toBe('rust:rust:chat');
  });

  it('reads the authored spelling back, falling back to name', () => {
    expect(authoredSkillName({ name: 'rust:pdf', authoredName: 'pdf' })).toBe(
      'pdf',
    );
    // The manifest's own rows and every non-extension skill carry no
    // `authoredName`; a call site that forgot this fallback stops matching them.
    //
    // 日本語
    // マニフェスト自身の行や拡張機能以外のスキルは `authoredName` を持たない。
    // このフォールバックを忘れた呼び出し側では、それらのスキルに一致しなくなる。
    expect(authoredSkillName({ name: 'pdf' })).toBe('pdf');
  });

  it('names a restriction by both spellings when they differ', () => {
    expect(
      skillRestrictionNames({ name: 'rust:pdf', authoredName: 'pdf' }),
    ).toEqual(['rust:pdf', 'pdf']);
  });

  it('names a restriction once when there is one spelling', () => {
    expect(skillRestrictionNames({ name: 'pdf' })).toEqual(['pdf']);
    expect(skillRestrictionNames({ name: 'pdf', authoredName: 'pdf' })).toEqual(
      ['pdf'],
    );
  });

  it('normalizes the spellings it returns for matching', () => {
    expect(
      skillRestrictionNames({ name: 'Rust:PDF', authoredName: ' PDF ' }),
    ).toEqual(['rust:pdf', 'pdf']);
    // Normalizing before de-duplicating, so a case-only difference is one
    // spelling rather than a two-element array of the same entry.
    //
    // 日本語
    // 重複除去の前に正規化するので、大文字小文字だけの違いは同じ要素が 2 つ並ぶ配列ではなく、1 つの綴りになる。
    expect(skillRestrictionNames({ name: 'pdf', authoredName: 'PDF' })).toEqual(
      ['pdf'],
    );
  });

  it('keeps an authored name that itself contains the separator', () => {
    // `rust:chat` authored inside `rust` registers as `rust:rust:chat`.
    // Matching `chat` would require stripping the prefix, which is forbidden
    // because `:` is a legal skill-name character.
    //
    // 日本語
    // `rust` 内で作られた `rust:chat` は `rust:rust:chat` として登録される。
    // `chat` で一致させるには接頭辞を剥がす必要があるが、`:` はスキル名に使える正当な文字なので、それは禁止されている。
    expect(
      skillRestrictionNames({
        name: 'rust:rust:chat',
        authoredName: 'rust:chat',
      }),
    ).toEqual(['rust:rust:chat', 'rust:chat']);
  });
});
