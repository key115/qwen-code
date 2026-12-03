/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { promises as fsp, realpathSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { WorkspaceContext } from '@qwen-code/qwen-code-core';
import { canonicalizeWorkspace, resolveWithinWorkspace } from './paths.js';
// `isFsError` is a runtime guard called below — must stay a value
// import. `FsError` is type-only here (typed `catch` variable); same
// for `FsErrorKind`. The eslint-disable mirrors the workspace-file-system.ts
// fix and exists because the auto-fix at commit 7b0db4c3a promoted the
// whole line to `import type`, erasing `isFsError` at runtime and
// failing 11 tests in this file alone.
//
// 日本語
// `isFsError` は下で実行時に呼ぶ型ガード（runtime guard）なので、値としての import のままに
// しておく必要がある。`FsError` はここでは型としてだけ使う（catch 変数の型付け）、`FsErrorKind` も同様。
// eslint-disable は workspace-file-system.ts の修正に合わせたもので、コミット 7b0db4c3a の自動修正が
// この行全体を `import type` に昇格させ、実行時に `isFsError` が消えて、このファイルだけで
// 11 件のテストが失敗したことがあるために置かれている。
// 【注意: 実装との差異】コメントは「eslint-disable」に言及しているが、現在この import 行には
// eslint-disable コメントは付いていない（インラインの `type` 修飾子で値/型を書き分けている）。
// 【補足】TypeScript の `import type` は型情報だけを読み込み、コンパイル後の JS からは消える。
// Java の import と違い、型ガード関数のような「実行時に呼ぶ値」を import type にすると
// 実行時に undefined になってしまう、というのがこのコメントの要点。

import { isFsError, type FsError, type FsErrorKind } from './errors.js';

/**
 * Kinds the boundary throws to indicate the path is *outside the
 * workspace*. `path_not_found` is intentionally NOT here: it's a
 * separate "exists?" decision, and `WorkspaceContext` returns
 * `true` ("would be in workspace if it existed") for missing files
 * — a legitimate semantic mismatch the contract doesn't try to
 * unify.
 *
 * 日本語
 * 境界（boundary）が「パスがワークスペースの *外* にある」ことを示すために投げるエラー種別。
 * `path_not_found` は意図的に含めていない。これは「存在するか？」という別の判断であり、
 * `WorkspaceContext` は存在しないファイルに対して `true`（「存在すればワークスペース内」）を返す。
 * これは正当な意味のずれであり、この契約テストでは統一しようとしない。
 */
const OUT_OF_WORKSPACE_KINDS: ReadonlySet<FsErrorKind> = new Set([
  'path_outside_workspace',
  'symlink_escape',
]);

// 【補足】このファイルの役割: 2 つの独立した「ワークスペース内判定」の実装が同じ答えを出すことを
// 確かめる契約テスト（contract test）。
// - packages/cli/src/serve/fs/paths.ts の resolveWithinWorkspace()（`qwen serve` の HTTP 境界で
//   クライアントから来たパスを検証・正規化する関数）
// - packages/core の WorkspaceContext.isPathWithinWorkspace()（エージェントのツールが使う既存の判定）
// 片方だけ修正されて判定がずれると、「serve 経由では読めないのにツールでは読める」といった
// セキュリティ上の抜け穴や不整合が生まれる。それを早期に検知するのが目的。
// 実ファイル・実シンボリックリンクを一時ディレクトリに作って両 API に同じ入力を与える。

/**
 * #4175 PR 18 contract test (commit 8 of plan).
 *
 * The serve boundary's `resolveWithinWorkspace` and the existing
 * `WorkspaceContext.isPathWithinWorkspace` (which routes through a
 * cached `fs.realpathSync`) live in different packages and have
 * independent code paths. This corpus pins their agreement so a
 * future refactor of either side has a one-shot signal that
 * canonicalization has drifted.
 *
 * Concretely we assert:
 *   1. For paths the boundary admits, `WorkspaceContext` agrees the
 *      path is inside the workspace.
 *   2. For paths the boundary rejects with `path_outside_workspace`
 *      or `symlink_escape`, `WorkspaceContext` agrees the path is
 *      outside.
 *   3. The canonical form `resolveWithinWorkspace` returns matches
 *      `realpathSync.native` (the "ground truth" the boundary's
 *      ENOENT-tolerant code path falls back to via `path.resolve`).
 *
 * The corpus is intentionally small but covers the dimensions that
 * tend to disagree on edge cases: symlinks pointing in/out, ENOENT
 * paths, case-different inputs on case-insensitive filesystems,
 * and `..` traversal.
 *
 * 日本語
 * #4175 PR 18 の契約テスト（計画のコミット 8）。
 *
 * serve 境界の `resolveWithinWorkspace` と既存の `WorkspaceContext.isPathWithinWorkspace`
 * （内部でキャッシュ付きの `fs.realpathSync` を通る）は別パッケージにあり、コードパスも独立している。
 * このテストケース集（corpus）は両者の一致を固定し、将来どちらかをリファクタリングしたときに
 * パス正規化（canonicalization）がずれたら一発で分かるようにする。
 *
 * 具体的には次を検証する:
 *   1. 境界が受け入れたパスについて、`WorkspaceContext` もワークスペース内だと判定すること。
 *   2. 境界が `path_outside_workspace` または `symlink_escape` で拒否したパスについて、
 *      `WorkspaceContext` もワークスペース外だと判定すること。
 *   3. `resolveWithinWorkspace` が返す正規形が `realpathSync.native` と一致すること
 *      （境界の「ENOENT（存在しない）を許容する」コードパスが `path.resolve` 経由で頼る
 *      「正解（ground truth）」がこれ）。
 *
 * ケース集は意図的に小さいが、エッジケースで食い違いやすい観点は網羅している:
 * 内向き/外向きのシンボリックリンク、存在しないパス、大文字小文字を区別しない
 * ファイルシステムでの大文字小文字違いの入力、`..` による遡り。
 */

// 【補足】テストケース 1 件分の定義。setup で前提のファイルを作り、input で入力パスを作り、
// expectInside で期待結果を表す。関数で入力を作るのは、ワークスペースのパスがテスト実行時に
// ランダムに決まるため。
interface CorpusCase {
  name: string;
  /** Setup hook; receives the workspace path and may create files/symlinks. （前準備用フック。ワークスペースのパスを受け取り、ファイルやシンボリックリンクを作ってよい） */
  setup?: (workspace: string, scratch: string) => Promise<void>;
  /** Path passed to both APIs. （両 API に渡すパス） */
  input: (workspace: string, scratch: string) => string;
  /**
   * Whether we expect the path to be inside the workspace.
   * `'existence-mismatch'` flags cases where the boundary rejects
   * with `path_not_found` but `WorkspaceContext` says "would-be
   * inside" — by design the two APIs answer different questions.
   *
   * 日本語
   * パスがワークスペース内にあると期待するかどうか。
   * `'existence-mismatch'` は、境界が `path_not_found` で拒否する一方で `WorkspaceContext` は
   * 「（存在すれば）内側」と答えるケースを示す。2 つの API はそもそも別の問いに答える設計である。
   * 【補足】`boolean | 'existence-mismatch'` は TypeScript のユニオン型で、真偽値か特定の
   * 文字列リテラルのどちらかを取れる（Java なら enum で 3 値を表すところ）。
   */
  expectInside: boolean | 'existence-mismatch';
  /** Intent for `resolveWithinWorkspace`. （`resolveWithinWorkspace` に渡す操作の意図（intent）。read/write 等で存在チェックの有無などが変わる） */
  intent: 'read' | 'write' | 'list' | 'glob' | 'stat';
  /**
   * If set, only run on these platforms. Used for case-mismatch
   * (macOS/win) and symlink-on-Windows cases that may need admin.
   *
   * 日本語
   * 指定した場合、そのプラットフォームでだけ実行する。大文字小文字違いのケース（macOS/Windows）や、
   * 管理者権限が必要になりうる Windows 上のシンボリックリンクのケースに使う。
   */
  onlyPlatforms?: NodeJS.Platform[];
}

// 【補足】実際のケース集。ワークスペース内の通常ファイル、`..` での脱出、外を指すシンボリックリンク、
// 存在しないパス（write なら許容、read なら path_not_found）、大文字小文字違いを網羅する。
const CORPUS: CorpusCase[] = [
  {
    name: 'plain file inside workspace',
    setup: async (ws) => {
      await fsp.writeFile(path.join(ws, 'a.txt'), 'a');
    },
    input: () => 'a.txt',
    expectInside: true,
    intent: 'read',
  },
  {
    name: 'nested file inside workspace',
    setup: async (ws) => {
      await fsp.mkdir(path.join(ws, 'src'));
      await fsp.writeFile(path.join(ws, 'src', 'index.ts'), '');
    },
    input: () => path.join('src', 'index.ts'),
    expectInside: true,
    intent: 'read',
  },
  {
    name: 'workspace root via "."',
    input: () => '.',
    expectInside: true,
    intent: 'list',
  },
  {
    name: '`..` traversal lands outside',
    input: () => '../escape',
    expectInside: false,
    intent: 'read',
  },
  {
    name: 'absolute path outside workspace',
    setup: async (_ws, scratch) => {
      await fsp.writeFile(path.join(scratch, 'outside.txt'), 'x');
    },
    input: (_ws, scratch) => path.join(scratch, 'outside.txt'),
    expectInside: false,
    intent: 'read',
  },
  {
    name: 'symlink inside workspace pointing out',
    setup: async (ws, scratch) => {
      const outside = path.join(scratch, 'leak-target.txt');
      await fsp.writeFile(outside, 'sensitive');
      await fsp.symlink(outside, path.join(ws, 'leak'), 'file');
    },
    input: () => 'leak',
    expectInside: false,
    intent: 'read',
  },
  {
    name: 'symlink inside workspace pointing in',
    setup: async (ws) => {
      await fsp.writeFile(path.join(ws, 'real.txt'), 'in');
      await fsp.symlink(
        path.join(ws, 'real.txt'),
        path.join(ws, 'alias'),
        'file',
      );
    },
    input: () => 'alias',
    expectInside: true,
    intent: 'read',
  },
  {
    name: 'non-existent path with write intent (ENOENT-tolerant)',
    input: () => path.join('newdir', 'leaf.txt'),
    expectInside: true,
    intent: 'write',
  },
  {
    name: 'non-existent path with read intent rejects (existence, not boundary)',
    input: () => 'never-existed.txt',
    // The boundary throws `path_not_found`, which is an existence
    // decision, not a containment decision. WorkspaceContext models
    // missing files as "would be in workspace" and returns `true`,
    // so this case asserts the asymmetry rather than the agreement.
    // 境界は `path_not_found` を投げるが、これは「含まれるか」ではなく「存在するか」の判断である。
    // WorkspaceContext は存在しないファイルを「（存在すれば）ワークスペース内」とみなして `true` を
    // 返すので、このケースは一致ではなく非対称性を検証する。
    expectInside: 'existence-mismatch',
    intent: 'read',
  },
  {
    name: 'case-different existing file (macOS/win only)',
    onlyPlatforms: ['darwin', 'win32'],
    setup: async (ws) => {
      await fsp.writeFile(path.join(ws, 'CaseFile.TXT'), '');
    },
    input: () => 'casefile.txt',
    expectInside: true,
    intent: 'read',
  },
];

// 【補足】全ケース共通: scratch（一時ディレクトリ）を 1 つ作り、ケースごとにその下へランダム名の
// ワークスペースを作る。scratch 自体は「ワークスペース外」のファイル置き場としても使う。
describe('contract: resolveWithinWorkspace ↔ WorkspaceContext', () => {
  let scratch: string;

  beforeAll(async () => {
    scratch = await fsp.mkdtemp(
      path.join(
        os.tmpdir(),
        `qwen-fs-contract-${randomBytes(4).toString('hex')}-`,
      ),
    );
  });

  afterAll(async () => {
    await fsp.rm(scratch, { recursive: true, force: true });
  });

  // 【補足】it.each はケース集の各要素で同じテスト本体を実行する（JUnit の @ParameterizedTest 相当）。
  // '%s' にはケース名が入る。手順:
  //   1. ワークスペースを作り canonicalizeWorkspace で正規化（macOS の /var → /private/var 等を吸収）
  //   2. WorkspaceContext 側の判定（wsInside）を取る
  //   3. resolveWithinWorkspace を呼び、FsError なら拒否として記録（それ以外の例外は再送出）
  //   4. 期待値に応じて両者の一致（または意図した非対称）を検証
  //   5. 両方受け入れた場合は、返された正規パスが realpath による正解と一致するか検証
  it.each(CORPUS.map((tc) => [tc.name, tc] as const))(
    '%s',
    async (_name, tc) => {
      if (tc.onlyPlatforms && !tc.onlyPlatforms.includes(process.platform)) {
        return;
      }
      const wsDir = path.join(scratch, randomBytes(4).toString('hex'));
      await fsp.mkdir(wsDir);
      const workspace = canonicalizeWorkspace(wsDir);
      if (tc.setup) await tc.setup(workspace, scratch);

      const wsCtx = new WorkspaceContext(workspace);
      const inputAbs = path.isAbsolute(tc.input(workspace, scratch))
        ? tc.input(workspace, scratch)
        : path.resolve(workspace, tc.input(workspace, scratch));
      const wsInside = wsCtx.isPathWithinWorkspace(inputAbs);

      let boundaryAccepted = true;
      let resolved: string | null = null;
      let boundaryError: FsError | null = null;
      try {
        resolved = await resolveWithinWorkspace(
          tc.input(workspace, scratch),
          workspace,
          tc.intent,
        );
      } catch (err) {
        if (!isFsError(err)) throw err;
        boundaryAccepted = false;
        boundaryError = err;
      }

      if (tc.expectInside === 'existence-mismatch') {
        expect(boundaryAccepted).toBe(false);
        expect(boundaryError?.kind).toBe('path_not_found');
        // WorkspaceContext intentionally answers a different
        // question for missing files — no equality assertion here.
        // 存在しないファイルについて WorkspaceContext は意図的に別の問いに答えるので、
        // ここでは一致の検証はしない。
      } else if (tc.expectInside === true) {
        expect(boundaryAccepted).toBe(true);
        expect(wsInside).toBe(true);
      } else {
        expect(boundaryAccepted).toBe(false);
        // The boundary rejected; only assert WorkspaceContext also
        // says "outside" when the rejection was a containment
        // decision (path_outside_workspace / symlink_escape).
        // 境界は拒否した。拒否理由が「含まれるか」の判断（path_outside_workspace /
        // symlink_escape）だった場合に限り、WorkspaceContext も「外」と答えることを検証する。
        if (boundaryError && OUT_OF_WORKSPACE_KINDS.has(boundaryError.kind)) {
          expect(wsInside).toBe(false);
        }
      }

      // When both succeed, canonical forms must agree.
      // 両方が成功した場合は、正規化後のパスも一致しなければならない。
      if (boundaryAccepted && resolved !== null) {
        // Use realpathSync.native as ground truth when the path
        // exists; for write-intent ENOENT cases we fall back to
        // the resolved-but-not-realpathed form on the leaf.
        // パスが存在すれば realpathSync.native を正解として使う。write intent で存在しない
        // （ENOENT）ケースでは、末端部分は resolve しただけ（realpath 未適用）の形にフォールバックする。
        let groundTruth: string;
        try {
          groundTruth = realpathSync.native(inputAbs);
        } catch {
          // ENOENT — boundary used findExistingAncestor + realpath +
          // join(tail). Reproduce that here for assertion symmetry.
          // ENOENT の場合、境界は findExistingAncestor（存在する最も近い祖先を探す）+ realpath +
          // join(残りの末尾) で正規形を作っている。検証を対称にするため同じ手順をここで再現する。
          // 例: ws/newdir/leaf.txt → 存在する祖先 ws を realpath し、['newdir','leaf.txt'] を連結。
          let cursor = inputAbs;
          const tail: string[] = [];
          while (true) {
            try {
              await fsp.stat(cursor);
              break;
            } catch {
              tail.unshift(path.basename(cursor));
              const parent = path.dirname(cursor);
              if (parent === cursor) {
                cursor = workspace;
                break;
              }
              cursor = parent;
            }
          }
          groundTruth = tail.length
            ? path.join(realpathSync.native(cursor), ...tail)
            : realpathSync.native(cursor);
        }
        expect(resolved).toBe(groundTruth);
      }
    },
  );
});
