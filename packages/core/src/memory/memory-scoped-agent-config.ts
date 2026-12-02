/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { deriveConfig, type Config } from '../config/config.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  PermissionManager,
  ToolRegistrationStatus,
} from '../permissions/permission-manager.js';
import type {
  PermissionCheckContext,
  PermissionDecision,
} from '../permissions/types.js';
import { ToolNames } from '../tools/tool-names.js';
import { isShellCommandReadOnlyASTInDirectory } from '../utils/shellAstParser.js';
import { stripShellWrapper } from '../utils/shell-utils.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_PINNED_DIRNAME,
  getAutoMemoryRoot,
  getAutoMemoryTrustedAnchor,
  getUserAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';

// 【補足】このファイルの役割: メモリ保守用のバックグラウンドエージェント（抽出 extraction、
// 整理 dream、remember など）に渡す Config を、「メモリディレクトリの中だけ」を読み書きできるよう
// 権限を絞った派生 Config に包み直す（サンドボックス化）。
// - createMemoryScopedAgentConfig(): 元の Config の PermissionManager をラップした
//   scopedPm を作り、deriveConfig() で差し替えた Config を返す。
//   呼び出し元: extractionAgentPlanner.ts、dreamAgentPlanner.ts、user-dream-agent-planner.ts、remember.ts。
// - isAllowedMemoryPath(): パスが許可されたメモリルート内かを判定（refresh.ts、remember.ts からも利用）。
// セキュリティ上重要: シンボリックリンクによる境界の外への誘導、大文字小文字の違いによる回避、
// MEMORY.md（インデックス）や pinned（固定メモリ）の書き換えを防ぐ判定がここに集まっている。

// 【補足】Pick<T, K> は型 T から K のメンバーだけを取り出した型を作るユーティリティ型。
// PermissionManager の全機能ではなく、ツール実行時の権限判定で使われるメソッドだけを実装すれば
// よいようにしている（Java で言えば必要なメソッドだけを持つインターフェースを切り出すイメージ）。
type MemoryScopedPermissionManager = Pick<
  PermissionManager,
  | 'evaluate'
  | 'findMatchingDenyRule'
  | 'getToolRegistrationStatus'
  | 'hasMatchingAskRule'
  | 'hasRelevantRules'
  | 'isToolDisabledByCoreToolsAllowList'
  | 'isToolEnabled'
>;

// 【補足】スコープ制限のオプション（すべて省略可。既定値は createMemoryScopedAgentConfig 内）。
// - allowShell: シェルツールを許可するか（許可しても読み取り専用コマンドのみ）。既定 false。
// - bypassBaseAskForScopedPaths: メモリ内パスなら、元の権限設定の 'ask' を 'allow' に格上げする。既定 false。
// - includeProjectMemory / includeUserMemory: プロジェクト層 / ユーザー層を許可対象に含めるか。既定 true。
// - protectMemoryIndexes: MEMORY.md への書き込みを拒否する。既定 false。
// - protectPinnedMemory: pinned/ 配下（ユーザーが固定したメモリ）への書き込みを拒否する。既定 false。
// - restrictReadsToMemoryPaths: read_file / grep / ls もメモリ内に限定する。既定 false。
export interface MemoryScopedAgentConfigOptions {
  allowShell?: boolean;
  bypassBaseAskForScopedPaths?: boolean;
  includeProjectMemory?: boolean;
  includeUserMemory?: boolean;
  protectMemoryIndexes?: boolean;
  protectPinnedMemory?: boolean;
  restrictReadsToMemoryPaths?: boolean;
}

// 【補足】pinned ディレクトリの字面上のパス（literalPath）と、エージェント実行開始時点で
// 実体解決したパス（resolvedPath）の組。両方で照合して回避を防ぐ。
interface PinnedMemoryRoot {
  literalPath: string;
  resolvedPath: string | undefined;
}

