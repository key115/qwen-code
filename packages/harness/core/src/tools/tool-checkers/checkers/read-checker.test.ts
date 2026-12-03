/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 読み取り系ツール（Read / Grep / Glob）の権限チェッカーのテスト。
// read-checker.ts の readToolChecker、grep-checker.ts / glob-checker.ts のチェッカーを対象に、
// 「検索や読み取りの対象ディレクトリ（ルート）が Read(...) ルールで許可/拒否されているか」を正しく
// 判定できるかを検証する。主な観点:
//   1. Grep の pattern は検索文字列（中身）であってパスではない、Glob の pattern はパスとして扱う
//   2. Windows ではネットワークパス（\\server\share, //server/share）を読むと確認（ask）になる
//   3. 相対パスはその時点の cwd を基準に解決する
// ルール表記の補足: `Read(//extra/**)` の先頭 `//` は絶対パス /extra を意味し、
// `Read(/src/**)` のように `/` 1 つだとルールの設定元（プロジェクト設定ならプロジェクト）基準になる。
import { describe, expect, it, vi } from 'vitest';
import {
  PermissionModes,
  rulesForToolName,
  type PermissionRules,
  type ToolCheckContext,
} from '../../../permissions/manager/decision/index.js';
import { readToolChecker } from './read-checker.js';
import { grepToolChecker, createGrepToolChecker } from './grep-checker.js';
import { globToolChecker, createGlobToolChecker } from './glob-checker.js';
import type { ToolPermissionReason } from '../checker-reasons.js';

const CWD = '/repo';

// （下の JSDoc の訳）ネットワークパスの制限は Windows のみ。process.platform をスタブして fn を実行する。
// 【補足】process.platform を 'win32' に見せかけて fn を実行するヘルパー。
// Object.create(process, ...) で process を継承しつつ platform だけ上書きしたオブジェクトを作り、
// vi.stubGlobal でグローバルの process を差し替える。終了後は finally で必ず元に戻す。
// 【注意: 実装との差異】fn が async の場合、Promise が返った直後（await 完了前）に finally で
// 元に戻るため、await 後の処理は win32 スタブ外で走る可能性がある【推測】。
/** Network-path enforcement is Windows-only; run fn with process.platform stubbed. */
function withWindowsEnforcement<T>(fn: () => T): T {
  vi.stubGlobal(
    'process',
    Object.create(process, { platform: { get: () => 'win32' } }),
  );
  try {
    return fn();
  } finally {
    vi.unstubAllGlobals();
  }
}

