/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: load-rules.ts の extractCodeReviewSection() の単体テスト。
// この関数は `qwen review load-rules` が AGENTS.md / QWEN.md から「## Code Review」節だけを切り出すのに使う。
// 切り出しを誤ると、/review の各レビューエージェントにプロジェクト固有ルールが渡らない（または無関係な節まで混入する）。
// 前半は合成した Markdown 文字列で境界条件を確認し、最後のテストはこのリポジトリ実物の AGENTS.md を読んで、
// 実際にルールが抽出できること（設定漏れの回帰防止）を確認する。

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { extractCodeReviewSection } from './load-rules.js';

// 【補足】リポジトリのルート。ESM では Java の getClass().getResource() や CommonJS の __dirname が無いため、
// import.meta.url（このテストファイルの file:// URL）をパスに変換し、
// packages/cli/src/commands/review から 5 階層上（= リポジトリルート）へ戻る。
const repoRoot = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
);

describe('extractCodeReviewSection', () => {
  // 【補足】見出しが無い文書では null を返す（呼び出し側はこれを見てその節を読み飛ばす）。
  it('returns null when there is no Code Review heading', () => {
    expect(extractCodeReviewSection('# T\n## Other\nbody\n')).toBeNull();
  });

  // 【補足】節の範囲は「見出しから次の ## 見出しの直前まで」。次の節の見出しも本文も含まないことを確認する。
  it('captures from the heading to the next top-level heading', () => {
    const md = '## Code Review\n- rule one\n- rule two\n## Next\nother\n';
    const got = extractCodeReviewSection(md);
    expect(got).toContain('- rule one');
    expect(got).toContain('- rule two');
    expect(got).not.toContain('## Next');
    expect(got).not.toContain('other');
  });

  // 【補足】後続の見出しが無い場合はファイル末尾までを節とする。
  it('captures to end of file when nothing follows', () => {
    const got = extractCodeReviewSection('## Code Review\n- only rule\n');
    expect(got).toContain('- only rule');
  });

  // 【補足】「## code review」のような小文字表記でも見つかること（大文字小文字を区別しない）。
  it('matches the heading case-insensitively', () => {
    expect(extractCodeReviewSection('## code review\n- r\n')).toContain('- r');
  });

  // 【補足】「### 」の下位見出しは節の終わりではなく節の一部として残る。
  // 終端になるのは同じ階層の「## 」見出しだけ。`!` は TypeScript の非 null アサーション（null でないと断言して型から null を外す）。
  it('does not treat a ### subheading as the section boundary', () => {
    const md = '## Code Review\n- a\n### Sub\n- b\n## End\n';
    const got = extractCodeReviewSection(md)!;
    expect(got).toContain('- a');
    expect(got).toContain('### Sub');
    expect(got).toContain('- b');
    expect(got).not.toContain('## End');
  });

  // The whole point of #3: this repo's own AGENTS.md must carry a section the
  // loader can find, or every /review in the repo runs with zero project rules.
  // 課題 #3 の要点。
  // このリポジトリの AGENTS.md にローダーが見つけられる節がなければ、すべての /review がプロジェクト固有のルールなしで実行される。
  it('AGENTS.md has a Code Review section the loader extracts non-empty', () => {
    const agentsMd = readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8');
    const section = extractCodeReviewSection(agentsMd);
    expect(section).not.toBeNull();
    // 【補足】200 文字超を要求するのは、見出しだけ・空に近い節を誤って抽出する退行を検出するため。
    expect(section!.length).toBeGreaterThan(200);
    expect(section).toContain('## Code Review');
    // must stop at the next section, not bleed into it
    // 次の節の先頭で打ち切り、その内容まで含めない。
    expect(section).not.toContain('## GitHub Operations');
  });
});