// 【補足】このラッパーが独自に権限判定する（＝スコープ対象の）ツールか。編集・書き込み・シェルは
// 常に対象、読み取り系は restrictReadsToMemoryPaths のときだけ対象。
// `Required<T>` は T の全プロパティを必須（? なし）にしたユーティリティ型。
function isScopedTool(
  toolName: string,
  opts: Required<MemoryScopedAgentConfigOptions>,
): boolean {
  return (
    (opts.restrictReadsToMemoryPaths &&
      (toolName === ToolNames.READ_FILE ||
        toolName === ToolNames.GREP ||
        toolName === ToolNames.LS)) ||
    toolName === ToolNames.EDIT ||
    toolName === ToolNames.WRITE_FILE ||
    toolName === ToolNames.SHELL
  );
}

// 【補足】スコープ側の判定と、元の PermissionManager（base）の判定を合成する。
// 原則は「より厳しい方」を採用する（優先度 deny > ask > allow > default）。
// 例外: bypassBaseAskForScopedPaths が有効で、スコープ側が allow・base 側が ask なら allow にする
// （無人のバックグラウンドエージェントは ask に応答できないため【推測】）。deny は覆さない。
function mergePermissionDecision(
  scopedDecision: PermissionDecision,
  baseDecision: PermissionDecision,
  opts: Required<MemoryScopedAgentConfigOptions>,
): PermissionDecision {
  if (
    opts.bypassBaseAskForScopedPaths &&
    scopedDecision === 'allow' &&
    baseDecision === 'ask'
  ) {
    return 'allow';
  }
  const priority: Record<PermissionDecision, number> = {
    deny: 4,
    ask: 3,
    allow: 2,
    default: 1,
  };
  return priority[baseDecision] > priority[scopedDecision]
    ? baseDecision
    : scopedDecision;
}

// 【補足】filePath を実体解決（未作成なら最も近い既存の親まで解決）したうえで、許可された
// メモリルート（プロジェクト層 / ユーザー層）の内側にあるかを判定する。チーム層は含まない。
export function isAllowedMemoryPath(
  filePath: string | undefined,
  projectRoot: string,
  options: Pick<
    MemoryScopedAgentConfigOptions,
    'includeProjectMemory' | 'includeUserMemory'
  > = {},
  owner?: ProjectMemoryOwner,
): boolean {
  if (!filePath) return false;
  return isAllowedResolvedMemoryPath(
    realpathExistingOrNew(filePath),
    projectRoot,
    options,
    owner,
  );
}

// 【補足】実体解決済みのパスで判定する本体。プロジェクト層ルートは resolveTrustedMemoryRoot()
// （信頼アンカーだけを実体解決し、接尾部分は字面どおり連結）で求め、ユーザー層ルートは
// 単純に実体解決する。resolvedPath が undefined（解決不能・危険なシンボリックリンク）なら false。
function isAllowedResolvedMemoryPath(
  resolvedPath: string | undefined,
  projectRoot: string,
  options: Pick<
    MemoryScopedAgentConfigOptions,
    'includeProjectMemory' | 'includeUserMemory'
  > = {},
  owner?: ProjectMemoryOwner,
): boolean {
  if (!resolvedPath) return false;
  const includeProjectMemory = options.includeProjectMemory ?? true;
  const includeUserMemory = options.includeUserMemory ?? true;
  const projectMemoryRoot = resolveTrustedMemoryRoot(
    getAutoMemoryRoot(projectRoot, owner),
    getAutoMemoryTrustedAnchor(projectRoot, owner),
  );
  const userMemoryRoot = realpathOrResolved(getUserAutoMemoryRoot());
  const isAllowed = (candidate: string): boolean =>
    (includeProjectMemory && isWithinRoot(candidate, projectMemoryRoot)) ||
    (includeUserMemory && isWithinRoot(candidate, userMemoryRoot));
  return isAllowed(resolvedPath);
}