// 【補足】検索ツールの「検索ルート」を権限判定と実行で一致させる（alignment）ためのテスト群。
describe('search root permission alignment', () => {
  it.each([
    String.raw`\\\\n|b'[^']*\\\\n`,
    String.raw`\\server\share`,
    '//server/share',
    '/net/server/content',
  ])(
    // 【補足】↑ Grep の pattern がパスっぽい文字列（\\server\share 等）でも、それは検索する
    // 文字列であってアクセス先ではないので allow。ここを誤るとただの正規表現検索で確認が出てしまう。
    'treats Grep pattern %s as content rather than a path',
    async (pattern) => {
      for (const path of [undefined, `${CWD}/source.py`]) {
        const result = await grepToolChecker.check(
          { pattern, path },
          contextFor('Grep', emptyRules()),
        );
        expect(result.kind).toBe('allow');
      }
    },
  );

  it.each([
    '//server/share/**/*.ts',
    String.raw`\\server\share\**\*.ts`,
    '/net/server/**/*.ts',
  // 【補足】↑ 一方 Glob の pattern はファイルパスそのものなので、ネットワーク共有を指していれば
  // Windows では ask（decisionPoint: fs_read.network_glob_pattern.ask）になる。
  ])('still asks for network Glob pattern %s', async (pattern) => {
    await withWindowsEnforcement(async () => {
      for (const path of [undefined, CWD]) {
        const result = await globToolChecker.check(
          { pattern, path },
          contextFor('Glob', emptyRules()),
        );
        expect(result.kind).toBe('ask');
        expect(decisionPointOf(result)).toBe('fs_read.network_glob_pattern.ask');
      }
    });
  });

  it.each([
    ['Grep', grepToolChecker],
    ['Glob', globToolChecker],
  ] as const)(
    // 【補足】↑ path 未指定の Grep/Glob は cwd だけを検索するので、追加ディレクトリ /extra の
    // deny ルールは無関係で allow。path: '/extra' と明示したときは deny ルールが効く。
    '%s checks only cwd by default and still checks explicit roots',
    async (name, checker) => {
      const rules: PermissionRules = {
        allow: {},
        ask: {},
        deny: { projectSettings: ['Read(//extra/**)'] },
      };
      const ctx = contextFor(name, rules, {
        additionalDirectories: ['/extra'],
      });
      expect((await checker.check({ pattern: '*.ts' }, ctx)).kind).toBe(
        'allow',
      );
      expect(
        (await checker.check({ pattern: '*.ts', path: '/extra' }, ctx)).kind,
      ).toBe('deny');
    },
  );

  it.each([
    ['Grep', createGrepToolChecker],
    ['Glob', createGlobToolChecker],
  ] as const)(
    // 【補足】↑ createChecker(() => cwd) で「現在の cwd を返す関数」を渡す。相対パス 'private' は
    // 呼び出し時点の cwd で解決される（/repo/src なら /repo/src/private → ルール /src/private/** に一致し deny、
    // /repo なら /repo/private で不一致 → allow）。ルールの基準（プロジェクトルート /repo）は変わらない。
    // また input.path が書き換えられない（'private' のまま）ことも確認している。
    '%s resolves relative input against live CWD while keeping rule roots stable',
    async (name, createChecker) => {
      let cwd = '/repo/src';
      const checker = createChecker(() => cwd);
      const rules: PermissionRules = {
        allow: {},
        ask: {},
        deny: { projectSettings: ['Read(/src/private/**)'] },
      };
      const input = { pattern: '*.ts', path: 'private' };
      expect((await checker.check(input, contextFor(name, rules))).kind).toBe(
        'deny',
      );
      expect(input.path).toBe('private');
      cwd = '/repo';
      expect((await checker.check(input, contextFor(name, rules))).kind).toBe(
        'allow',
      );
    },
  );

  it.each([grepToolChecker, globToolChecker])(
    // 【補足】↑ 前後の空白やバックスラッシュ表記のネットワークパスを、検証前に正規化して
    // ローカルパスのように見せてしまわないこと（= 確認をすり抜けないこと）を確認する。
    'preserves network path spelling until permission validation',
    async (checker) => {
      await withWindowsEnforcement(async () => {
        for (const searchPath of [
          '//server/share',
          ' //server/share ',
          '\\\\server\\share',
        ]) {
          const result = await checker.check(
            { pattern: '*', path: searchPath },
            contextFor('Grep', emptyRules()),
          );
          expect(result.kind).toBe('ask');
        }
      });
    },
  );

  it.each([grepToolChecker, globToolChecker])(
    // 【補足】↑ cwd 自体がネットワーク共有のとき、相対パスや未指定パスもネットワーク扱いのまま ask になる。
    'does not rebase a network CWD into a local-looking path',
    async (checker) => {
      await withWindowsEnforcement(async () => {
        for (const searchPath of [undefined, 'child']) {
          const result = await checker.check(
            { pattern: '*', path: searchPath },
            contextFor('Grep', emptyRules(), { cwd: '//server/share' }),
          );
          expect(result.kind).toBe('ask');
        }
      });
    },
  );

  // 【補足】path が cwd でも、pattern が絶対パス（/extra/**）なら実際の検索ルートは /extra なので deny。
  it('checks the actual root of an absolute Glob pattern', async () => {
    const rules: PermissionRules = {
      allow: {},
      ask: {},
      deny: { projectSettings: ['Read(//extra/**)'] },
    };
    expect(
      (
        await globToolChecker.check(
          { pattern: '/extra/**/*.ts', path: CWD },
          contextFor('Glob', rules),
        )
      ).kind,
    ).toBe('deny');
  });
});

