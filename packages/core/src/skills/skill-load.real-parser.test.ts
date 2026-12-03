/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill-load.ts の parseSkillContent()（SKILL.md の YAML フロントマターと
// 本文を SkillConfig に変換する関数）を、モックしない本物の YAML パーサー（utils/yaml-parser.ts）で
// 検証するテスト。skill-load.test.ts 側は yaml-parser をモックしているため、YAML の細かい構文
// （ブロックスカラー `>` / `|` / `>-`、日付らしい文字列、配列）の扱いはこちらで確かめる。
// SKILL.md の description はモデルに提示されるスキル説明なので、ここが崩れるとスキル選択に影響する。
import { describe, expect, it } from 'vitest';
import { parseSkillContent } from './skill-load.js';

describe('parseSkillContent with real YAML parser', () => {
  const testPath = '/test/extension/skills/test-skill/SKILL.md';

  // 【補足】折りたたみブロックスカラー（folded block scalar, `>`）: 改行が空白に変換され、
  // 末尾には改行が 1 つ残る（YAML の既定の chomping = clip）。
  it('parses folded block scalar descriptions (>)', () => {
    const markdown = `---
name: test-skill
description: >
  This is a folded
  multiline description.
---

Body.
`;
    const config = parseSkillContent(markdown, testPath);
    expect(config.name).toBe('test-skill');
    expect(config.description).toBe(
      'This is a folded multiline description.\n',
    );
  });

  // 【補足】リテラルブロックスカラー（literal block scalar, `|`）: 改行がそのまま保持される。
  it('parses literal block scalar descriptions (|)', () => {
    const markdown = `---
name: test-skill
description: |
  Line one.
  Line two.
---
Body.
`;
    const config = parseSkillContent(markdown, testPath);
    expect(config.description).toBe('Line one.\nLine two.\n');
  });

  // 【補足】`>-` の `-` は strip chomping。末尾の改行を取り除く。
  it('parses strip-chomped folded block scalar (>-)', () => {
    const markdown = `---
name: test-skill
description: >-
  No trailing newline.
---
Body.
`;
    const config = parseSkillContent(markdown, testPath);
    expect(config.description).toBe('No trailing newline.');
  });

  // 【補足】YAML 1.1 系のパーサーは `2024-01-01` を Date 型に変換することがあるが、description が
  // 文字列のまま返ることを確認する（Date になると後続の文字列処理が壊れるため）。
  it('does not coerce date-like values to Date objects', () => {
    const markdown = `---
name: test-skill
description: A skill created on 2024-01-01
---
Body.
`;
    const config = parseSkillContent(markdown, testPath);
    expect(typeof config.description).toBe('string');
  });

  // 【補足】YAML の配列（`- item` 形式）が string[] として allowedTools に入ることを確認する。
  it('handles allowedTools array correctly', () => {
    const markdown = `---
name: test-skill
description: A test skill
allowedTools:
  - read_file
  - write_file
---
Body.
`;
    const config = parseSkillContent(markdown, testPath);
    expect(config.allowedTools).toEqual(['read_file', 'write_file']);
  });

  // 【補足】複数種類のフィールドの組み合わせ。ケバブケースのキー（argument-hint,
  // disable-model-invocation）が SkillConfig のキャメルケース（argumentHint, disableModelInvocation）に
  // 変換されること、数値（priority）・真偽値も正しい型で取れることを確認する。
  it('handles complex frontmatter with mixed field types', () => {
    const markdown = `---
name: test-skill
description: >
  Manage the full lifecycle of
  cloud resources.
allowedTools:
  - read_file
  - write_file
model: qwen-max
argument-hint: "[resource-type]"
priority: 10
disable-model-invocation: true
---
Body content here.
`;
    const config = parseSkillContent(markdown, testPath);
    expect(config.name).toBe('test-skill');
    expect(config.description).toContain('Manage the full lifecycle');
    expect(config.allowedTools).toEqual(['read_file', 'write_file']);
    expect(config.model).toBe('qwen-max');
    expect(config.argumentHint).toBe('[resource-type]');
    expect(config.priority).toBe(10);
    expect(config.disableModelInvocation).toBe(true);
  });

  it('falls back gracefully for malformed YAML', () => {
    // Unclosed flow mapping triggers a yaml.parse error; the simple
    // parser ignores it and still extracts name + description.
    // 日本語
    // 閉じていないフローマッピング（`{...` が閉じていない）で yaml.parse がエラーになるが、
    // 簡易パーサーにフォールバックして name と description は取り出せる。
    const markdown = `---
name: test-skill
description: a test skill
extra: {key: [nested unclosed
---
Body.
`;
    const config = parseSkillContent(markdown, testPath);
    expect(config.name).toBe('test-skill');
    expect(config.description).toBe('a test skill');
  });
});
