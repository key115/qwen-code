/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /loop バンドルスキル（loop.ts）の本文が、設定されたプロジェクト設定
// ディレクトリ名を使って loop.md の場所を案内するかのテスト。引数なしで呼んだときのプロンプトに
// 既定の .qwen/loop.md ではなく `abc/loop.md` が書かれることを確認する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BundledSkillRegistration,
  BundledSkillRegistrar,
} from './index.js';

// 【補足】loop-md.js をモックし、hasLoopMd() が常に true（loop.md が存在する）を返すようにする。
// vi.mock はファイル先頭に巻き上げ（hoist）られ、import より先に適用される。
// 実ファイルの有無に左右されず「loop.md がある場合の本文」を検査するため。
vi.mock('./loop-md.js', () => ({
  hasLoopMd: vi.fn(async () => true),
}));

// 【補足】モジュールキャッシュを捨ててから loop.js を読み直し、偽のレジストラで登録されたスキル定義を捕まえ、
// 引数なし（空文字列）で getBody() を呼んで本文を得るヘルパー。環境変数の変更を反映させるために毎回読み直す。
async function renderNoArgsBody(): Promise<string> {
  vi.resetModules();
  const { registerLoopSkill } = await import('./loop.js');
  let definition: BundledSkillRegistration | undefined;
  registerLoopSkill({
    registerBundledSkill(candidate) {
      definition = candidate;
    },
  } as BundledSkillRegistrar);

  expect(definition?.getBody).toBeTypeOf('function');
  return definition!.getBody!('');
}

describe('loop skill config directory paths', () => {
  // 【補足】ブランドのプレフィックスを EXAMPLE_ にして、EXAMPLE_CONFIG_DIR_NAME が参照されるようにする。
  beforeEach(() => {
    vi.stubEnv('BRAND_ENV_PREFIX', 'EXAMPLE_');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // 【補足】設定ディレクトリ名 abc が本文に反映され、.qwen/loop.md は案内されないこと。
  it('points the no-args prompt at the configured project config directory', async () => {
    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');

    const body = await renderNoArgsBody();

    expect(body).toContain('`abc/loop.md`');
    expect(body).not.toContain('.qwen/loop.md');
  });
});
