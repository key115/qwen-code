/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: スキル本文（SKILL.md）中の設定ディレクトリ用プレースホルダー
// （${QWEN_CONFIG_DIR}、${QWEN_USER_CONFIG_DIR}、~/${QWEN_USER_CONFIG_DIR} など）が
// 環境変数・ブランド設定に応じて正しく展開されるかを検証する。対象は argumentSubstitution.ts の
// substituteSkillBody()（packages/harness/core/src/skills/inlineSkillActivation.ts から呼ばれる）。
// paths.ts はモジュール読み込み時に環境変数を読んで定数（CONFIG_DIR など）を確定させるため、
// 各テストは vi.stubEnv() で環境変数を設定 → vi.resetModules() でモジュールキャッシュを破棄 →
// 動的 import（await import(...)）で読み直す、という手順を踏む。
// 通常の import 文はファイル先頭で 1 回しか評価されないので、この方法でないと設定変更が反映されない。

describe('skill config directory substitution', () => {
  // 【補足】ブランドの環境変数接頭辞を Qwen 既定（QWEN_）に固定する。
  // BRAND_ENV_PREFIX は実際に読む環境変数の接頭辞、BRAND_FIXED_ENV_PREFIX はスキル本文に書く
  // プレースホルダーの接頭辞（両者が異なるブランドもある。下の it.each 参照）。
  beforeEach(() => {
    vi.stubEnv('BRAND_ENV_PREFIX', 'QWEN_');
    vi.stubEnv('BRAND_FIXED_ENV_PREFIX', 'QWEN_');
  });

  // 【補足】プロセス内の上書き設定・環境変数・モジュールキャッシュを元に戻し、他テストへの影響を防ぐ。
  afterEach(async () => {
    const paths = await import('./paths.js');
    paths.setConfigHomeDirOverride(undefined);
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】`~/${QWEN_USER_CONFIG_DIR}` という「完全なユーザーパス」は、ディレクトリ名単体の置換より先に
  // 実際のユーザー設定ルート（QWEN_CONFIG_DIR で指定）へ展開されること。順序を誤ると '~/abc/skills' という
  // 存在しないパスになる。パスに空白・中国語・`$&` を含めているのは、String.replace の特殊パターン
  // （`$&` = 一致文字列）として誤解釈されないこと（置換値を関数で渡していること）の確認。
  // 単独の ${QWEN_USER_CONFIG_DIR} / ${QWEN_CONFIG_DIR} はディレクトリ名 'abc' に置換される。
  it('expands a complete user path before replacing the bare directory name', async () => {
    const userRoot = path.join(os.tmpdir(), '配置 root $&');
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('QWEN_CONFIG_DIR', userRoot);
    vi.resetModules();
    const { substituteSkillBody } = await import('./argumentSubstitution.js');

    const result = substituteSkillBody(
      {
        body: [
          'user=~/${QWEN_USER_CONFIG_DIR}/skills',
          'user-name=${QWEN_USER_CONFIG_DIR}',
          'project=${QWEN_CONFIG_DIR}/skills',
        ].join('\n'),
      },
      { skillDir: '/skills/test', sessionId: 'session-1' },
    );

    expect(result).toContain(`user=${path.join(userRoot, 'skills')}`);
    expect(result).toContain('user-name=abc');
    expect(result).toContain('project=abc/skills');
    expect(result).not.toContain('~/abc/skills');
  });

  // 【補足】CLI フラグ等でプロセス内から設定ルートを上書き（setConfigHomeDirOverride）した場合は、
  // 環境変数 QWEN_CONFIG_DIR よりそちらが優先されること。
  it('honors the in-process complete-root override', async () => {
    const flagRoot = path.join(os.tmpdir(), 'flag 配置 root $&');
    vi.stubEnv('QWEN_CONFIG_DIR_NAME', 'abc');
    vi.stubEnv('QWEN_CONFIG_DIR', path.join(os.tmpdir(), 'env-root'));
    vi.resetModules();
    const paths = await import('./paths.js');
    paths.setConfigHomeDirOverride(flagRoot);
    const { substituteSkillBody } = await import('./argumentSubstitution.js');

    const result = substituteSkillBody(
      { body: '~/${QWEN_USER_CONFIG_DIR}/agents' },
      { skillDir: '/skills/test', sessionId: 'session-1' },
    );

    expect(result).toBe(path.join(flagRoot, 'agents'));
  });

  // 【補足】ブランド（製品名）ごとの既定値を検証する表形式テスト。列は
  //   [製品名, 環境変数接頭辞, テンプレート接頭辞, プロジェクト設定ディレクトリ名, ユーザー設定ディレクトリ名]。
  // 各ブランドで次を確認する:
  //   1. 自ブランドのプレースホルダーが既定のディレクトリ名に展開される
  //   2. 接頭辞なし（${USER_CONFIG_DIR} など）や他ブランドのプレースホルダーは展開されずそのまま残る
  //      （ユーザーのシェルにたまたま同名の環境変数があっても拾わない）
  //   3. *_CONFIG_DIR_NAME を設定すると、両方のプレースホルダーがその名前になる
  it.each([
    ['Qwen', 'QWEN_', 'QWEN_', '.qwen', '.qwen'],
    ['Example', 'EXAMPLE_', 'EXAMPLE_', '.qwen', '.qwen'],
    ['ExampleCN', 'EXAMPLE_CN_', 'EXAMPLE_', '.qwen', '.qwen-cn'],
  ])(
    'uses the %s entry defaults for branded placeholders',
    async (_product, prefix, templatePrefix, projectDir, userDir) => {
      vi.stubEnv('BRAND_ENV_PREFIX', prefix);
      vi.stubEnv('BRAND_FIXED_ENV_PREFIX', templatePrefix);
      vi.stubEnv(`${prefix}CONFIG_DIR`, undefined);
      vi.stubEnv(`${prefix}CONFIG_DIR_NAME`, undefined);
      vi.stubEnv(`${prefix}CLI_HOME`, undefined);
      vi.stubEnv('PROJECT_CONFIG_DIR', 'unrelated-shell-value');
      vi.stubEnv('USER_CONFIG_DIR', 'unrelated-shell-value');
      vi.resetModules();
      vi.stubEnv('BRAND_USER_CONFIG_DIR_NAME', userDir);
      vi.stubEnv('BRAND_PROJECT_CONFIG_DIR_NAME', projectDir);
      const { substituteSkillBody } = await import('./argumentSubstitution.js');
      const variable = (name: string) => '${' + templatePrefix + name + '}';

      expect(
        substituteSkillBody(
          {
            body: `project=${variable('CONFIG_DIR')}/agents user=~/${variable('USER_CONFIG_DIR')}/skills`,
          },
          { skillDir: '/skills/test', sessionId: 'session-1' },
        ),
      ).toBe(`project=${projectDir}/agents user=~/${userDir}/skills`);

      const otherPrefix = templatePrefix === 'QWEN_' ? 'EXAMPLE_' : 'QWEN_';
      const unsupported = [
        '${PROJECT_CONFIG_DIR}',
        '${USER_CONFIG_DIR}',
        '~/${USER_CONFIG_DIR}/skills',
        '${CONFIG_DIR}',
        '${' + otherPrefix + 'CONFIG_DIR}',
        '~/${' + otherPrefix + 'USER_CONFIG_DIR}/skills',
        '${EXAMPLE_CN_CONFIG_DIR}',
        '${EXAMPLE_CN_USER_CONFIG_DIR}',
      ].join('\n');
      expect(
        substituteSkillBody(
          { body: unsupported },
          { skillDir: '/skills/test', sessionId: 'session-1' },
        ),
      ).toBe(unsupported);

      vi.stubEnv(`${prefix}CONFIG_DIR_NAME`, 'team 配置');
      vi.resetModules();
      const configured = await import('./argumentSubstitution.js');
      expect(
        configured.substituteSkillBody(
          { body: variable('CONFIG_DIR') + ' ' + variable('USER_CONFIG_DIR') },
          { skillDir: '/skills/test', sessionId: 'session-1' },
        ),
      ).toBe('team 配置 team 配置');
    },
  );
});