function createPinnedMemoryRoots(
  projectRoot: string,
  includeProjectMemory: boolean,
  includeUserMemory: boolean,
  owner?: ProjectMemoryOwner,
): PinnedMemoryRoot[] {
  const memoryRoots = includeProjectMemory
    ? [getAutoMemoryRoot(projectRoot, owner)]
    : [];
  if (includeUserMemory) {
    memoryRoots.push(getUserAutoMemoryRoot());
  }
  return memoryRoots.map((memoryRoot) => {
    const literalPath = path.resolve(memoryRoot, AUTO_MEMORY_PINNED_DIRNAME);
    // Snapshot the resolved root for this agent run. Literal containment still
    // protects the reserved path if it is created later; retargeting symlinks
    // during a run is outside the automatic worker's capabilities.
    // （このエージェント実行時点で解決したルートをスナップショットとして保持する。予約パスが後から
    // 作成されても、字面上の包含判定で引き続き保護される。実行中にシンボリックリンクの向きを
    // 変えることは、自動ワーカーにはできない操作である。）
    return {
      literalPath,
      resolvedPath: realpathExistingOrNew(literalPath),
    };
  });
}

// 【補足】書き込み先が pinned ディレクトリ配下か（字面のパス・実体パスのどちらかで一致すれば true）。
// 大文字小文字を区別しない比較で、`Pinned/` のような表記揺れによる回避を防ぐ。
function isProtectedPinnedMemoryPath(
  filePath: string | undefined,
  pinnedRoots: readonly PinnedMemoryRoot[],
  resolvedCandidate: string | undefined,
): boolean {
  if (!filePath) return false;
  const literalCandidate = path.resolve(filePath);
  return pinnedRoots.some((pinnedRoot) => {
    if (isWithinRootCaseInsensitive(literalCandidate, pinnedRoot.literalPath)) {
      return true;
    }
    return (
      !!resolvedCandidate &&
      !!pinnedRoot.resolvedPath &&
      isWithinRootCaseInsensitive(resolvedCandidate, pinnedRoot.resolvedPath)
    );
  });
}

// 【補足】filePath が、対象メモリルートの MEMORY.md（インデックス）そのものかを判定する。
// まず字面で比較し、一致しなければ双方を realpathSync.native で実体解決して比較する
// （存在しないファイルは false）。extractionAgentPlanner.ts でも、触ったファイルから
// インデックスを除外するのに使われる。
export function isManagedMemoryIndexPath(
  filePath: string | undefined,
  projectRoot: string,
  options: Pick<
    MemoryScopedAgentConfigOptions,
    'includeProjectMemory' | 'includeUserMemory'
  > = {},
  owner?: ProjectMemoryOwner,
): boolean {
  if (!filePath) return false;
  const includedRoots = [
    ...((options.includeProjectMemory ?? true)
      ? [getAutoMemoryRoot(projectRoot, owner)]
      : []),
    ...((options.includeUserMemory ?? true) ? [getUserAutoMemoryRoot()] : []),
  ];
  const indexes = includedRoots.map((root) =>
    path.resolve(root, AUTO_MEMORY_INDEX_FILENAME),
  );
  const literal = path.resolve(filePath);
  if (indexes.includes(literal)) return true;

  let resolved: string;
  try {
    // Native realpath returns the on-disk casing on case-insensitive volumes.
    // （ネイティブ版 realpath は、大文字小文字を区別しないボリューム上でディスク上の実際の表記を返す。）
    resolved = fs.realpathSync.native(literal);
  } catch {
    return false;
  }
  return indexes.some((index) => {
    try {
      return fs.realpathSync.native(index) === resolved;
    } catch {
      return false;
    }
  });
}

