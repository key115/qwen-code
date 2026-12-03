/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: manifest-repository-context.ts の manifestRepositoryContextProvider の単体テスト。
// このプロバイダーはレビュー対象リポジトリの `.qwen/review-context.json`（マニフェスト）を読み、変更パスに一致する
// 規則から「リポジトリ文脈（RepositoryContext）」を組み立てる（../repo-context.ts の contextFromProviders() から呼ばれる）。
// マニフェストもワークツリーのファイル名も PR 作成者が制御できる「信頼できない入力」なので、ここでは主に
// 1. 規則の一致・フィールドの統合・relatedPaths の glob 展開が正しいこと
// 2. 不正な形・上限超過（規則数、glob 数、展開件数、走査件数、照合作業量）では例外を投げて失敗側に倒す（fail closed）こと
// 3. 上限ちょうどの入力は受理されること（境界値の両側を固定して `>` と `>=` の取り違えを検出する）
// 4. シンボリックリンクによるワークツリー外への脱出や、node_modules などの除外ディレクトリへの侵入を防ぐこと
// を、一時ディレクトリに実ファイルを作って検証する。
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  manifestRepositoryContextProvider,
  MAX_GLOB_CANDIDATES,
  MAX_MATCH_WORK,
} from './manifest-repository-context.js';
import { MAX_IDENTITY_BYTES } from './repository-context.js';
import { arePermissionBitsEnforced } from '../../../test-utils/permission-bits.js';

let worktrees: string[] = [];

// 【補足】一時ディレクトリを作り、後始末用に worktrees に記録する。
// realpathSync で正規化するのは、macOS の /var → /private/var のようなリンク経由のパスで
// プロバイダーの「ワークツリー外への脱出」判定が誤作動しないようにするため。
function temp(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'manifest-context-')));
  worktrees.push(root);
  return root;
}

// Several fixtures hold 16k-entry trees, and the skip-set suite stacks ten
// of them — holding every tree until afterAll keeps ~164k files (inodes)
// alive for the whole file, which on a shared self-hosted host coincides
// with concurrent jobs' temp files and has surfaced as ENOSPC mid-suite.
// Tear down per test instead so at most one 16k tree is live at a time.
// Deleting one tree is tens of thousands of unlinks, which has blown past
// the default 10s hook timeout on a loaded CI runner — give the teardown
// the time it needs rather than failing a green suite on cleanup.
// テスト用に1万6千項目のツリーを複数作り、除外対象のテストでは10個を重ねる。
// afterAll まで残すとファイル全体の実行中に約16万4千の inode を占め、共有のセルフホスト環境では並行ジョブの一時ファイルと重なって ENOSPC が起きた。
// 各テストの後で削除し、同時に保持する大きなツリーを一つに抑える。
// 削除には数万回の unlink が必要で、混雑したCIでは既定の後処理10秒を超えたため、検査自体が成功したのに後始末で失敗しないよう時間を確保する。
afterEach(() => {
  for (const root of worktrees) {
    rmSync(root, { recursive: true, force: true });
  }
  worktrees = [];
}, 120_000);

// 【補足】親ディレクトリを作ってからファイルを書く小さなヘルパー。
function write(path: string, content = ''): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

// 【補足】最小限の有効なマニフェスト JSON を作り、overrides で一部のフィールドを上書きする。
// `...overrides` はスプレッド構文で、後に書いたプロパティが前のものを上書きする。
function manifest(overrides: object = {}): string {
  return JSON.stringify({
    version: 1,
    label: 'Example repository',
    rules: [{ paths: ['src/**'] }],
    ...overrides,
  });
}

// 【補足】プロバイダーを呼ぶヘルパー。readIdentityFile は常に content を返す（null ならマニフェストなし）。
function provide(
  worktree: string,
  changedPaths: string[],
  content: string | null,
) {
  return manifestRepositoryContextProvider.provide({
    worktree,
    changedPaths,
    readIdentityFile: () => content,
  });
}

