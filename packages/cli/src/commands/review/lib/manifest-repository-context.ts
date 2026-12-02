/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { RepositoryContextRoleId } from './agent-briefs.js';
import { isRepositoryContextRoleId } from './agent-briefs.js';
import type {
  RepositoryContext,
  RepositoryContextProvider,
} from './repository-context.js';
import {
  compareText,
  isControlFree,
  isSafeRepositoryRelativePath,
  MAX_ARRAY_ITEMS,
  MAX_IDENTITY_BYTES,
  MAX_LABEL_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_PATH_LENGTH,
  MAX_TOKEN_LENGTH,
  validateBoundedString,
  validateBoundedStringArray,
  validateRepositoryContext,
} from './repository-context.js';

// 【補足】このファイルの役割: レビュー対象リポジトリに置かれたマニフェスト `.qwen/review-context.json`
// を読み、変更されたパスに一致する規則（rules）から「リポジトリ文脈（RepositoryContext）」を組み立てる
// プロバイダー（manifestRepositoryContextProvider）。文脈には関連ファイル（relatedPaths を glob 展開した結果）、
// 推奨テスト、必須エージェント役割などが含まれ、レビューエージェントへの指示（brief）に使われる。
// - 呼び出し元: ../repo-context.ts が REPOSITORY_CONTEXT_PROVIDERS に登録し、contextFromProviders() から provide(input) を呼ぶ。
// - マニフェスト本体は input.readIdentityFile() 経由で読む（repo-context.ts の方針では PR の head ではなく
//   信頼できるマージベースかローカルのワークツリーから読む）。ただしレビュー対象のリポジトリ自体が信頼できない
//   場合があり、走査するワークツリー上のファイル名も攻撃者がコミットできるため、厳格な検証、glob 照合の計算量上限
//   （MAX_GLOB_CANDIDATES / MAX_MATCH_WORK）、シンボリックリンクやワークツリー外への脱出の拒否を行い、
//   異常時は例外で「失敗側に倒す（fail closed）」設計になっている。
// - 転送形式（wire format）の最終検証は ./repository-context.ts の validateRepositoryContext() が行う。

const MANIFEST_PATH = '.qwen/review-context.json';
/**
 * Visited-entry ceiling for one `relatedPaths` expansion, counted across all
 * scan roots. Dependency and build-output trees (SKIPPED_DIRECTORIES) are
 * never descended into, so only source-bearing entries count. Calibrated on
 * this repository: the whole `packages/` tree of an installed checkout stays
 * under it, so a honestly scoped manifest never fails a review, while a
 * pathological scan still ends. Exceeded, the provider throws (fail closed),
 * like every other manifest error.
 */
// relatedPaths を一度展開する全走査ルートで訪問する項目数の上限。
// 依存やビルド成果物（SKIPPED_DIRECTORIES）の配下に入らず、ソースに関わる項目だけを数える。
// このリポジトリで調整しており、依存をインストール済みのチェックアウトでも packages/ 全体が上限内に収まる。
// 妥当な範囲のマニフェストは通り、過度に広い走査にも終わりがある。
// 超過時はマニフェストの他のエラーと同様に例外を出し、そのまま進めない。
export const MAX_GLOB_CANDIDATES = 16384;
/**
 * Matching-work ceiling for one stage. The visited-entry cap bounds a
 * COUNT; the per-candidate matching work is a separate dimension — one
 * memoised `**` match is quadratic in segment LENGTH, and in an untrusted
 * repository an attacker controls both lengths within their schema maxima
 * (255-byte filenames, 512-character patterns), so billing segment COUNTS
 * never trips for a schema-legal stall shape. Every attempted pattern match
 * therefore charges `pattern.length × path.length` against this budget, in
 * the rule filter as well as the expansion, so a matching burst fails
 * closed instead of stalling the step. Calibrated so the documented
 * legitimate scan — every entry of an installed-checkout `packages/` tree
 * against a handful of realistic globs — stays far below it, while a
 * schema-max adversarial evaluation exhausts it within the first few dozen
 * candidates.
 */