// 【補足】既存ファイルならその実体パス。存在しない（ENOENT）場合:
// - 葉（最後の要素）がリンク先の無いシンボリックリンク（dangling symlink）なら undefined（拒否）。
//   書き込むとリンク先＝境界外にファイルが作られ得るため。
// - 本当に存在しないなら、最も近い既存の親を実体解決して残りを連結する（realpathNewPath）。
// その他のエラーは undefined（判定側では拒否扱い＝フェイルクローズ）。
function realpathExistingOrNew(filePath: string): string | undefined {
  try {
    return fs.realpathSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    try {
      if (fs.lstatSync(filePath).isSymbolicLink()) return undefined;
    } catch {
      // The leaf is truly absent; resolve the closest existing parent.
      // （葉は本当に存在しない。最も近い既存の親ディレクトリを解決する。）
    }
    return realpathNewPath(filePath);
  }
}

// 【補足】未作成のパスについて、親方向へ 1 階層ずつ遡りながら realpath を試し、最初に解決できた
// 祖先の実体パスに、残りの（まだ存在しない）要素を連結して返す。
// 例: /tmp/link/a/b.md で /tmp/link → /private/tmp/real なら /private/tmp/real/a/b.md。
function realpathNewPath(filePath: string): string | undefined {
  let current = path.dirname(path.resolve(filePath));
  let remainder = path.basename(filePath);
  while (true) {
    try {
      return path.join(fs.realpathSync(current), remainder);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      remainder = path.join(path.basename(current), remainder);
      current = parent;
    }
  }
}

function realpathOrResolved(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    // The root may not exist yet (e.g. before the first managed-memory write).
    // Resolve the nearest existing ancestor's real path — the same way the
    // candidate is resolved via realpathExistingOrNew — so a symlinked
    // component in the path (e.g. a linked worktree, or macOS `/var` ->
    // `/private/var`) stays symmetric on both sides. Otherwise a symlinked
    // root compared against a realpath'd candidate makes isWithinRoot false
    // and misclassifies allowed writes as outside managed memory.
    //
    // 日本語
    // ルートはまだ存在しないことがある（例: 最初の管理メモリ書き込みの前）。その場合は、候補パスを
    // realpathExistingOrNew で解決するのと同じ方法で、最も近い既存の祖先の実体パスを解決する。
    // これにより、パス中のシンボリックリンク要素（例: リンクされた worktree や macOS の
    // `/var` -> `/private/var`）が両側で対称に扱われる。さもないと、シンボリックリンクのままの
    // ルートと実体解決済みの候補を比較して isWithinRoot が false になり、許可されるべき書き込みを
    // 管理メモリの外と誤判定してしまう。
    return realpathNewPath(filePath) ?? path.resolve(filePath);
  }
}

