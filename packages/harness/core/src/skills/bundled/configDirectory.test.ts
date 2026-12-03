/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: バンドル済みスキル（bundled skills。プログラムで登録される組み込みスキル）や
// 組み込み SKILL.md が、ブランド設定に応じた設定ディレクトリのパスを正しく埋め込んでいるかのテスト。
// 「スキル」は LLM エージェントに渡す手順書（プロンプト本文）で、その中に設定ファイルの場所
// （例: <repo>/.qwen/settings.json）が書かれている。ユーザーが QWEN_CONFIG_DIR / QWEN_CONFIG_DIR_NAME で
// 場所を変えたときに、プロンプトが古い既定パス（.qwen）を案内してしまうとエージェントが間違った
// ファイルを編集するため、それを防ぐ目的で検証している。
import * as fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadSkillFromFile } from '@qwen-code/resource';
import { parse as parseShellArguments } from 'shell-quote';
import type {
  BundledSkillRegistration,
  BundledSkillRegistrar,
} from './index.js';

// 【補足】スキル登録関数（registerRunSkill など）に偽のレジストラ（登録受付役）を渡し、
// 登録されたスキル定義を捕まえて getBody()（本文を動的に生成する関数）を呼び、本文の文字列を返すヘルパー。
// 実際の SkillManager を起動せずにスキル本文だけを検査できる。
async function renderBundledSkill(
  register: (registrar: BundledSkillRegistrar) => void,
): Promise<string> {
  let definition: BundledSkillRegistration | undefined;
  register({
    registerBundledSkill(candidate) {
      definition = candidate;
    },
  });

  expect(definition?.getBody).toBeTypeOf('function');
  return definition!.getBody!();
}