// 【補足】チェックコンテキストを作るヘルパー。overrides で cwd や additionalDirectories を差し替える。
function contextFor(
  toolName: string,
  rules: PermissionRules,
  overrides: Partial<ToolCheckContext<ToolPermissionReason>> = {},
): ToolCheckContext<ToolPermissionReason> {
  return {
    mode: PermissionModes.Default,
    rules,
    cwd: CWD,
    additionalDirectories: [],
    rulesForTool: rulesForToolName(rules, toolName),
    toolUseId: 'tu-1',
    ...overrides,
  };
}

function emptyRules(): PermissionRules {
  return { allow: {}, ask: {}, deny: {} };
}

// 【補足】判定箇所（decisionPoint）を取り出す。allow では extra 側、ask/deny では reason 側に入るため両方を見る。
function decisionPointOf(result: {
  kind: string;
  extra?: { decisionPoint?: string };
  reason?: { decisionPoint?: string };
}): string | undefined {
  return result.extra?.decisionPoint ?? result.reason?.decisionPoint;
}

// 【補足】readToolChecker の直接テスト。パス指定なしの検索（Grep 等）は cwd と信頼済み
// 追加ディレクトリのすべてを検索ルートとして判定する。
describe('readToolChecker', () => {
  it('allows a no-path search when no root is denied', async () => {
    const result = await readToolChecker.check(
      { pattern: 'TODO' },
      contextFor('Grep', emptyRules(), {
        additionalDirectories: ['/extra'],
      }),
    );

    expect(result.kind).toBe('allow');
    expect(decisionPointOf(result)).toBe('fs_read.no_path.allow');
  });

  it('refuses a no-path search when a deny rule covers the working directory', async () => {
    // A single-slash pattern is rooted at its source's root; for project
    // （訳）スラッシュ 1 つのパターンは設定元のルートが基準。プロジェクト設定ではプロジェクト自体なので、
    // `/**` は cwd を覆う。
    // settings that is the project itself, so `/**` covers the cwd.
    const rules: PermissionRules = {
      allow: {},
      ask: {},
      deny: { projectSettings: ['Read(/**)'] },
    };
    const result = await readToolChecker.check(
      { pattern: 'TODO' },
      contextFor('Grep', rules),
    );

    expect(result.kind).toBe('deny');
  });

  it('refuses a no-path search when a deny rule covers a trusted directory', async () => {
    // The execution layer fans the search out over the cwd plus every trusted
    // directory, so the check has to judge each root: one denied root refuses
    // （訳）実行層は cwd と信頼済みディレクトリすべてに検索を展開するので、チェックも各ルートを判定する必要がある。
    // 1 つでも拒否されたルートがあれば検索全体を拒否する。
    // the whole search.
    const rules: PermissionRules = {
      allow: {},
      ask: {},
      deny: { userSettings: ['Read(//extra/**)'] },
    };
    const result = await readToolChecker.check(
      { pattern: 'TODO' },
      contextFor('Grep', rules, { additionalDirectories: ['/extra'] }),
    );

    expect(result.kind).toBe('deny');
  });

  it('still checks the given path when one is present', async () => {
    const result = await readToolChecker.check(
      { file_path: '/etc/passwd' },
      contextFor('Read', emptyRules()),
    );

    // （訳）どの信頼済みルートの外でもあるため、境界越えの確認（ask）がそのまま残る。
    // Outside every trusted root: the boundary ask stands.
    expect(result.kind).toBe('ask');
  });
});
