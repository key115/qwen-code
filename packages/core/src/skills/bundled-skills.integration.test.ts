/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_SKILL_LISTING_CHARS } from '../core/environmentContext.js';
import {
  renderAvailableSkillsBlock,
  type AvailableSkillEntry,
} from '../tools/skill-utils.js';
import { parseSkillContent } from './skill-load.js';
import { SkillManager } from './skill-manager.js';
import { makeFakeConfig } from '../test-utils/config.js';

// Bundled skills are loaded from disk at runtime by SkillManager. A typo in
// frontmatter (missing `description`, malformed YAML, broken `---` delimiter,
// `allowedTools` written as a scalar instead of a list, ...) currently fails
// only when a user invokes the skill — `skill-manager.ts` swallows the parse
// error and emits a debug log, so CI stays green. This integration test parses
// every shipped SKILL.md against the real loader so any frontmatter regression
// fails CI immediately.
//
// 日本語
// 同梱スキル（bundled skills）は実行時に SkillManager がディスクから読み込む。フロントマター
// （SKILL.md 先頭の `---` で囲まれた YAML）の書き間違い（`description` の欠落、不正な YAML、
// `---` 区切りの破損、`allowedTools` をリストではなくスカラーで書いた、など）は、現状ではユーザーが
// そのスキルを呼び出したときに初めて失敗する — `skill-manager.ts` がパースエラーを握りつぶして
// デバッグログを出すだけなので CI は緑のままになる。この統合テストは、出荷されるすべての SKILL.md を
// 本物のローダーでパースし、フロントマターの退行があれば即座に CI を失敗させる。
//
// 【補足】このファイルの役割: `bundled/` 配下の各スキルディレクトリを列挙し、
// skill-load.ts の parseSkillContent() と SkillManager で実際に読めるか、システムプロンプトに載る
// スキル一覧の文字数予算を超えていないか、付随ファイルが同梱されているかを検証する。

const bundledDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'bundled',
);

// 【補足】テスト収集時（モジュール評価時）に、SKILL.md を持つサブディレクトリ名を同期的に列挙する。
// この配列を下の it.each に渡すので、スキルを追加すると自動でテストケースも増える。
const skillNames = fs
  .readdirSync(bundledDir, { withFileTypes: true })
  .filter(
    (d) =>
      d.isDirectory() &&
      fs.existsSync(path.join(bundledDir, d.name, 'SKILL.md')),
  )
  .map((d) => d.name);

describe('bundled SKILL.md files', () => {
  it('discovers at least one bundled skill', () => {
    expect(skillNames.length).toBeGreaterThan(0);
  });

  // 【補足】廃止された browser-use / computer-use のドキュメントが同梱カタログに戻ってきていないこと、
  // SkillManager から bundled レベルで読もうとしても null になることを確認する。
  it.each(['browser-use', 'computer-use'])(
    'keeps retired %s documentation out of the bundled skill catalog',
    async (name) => {
      expect(skillNames).not.toContain(name);
      const manager = new SkillManager(makeFakeConfig());
      await expect(manager.loadSkill(name, 'bundled')).resolves.toBeNull();
    },
  );

  // 【補足】各スキルについて: name がディレクトリ名と一致、description と本文が空でない、
  // allowedTools があるなら配列であること、を確認する。
  it.each(skillNames)('%s/SKILL.md parses with required fields', (name) => {
    const file = path.join(bundledDir, name, 'SKILL.md');
    const content = fs.readFileSync(file, 'utf8');
    const cfg = parseSkillContent(content, file);

    expect(cfg.name).toBe(name);
    expect(cfg.description).toBeTruthy();
    expect(cfg.body.length).toBeGreaterThan(0);
    if (cfg.allowedTools !== undefined) {
      expect(Array.isArray(cfg.allowedTools)).toBe(true);
    }
  });

  // Every model-invocable bundled skill's `description` and `when_to_use` are
  // rendered into the session-start <available_skills> listing and charged on
  // every request. The listing is simplified once it passes
  // MAX_SKILL_LISTING_CHARS, but that trim keeps bundled entries verbatim, so
  // whatever the bundled entries take is taken from the room left for the
  // user's project, user and extension skills and model-invocable commands
  // (#12472). At 6,742 characters for 14 entries, that room is about 1,250.
  // A failure here means compress a bundled frontmatter, or raise this number
  // as a decision about how much of the listing bundled skills may take.
  //
  // 日本語
  // モデルが呼び出せる（model-invocable）同梱スキルの `description` と `when_to_use` は、セッション
  // 開始時の <available_skills> 一覧に描画され、毎リクエストでトークンを消費する。一覧は
  // MAX_SKILL_LISTING_CHARS を超えると簡略化されるが、その削減でも同梱エントリはそのまま残るため、
  // 同梱エントリが使う分だけ、ユーザーのプロジェクト／ユーザー／拡張機能のスキルやモデル呼び出し可能な
  // コマンドに残る余地が削られる（#12472）。14 エントリで 6,742 文字の時点で、その余地は約 1,250 文字。
  // ここで失敗したら、同梱スキルのフロントマターを圧縮するか、「一覧のうち同梱スキルがどれだけ
  // 使ってよいか」という判断としてこの数値を引き上げること。
  const BUNDLED_LISTING_BUDGET = 6_800;

  it(`renders the model-invocable bundled listing within ${BUNDLED_LISTING_BUDGET} characters`, () => {
    const entries: AvailableSkillEntry[] = skillNames
      .map((name) => {
        const file = path.join(bundledDir, name, 'SKILL.md');
        return parseSkillContent(fs.readFileSync(file, 'utf8'), file);
      })
      .filter((cfg) => !cfg.disableModelInvocation)
      .map((cfg) => ({
        name: cfg.name,
        description: cfg.description,
        whenToUse: cfg.whenToUse,
        level: 'bundled' as const,
      }));

    expect(renderAvailableSkillsBlock(entries).length).toBeLessThanOrEqual(
      BUNDLED_LISTING_BUDGET,
    );
    expect(BUNDLED_LISTING_BUDGET).toBeLessThan(MAX_SKILL_LISTING_CHARS);
  });

  // 【補足】dataviz スキルは SKILL.md だけでなく検証スクリプトと参照ドキュメントを同梱している。
  // ビルド時のコピー漏れ等でファイルが欠けると、スキル実行時にモデルが参照できなくなるため存在を確認する。
  it('ships dataviz validator and references with the bundled skill', () => {
    const datavizDir = path.join(bundledDir, 'dataviz');

    expect(fs.existsSync(path.join(datavizDir, 'SKILL.md'))).toBe(true);
    expect(
      fs.existsSync(path.join(datavizDir, 'scripts', 'validate_palette.js')),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(datavizDir, 'references', 'palette.md')),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(datavizDir, 'references', 'choosing-a-form.md')),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(datavizDir, 'references', 'anti-patterns.md')),
    ).toBe(true);
  });

  // 【補足】review スキルが判定結果に応じて読む参照ファイル（投稿・永続化・aone 用）の存在確認。
  it('ships the review verdict-gated reference files with the bundled skill', () => {
    const reviewDir = path.join(bundledDir, 'review');

    expect(fs.existsSync(path.join(reviewDir, 'SKILL.md'))).toBe(true);
    for (const name of ['posting.md', 'persistence.md', 'aone.md']) {
      expect(fs.existsSync(path.join(reviewDir, 'references', name))).toBe(
        true,
      );
    }
  });
});
