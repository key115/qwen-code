/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: このリポジトリ自身にコミットされているレビュー文脈マニフェスト
// `.qwen/review-context.json` を、本物のプロバイダー manifestRepositoryContextProvider
// （manifest-repository-context.ts）に通して検証する「コミット済みファイル」テスト。
// 単体テスト manifest-repository-context.test.ts が合成したマニフェストで仕様を検証するのに対し、
// こちらは実際のファイルの内容が想定どおりであること、各規則のパターンが実ツリーで一致すること、
// relatedPaths が実在ファイルに展開されること、`.qwen/*` の gitignore に巻き込まれず追跡されていることを確認する。
// マニフェストを編集したらこのテストの expectedManifest も同時に更新する必要がある（意図しない変更の検出用）。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { manifestRepositoryContextProvider } from './manifest-repository-context.js';
import { MAX_ARRAY_ITEMS } from './repository-context.js';

// 【補足】ESM では __dirname が使えないので、import.meta.url（このファイルの file:// URL）から
// fileURLToPath でパスに戻し、6 階層上（packages/cli/src/commands/review/lib → リポジトリルート）を求める。
const repoRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
  '..',
  '..',
);

const MANIFEST_RELATIVE_PATH = '.qwen/review-context.json';

// 【補足】期待するマニフェストの内容（固定値）。末尾の `as const` で全体を読み取り専用のリテラル型にしている
// （Java の不変コレクションに近いが、型レベルで値そのものが型になる点が異なる）。
// これにより下の 'relatedPaths' in rule のような判定で、規則ごとの形の違いを型として扱える。
const expectedManifest = {
  version: 1,
  label: 'Qwen Code',
  rules: [
    {
      paths: ['packages/cli/src/commands/review/**'],
      domains: ['cli', 'review'],
      recommendedTests: ['review'],
      requiredConfigurations: ['node22'],
    },
    {
      paths: ['packages/core/src/**'],
      domains: ['core'],
      recommendedTests: ['core'],
      requiredConfigurations: ['node22'],
    },
    {
      paths: ['packages/core/src/config/**'],
      relatedPaths: ['packages/core/src/config/**'],
      domains: ['core-config'],
    },
    {
      paths: ['packages/core/src/skills/**'],
      domains: ['core-skills'],
    },
    {
      paths: ['packages/web-shell/client/**'],
      domains: ['web-shell'],
      recommendedTests: ['web-shell'],
      requiredConfigurations: ['node22'],
    },
    {
      paths: ['packages/web-shell/client/**'],
      relatedPaths: [
        'packages/web-shell/client/adapters/**',
        'packages/web-shell/client/completions/**',
        'packages/web-shell/client/hooks/**',
      ],
    },
    {
      paths: ['integration-tests/**'],
      domains: ['integration-tests'],
      recommendedTests: ['integration-tests'],
      requiredConfigurations: ['node22'],
    },
    {
      paths: ['integration-tests/concurrent-runner/**'],
      domains: ['integration-tests'],
      recommendedTests: ['helper-tests'],
      requiredConfigurations: ['node22'],
    },
    {
      paths: ['.github/workflows/**'],
      domains: ['ci', 'workflows'],
      recommendedTests: ['helper-tests'],
      requiredConfigurations: ['github-actions'],
    },
    {
      paths: [
        'scripts/**',
        'eslint-rules/**',
        'eslint.config.js',
        'package.json',
      ],
      domains: ['build', 'lint'],
      recommendedTests: ['build-lint'],
      requiredConfigurations: ['node22'],
    },
  ],
} as const;

// 【補足】relatedPaths の各 glob パターンに対し、展開結果に必ず含まれるはずの実在ファイル（番兵 = sentinel）。
// パターンが何にも一致しなくなった（ディレクトリ移動など）ことを検出するために使う。
const relatedPathSentinels: Readonly<Record<string, string>> = {
  'packages/core/src/config/**': 'packages/core/src/config/config.ts',
  'packages/web-shell/client/adapters/**':
    'packages/web-shell/client/adapters/types.ts',
  'packages/web-shell/client/completions/**':
    'packages/web-shell/client/completions/slashCompletion.ts',
  'packages/web-shell/client/hooks/**':
    'packages/web-shell/client/hooks/useMessages.ts',
};

// 【補足】プロバイダーに渡す readIdentityFile の実装。リポジトリルート相対のファイルを読み、
// 存在しなければ null を返す。CRLF を LF に揃えるのは Windows のチェックアウトでも同じ結果にするため。
function readCommittedFile(relativePath: string): string | null {
  const candidate = join(repoRoot, relativePath);
  if (!existsSync(candidate)) return null;
  return readFileSync(candidate, 'utf8').replace(/\r\n/g, '\n').trim();
}