/**
 * Resolve a managed-memory root for the write-boundary comparison.
 *
 * The candidate path is always realpath-resolved, so the root must resolve the
 * same symlinks in its trusted prefix (macOS `/var` -> `/private/var`, a
 * symlinked project dir or linked worktree) to avoid false denials. But it must
 * NOT follow a symlink that lives inside the managed suffix — e.g. a repo-
 * tracked `.qwen -> /outside` under `QWEN_CODE_MEMORY_LOCAL` — which would
 * relocate the "allowed" root out of the project and let the first managed
 * write land outside it. So we canonicalize the trusted anchor and append the
 * managed suffix literally, with one narrow exception.
 *
 * The exception is the shared-project alias: a `projects/<alias>` link created
 * so two checkouts of the same repository share one memory store.
 * `resolveSharedProjectAliasRoot` follows it, but only when it resolves to a
 * direct child of the SAME canonical `projects/` directory — so the resolved
 * root is a sibling that was already inside managed memory, and following it
 * cannot move the boundary anywhere the literal suffix could not already
 * reach. Any other link shape (a different parent, a non-link, a suffix that
 * is not exactly `projects/<alias>/<leaf>`) falls back to the literal join.
 *
 * 日本語
 * 書き込み境界の比較用に、管理メモリのルートを解決する。
 *
 * 候補パスは常に realpath で解決されるので、ルート側も信頼できる接頭部分にあるシンボリックリンク
 * （macOS の `/var` -> `/private/var`、シンボリックリンクされたプロジェクトディレクトリや
 * リンクされた worktree）を同様に解決しないと、誤って拒否してしまう。一方で、管理用の接尾部分の
 * 「内側」にあるシンボリックリンク — 例えば `QWEN_CODE_MEMORY_LOCAL` 下でリポジトリが追跡する
 * `.qwen -> /outside` — を辿ってはならない。辿ると「許可された」ルートがプロジェクトの外へ移動し、
 * 最初の管理メモリ書き込みが外部に着地してしまう。そのため、信頼アンカーは正規化し、管理用の
 * 接尾部分は字面どおり連結する。ただし狭い例外が 1 つある。
 *
 * 例外は共有プロジェクトのエイリアス: 同じリポジトリの 2 つのチェックアウトが 1 つのメモリストアを
 * 共有するために作られる `projects/<alias>` リンク。`resolveSharedProjectAliasRoot` はこれを辿るが、
 * 解決先が「同じ」正規化済み `projects/` ディレクトリの直下の子である場合に限る — つまり解決後の
 * ルートは元々管理メモリ内にある兄弟ディレクトリであり、それを辿っても、字面の接尾部分が元々
 * 到達できなかった場所へ境界を動かすことはない。それ以外の形のリンク（別の親、リンクでないもの、
 * 接尾部分が厳密に `projects/<alias>/<leaf>` でないもの）は字面どおりの連結にフォールバックする。
 */
function resolveTrustedMemoryRoot(literalRoot: string, anchor: string): string {
  const suffix = path.relative(anchor, literalRoot);
  if (
    suffix === '' ||
    suffix === '..' ||
    suffix.startsWith(`..${path.sep}`) ||
    path.isAbsolute(suffix)
  ) {
    // The root is not under its expected anchor (unexpected layout); resolve
    // the whole path, matching the behavior before this anchor guard existed.
    // （ルートが想定したアンカーの配下に無い（予期しない構成）。このアンカーによる防御が導入される
    // 前と同じ挙動として、パス全体を実体解決する。）
    return realpathOrResolved(literalRoot);
  }
  const resolvedAnchor = realpathOrResolved(anchor);
  const resolvedAliasRoot = resolveSharedProjectAliasRoot(
    resolvedAnchor,
    suffix,
  );
  return resolvedAliasRoot ?? path.join(resolvedAnchor, suffix);
}

// 【補足】suffix が `projects/<alias>/<leaf>` の 3 要素で、`<anchor>/projects/<alias>` が
// シンボリックリンクであり、その実体が同じ `projects/` 直下にある場合のみ、解決後のルートを返す。
// 条件を 1 つでも満たさなければ undefined（呼び出し側は字面どおりの連結を使う）。
function resolveSharedProjectAliasRoot(
  resolvedAnchor: string,
  suffix: string,
): string | undefined {
  const parts = suffix.split(path.sep);
  if (parts.length !== 3 || parts[0] !== 'projects') return undefined;

  const projectsRoot = realpathOrResolved(
    path.join(resolvedAnchor, 'projects'),
  );
  const projectAlias = path.join(resolvedAnchor, parts[0], parts[1]);
  try {
    if (!fs.lstatSync(projectAlias).isSymbolicLink()) return undefined;
    const resolvedProject = fs.realpathSync(projectAlias);
    if (path.dirname(resolvedProject) !== projectsRoot) return undefined;
    return path.join(resolvedProject, parts[2]);
  } catch {
    return undefined;
  }
}