// 一つの段階における照合作業量の上限。
// 訪問数で制限できるのは候補の個数だけで、各候補に対するメモ化済みの ** の照合は要素の長さについて二次の負荷を生じ得る。
// ファイル名255バイト、パターン512文字というスキーマ上限内でも両方の長さが入力側で決まるため、要素数だけを数えても長い照合を抑えられない。
// そこで展開・規則選択の双方で、照合ごとにパターン長とパス長の積を予算から差し引き、止まり続ける前に拒否する。
// 依存インストール済みチェックアウトの packages/ 全項目を現実的な少数の glob と照合する、文書化された正当な走査には十分な余裕を取り、上限に近い過大な入力は最初の数十候補のうちに予算を使い切るよう調整した。
export const MAX_MATCH_WORK = 1024 * 1024 * 1024;
const MAX_RULES = 128;
const MANIFEST_PREFIX = 'repository context manifest ';

// Dependency and build-output trees hold orders of magnitude more entries
// than any source subtree and can never be a review target; descending into
// them would exhaust the visited-entry ceiling on every installed checkout.
// Names tracked source must not live under in this repository's conventions
// (a `build/` directory holds real scripts here) stay out of this set.
// Membership is compared case-insensitively at every enforcement site, or a
// case-varied pattern walks into a skipped tree on every platform.
// 依存・ビルド成果物のツリーはソースの各サブツリーより桁違いに大きく、レビュー対象にならない。
// 降りてしまうと依存を導入したどのチェックアウトでも訪問上限を超える。
// 一方、このリポジトリで実際のスクリプトを置く build/ のように、追跡対象のソースが入り得る名前は除外集合に入れない。
// すべての検査箇所で大小文字を区別せず、綴りの大小文字違いで除外ツリーに入らないようにする。
const SKIPPED_DIRECTORIES = new Set([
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
]);

const MANIFEST_KEYS = ['label', 'rules', 'version'].sort();
const RULE_KEYS = [
  'domains',
  'paths',
  'recommendedTests',
  'relatedPaths',
  'requiredAgents',
  'requiredConfigurations',
  'unverifiedDimensions',
  'verificationNotes',
].sort();

interface ManifestRule {
  paths: string[];
  relatedPaths: string[];
  domains: string[];
  recommendedTests: string[];
  requiredConfigurations: string[];
  requiredAgents: RepositoryContextRoleId[];
  unverifiedDimensions: string[];
  verificationNotes: string[];
}

interface Manifest {
  label: string;
  rules: ManifestRule[];
}

// 【補足】オブジェクトのキー集合が expected（ソート済み）と完全に一致するかを調べる。
// 未知のキーや欠けたキーを持つマニフェストを拒否するための厳密チェック。
function hasExactKeys(
  value: Record<string, unknown>,
  expected: string[],
): boolean {
  const keys = Object.keys(value).sort();
  return (
    keys.length === expected.length &&
    keys.every((key, index) => key === expected[index])
  );
}

// 【補足】戻り値型 `asserts value is string` は TypeScript の「アサーション関数」。例外を投げずに
// 戻ったら、呼び出し後のコードで value が string 型に絞り込まれる（Java には無い、型推論への宣言）。
function validateManifestString(
  value: unknown,
  field: string,
  maxLength: number,
): asserts value is string {
  validateBoundedString(value, field, maxLength, MANIFEST_PREFIX);
}

/**
 * Manifest arrays are human-authored, so they need only be UNIQUE — hand-
 * sorting a config file is a sharp edge that would fail whole reviews over
 * cosmetics. The provider merges and sorts before the wire format's strict
 * sorted-and-unique validator ever sees the result (see sortedUnique below).
 */
// マニフェストの配列は人が書くので、一意であることだけを要求する。
// 手作業でソートされていないことを理由にレビュー全体が失敗するのを避ける。
// 提供側が統合とソートを済ませ、ソート済み・一意を厳密に求める転送形式の検証器へ渡す（下の sortedUnique を参照）。
function validateManifestStringArray(
  value: unknown,
  field: string,
  maxLength: number,
): asserts value is string[] {
  validateBoundedStringArray(value, field, maxLength, MANIFEST_PREFIX);
  if (new Set(value).size !== value.length) {
    throw new Error(`${MANIFEST_PREFIX}${field} must not contain duplicates`);
  }
}