function provideForRepo(changedPaths: string[]) {
  return manifestRepositoryContextProvider.provide({
    worktree: repoRoot,
    changedPaths,
    readIdentityFile: readCommittedFile,
  });
}

// 【補足】glob パターンに一致する「変更されたパス」の見本を作る。ワイルドカード（? または *）がなければ
// パターンそのもの、あれば最初のワイルドカード直前の `/` までを残して `probe.txt` を付ける。
// 例: 'packages/core/src/**' → 'packages/core/src/probe.txt'
function probeFor(pattern: string): string {
  const wildcard = pattern.search(/[?*]/);
  if (wildcard === -1) return pattern;
  const slash = pattern.lastIndexOf('/', wildcard);
  return `${pattern.slice(0, slash)}/probe.txt`;
}

// 【補足】git 管理下のチェックアウトで実行されているか（tarball 展開などでは false）。
// 最後のテストを it.skipIf で飛ばす判定に使う。
function inGitWorktree(): boolean {
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    return true;
  } catch {
    return false;
  }
}

// 【補足】git コマンドが終了コード 0 で終わったかを返す。execFileSync は非 0 終了で例外を投げるので catch で false にする。
function exitsZero(args: string[]): boolean {
  try {
    execFileSync('git', args, { cwd: repoRoot, stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

describe('committed review context manifest', () => {
  // 【補足】コミット済みマニフェストの内容が expectedManifest と完全に一致することを確認する。
  it('matches the pinned repository review policy', () => {
    const content = readCommittedFile(MANIFEST_RELATIVE_PATH);
    expect(content).not.toBeNull();
    expect(JSON.parse(content as string)).toEqual(expectedManifest);
  });

  // 【補足】各規則の paths パターンについて、見本パスを変更パスとして渡すと文脈が得られる（null でない）ことを確認する。
  // パターンの書き間違いで規則が永遠に一致しなくなるのを防ぐ。
  it('matches every paths pattern through the real provider', () => {
    for (const rule of expectedManifest.rules) {
      for (const pattern of rule.paths) {
        expect(provideForRepo([probeFor(pattern)])).not.toBeNull();
      }
    }
  });

  // 【補足】まず relatedPaths の全パターンに番兵が 1 つずつ用意されていること（過不足なし）を確認し、
  // 次に規則を一致させたときの文脈の relatedPaths に各番兵が含まれる（glob が実ファイルに展開される）ことを確認する。
  it('resolves a distinct sentinel for every relatedPaths pattern', () => {
    const patterns = expectedManifest.rules.flatMap((rule) =>
      'relatedPaths' in rule ? [...rule.relatedPaths] : [],
    );
    expect(Object.keys(relatedPathSentinels).sort()).toEqual(
      [...patterns].sort(),
    );

    for (const rule of expectedManifest.rules) {
      if (!('relatedPaths' in rule)) continue;
      const context = provideForRepo([probeFor(rule.paths[0])]);
      expect(context).not.toBeNull();
      for (const pattern of rule.relatedPaths) {
        const sentinel = relatedPathSentinels[pattern];
        expect(context?.relatedPaths).toContain(sentinel);
      }
    }
  });

  // 【補足】全規則が同時に一致した最悪ケースでも、展開された relatedPaths の件数が
  // 転送形式の上限 MAX_ARRAY_ITEMS（repository-context.ts）を超えないことを確認する。
  // 超えると validateRepositoryContext() で文脈全体が拒否されてしまう。
  it('stays under the resolved-file bound when every rule co-matches', () => {
    const probes = expectedManifest.rules.flatMap((rule) =>
      rule.paths.map(probeFor),
    );
    const context = provideForRepo(probes);
    expect(context).not.toBeNull();
    expect(context?.relatedPaths.length).toBeLessThanOrEqual(MAX_ARRAY_ITEMS);
  });

  // 【補足】`.qwen/*` は gitignore されているが、マニフェストだけは例外として追跡されている必要がある。
  // check-ignore が非 0（無視されていない）、ls-files --error-unmatch が 0（追跡されている）であることを確認する。
  // git 管理外で実行された場合はスキップする。
  it.skipIf(!inGitWorktree())(
    'keeps the manifest un-ignored and tracked despite the .qwen/* ignore',
    () => {
      expect(
        exitsZero(['check-ignore', '--no-index', '--', MANIFEST_RELATIVE_PATH]),
        'manifest must not be ignored by git',
      ).toBe(false);
      expect(
        exitsZero([
          'ls-files',
          '--error-unmatch',
          '--',
          MANIFEST_RELATIVE_PATH,
        ]),
        'manifest must be tracked by git',
      ).toBe(true);
    },
  );
});