// 【補足】filePath が root 自身またはその配下なら true。`..` だけ、`../` で始まる、絶対パス
// （Windows で別ドライブ）のいずれかなら外側。`..foo` のようなファイル名は正しく内側と判定される。
function isWithinRoot(filePath: string, root: string): boolean {
  const rel = path.relative(root, filePath);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function isWithinRootCaseInsensitive(filePath: string, root: string): boolean {
  // Lowercase the complete paths so case variants cannot fail open on a
  // case-insensitive filesystem. This is deliberately fail-closed, and
  // String.prototype.toLowerCase is locale-independent.
  // （パス全体を小文字化し、大文字小文字を区別しないファイルシステムで表記の違いによって
  // 判定が「開く側（許可側）」に倒れないようにする。意図的にフェイルクローズ（fail-closed）であり、
  // String.prototype.toLowerCase はロケールに依存しない。）
  return isWithinRoot(filePath.toLowerCase(), root.toLowerCase());
}

// 【補足】ツール呼び出し 1 件（ctx）に対するスコープ側の権限判定。
// - シェル: allowShell かつコマンドがシェル AST 解析で「読み取り専用」と判定されれば allow、他は deny。
// - read_file / grep / ls: restrictReadsToMemoryPaths のときだけメモリ内なら allow・外なら deny。
//   制限しないなら 'default'（base の判定に委ねる）。
// - edit / write_file: pinned 配下・（保護有効時の）MEMORY.md は deny。メモリ内なら allow、外なら deny。
// - その他のツール: 'default'。
// switch の case を続けて書くと（READ_FILE/GREP/LS）、Java と同様にフォールスルーで同じ処理になる。
async function evaluateScopedDecision(
  ctx: PermissionCheckContext,
  projectRoot: string,
  opts: Required<MemoryScopedAgentConfigOptions>,
  pinnedRoots: readonly PinnedMemoryRoot[],
  owner?: ProjectMemoryOwner,
): Promise<PermissionDecision> {
  switch (ctx.toolName) {
    case ToolNames.SHELL: {
      if (!opts.allowShell || !ctx.command) {
        return 'deny';
      }
      const isReadOnly = await isShellCommandReadOnlyASTInDirectory(
        stripShellWrapper(ctx.command),
        ctx.cwd ?? projectRoot,
      );
      return isReadOnly ? 'allow' : 'deny';
    }
    case ToolNames.READ_FILE:
    case ToolNames.GREP:
    case ToolNames.LS:
      if (!opts.restrictReadsToMemoryPaths) return 'default';
      return isAllowedMemoryPath(ctx.filePath, projectRoot, opts, owner)
        ? 'allow'
        : 'deny';
    case ToolNames.EDIT:
    case ToolNames.WRITE_FILE: {
      const resolvedCandidate = ctx.filePath
        ? realpathExistingOrNew(ctx.filePath)
        : undefined;
      const isPinned =
        opts.protectPinnedMemory &&
        isProtectedPinnedMemoryPath(
          ctx.filePath,
          pinnedRoots,
          resolvedCandidate,
        );
      if (
        isPinned ||
        (opts.protectMemoryIndexes &&
          isManagedMemoryIndexPath(ctx.filePath, projectRoot, opts, owner))
      ) {
        return 'deny';
      }
      return isAllowedResolvedMemoryPath(
        resolvedCandidate,
        projectRoot,
        opts,
        owner,
      )
        ? 'allow'
        : 'deny';
    }
    default:
      return 'default';
  }
}

// 【補足】拒否されたときにモデルへ示す「どのルールで拒否されたか」の説明文字列を作る
// （PermissionManager.findMatchingDenyRule の代替）。例: `ManagedAutoMemory(write_file: only within <ルート>)`。
// 【補足】この関数はツールの種類だけで文字列を返す（読み取り系の制限なし時と default を除く）。
// 実際に拒否するかどうかの判定は evaluateScopedDecision 側で行われる【推測】。
function getScopedDenyRule(
  ctx: PermissionCheckContext,
  projectRoot: string,
  opts: Required<MemoryScopedAgentConfigOptions>,
  pinnedRoots: readonly PinnedMemoryRoot[],
  owner?: ProjectMemoryOwner,
): string | undefined {
  const allowedRoots = [
    ...(opts.includeUserMemory ? [getUserAutoMemoryRoot()] : []),
    ...(opts.includeProjectMemory
      ? [getAutoMemoryRoot(projectRoot, owner)]
      : []),
  ].join(' or ');
  switch (ctx.toolName) {
    case ToolNames.SHELL:
      return opts.allowShell
        ? 'ManagedAutoMemory(run_shell_command: read-only only)'
        : 'ManagedAutoMemory(run_shell_command: disabled)';
    case ToolNames.READ_FILE:
      if (!opts.restrictReadsToMemoryPaths) return undefined;
      return `ManagedAutoMemory(read_file: only within ` + `${allowedRoots})`;
    case ToolNames.GREP:
      if (!opts.restrictReadsToMemoryPaths) return undefined;
      return `ManagedAutoMemory(grep_search: only within ` + `${allowedRoots})`;
    case ToolNames.LS:
      if (!opts.restrictReadsToMemoryPaths) return undefined;
      return (
        `ManagedAutoMemory(list_directory: only within ` + `${allowedRoots})`
      );
    case ToolNames.EDIT:
    case ToolNames.WRITE_FILE: {
      const resolvedCandidate = ctx.filePath
        ? realpathExistingOrNew(ctx.filePath)
        : undefined;
      const isAllowed = isAllowedResolvedMemoryPath(
        resolvedCandidate,
        projectRoot,
        opts,
        owner,
      );
      if (
        isAllowed &&
        opts.protectPinnedMemory &&
        isProtectedPinnedMemoryPath(
          ctx.filePath,
          pinnedRoots,
          resolvedCandidate,
        )
      ) {
        return `ManagedAutoMemory(${ctx.toolName}: pinned memory is read-only)`;
      }
      if (
        isAllowed &&
        opts.protectMemoryIndexes &&
        isManagedMemoryIndexPath(ctx.filePath, projectRoot, opts, owner)
      ) {
        return `ManagedAutoMemory(${ctx.toolName}: memory indexes are read-only)`;
      }
      return `ManagedAutoMemory(${ctx.toolName}: only within ${allowedRoots})`;
    }
    default:
      return undefined;
  }
}

// 【補足】メモリ保守エージェント用に権限を絞った Config を作る公開関数。手順:
//   1. オプションに既定値を埋めて opts（Required 型）を作る。
//   2. protectPinnedMemory なら pinned ルートをこの時点でスナップショットする。
//   3. 元 Config の PermissionManager（basePm）をラップした scopedPm を作る:
//      - hasRelevantRules: スコープ対象ツールなら常に true（必ず evaluate を通す）。
//      - evaluate: スコープ側判定と base 判定を mergePermissionDecision で合成。
//      - isToolEnabled / getToolRegistrationStatus: シェルは allowShell 次第、スコープ対象ツールは常に有効。
//   4. deriveConfig() で getPermissionManager などを差し替えた派生 Config を返す。
// 引数 owner の既定値 `config.getProjectMemoryOwner?.()` は、メソッドが存在すれば呼ぶ
// （存在しなければ undefined）というオプショナル呼び出し。
export function createMemoryScopedAgentConfig(
  config: Config,
  projectRoot: string,
  options: MemoryScopedAgentConfigOptions = {},
  owner = config.getProjectMemoryOwner?.(),
): Config {
  const opts: Required<MemoryScopedAgentConfigOptions> = {
    allowShell: options.allowShell ?? false,
    bypassBaseAskForScopedPaths: options.bypassBaseAskForScopedPaths ?? false,
    includeProjectMemory: options.includeProjectMemory ?? true,
    includeUserMemory: options.includeUserMemory ?? true,
    protectMemoryIndexes: options.protectMemoryIndexes ?? false,
    protectPinnedMemory: options.protectPinnedMemory ?? false,
    restrictReadsToMemoryPaths: options.restrictReadsToMemoryPaths ?? false,
  };
  const pinnedRoots = opts.protectPinnedMemory
    ? createPinnedMemoryRoots(
        projectRoot,
        opts.includeProjectMemory,
        opts.includeUserMemory,
        owner,
      )
    : [];
  const basePm = config.getPermissionManager?.();
  const scopedPm: MemoryScopedPermissionManager = {
    hasRelevantRules(ctx: PermissionCheckContext): boolean {
      return (
        isScopedTool(ctx.toolName, opts) || !!basePm?.hasRelevantRules(ctx)
      );
    },
    hasMatchingAskRule(ctx: PermissionCheckContext): boolean {
      return basePm?.hasMatchingAskRule(ctx) ?? false;
    },
    findMatchingDenyRule(ctx: PermissionCheckContext): string | undefined {
      const scoped = getScopedDenyRule(
        ctx,
        projectRoot,
        opts,
        pinnedRoots,
        owner,
      );
      if (scoped) {
        return scoped;
      }
      return basePm?.findMatchingDenyRule(ctx);
    },
    async evaluate(ctx: PermissionCheckContext): Promise<PermissionDecision> {
      const scopedDecision = await evaluateScopedDecision(
        ctx,
        projectRoot,
        opts,
        pinnedRoots,
        owner,
      );
      if (!basePm) {
        return scopedDecision;
      }
      const baseDecision = basePm.hasRelevantRules(ctx)
        ? await basePm.evaluate(ctx)
        : 'default';
      return mergePermissionDecision(scopedDecision, baseDecision, opts);
    },
    async isToolEnabled(
      toolName: string,
      toolAliases?: readonly string[],
      mcpIdentity?: { serverName: string; serverToolName: string },
    ): Promise<boolean> {
      if (toolName === ToolNames.SHELL) {
        return opts.allowShell;
      }
      if (isScopedTool(toolName, opts)) {
        return true;
      }
      if (basePm) {
        return basePm.isToolEnabled(toolName, toolAliases, mcpIdentity);
      }
      return true;
    },
    async getToolRegistrationStatus(
      toolName: string,
      toolAliases?: readonly string[],
      mcpIdentity?: { serverName: string; serverToolName: string },
    ): Promise<ToolRegistrationStatus> {
      if (toolName === ToolNames.SHELL) {
        return opts.allowShell ? 'registered' : 'disabled';
      }
      if (isScopedTool(toolName, opts)) {
        return 'registered';
      }
      if (basePm) {
        return typeof basePm.getToolRegistrationStatus === 'function'
          ? basePm.getToolRegistrationStatus(toolName, toolAliases, mcpIdentity)
          : Promise.resolve('registered' as ToolRegistrationStatus);
      }
      return 'registered';
    },
    isToolDisabledByCoreToolsAllowList(toolName: string): boolean {
      return (
        (typeof basePm?.isToolDisabledByCoreToolsAllowList === 'function' &&
          basePm.isToolDisabledByCoreToolsAllowList(toolName)) ||
        false
      );
    },
  };

  return deriveConfig(config, {
    getPermissionManager: () => scopedPm as unknown as PermissionManager,
    ...(owner && {
      getProjectRoot: () => projectRoot,
      getProjectMemoryOwner: () => owner,
    }),
    // Maintenance agents already carry the writer protocol; session routing
    // instructions must not replace access through their scoped file tools.
    // （保守エージェントは既に書き込み手順（writer protocol）を持っている。セッション向けの
    // ルーティング指示で、スコープ制限されたファイルツール経由のアクセスを置き換えてはならない。）
    // 【補足】そのため自動メモリ用のシステムプロンプト断片を空にしている。
    getAutoMemoryPrompt: () => '',
  });
}