// 【補足】glob パターンの安全性検査。絶対パス、Windows ドライブ指定、否定 `!`、バックスラッシュ、
// 波括弧・角括弧・丸括弧（拡張 glob）、空要素、`.`/`..`、`**` 以外の形で `**` を含む要素を拒否する。
// サポートするのは `*`・`?`・要素全体の `**` だけで、照合器（segmentMatches/globMatches）を単純に保つ。
function validateGlob(pattern: string, field: string): void {
  const segments = pattern.split('/');
  if (
    pattern.length > MAX_PATH_LENGTH ||
    !isControlFree(pattern) ||
    pattern.startsWith('/') ||
    /^[A-Za-z]:/.test(pattern) ||
    pattern.startsWith('!') ||
    pattern.includes('\\') ||
    /[{}[\]()]/.test(pattern) ||
    segments.some(
      (segment) =>
        segment === '' ||
        segment === '.' ||
        segment === '..' ||
        (segment.includes('**') && segment !== '**'),
    )
  ) {
    throw new Error(
      `repository context manifest ${field} contains unsafe glob`,
    );
  }
  // The never-descend invariant below is enforced for entries discovered
  // during recursion; a pattern rooted inside a skipped tree would bypass
  // it through the scan roots, so such patterns are rejected here too.
  // 再帰中に見つけた項目では、除外ツリーに降りない条件が働く。
  // 除外先の内部を走査ルートとするパターンも同じ条件を満たすよう、この段階で拒否する。
  if (
    segments.some((segment) => SKIPPED_DIRECTORIES.has(segment.toLowerCase()))
  ) {
    throw new Error(
      `repository context manifest ${field} enters a skipped directory`,
    );
  }
}

function validateGlobArray(
  value: unknown,
  field: string,
  requireDirectoryPrefix: boolean,
): asserts value is string[] {
  validateManifestStringArray(value, field, MAX_PATH_LENGTH);
  for (const pattern of value) {
    validateGlob(pattern, field);
    // A wildcard glob must start below a non-wildcard directory segment so
    // expansion cannot begin with a repository-wide wildcard. A completely
    // static entry can never start with one, so it may sit at the top level
    // and resolves to itself when it exists as a regular file.
    // ワイルドカードを使う glob では、リポジトリ全体を最初から走査しないよう、先頭をワイルドカードのないディレクトリ要素にする。
    // 完全に固定のパスにはその問題がないので、最上位に置ける。
    // そこに通常ファイルがあればそのファイル自身に解決する。
    if (requireDirectoryPrefix && /[*?]/.test(pattern.split('/')[0])) {
      throw new Error(
        `repository context manifest ${field} requires a directory prefix`,
      );
    }
  }
}

function optionalStringArray(
  rule: Record<string, unknown>,
  field: keyof Omit<ManifestRule, 'paths' | 'requiredAgents'>,
  maxLength: number,
): string[] {
  const value = rule[field];
  if (value === undefined) return [];
  validateManifestStringArray(value, field, maxLength);
  return value;
}