describe('bundled skill config directory paths', () => {
  // 【補足】環境変数のプレフィックスを QWEN_ に固定する（ブランド切り替え機構のテスト時の前提を揃える）。
  beforeEach(() => {
    vi.stubEnv('BRAND_ENV_PREFIX', 'QWEN_');
  });

  // 【補足】スタブした環境変数を元に戻し、モジュールキャッシュも捨てる（設定はモジュール読み込み時に決まるため）。
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】プロジェクトの設定ディレクトリ名を abc にすると、run / verify / run-skill-generator の
  // 各スキル本文が「abc/skills」を案内し、既定の「.qwen/skills」を含まないこと。
  // vi.resetModules() 後に動的 import して、新しい環境変数でモジュールを評価し直している。
  it('uses the configured project directory in run and verification prompts', async () => {
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('QWEN_CONFIG_DIR', '/tmp/full-root');
    vi.resetModules();

    const [{ registerRunSkill }, { registerVerifySkill }, generator] =
      await Promise.all([
        import('./run.js'),
        import('./verify.js'),
        import('./run-skill-generator.js'),
      ]);
    const bodies = await Promise.all([
      renderBundledSkill(registerRunSkill),
      renderBundledSkill(registerVerifySkill),
      renderBundledSkill(generator.registerRunSkillGeneratorSkill),
    ]);

    for (const body of bodies) {
      expect(body).toContain('abc/skills');
      expect(body).not.toContain('.qwen/skills');
    }
  });

  // 【補足】ディレクトリ名に空白が含まれる場合、本文中のシェルコマンドでパスがダブルクォートで
  // 囲まれていること（囲まないと grep の引数が空白で分割されて壊れる）。
  it('quotes a configured project skill directory containing spaces', async () => {
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', 'team config');
    vi.resetModules();

    const { registerRunSkill } = await import('./run.js');
    const body = await renderBundledSkill(registerRunSkill);

    expect(body).toContain(
      `grep -Hm1 '^description:' "$d/team config/skills"/*/SKILL.md`,
    );
  });

  // 【補足】debug / mcp-config スキルの本文が、ユーザー設定は QWEN_CONFIG_DIR の完全なパス
  // （/tmp/full-root/settings.json）、プロジェクト設定は <repo>/abc/... を案内すること。
  it('uses the complete user root and configured project directory in settings prompts', async () => {
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('QWEN_CONFIG_DIR', '/tmp/full-root');
    vi.resetModules();

    const [{ registerDebugSkill }, { registerMcpConfigSkill }] =
      await Promise.all([import('./debug.js'), import('./mcp-config.js')]);
    const [debugBody, mcpBody] = await Promise.all([
      renderBundledSkill(registerDebugSkill),
      renderBundledSkill(registerMcpConfigSkill),
    ]);

    expect(debugBody).toContain('/tmp/full-root/settings.json');
    expect(debugBody).toContain('abc/settings.json');
    expect(mcpBody).toContain('/tmp/full-root/settings.json');
    expect(mcpBody).toContain('<repo>/abc/settings.json');
    expect(mcpBody).toContain('<repo>/abc/settings.local.json');
    expect(mcpBody).toContain('Configured locations');
    expect(mcpBody).not.toContain('Shared `abc` directory name');
    expect(mcpBody).not.toContain('<repo>/.qwen/');
  });

  // 【補足】agent-creator の SKILL.md ソースが、固定の .agents/ ではなく ${QWEN_CONFIG_DIR} などの
  // プレースホルダー（後で実際のパスに置換される変数）を使っていること。
  it('keeps the agent creator template on the configured resource roots', async () => {
    const source = await fs.readFile(
      new URL('../builtin/agent-creator/SKILL.md', import.meta.url),
      'utf8',
    );

    expect(source).not.toContain('.agents/');
    expect(source).toContain('${QWEN_CONFIG_DIR}/agents/');
    expect(source).toContain('~/${QWEN_USER_CONFIG_DIR}/agents/');
  });

  // 【補足】組み込みスキル（agent-creator / hook-config / skill-creator）の SKILL.md を読み込み、
  // 他ブランド（QODER_）や未置換の ${BRAND_...} が残っていないこと、
  // substituteSkillBody() でプレースホルダーを置換した後の本文の 1 行目が「# 見出し for Qwen Code」になり、
  // 置換漏れの変数が残らないことを確認する。
  // hook-config では、フック用の環境変数名（QWEN_PROJECT_DIR など）が残っていることと、
  // jq コマンドの引数を shell-quote で解析して製品名が正しく 1 つの引数として渡ることも確かめる
  // （製品名「Qwen Code」は空白を含むため、クォートが崩れると別々の引数に分かれてしまう）。
  it.each([
    ['agent-creator', 'Creating Custom Agents'],
    ['hook-config', 'Creating Hooks'],
    ['skill-creator', 'Skill Creator'],
  ])(
    'ships Qwen branding and branded configuration paths in %s',
    async (name, heading) => {
      const skillPath = fileURLToPath(
        new URL(`../builtin/${name}/SKILL.md`, import.meta.url),
      );
      const skill = await loadSkillFromFile(skillPath);

      expect(skill).not.toBeNull();
      expect(skill?.body).not.toMatch(/\$\{QODER_/);
      expect(skill?.body).toContain('${QWEN_CONFIG_DIR}');
      expect(skill?.body).toContain('${QWEN_USER_CONFIG_DIR}');
      expect(skill?.body).not.toContain('${BRAND_');
      const { substituteSkillBody } = await import(
        '../../utils/argumentSubstitution.js'
      );
      const body = substituteSkillBody(
        { ...skill!, isBuiltin: true },
        { skillDir: `/builtin/${name}`, sessionId: 'test-session' },
      );
      const cliName = 'Qwen Code';

      expect(body.split('\n')[0]).toBe(`# ${heading} for ${cliName}`);
      expect(body).not.toContain('${BRAND_CLI_NAME');
      expect(body).not.toContain('${BRAND_ENV_');
      expect(body).not.toMatch(/\$\{(?:PROJECT_CONFIG_DIR|USER_CONFIG_DIR)\}/);
      expect(body).not.toMatch(/\$\{(?:QWEN|QODER)_(?:USER_)?CONFIG_DIR\}/);
      expect(body).not.toMatch(/\$\{QODER_/);
      if (name === 'hook-config') {
        for (const variable of [
          'QWEN_PROJECT_DIR',
          'QWEN_PLUGIN_ROOT',
          'QWEN_PLUGIN_DATA',
        ]) {
          expect(body).toContain('${' + variable + '}');
        }
        const args = body.match(
          /jq -r (--arg product .* '\.title \/\/ \$product')/,
        );
        expect(args).not.toBeNull();
        expect(parseShellArguments(args![1])).toEqual([
          '--arg',
          'product',
          cliName,
          '.title // $product',
        ]);
      }
    },
  );
});