describe('manifest repository context provider', () => {
  // 【補足】基本動作: 一致した 2 つの規則のフィールドが統合（重複除去・ソート）され、relatedPaths の glob が
  // 実ファイルに展開されることを確認する。ドットファイル（.hidden.ts）も展開対象に含まれる。
  it('matches rules, merges fields, and expands related files', () => {
    const worktree = temp();
    write(join(worktree, 'src', 'change.ts'));
    write(join(worktree, 'src', 'support.ts'));
    write(join(worktree, 'src', '.hidden.ts'));
    const content = manifest({
      rules: [
        {
          paths: ['src/**'],
          relatedPaths: ['src/**'],
          domains: ['runtime'],
          recommendedTests: ['test:fast'],
          requiredConfigurations: ['debug'],
          requiredAgents: ['test-matrix'],
          unverifiedDimensions: ['Alternate configuration'],
          verificationNotes: ['Run focused checks'],
        },
        {
          paths: ['src/*.ts'],
          domains: ['compiler', 'runtime'],
          recommendedTests: ['test:fast', 'test:full'],
        },
      ],
    });

    expect(provide(worktree, ['src/change.ts'], content)).toEqual({
      version: 1,
      provider: 'manifest',
      label: 'Example repository',
      domains: ['compiler', 'runtime'],
      relatedPaths: ['src/.hidden.ts', 'src/support.ts'],
      recommendedTests: ['test:fast', 'test:full'],
      requiredConfigurations: ['debug'],
      requiredAgents: ['test-matrix'],
      unverifiedDimensions: ['Alternate configuration'],
      verificationNotes: ['Run focused checks'],
    });
  });

  // 【補足】マニフェストがない、またはどの規則も一致しない場合は文脈を付けない（null）。
  it('returns null without a manifest or matching rule', () => {
    const worktree = temp();
    expect(provide(worktree, ['src/change.ts'], null)).toBeNull();
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({ rules: [{ paths: ['docs/**'] }] }),
      ),
    ).toBeNull();
  });

  it('attaches nothing for an empty change set', () => {
    // `[].some(...)` is false, so no rule matches an empty diff — pinning the
    // filter against a `.every` mutation, under which EVERY rule matches.
    // 空配列の some は偽なので、差分が空ならどの規則も一致しない。
    // every に置き換えてすべての規則が一致するような変更を検出する。
    const worktree = temp();
    const content = manifest({
      rules: [{ paths: ['**'], requiredAgents: ['test-matrix'] }],
    });
    expect(provide(worktree, [], content)).toBeNull();
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 壊れた JSON、未知のバージョン・フィールド、重複、`..` や絶対パス、ブレース展開や extglob、
  // 範囲が広すぎる relatedPaths など、不正なマニフェストはすべて例外（fail closed）になることを確認する。
  it.each([
    ['malformed JSON', '{'],
    ['unsupported manifest version', manifest({ version: 2 })],
    ['unknown top-level field', manifest({ extra: true })],
    ['missing required field', JSON.stringify({ version: 1, rules: [] })],
    [
      'unknown rule field',
      manifest({ rules: [{ paths: ['src/**'], extra: [] }] }),
    ],
    ['duplicate array', manifest({ rules: [{ paths: ['src/**', 'src/**'] }] })],
    ['unsafe traversal glob', manifest({ rules: [{ paths: ['src/../**'] }] })],
    ['unsafe absolute glob', manifest({ rules: [{ paths: ['/src/**'] }] })],
    ['unsafe brace glob', manifest({ rules: [{ paths: ['src/{a,b}.ts'] }] })],
    ['unsafe extglob', manifest({ rules: [{ paths: ['src/+(a).ts'] }] })],
    [
      'unbounded related glob',
      manifest({
        rules: [{ paths: ['src/**'], relatedPaths: ['**/*.ts'] }],
      }),
    ],
    [
      'root-level wildcard related glob',
      manifest({
        rules: [{ paths: ['src/**'], relatedPaths: ['*.ts'] }],
      }),
    ],
    [
      'first-segment wildcard related glob',
      manifest({
        rules: [{ paths: ['src/**'], relatedPaths: ['src*/*.ts'] }],
      }),
    ],
  ])('fails closed for %s', (_name, content) => {
    expect(() => provide(temp(), ['src/change.ts'], content)).toThrow();
  });

  it('fails closed when the rule count exceeds the parse bound', () => {
    // MAX_RULES is the parse-time/memory bound protecting the step from
    // adversarial manifests. Nothing else compensates: `paths: []` passes
    // the array validator and contributes nothing to the total-`paths` cap,
    // so an unbounded rule count would walk the full per-rule loop.
    // MAX_RULES は信頼しないマニフェストを解析する際の時間・メモリの上限で、他に代わりの制限はない。
    // paths が空配列でも配列検証を通り、パスの総数にも加わらないので、規則数を制限しなければすべての規則に対するループが回る。
    expect(() =>
      provide(
        temp(),
        ['src/change.ts'],
        manifest({ rules: Array.from({ length: 129 }, () => ({ paths: [] })) }),
      ),
    ).toThrow('rules is invalid');
  });

  it('fails closed when the total paths globs outgrow the matching bound', () => {
    // The rule filter tests every changed path against every `paths` glob,
    // so the total across rules — not each rule's array — is capped.
    // 規則の選択は変更パスごとに各 paths の glob と照合する。
    // 上限は各規則の配列だけでなく、全規則の合計に設ける。
    const worktree = temp();
    const rules = [
      { paths: Array.from({ length: 256 }, (_, index) => `area-${index}.ts`) },
      { paths: ['src/**'] },
    ];
    expect(() =>
      provide(worktree, ['src/change.ts'], manifest({ rules })),
    ).toThrow('paths exceeds limit');
  });

  it('fails closed when merged fields or glob lists outgrow the wire bound', () => {
    const worktree = temp();
    // Every single rule honors the 256-item bound; the MERGE does not.
    // 個々の規則はすべて256件の上限内だが、まとめた結果は超えている。
    expect(() =>
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [
            {
              paths: ['src/**'],
              domains: Array.from(
                { length: 256 },
                (_, index) => `domain-a-${String(index).padStart(3, '0')}`,
              ),
            },
            {
              paths: ['src/**'],
              domains: Array.from(
                { length: 256 },
                (_, index) => `domain-b-${String(index).padStart(3, '0')}`,
              ),
            },
          ],
        }),
      ),
    ).toThrow('domains exceeds limit');
    expect(() =>
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: Array.from({ length: 65 }, (_, index) => ({
            paths: ['src/**'],
            verificationNotes: [
              `note-a-${String(index).padStart(3, '0')}`,
              `note-b-${String(index).padStart(3, '0')}`,
              `note-c-${String(index).padStart(3, '0')}`,
              `note-d-${String(index).padStart(3, '0')}`,
            ],
          })),
        }),
      ),
    ).toThrow('verificationNotes exceeds limit');
    // The merged `relatedPaths` pattern list is capped BEFORE any scan, or a
    // max-cardinality manifest stalls expansion for minutes.
    // relatedPaths のパターンを統合した一覧には走査前に上限を適用する。
    // そうしないと最大数の項目を持つマニフェストの展開が何分も止まる。
    expect(
      () =>
        provide(
          worktree,
          ['src/change.ts'],
          manifest({
            rules: [
              {
                paths: ['src/**'],
                relatedPaths: Array.from(
                  { length: 256 },
                  (_, index) => `p-a/${index}.ts`,
                ),
              },
              {
                paths: ['src/**'],
                relatedPaths: Array.from(
                  { length: 256 },
                  (_, index) => `p-b/${index}.ts`,
                ),
              },
            ],
          }),
        ),
      // Distinct from the resolved-files cap in the expansion: the operator
      // must be able to tell whether to trim the glob list or the globs.
      // 展開後のファイル数の上限とは別の制限。
      // glob の個数を減らすべきか、個々の glob の対象を絞るべきかを利用者に区別できるようにする。
    ).toThrow('relatedPaths glob list exceeds limit');
  });

  it('rejects globs that enter dependency or build-output trees', () => {
    // The never-descend invariant is enforced for entries found during
    // recursion; without rejecting these at validation, a pattern ROOTED
    // below a skipped tree bypasses it through the scan roots (and can
    // exhaust the entry ceiling mid-scan on an installed checkout).
    // 再帰中に見つけた項目には除外ディレクトリに入らない条件が効くが、除外先の内部を起点とするパターンは走査開始時にその検査を通らない。
    // 検証段階でも拒否しないと、依存導入済みのチェックアウトで途中で訪問項目数の上限に達し得る。
    const worktree = temp();
    const content = (paths: string[], relatedPaths: string[]) =>
      manifest({ rules: [{ paths, relatedPaths }] });
    expect(() =>
      provide(
        worktree,
        ['src/change.ts'],
        content(['src/**'], ['coverage/**']),
      ),
    ).toThrow('relatedPaths enters a skipped directory');
    expect(() =>
      provide(
        worktree,
        ['src/change.ts'],
        content(['src/**'], ['src/dist/**']),
      ),
    ).toThrow('relatedPaths enters a skipped directory');
    expect(() =>
      provide(
        worktree,
        ['src/change.ts'],
        content(['node_modules/vendor/**/*.ts'], ['src/**']),
      ),
    ).toThrow('paths enters a skipped directory');
  });

  // 【補足】ファイルへのリンク（escape.ts）もディレクトリへのリンク（external）も展開結果から除外され、
  // ワークツリー外の secret.ts がレビュアーのプロンプトに漏れないことを確認する。
  it('excludes related file and directory symlink escapes', () => {
    const root = temp();
    const worktree = join(root, 'worktree');
    const outside = join(root, 'outside');
    write(join(outside, 'secret.ts'));
    write(join(worktree, 'src', 'safe.ts'));
    symlinkSync(join(outside, 'secret.ts'), join(worktree, 'src', 'escape.ts'));
    symlinkSync(outside, join(worktree, 'src', 'external'));

    const context = provide(
      worktree,
      ['src/change.ts'],
      manifest({
        rules: [{ paths: ['src/**'], relatedPaths: ['src/**'] }],
      }),
    );
    expect(context?.relatedPaths).toEqual(['src/safe.ts']);
  });

  // A backslash is a path separator on Windows, so the POSIX-only filename
  // shapes this guards against cannot exist there.
  // Windows ではバックスラッシュがパス区切りなので、ここで対象にする POSIX 固有のファイル名は作れない。
  it.skipIf(process.platform === 'win32')(
    'skips related files with POSIX-legal unsafe name bytes',
    () => {
      // A backslash and a control character are legal filename bytes on
      // POSIX; such files must be skipped rather than failing validation
      // for the whole review.
      // バックスラッシュや制御文字も POSIX のファイル名としては正当である。
      // 特殊な一つの名前でレビュー全体の検証を失敗させず、該当ファイルだけ飛ばす。
      const worktree = temp();
      write(join(worktree, 'src', 'safe.ts'));
      write(join(worktree, 'src', 'foo\\bar.ts'));
      write(join(worktree, 'src', 'foo\u0001bar.ts'));
      const context = provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['src/**'] }],
        }),
      );
      expect(context?.relatedPaths).toEqual(['src/safe.ts']);
    },
  );

  it.each([
    '.git',
    '.next',
    '.playwright',
    '.turbo',
    'coverage',
    'dist',
    'node_modules',
    'out',
    'playwright-report',
    'target',
    'test-results',
  ])(
    'never descends into %s',
    (name) => {
      // Without the skip this installed-shape tree exceeds the visited-entry
      // ceiling mid-scan; with it, only source entries count. Every member of
      // the skip set is pinned, or removing any single one ships green.
      // 依存を導入した状態に似せたこのツリーは、除外しなければ走査中に訪問項目数の上限を超える。
      // 除外すればソースに関係する項目だけが数えられる。
      // 集合からどの1件を削っても検出できるように、全メンバーを検査する。
      const worktree = temp();
      write(join(worktree, 'src', 'keep.ts'));
      const skipped = join(worktree, 'src', name);
      mkdirSync(skipped, { recursive: true });
      for (let index = 0; index < MAX_GLOB_CANDIDATES; index++) {
        writeFileSync(
          join(skipped, `${String(index).padStart(6, '0')}.js`),
          '',
        );
      }
      expect(
        provide(
          worktree,
          ['src/change.ts'],
          manifest({
            rules: [{ paths: ['src/**'], relatedPaths: ['src/**'] }],
          }),
        )?.relatedPaths,
      ).toEqual(['src/keep.ts']);
    },
    30_000,
  );

  it('accepts a scan sitting exactly at the resolved-file bound', () => {
    // The reject side pins 257 matches; this accept pin sits exactly at
    // 256, where a `>` → `>=` regression would fail a legal manifest
    // closed at the source's own calibration point. 255 wildcard matches
    // plus one static entry also exercise the cap check in BOTH branches.
    // 拒否側は257件、受理側は境界の256件を検査する。
    // 比較が大なりから以上に変わり、想定どおりの上限に達した有効なマニフェストが拒否されるのを検出する。
    // ワイルドカード255件と固定パス1件なので、両分岐の件数検査を通る。
    const worktree = temp();
    const source = join(worktree, 'src');
    mkdirSync(source);
    for (let index = 0; index < 255; index++) {
      writeFileSync(join(source, `${String(index).padStart(3, '0')}.ts`), '');
    }
    write(join(worktree, 'zz', 'extra.ts'));
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [
            {
              paths: ['src/**'],
              relatedPaths: ['src/**', 'zz/extra.ts'],
            },
          ],
        }),
      )?.relatedPaths,
    ).toHaveLength(256);
  });

  it('accepts a scan visiting exactly the visited-entry ceiling', () => {
    // The reject side pins 16,385 entries; this accept pin visits exactly
    // MAX_GLOB_CANDIDATES. Empty directories count as entries too; the
    // scan root itself does not.
    // 拒否側は16,385項目を取り、受理側は MAX_GLOB_CANDIDATES ちょうどの項目を訪問する。
    // 空ディレクトリも1件に数えるが、走査のルート自身は数えない。
    const worktree = temp();
    const source = join(worktree, 'src');
    mkdirSync(source);
    for (let index = 0; index < MAX_GLOB_CANDIDATES - 1; index++) {
      mkdirSync(join(source, `d-${String(index).padStart(5, '0')}`));
    }
    writeFileSync(join(source, 'keep.ts'), '');
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['src/**'] }],
        }),
      )?.relatedPaths,
    ).toEqual(['src/keep.ts']);
  }, 60_000);

  // 【補足】展開結果が上限（256 件）を 1 件でも超えたら例外になることを確認する（受理側は上の 256 件のテスト）。
  it('fails closed as soon as related matches exceed the bound', () => {
    const worktree = temp();
    const source = join(worktree, 'src');
    mkdirSync(source);
    for (let index = 0; index < 257; index++) {
      writeFileSync(join(source, `${String(index).padStart(3, '0')}.ts`), '');
    }
    expect(() =>
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['src/**'] }],
        }),
      ),
    ).toThrow('relatedPaths exceeds limit');
  });

  it('fails closed on the static branch when merged matches exceed the bound', () => {
    // 256 wildcard matches sit exactly at the bound, then a static root adds
    // one more — the static-file branch enforces the same cap the directory
    // branch does, or the wire validator reports a schema shape error instead.
    // ワイルドカード256件で上限に達し、固定パスのルートでもう1件加わる。
    // 固定ファイルの分岐にもディレクトリと同じ上限を設けなければ、後の転送形式の検証器がスキーマの形の誤りとして報告してしまう。
    const worktree = temp();
    const source = join(worktree, 'src');
    mkdirSync(source);
    for (let index = 0; index < 256; index++) {
      writeFileSync(join(source, `${String(index).padStart(3, '0')}.ts`), '');
    }
    write(join(worktree, 'zz', 'extra.ts'));
    expect(() =>
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [
            {
              paths: ['src/**'],
              relatedPaths: ['src/**', 'zz/extra.ts'],
            },
          ],
        }),
      ),
    ).toThrow('relatedPaths exceeds limit');
  });

  // 【補足】変更パス自体は展開結果から除外されるが、走査で訪問した項目数としては数えられる。
  // 最終的な一致件数ではなく「走査した候補数」に上限（MAX_GLOB_CANDIDATES）があることを確認する。
  it('bounds candidate scanning even when matches are later excluded', () => {
    const worktree = temp();
    const source = join(worktree, 'src');
    mkdirSync(source);
    const changedPaths = Array.from(
      { length: MAX_GLOB_CANDIDATES + 1 },
      (_, index) => {
        const name = `${String(index).padStart(6, '0')}.ts`;
        writeFileSync(join(source, name), '');
        return `src/${name}`;
      },
    );
    expect(() =>
      provide(
        worktree,
        changedPaths,
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['src/**'] }],
        }),
      ),
    ).toThrow('scan exceeds limit');
  }, 30_000);

  // 【補足】docs/** と docs/api/** のように一方が他方に含まれる場合でも、結果に重複が出ないことを確認する。
  it('expands nested related globs without double-counting the subsumed root', () => {
    const worktree = temp();
    write(join(worktree, 'docs', 'a.ts'));
    write(join(worktree, 'docs', 'api', 'b.ts'));
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [
            {
              paths: ['src/**'],
              relatedPaths: ['docs/**', 'docs/api/**'],
            },
          ],
        }),
      )?.relatedPaths,
    ).toEqual(['docs/a.ts', 'docs/api/b.ts']);
  });

  it('counts a subsumed subtree against the scan bound only once', () => {
    // Double-scanning this tree against the shared counter visits ~2x8194
    // entries and fails a legal manifest closed at half the tree.
    // このツリーを共通のカウンターで二度走査すると、訪問数は約8,194の2倍になり、有効なマニフェストがツリー半分の大きさで拒否される。
    const worktree = temp();
    const api = join(worktree, 'docs', 'api');
    mkdirSync(api, { recursive: true });
    for (let index = 0; index < MAX_GLOB_CANDIDATES / 2; index++) {
      mkdirSync(join(api, `dir-${String(index).padStart(5, '0')}`));
    }
    write(join(worktree, 'docs', 'a.ts'));
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [
            {
              paths: ['src/**'],
              relatedPaths: ['docs/**', 'docs/api/**'],
            },
          ],
        }),
      )?.relatedPaths,
    ).toEqual(['docs/a.ts']);
  }, 30_000);

  it('accepts unsorted manifest arrays and sorts the merged output', () => {
    // The manifest is human-authored: only uniqueness is enforced there; the
    // provider sorts before the wire format's strict sorted-and-unique
    // validator sees the result.
    // マニフェストは人が書くので、入力では重複がないことだけを求める。
    // 提供側でソートしてから、ソート済みかつ一意を厳密に求める転送形式の検証器へ渡す。
    const worktree = temp();
    write(join(worktree, 'src', 'a.ts'));
    write(join(worktree, 'src', 'b.ts'));
    const content = manifest({
      rules: [
        {
          paths: ['src/b.ts', 'src/a.ts'],
          relatedPaths: ['src/b.ts', 'src/a.ts'],
          domains: ['zeta', 'alpha'],
        },
      ],
    });
    const context = provide(worktree, ['src/a.ts'], content);
    expect(context?.domains).toEqual(['alpha', 'zeta']);
    expect(context?.relatedPaths).toEqual(['src/b.ts']);
  });

  it('deduplicates related patterns before applying the merge bound', () => {
    // 128 rules each contribute the same three patterns: 384 pre-dedup
    // (OVER the cap) and 3 post-dedup (under it). A cap-before-dedup
    // regression throws here; under it, two matching rules sharing one
    // 200-pattern list would reject a legal, human-authored manifest.
    // 128規則が同じ三つのパターンを含み、重複除去前は384件で上限超、除去後は3件で上限内。
    // 重複を除く前に上限を適用するようになると例外が出る。
    // 同じ200パターンの一覧を共有する二規則まで、人が書いた有効なマニフェストなのに拒否されてしまう。
    const worktree = temp();
    for (let index = 0; index < 5; index++) {
      write(join(worktree, 'src', `${index}.ts`));
    }
    for (let index = 0; index < 4; index++) {
      write(join(worktree, 'docs', `${index}.ts`));
    }
    const rules = Array.from({ length: 128 }, () => ({
      paths: ['src/**'],
      relatedPaths: ['src/**', 'docs/**', 'extra/**'],
    }));
    expect(
      provide(worktree, ['src/change.ts'], manifest({ rules }))?.relatedPaths,
    ).toHaveLength(9);
  });

  it('fails closed when cumulative matching work exceeds the budget', () => {
    // The visited-entry cap bounds a COUNT; the per-candidate matching
    // work is a separate dimension (O(pattern segments x path segments)
    // per memoised attempt). Deep literal chains keep each attempt cheap
    // to run but maximal in charged segments, so the budget trips — with
    // the scan-limit wording — long before the entry cap does, pinning
    // the accounting without a minutes-long memo explosion.
    // 訪問項目数の上限は個数に対して働く。
    // 各候補の照合には、メモ化された各試行ごとにパターンとパスの各要素数の積に応じた別の負担がある。
    // 固定文字列の要素を深くつなげると、実際の試行を速く保ちつつ計上要素を増やせる。
    // 項目数より先に作業量の上限の診断が出ることを、メモの増加で何分もかけずに確かめる。
    const worktree = temp();
    let directory = join(worktree, 'x');
    for (let level = 0; level < 198; level++) {
      directory = join(directory, 'a');
    }
    directory = join(directory, 'z');
    mkdirSync(directory, { recursive: true });
    for (let index = 0; index < 60; index++) {
      writeFileSync(
        join(directory, `leaf-${String(index).padStart(4, '0')}.ts`),
        '',
      );
    }
    const stem = `x/${'a/'.repeat(198)}*/`;
    expect(() =>
      provide(
        worktree,
        ['x/change.ts'],
        manifest({
          rules: [
            {
              paths: ['x/**'],
              relatedPaths: Array.from(
                { length: 128 },
                (_, index) => `${stem}b${index}`,
              ),
            },
          ],
        }),
      ),
    ).toThrow('matching work exceeds limit');
  }, 30_000);

  // 【補足】ワイルドカードを含まない relatedPaths は、そのファイル自体として展開される。
  it('expands static related paths as their own files', () => {
    const worktree = temp();
    write(join(worktree, 'src', 'main.ts'));
    write(join(worktree, 'src', 'main.test.ts'));
    expect(
      provide(
        worktree,
        ['src/main.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['src/main.test.ts'] }],
        }),
      )?.relatedPaths,
    ).toEqual(['src/main.test.ts']);
  });

  it('resolves a top-level static related entry as itself', () => {
    // A completely static entry can never begin with a repository-wide
    // wildcard, so the directory-prefix rule applies only to wildcard globs.
    // 完全に固定のパスがリポジトリ全体を対象にするワイルドカードで始まることはない。
    // ディレクトリの接頭部分を必須にするのはワイルドカードを使う glob だけ。
    const worktree = temp();
    write(join(worktree, 'package.json'), '{}');
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['package.json'] }],
        }),
      )?.relatedPaths,
    ).toEqual(['package.json']);
  });

  // 【補足】照合は大文字小文字を区別し、`?` は UTF-16 のコード単位 1 つに一致する。
  // 絵文字 😀 はサロゲートペア（2 コード単位）なので `?` 1 つでは一致せず、`??` で一致する。
  // JavaScript の文字列は UTF-16 で、Java の String と同じ扱いである。
  it('uses case-sensitive UTF-16 matching for rules and related expansion', () => {
    const worktree = temp();
    write(join(worktree, 'src', 'X.TS'));
    write(join(worktree, 'src', '😀.ts'));
    expect(
      provide(
        worktree,
        ['src/X.TS'],
        manifest({ rules: [{ paths: ['src/*.ts'] }] }),
      ),
    ).toBeNull();
    expect(
      provide(
        worktree,
        ['src/😀.ts'],
        manifest({ rules: [{ paths: ['src/?.ts'] }] }),
      ),
    ).toBeNull();
    expect(
      provide(
        worktree,
        ['src/😀.ts'],
        manifest({ rules: [{ paths: ['src/??.ts'] }] }),
      )?.label,
    ).toBe('Example repository');
  });

  it('matches multi-star segments in polynomial time', () => {
    // `'ab*'` repeated in one segment is the catastrophic-backtracking shape
    // the old compiled regex died on (a 45 s watchdog killed the probe at an
    // 81-char filename); the matcher stays polynomial in pattern x value.
    // `'ab*'` を 1 つのセグメント内で繰り返す形は、以前のコンパイル済み正規表現が破滅的バックトラック
    // （catastrophic backtracking）で止まった形である（81 文字のファイル名で 45 秒の監視タイマーが調査を強制終了した）。
    // 現在の照合器はパターン長 × 値の長さの多項式時間に収まる。
    // 【補足】10 秒のタイムアウトを付け、指数時間に戻る退行があればテストがタイムアウトで失敗するようにしている。
    const worktree = temp();
    write(join(worktree, 'src', `${'ab'.repeat(40)}x`));
    write(join(worktree, 'src', 'ababab'));
    const content = manifest({
      rules: [
        {
          paths: ['src/**'],
          relatedPaths: [`src/${'ab*'.repeat(30)}ab`, 'src/ab*ab*ab'],
        },
      ],
    });
    expect(provide(worktree, ['src/change.ts'], content)?.relatedPaths).toEqual(
      ['src/ababab'],
    );
  }, 10_000);

  it('produces deterministic code-unit sorted output', () => {
    const worktree = temp();
    write(join(worktree, 'src', 'z.ts'));
    write(join(worktree, 'src', 'A.ts'));
    // A directory that is a strict prefix of a sibling file's name: the scan
    // emits the directory's contents before the sibling ('eslint' sorts
    // before 'eslint.config.js'), the REVERSE of code-unit order ('.' 0x2E
    // < '/' 0x2F) — the shape the final sort exists to repair.
    // ディレクトリ名が隣のファイル名の厳密な接頭辞である場合。
    // 走査では eslint が eslint.config.js より先に並び、そのディレクトリの中身を先に出すが、コード単位の順序ではピリオド 0x2E がスラッシュ 0x2F より前になる。
    // 最後のソートがこの逆転を直すことを確かめる。
    write(join(worktree, 'src', 'eslint', 'index.ts'));
    write(join(worktree, 'src', 'eslint.config.js'));
    const content = manifest({
      rules: [
        {
          paths: ['src/**'],
          relatedPaths: ['src/**'],
          domains: ['zeta'],
        },
        {
          paths: ['src/*.ts'],
          domains: ['Alpha'],
        },
      ],
    });
    const first = provide(worktree, ['src/change.ts'], content);
    const second = provide(worktree, ['src/change.ts'], content);
    expect(first).toEqual(second);
    expect(first?.domains).toEqual(['Alpha', 'zeta']);
    expect(first?.relatedPaths).toEqual([
      'src/A.ts',
      'src/eslint.config.js',
      'src/eslint/index.ts',
      'src/z.ts',
    ]);
  });

  it('fails closed before parsing an oversized manifest', () => {
    // The size ceiling sits BEFORE JSON.parse: an attacker-committed
    // manifest near the push size limits must not drive the parser's
    // memory to the heap ceiling just to reach the bounded-array
    // rejection.
    // サイズ上限は JSON.parse より前に適用する。
    // プッシュ上限に近いマニフェストでも、配列の上限で拒否できる段階に達する前にパーサーがヒープを使い切らないようにする。
    expect(() =>
      provide(temp(), ['src/change.ts'], 'x'.repeat(MAX_IDENTITY_BYTES + 1)),
    ).toThrow('exceeds the size limit');
  });

  it('merges fields only from rules whose paths matched', () => {
    // A rule scoped to another tree must not attach its fields to a review
    // it does not match: `matched.flatMap` rewritten to
    // `manifest.rules.flatMap` inflates every context with every rule and
    // must turn red here.
    // 別のツリー専用の規則は、一致しないレビューに自身の項目を加えてはならない。
    // matched.flatMap を manifest.rules.flatMap に変えてすべてのコンテキストに全規則を混ぜると、このテストが失敗する。
    const worktree = temp();
    write(join(worktree, 'docs', 'note.md'));
    const content = manifest({
      rules: [
        { paths: ['docs/**'], domains: ['docs-domain'] },
        {
          paths: ['tools/**'],
          domains: ['tools-domain'],
          requiredAgents: ['test-matrix'],
          verificationNotes: ['tools note'],
        },
      ],
    });
    const context = provide(worktree, ['docs/note.md'], content);
    expect(context?.domains).toEqual(['docs-domain']);
    expect(context?.requiredAgents).toEqual([]);
    expect(context?.verificationNotes).toEqual([]);
  });

  it('enforces the skip set case-insensitively', () => {
    // A case-varied pattern or directory name walks into a skipped tree on
    // every platform unless membership compares case-insensitively at both
    // enforcement sites.
    // 除外集合の照合は二つの検査箇所とも大小文字を区別しない。
    // どちらかが区別すると、パターンやディレクトリ名の大小文字が違う際、プラットフォームを問わず除外ツリーへ入り得る。
    const worktree = temp();
    expect(() =>
      provide(
        worktree,
        ['src/change.ts'],
        manifest({ rules: [{ paths: ['NODE_MODULES/**'] }] }),
      ),
    ).toThrow('paths enters a skipped directory');
    expect(() =>
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['src/DIST/**'] }],
        }),
      ),
    ).toThrow('relatedPaths enters a skipped directory');
    write(join(worktree, 'src', 'keep.ts'));
    write(join(worktree, 'src', 'NODE_MODULES', 'dep.js'));
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['src/**'] }],
        }),
      )?.relatedPaths,
    ).toEqual(['src/keep.ts']);
  });

  it('skips a static related entry that is itself a symlink', () => {
    // The scan-root lstat guard needs its own pin: the recursion-level
    // dirent check never sees a symlink that IS the scan root.
    // 走査ルートに対する lstat を別途確認する。
    // 再帰中にディレクトリエントリを見る検査では、ルート自体がリンクである場合にそれを検知できない。
    const worktree = temp();
    write(join(worktree, 'src', 'real.ts'));
    symlinkSync('real.ts', join(worktree, 'src', 'link.ts'));
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['src/link.ts'] }],
        }),
      )?.relatedPaths,
    ).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'excludes files reached through a symlinked interior scan-root component',
    () => {
      // The scan-root lstat guard inspects only the FINAL component; the
      // containment check is the only defense against an escaping symlink
      // MID-path. A head that swaps a base rule's directory for such a link
      // would otherwise leak outside files into every reviewer prompt.
      // 走査ルートの lstat 検査は「最後の」要素しか見ないため、パスの途中にある外部へのシンボリックリンクに対しては、
      // ワークツリー内に収まっているかの検査が唯一の防御になる。
      // head 側でベースの規則のディレクトリをそのようなリンクに差し替えると、外部のファイルがすべてのレビュアー用プロンプトに漏れてしまう。
      // 【補足】docs/api を外部ディレクトリへのリンクにし、docs/api/v2/** の展開で外部の secret.ts が出ないことを確認する。
      const root = temp();
      const worktree = join(root, 'worktree');
      const outside = join(root, 'outside');
      write(join(outside, 'v2', 'secret.ts'));
      mkdirSync(join(worktree, 'docs'), { recursive: true });
      symlinkSync(outside, join(worktree, 'docs', 'api'));
      expect(
        provide(
          worktree,
          ['src/change.ts'],
          manifest({
            rules: [
              {
                paths: ['src/**'],
                relatedPaths: ['docs/api/v2/**', 'docs/api/v2/secret.ts'],
              },
            ],
          }),
        )?.relatedPaths,
      ).toEqual([]);
    },
  );

  it('still scans names the skip set deliberately excludes', () => {
    // The per-member tests pin the set in the SHRINK direction only; this
    // pins that a name outside it stays scannable, or a perf-motivated
    // addition rejects legal manifests with every suite green.
    // 各メンバーを検査するだけだと集合から要素を外す側の変更しか分からない。
    // ここでは集合にない名前が走査可能なことも確認し、性能上の理由で除外を増やした際、有効なマニフェストが拒まれても全テストが通るのを防ぐ。
    const worktree = temp();
    write(join(worktree, 'build', 'gen.ts'));
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['build/**'] }],
        }),
      )?.relatedPaths,
    ).toEqual(['build/gen.ts']);
  });

  it('dedupes identical scan roots before charging the scan bound', () => {
    // Two patterns sharing one static prefix scan the shared root ONCE; a
    // dedupe regression visits it per pattern and fails a legal manifest
    // closed at half the tree.
    // 同じ固定の接頭部分を持つ二つのパターンは、そのルートを一度だけ走査する。
    // 重複除去が壊れてパターンごとに走査すると、有効なツリーでも半分の大きさで上限を超える。
    const worktree = temp();
    const source = join(worktree, 'src');
    mkdirSync(source);
    for (let index = 0; index < MAX_GLOB_CANDIDATES / 2 + 1; index++) {
      mkdirSync(join(source, `d-${String(index).padStart(5, '0')}`));
    }
    writeFileSync(join(source, 'keep.ts'), '');
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['src/**', 'src/*.ts'] }],
        }),
      )?.relatedPaths,
    ).toEqual(['src/keep.ts']);
  }, 30_000);

  it('keeps sibling scan roots when one string-prefixes the other', () => {
    // The subsumption filter's trailing-`/` boundary: without it `src`
    // string-prefix-matches `sr` and every related file under it is
    // silently dropped.
    // 他のルートの配下に含まれるかを判定する際、末尾のスラッシュを境界にする。
    // 文字列の接頭辞だけで sr と src を比較すると、関連ファイルがディレクトリごと誤って外れる。
    const worktree = temp();
    write(join(worktree, 'sr', 'a.ts'));
    write(join(worktree, 'src', 'b.ts'));
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['sr/**', 'src/**'] }],
        }),
      )?.relatedPaths,
    ).toEqual(['sr/a.ts', 'src/b.ts']);
  });

  it('fails closed when rule-filter matching work exceeds the budget', () => {
    // The filter bills the same length-based budget the expansion does: a
    // bulk change set crossed with schema-legal `paths` globs must fail
    // closed in this sibling stage too instead of stalling the step.
    // 規則の選択でも展開側と同じ長さに基づく予算を消費する。
    // 大量の変更とスキーマ上有効な paths の glob を掛け合わせても、長く止まるのでなく規則選択の段階でも上限で拒否する。
    const changed = Array.from(
      { length: 1024 },
      (_, index) =>
        `src/${'c'.repeat(240)}${String(index).padStart(4, '0')}.ts`,
    );
    const paths = Array.from(
      { length: 128 },
      (_, index) =>
        `src/${'p'.repeat(240)}${String(index).padStart(3, '0')}/**`,
    );
    expect(() =>
      provide(temp(), changed, manifest({ rules: [{ paths }] })),
    ).toThrow('paths matching work exceeds limit');
  }, 30_000);

  it('accepts matching work sitting exactly at the budget', () => {
    // The reject side pins an over-budget shape; this accept pin charges
    // exactly MAX_MATCH_WORK (pattern length x path length per attempt), so
    // a billing-multiplier or budget-halving regression fails a shape the
    // calibration admits. Every file misses every pattern, so the whole
    // budget is charged and nothing matches.
    // 上限超過を拒否するテストに対し、こちらは各照合のパターン長とパス長の積の合計が MAX_MATCH_WORK ちょうどとなる入力を受理する。
    // 換算係数が変わったり予算が半分になったりして、有効な上限の入力を拒まないか確かめる。
    // どのファイルもどのパターンにも一致しないので、予算全体を消費して一致はゼロになる。
    const worktree = temp();
    const source = join(worktree, 'src');
    mkdirSync(source);
    const fileCount = 1024;
    for (let index = 0; index < fileCount; index++) {
      writeFileSync(
        join(source, `${'f'.repeat(53)}${String(index).padStart(4, '0')}.ts`),
        '',
      );
    }
    const patterns = Array.from(
      { length: 128 },
      (_, index) =>
        `src/**/${'m'.repeat(118)}${String(index).padStart(3, '0')}`,
    );
    const pathLength = `src/${'f'.repeat(53)}0000.ts`.length;
    expect(fileCount * patterns.length * pathLength * patterns[0].length).toBe(
      MAX_MATCH_WORK,
    );
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: patterns }],
        }),
      )?.relatedPaths,
    ).toEqual([]);
  }, 30_000);

  it('expands related globs whose static prefix contains ?', () => {
    // The prefix scanner must STOP at `?`: a break-condition regression
    // makes the scan root the literal `src/a?c`, which does not exist, and
    // the rule silently attaches nothing.
    // 固定の接頭部分の走査は疑問符で止める。
    // ここを過ぎると存在しない文字列どおりの src/a?c が走査ルートになり、何も付け加えないまま規則の対象が消える。
    const worktree = temp();
    write(join(worktree, 'src', 'a1c', 'x.ts'));
    write(join(worktree, 'src', 'a2c', 'y.ts'));
    expect(
      provide(
        worktree,
        ['src/change.ts'],
        manifest({
          rules: [{ paths: ['src/**'], relatedPaths: ['src/a?c/**'] }],
        }),
      )?.relatedPaths,
    ).toEqual(['src/a1c/x.ts', 'src/a2c/y.ts']);
  });

  // Permission-based failure injection is meaningless where permission bits
  // do not bind: root with its DAC capabilities ignores them, and chmod(0)
  // does not block reads on Windows.
  // パーミッションビットで読み取りを制限できない環境で、権限による失敗を再現しても意味がない。
  // DAC の権限を持つ root はビットを無視でき、Windows で chmod(0) を使っても読み取りは止まらない。
  const permissionBitsIgnored = !arePermissionBitsEnforced();

  it.skipIf(permissionBitsIgnored)(
    'fails closed when a scanned directory cannot be read',
    () => {
      // An unreadable subtree must fail the review closed, the way the
      // identity reader does — silently omitting it degrades the scan into
      // a complete-looking result with a hole in it.
      // 実在しても読めないサブツリーは、識別ファイルの読み取りと同様、レビューを失敗させる。
      // 黙って省くと、実際には抜けがあるのに走査が完全に見えてしまう。
      const worktree = temp();
      write(join(worktree, 'src', 'safe.ts'));
      const locked = join(worktree, 'src', 'locked');
      mkdirSync(locked);
      writeFileSync(join(locked, 'inner.ts'), '');
      chmodSync(locked, 0);
      try {
        expect(() =>
          provide(
            worktree,
            ['src/change.ts'],
            manifest({
              rules: [{ paths: ['src/**'], relatedPaths: ['src/**'] }],
            }),
          ),
        ).toThrow();
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );
});