// 【補足】マニフェスト JSON を解析・検証して Manifest 型に変換する。サイズ上限、JSON 構文、
// トップレベルのキー（label/rules/version の完全一致）、version === 1、規則数の上限、各規則のキーと値を順に検査し、
// どれかに違反すれば例外（呼び出し側でレビューの該当ステップを失敗させる）。
function parseManifest(content: string): Manifest {
  if (content.length > MAX_IDENTITY_BYTES) {
    throw new Error('repository context manifest exceeds the size limit');
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error('repository context manifest is not valid JSON');
  }
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    !hasExactKeys(value as Record<string, unknown>, MANIFEST_KEYS)
  ) {
    throw new Error(
      'repository context manifest has unknown or missing fields',
    );
  }
  const manifest = value as Record<string, unknown>;
  if (manifest['version'] !== 1) {
    throw new Error('unsupported repository context manifest version');
  }
  validateManifestString(manifest['label'], 'label', MAX_LABEL_LENGTH);
  if (
    !Array.isArray(manifest['rules']) ||
    manifest['rules'].length > MAX_RULES
  ) {
    throw new Error('repository context manifest rules is invalid');
  }

  const rules = manifest['rules'].map((value, index): ManifestRule => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`repository context manifest rules[${index}] is invalid`);
    }
    const rule = value as Record<string, unknown>;
    const keys = Object.keys(rule).sort();
    if (
      !keys.includes('paths') ||
      keys.some((key) => !RULE_KEYS.includes(key))
    ) {
      throw new Error(
        `repository context manifest rules[${index}] has unknown or missing fields`,
      );
    }
    validateGlobArray(rule['paths'], `rules[${index}].paths`, false);

    const relatedPaths = rule['relatedPaths'];
    if (relatedPaths !== undefined) {
      validateGlobArray(relatedPaths, `rules[${index}].relatedPaths`, true);
    }
    const requiredAgents = rule['requiredAgents'];
    if (requiredAgents !== undefined) {
      validateManifestStringArray(
        requiredAgents,
        `rules[${index}].requiredAgents`,
        MAX_TOKEN_LENGTH,
      );
      if (requiredAgents.some((role) => !isRepositoryContextRoleId(role))) {
        throw new Error(
          `repository context manifest rules[${index}].requiredAgents contains an unsupported role`,
        );
      }
    }

    return {
      paths: rule['paths'],
      relatedPaths: relatedPaths ?? [],
      domains: optionalStringArray(rule, 'domains', MAX_TOKEN_LENGTH),
      recommendedTests: optionalStringArray(
        rule,
        'recommendedTests',
        MAX_TOKEN_LENGTH,
      ),
      requiredConfigurations: optionalStringArray(
        rule,
        'requiredConfigurations',
        MAX_TOKEN_LENGTH,
      ),
      requiredAgents: (requiredAgents ?? []) as RepositoryContextRoleId[],
      unverifiedDimensions: optionalStringArray(
        rule,
        'unverifiedDimensions',
        MAX_NOTE_LENGTH,
      ),
      verificationNotes: optionalStringArray(
        rule,
        'verificationNotes',
        MAX_NOTE_LENGTH,
      ),
    };
  });

  // Bound the rule-matching work fail-closed: the filter tests every changed
  // path against every `paths` pattern, so the total — not just each rule's
  // array — is what a bulk-change PR multiplies against.
  // 照合作業量の上限超過では受理を見送る。
  // 各変更パスをすべての paths パターンと比べるので、大量の変更を含むPRで負荷を決めるのは個々の配列でなく全規則のパターン数の合計である。
  const totalPathPatterns = rules.reduce(
    (sum, rule) => sum + rule.paths.length,
    0,
  );
  if (totalPathPatterns > MAX_ARRAY_ITEMS) {
    throw new Error(`${MANIFEST_PREFIX}paths exceeds limit`);
  }

  return { label: manifest['label'], rules };
}

// Polynomial wildcard match for one segment. The backtracking regex this
// replaced went exponential on a segment with several `*` — a legal manifest
// pattern plus a legal long filename hangs one `test()` call effectively
// forever, and in an untrusted repository both halves are attacker-committed.
// 1 つのパス要素に対する多項式時間のワイルドカード照合。
// 以前のバックトラッキング正規表現は `*` を複数含む要素で指数時間になり、正当なマニフェストのパターンと
// 正当な長いファイル名の組み合わせだけで 1 回の `test()` が事実上永久に止まった。
// 信頼できないリポジトリでは、パターンとファイル名の両方を攻撃者がコミットできる。
// 【補足】アルゴリズム（貪欲法 + 直近の `*` への巻き戻し）:
// - `?` か同じ文字なら両方進める。
// - `*` に出会ったら位置を記録し（starIndex/markIndex）、まず 0 文字に一致したとしてパターンだけ進める。
// - 不一致なら、直前の `*` が 1 文字多く飲み込んだことにして再試行する（markIndex++）。
// - 値を読み切った後、パターンの残りが `*` だけなら一致。
// 巻き戻し先は最後の `*` だけなので、最悪でも O(パターン長 × 値の長さ)。
function segmentMatches(pattern: string, value: string): boolean {
  let patternIndex = 0;
  let valueIndex = 0;
  let starIndex = -1;
  let markIndex = 0;
  while (valueIndex < value.length) {
    const character = pattern[patternIndex];
    if (character === '?' || character === value[valueIndex]) {
      patternIndex++;
      valueIndex++;
    } else if (character === '*') {
      starIndex = patternIndex;
      markIndex = valueIndex;
      patternIndex++;
    } else if (starIndex !== -1) {
      patternIndex = starIndex + 1;
      markIndex++;
      valueIndex = markIndex;
    } else {
      return false;
    }
  }
  while (pattern[patternIndex] === '*') patternIndex++;
  return patternIndex === pattern.length;
}

