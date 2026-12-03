/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同梱スキル workflow-creator（ユーザーと対話して Dynamic Workflow の
// スクリプト `.qwen/workflows/<name>.js` を作成・保存するスキル）の SKILL.md が、必要な指示文を
// 含んでいるかを検証するテスト。SKILL.md はモデルへのプロンプトそのものなので、文言が消えると
// モデルの振る舞いが変わってしまう。重要な指示（保存先、サンドボックスの実行契約、TUI ごとの
// 起動方法）が編集で失われていないことを文字列一致で固定（回帰防止）している。
// 関連: ../../skill-load.ts の parseSkillContent()（frontmatter と本文を分解する）。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseSkillContent } from '../../skill-load.js';

// 【補足】このテストファイルと同じディレクトリにある SKILL.md を読み込み、パースした SkillConfig を返す。
// ESM には CommonJS の __dirname が無いため、import.meta.url（このファイルの file:// URL）を
// fileURLToPath() でパスに変換してからディレクトリを求めている。
function loadSkill() {
  const skillPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'SKILL.md',
  );
  return parseSkillContent(fs.readFileSync(skillPath, 'utf8'), skillPath);
}

describe('bundled workflow-creator skill', () => {
  // 【補足】旧方式の Task Flow YAML ではなく、保存型の Dynamic Workflow スクリプト（.js）を
  // 作るよう指示していること、YAML を作成・編集するなと明記していることを確認する。
  it('targets saved Dynamic Workflow scripts instead of Task Flow YAML', () => {
    const { body } = loadSkill();

    expect(body).toContain('`.qwen/workflows/<name>.js`');
    expect(body).toContain(
      'Do not create or edit `qwen-workflow-design/*.yaml`',
    );
  });

  // 【補足】ワークフローはサンドボックス内で実行されるため、その実行契約（meta の export、
  // parallel() の書き方、最終結果を明示的に return すること、`node --check` を使わないこと）が
  // 本文に残っていることを確認する。これが欠けるとモデルが実行できないスクリプトを書きうる。
  it('preserves the workflow sandbox execution contract', () => {
    const { body } = loadSkill();

    expect(body).toContain('export const meta = {');
    expect(body).toContain('`parallel([() => agent(...), () => agent(...)])`');
    expect(body).toContain('explicit `return` of the final result');
    expect(body).toContain('Do not use `node --check`');
  });

  // 【補足】スラッシュコマンド補完の案内は ink 版 TUI に限定し、OpenTUI レンダラーでは
  // クライアント側スケジュールのツールがまだ動かないため、代替として
  // `Workflow({ name: '<name>' })` を案内していることを確認する。
  it('limits slash-command completion guidance to ink and gives the OpenTUI fallback', () => {
    const { body } = loadSkill();
    expect(body).toContain("interactive TUI's ink renderer");
    expect(body).toContain(
      'OpenTUI renderer does not yet run client-scheduled tools',
    );
    expect(body).toContain("Workflow({ name: '<name>' })");
  });
});