// 【補足】`/` 区切りのパス全体に対する glob 照合。`**` は 0 個以上の要素に一致する。
// (パターン位置, パス位置) をキーにメモ化した再帰（動的計画法）なので、`**` が複数あっても
// 状態数は 要素数 × 要素数 に抑えられる。各要素の照合は segmentMatches に任せる。
function globMatches(pattern: string, path: string): boolean {
  const patternSegments = pattern.split('/');
  const pathSegments = path.split('/');
  const memo = new Map<string, boolean>();
  const matches = (patternIndex: number, pathIndex: number): boolean => {
    const key = `${patternIndex}:${pathIndex}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;

    let result: boolean;
    if (patternIndex === patternSegments.length) {
      result = pathIndex === pathSegments.length;
    } else if (patternSegments[patternIndex] === '**') {
      result =
        matches(patternIndex + 1, pathIndex) ||
        (pathIndex < pathSegments.length &&
          matches(patternIndex, pathIndex + 1));
    } else {
      result =
        pathIndex < pathSegments.length &&
        segmentMatches(
          patternSegments[patternIndex],
          pathSegments[pathIndex],
        ) &&
        matches(patternIndex + 1, pathIndex + 1);
    }
    memo.set(key, result);
    return result;
  };
  return matches(0, 0);
}

// 【補足】path がワークツリー内に実在する通常ファイルかを判定する。realpathSync でシンボリックリンクを
// 解決した後の実体がワークツリーの外（相対パスが `..` で始まる、または絶対パス）なら false。
// リポジトリ内のリンクを使ってホスト上の任意ファイルを関連ファイルとして指させないための防御。
function isContainedFile(worktree: string, path: string): boolean {
  try {
    const resolved = realpathSync(resolve(worktree, path));
    const contained = relative(worktree, resolved);
    return (
      contained !== '' &&
      !isAbsolute(contained) &&
      contained !== '..' &&
      !contained.startsWith(`..${sep}`) &&
      statSync(resolved).isFile()
    );
  } catch {
    return false;
  }
}

// 【補足】パターン先頭の、ワイルドカード（`*`/`?`）を含まない要素だけを連結して返す。
// 例: `packages/cli/src/**/*.ts` → `packages/cli/src`。走査を開始するディレクトリになる。
function staticDirectoryPrefix(pattern: string): string {
  const prefix: string[] = [];
  for (const segment of pattern.split('/')) {
    if (segment.includes('*') || segment.includes('?')) break;
    prefix.push(segment);
  }
  return prefix.join('/');
}

// 【補足】各パターンの走査ルートを求め、他のルートの配下にあるルートを除いた最小集合を返す。
// 例: [`packages/cli`, `packages/cli/src`] → [`packages/cli`]。同じサブツリーを 2 回走査しないため。
function minimalScanRoots(patterns: readonly string[]): string[] {
  const roots = sortedUnique(patterns.map(staticDirectoryPrefix));
  return roots.filter(
    (root, index) =>
      !roots.some(
        (candidate, candidateIndex) =>
          candidateIndex !== index && root.startsWith(`${candidate}/`),
      ),
  );
}

// 【補足】relatedPaths の glob をワークツリー上で展開し、一致するファイルパス（ソート済み）を返す。
// 処理の流れ:
// 1. minimalScanRoots() で決めた各ルートから visit() で再帰的に走査する。
// 2. シンボリックリンクと SKIPPED_DIRECTORIES 配下には入らない。
// 3. 変更済みパス（changedPaths）は除外する（【推測】関連ファイルは「変更されていないが見るべきファイル」のため）。
// 4. 訪問数（MAX_GLOB_CANDIDATES）、照合作業量（MAX_MATCH_WORK）、結果数（MAX_ARRAY_ITEMS）の
//    いずれかを超えたら例外を投げて失敗側に倒す。
function expandRelatedPaths(
  worktree: string,
  patterns: readonly string[],
  changedPaths: ReadonlySet<string>,
): string[] {
  const matches = new Set<string>();
  let candidates = 0;
  const patternLengths = patterns.map((pattern) => pattern.length);
  let matchWork = 0;

  const anyPatternMatches = (path: string): boolean => {
    for (let index = 0; index < patterns.length; index++) {
      matchWork += patternLengths[index] * path.length;
      if (matchWork > MAX_MATCH_WORK) {
        throw new Error(
          'repository context manifest relatedPaths matching work exceeds limit',
        );
      }
      if (globMatches(patterns[index], path)) return true;
    }
    return false;
  };

  // 【補足】ルートがファイルを直接指す場合（固定パスのパターン）は、そのファイル 1 件を候補として扱う。
  // ディレクトリなら中身を名前順（compareText）にソートして走査する（【推測】走査順を実行ごとに一定にするため。
  // 最終結果は末尾で改めてソートされる）。
  const visit = (directory: string): void => {
    let entries;
    try {
      const stat = lstatSync(resolve(worktree, directory));
      if (stat.isSymbolicLink()) return;
      if (!stat.isDirectory()) {
        candidates++;
        if (candidates > MAX_GLOB_CANDIDATES) {
          throw new Error(
            'repository context manifest relatedPaths scan exceeds limit',
          );
        }
        const path = directory;
        if (
          !changedPaths.has(path) &&
          isContainedFile(worktree, path) &&
          anyPatternMatches(path)
        ) {
          matches.add(path);
          if (matches.size > MAX_ARRAY_ITEMS) {
            throw new Error(
              'repository context manifest relatedPaths exceeds limit',
            );
          }
        }
        return;
      }
      entries = readdirSync(resolve(worktree, directory), {
        withFileTypes: true,
      });
      // Bound the listing before sorting it, or an oversized directory pays
      // the full read plus an O(n log n) sort before the cap can trip.
      // ソートする前に一覧の大きさを制限する。
      // さもないと過大なディレクトリを全部読み、O(n log n) のソートまでしてから上限超過を発見する。
      if (candidates + entries.length > MAX_GLOB_CANDIDATES) {
        throw new Error(
          'repository context manifest relatedPaths scan exceeds limit',
        );
      }
      entries.sort((left, right) => compareText(left.name, right.name));
    } catch (error) {
      // 【補足】自分で投げた上限超過エラー（メッセージが 'repository context manifest' で始まる）は
      // そのまま再送出する。それ以外は ファイルシステムのエラーとして下で扱う。
      if (
        error instanceof Error &&
        error.message.startsWith('repository context manifest')
      ) {
        throw error;
      }
      // A subtree that EXISTS but cannot be read fails the review closed,
      // the way the identity reader does — silently skipping it would
      // degrade the scan into a complete-looking result with a hole in it.
      // Only a racing deletion still reads as "absent".
      // 既存だが読めないサブツリーは識別ファイルと同様にレビューを失敗させる。
      // 黙って飛ばすと抜けがあっても完全そうな結果になる。
      // 読み取りと競合して削除された場合だけ「存在しない」と扱う。
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      return;
    }

    for (const entry of entries) {
      candidates++;
      if (candidates > MAX_GLOB_CANDIDATES) {
        throw new Error(
          'repository context manifest relatedPaths scan exceeds limit',
        );
      }
      if (entry.isSymbolicLink()) continue;
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name.toLowerCase())) visit(path);
        continue;
      }
      // Disk names can carry POSIX-legal bytes the wire format rejects (a
      // backslash, control characters); skip them like changedPaths does
      // instead of failing the whole review over one odd filename. The
      // shape gates run before matching: an over-long path can never reach
      // the wire format, so it can never match, and the cheap checks keep
      // the memoised matcher away from disk garbage.
      // ディスク上の名前にはバックスラッシュや制御文字など POSIX で許され転送形式で拒むバイトもある。
      // 特殊な名前一つで全レビューを失敗させず changedPaths と同様に飛ばす。
      // 形の条件を照合前に検査すれば、どのみち転送できない長すぎるパスは除外され、安価な検査でメモ化を使う照合を無効な入力に対し実行せずに済む。
      if (
        !entry.isFile() ||
        changedPaths.has(path) ||
        !isSafeRepositoryRelativePath(path) ||
        !isContainedFile(worktree, path) ||
        !anyPatternMatches(path)
      ) {
        continue;
      }
      matches.add(path);
      if (matches.size > MAX_ARRAY_ITEMS) {
        throw new Error(
          'repository context manifest relatedPaths exceeds limit',
        );
      }
    }
  };

  for (const root of minimalScanRoots(patterns)) visit(root);
  return [...matches].sort(compareText);
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareText);
}

/**
 * The merge of all matching rules can outgrow the wire bound even when every
 * single rule honors it; cap it here so the error names the manifest instead
 * of surfacing later as a shape error from the wire validator. `subject`
 * distinguishes the merged PATTERN list of `relatedPaths` from the
 * resolved-files cap in the expansion, which reports the same field name —
 * an operator diagnosing a fail-closed step must be able to tell whether to
 * trim the manifest's glob list or narrow the globs' reach.
 */
// 個別の規則がそれぞれ上限内でも、一致した規則を統合すると転送形式の上限を超え得る。
// ここで制限すれば後段のスキーマの形の誤りでなくマニフェストの誤りとして示せる。
// subject は同じ relatedPaths という項目の、統合したパターン数と展開後のファイル数の上限を区別する。
// 利用者は glob の個数を減らすべきか、範囲を狭くすべきか見分けられる。
function cappedSortedUnique(values: string[], subject: string): string[] {
  const merged = sortedUnique(values);
  if (merged.length > MAX_ARRAY_ITEMS) {
    throw new Error(`${MANIFEST_PREFIX}${subject} exceeds limit`);
  }
  return merged;
}

// 【補足】RepositoryContextProvider の実装（./repository-context.ts で定義されたインターフェースを
// オブジェクトリテラルで満たしている。Java の匿名クラスに近い）。provide() の流れ:
// 1. input.readIdentityFile() でマニフェストを読む。無ければ null（このプロバイダーは文脈を出さない）。
// 2. parseManifest() で検証する。
// 3. 変更パスのどれかが rule.paths に一致する規則だけを選ぶ。一致する規則が無ければ null。
// 4. 選んだ規則の各項目を統合・重複除去・ソートし、relatedPaths は glob 展開する。
// 5. validateRepositoryContext() で転送形式としての最終検証をして返す。
export const manifestRepositoryContextProvider: RepositoryContextProvider = {
  provide(input) {
    const content = input.readIdentityFile(MANIFEST_PATH);
    if (content === null) return null;
    const manifest = parseManifest(content);
    // Nothing caps the changed-path count a bulk diff brings, so the filter
    // charges the same budget the expansion does, with the same length-based
    // billing — a matching burst must fail closed in this stage too instead
    // of stalling the step.
    // 大量の差分に含まれる変更パス数には上限がないため、規則の選択側も展開側と同じ長さ基準の予算を使う。
    // 照合が集中しても処理が止まらず、この段階でも上限を超えれば拒否できるようにする。
    let filterWork = 0;
    const matched = manifest.rules.filter((rule) =>
      input.changedPaths.some((path) =>
        rule.paths.some((pattern) => {
          filterWork += pattern.length * path.length;
          if (filterWork > MAX_MATCH_WORK) {
            throw new Error(
              `${MANIFEST_PREFIX}paths matching work exceeds limit`,
            );
          }
          return globMatches(pattern, path);
        }),
      ),
    );
    if (matched.length === 0) return null;

    const changedPaths = new Set(input.changedPaths);
    const context: RepositoryContext = {
      version: 1,
      provider: 'manifest',
      label: manifest.label,
      domains: cappedSortedUnique(
        matched.flatMap((rule) => rule.domains),
        'domains',
      ),
      relatedPaths: expandRelatedPaths(
        input.worktree,
        cappedSortedUnique(
          matched.flatMap((rule) => rule.relatedPaths),
          'relatedPaths glob list',
        ),
        changedPaths,
      ),
      recommendedTests: cappedSortedUnique(
        matched.flatMap((rule) => rule.recommendedTests),
        'recommendedTests',
      ),
      requiredConfigurations: cappedSortedUnique(
        matched.flatMap((rule) => rule.requiredConfigurations),
        'requiredConfigurations',
      ),
      requiredAgents: cappedSortedUnique(
        matched.flatMap((rule) => rule.requiredAgents),
        'requiredAgents',
      ) as RepositoryContextRoleId[],
      unverifiedDimensions: cappedSortedUnique(
        matched.flatMap((rule) => rule.unverifiedDimensions),
        'unverifiedDimensions',
      ),
      verificationNotes: cappedSortedUnique(
        matched.flatMap((rule) => rule.verificationNotes),
        'verificationNotes',
      ),
    };
    return validateRepositoryContext(context);
  },
};
