/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Saved-workflow resolution. Workflow scripts persisted at
 * `.qwen/workflows/<name>.js` (project) or `~/.qwen/workflows/<name>.js`
 * (user) are both surfaced as slash commands (CLI: `SavedWorkflowLoader`)
 * AND resolvable by name from inside a running workflow via the
 * `workflow('<name>')` global (core: `WorkflowOrchestrator`). This module
 * is the single source of truth for the directory layout, the filename
 * convention, and the read/list logic shared by both consumers.
 *
 * Precedence: when the same `<name>.js` exists in both scopes, the
 * project-level file wins (matches `FileCommandLoader`'s project-over-user
 * precedence for custom commands).
 *
 * Active extensions add a third tier: the `.js` files an extension ships
 * (`workflow-extension.ts` discovers them at extension load). They are always
 * addressed as `<extension name>:<meta.name>`, which a project or user name
 * can never spell, so the tiers never shadow each other. Their files are
 * readable by exact path only — the extension directories are deliberately
 * not workflow script roots (see {@link getWorkflowScriptRoots}).
 *
 * A generated-scripts root, `<projectDir>/workflows/generated`
 * (`Storage.getGeneratedWorkflowsDir`), is trusted for `{scriptPath}` loads
 * only. Scripts a tool generates for a single run go there: they are neither
 * listed as slash commands nor resolvable by name, so emitting one never
 * hands the user a command for a run that is already over.
 *
 * 日本語
 * 保存済みワークフローを解決します。プロジェクトの .qwen/workflows/<name>.js とユーザーの ~/.qwen/workflows/<name>.js は、どちらも CLI の SavedWorkflowLoader がスラッシュコマンドとして公開します。実行中のワークフローからは、コアの WorkflowOrchestrator が提供するグローバル関数 workflow('<name>') で名前を指定して読み込めます。このモジュールが、両方で使うディレクトリ構成、ファイル名の規則、読み取りと一覧取得を定義します。
 * 同じ <name>.js が両方にあれば、FileCommandLoader のカスタムコマンドと同じく、プロジェクト側がユーザー側より優先されます。
 * 三つ目の供給元は有効な拡張機能が同梱する .js ファイルです。workflow-extension.ts が拡張機能の読み込み時に検出します。常に <extension name>:<meta.name> で指定し、プロジェクトやユーザーの名前はこの形式を使えないため、拡張機能の名前と衝突しません。ファイルを読めるのは正確なパスを指定した場合だけで、拡張機能のディレクトリ全体は意図的にスクリプトの読み取りルートに含めません。getWorkflowScriptRoots を参照してください。
 * 生成用のルート <projectDir>/workflows/generated（Storage.getGeneratedWorkflowsDir）は {scriptPath} による読み込み専用です。ツールが一回の実行用に生成したスクリプトをここに置きます。スラッシュコマンドには表示せず、名前でも解決しないため、完了済みの実行用のコマンドをユーザーへ渡すことはありません。
 */

import { createHash } from 'node:crypto';
import { promises as fs, realpathSync } from 'node:fs';
import * as path from 'node:path';
import type { Config } from '../../config/config.js';
import { Storage } from '../../config/storage.js';
import { isSubpath } from '../../utils/paths.js';
import { openNoFollow } from '../../utils/no-follow-open.js';
import { getTrustedWorkflowAncestors } from './workflow-ancestors.js';
import { atomicWriteFile } from '../../utils/atomicFileWrite.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import type { ExtensionWorkflowDefinition } from './workflow-extension.js';

// 【補足】このファイルの役割: 「保存済みワークフロー（saved workflow）」スクリプトの探索・一覧・読み込み・保存と、
// インライン実行スクリプトの永続化/削除を担う。ワークフローとは、複数のサブエージェントを JS スクリプトで
// 編成（オーケストレーション）する仕組みで、スクリプトは任意コードとして実行されるため、どのファイルを
// 読んでよいかの判定（シンボリックリンク拒否・実パス確認・TOCTOU 対策）がこのファイルの中心。
// 探索の優先順（同名なら先勝ち）: 拡張機能（名前空間付きなので実質衝突しない）→ プロジェクト
// （<target>/.qwen/workflows）→ 信頼済み祖先ディレクトリの .qwen/workflows → ユーザー（~/.qwen/workflows）。
// 主な呼び出し元:
// - packages/core/src/agents/runtime/workflow-orchestrator.ts / workflow-runner.ts（resolveSavedWorkflowScript、
//   persistInlineWorkflowScript、deleteInlineWorkflowScript）
// - packages/cli/src/services/saved-workflow-loader.ts（listSavedWorkflows でスラッシュコマンド化）
// - packages/cli/src/ui/components/background-view/workflow-save-overlay.tsx（saveWorkflowScript）
// - packages/core/src/tools/workflow/workflow.ts（computeWorkflowScriptDigest、承認ダイアログ用のパス→拡張機能の対応付け）
const debugLogger = createDebugLogger('WORKFLOW_SAVED');

/**
 * Saved-workflow name constraint. Lower-case, digits, hyphens; must start
 * with a letter. The name doubles as the `.js` filename stem AND the slash
 * command name (`deep-research.js` → `/deep-research`), so it must be safe
 * for both a path segment and a command token (no spaces, dots, slashes).
 *
 * 日本語
 * 保存済みワークフローの名前は、小文字の英字、数字、ハイフンで構成し、先頭は英字にします。名前は .js の拡張子を除いたファイル名とスラッシュコマンドの両方に使います。たとえば deep-research.js は /deep-research になります。パスとコマンドの両方に使うため、空白、ピリオド、スラッシュは認めません。
 */
export const WORKFLOW_NAME_PATTERN = /^[a-z][a-z0-9-]{0,40}$/;

/** The scopes a saved workflow can be written to. （保存済みワークフローを書き込めるスコープです。） */
export type SavedWorkflowScope = 'project' | 'user';

/** Where a discovered saved workflow comes from. Extensions are read-only. （検出した保存済みワークフローの提供元です。拡張機能は読み取り専用です。） */
export type SavedWorkflowSource = SavedWorkflowScope | 'extension';

/** One discovered saved-workflow script (metadata only — no source read). （検出した保存済みワークフロースクリプト一件です。メタデータだけを保持し、ソースは読み込みません。） */
export interface SavedWorkflowEntry {
  /**
   * Filename stem, e.g. `deep-research`, or `<extension>:<meta.name>` for an
   * extension workflow. Doubles as the slash command name.
   *
   * 日本語
   * deep-research などの、拡張子を除いたファイル名です。拡張機能のワークフローでは <extension>:<meta.name> になります。スラッシュコマンド名にも使います。
   */
  name: string;
  /** Absolute path to the `.js` file. （.js ファイルへの絶対パスです。） */
  scriptPath: string;
  /** Which tier the file was found in. （ファイルを検出したスコープです。） */
  source: SavedWorkflowSource;
  /** Owning extension's manifest name; extension workflows only. （所有する拡張機能のマニフェスト上の名前です。拡張機能のワークフローに限ります。） */
  extensionName?: string;
  /** Owning extension's display name, when it declares one. （宣言されている場合に使う、所有する拡張機能の表示名です。） */
  extensionDisplayName?: string;
  /** `meta.description`, parsed when the extension loaded; extension workflows only. （拡張機能を読み込む際に解析した meta.description です。拡張機能のワークフローに限ります。） */
  description?: string;
  /**
   * `meta.whenToUse`, parsed when the extension loaded; extension workflows
   * only. When present, the workflow's command is listed for the model.
   *
   * 日本語
   * 拡張機能を読み込む際に解析した meta.whenToUse です。拡張機能のワークフローに限ります。指定されていれば、モデル向けのコマンド一覧に掲載します。
   */
  whenToUse?: string;
}

/** A resolved saved workflow with its script source loaded. （名前やパスを解決し、スクリプトのソースを読み込んだ保存済みワークフローです。） */
export interface ResolvedSavedWorkflow {
  name: string;
  scriptPath: string;
  script: string;
  savedWorkflowName?: string;
  source?: SavedWorkflowSource;
}

/** Result of a {@link saveWorkflowScript} attempt. （saveWorkflowScript の実行結果です。） */
// 【補足】判別可能なユニオン型（discriminated union）。status の値で他のプロパティの有無が決まり、
// `if (r.status === 'saved')` と書くとその分岐内で r.path が使えると型推論される
// （Java の sealed interface + record の組み合わせに近い）。
export type WorkflowSaveResult =
  | { status: 'saved'; name: string; scope: SavedWorkflowScope; path: string }
  | { status: 'exists'; name: string; scope: SavedWorkflowScope; path: string }
  | { status: 'invalid-name'; error: string }
  | { status: 'empty-script'; error: string };

/**
 * Validate a saved-workflow name. Returns an error string when invalid,
 * `null` when OK. Shared by the save dialog (CLI) and any caller that
 * accepts a user-supplied name.
 *
 * 日本語
 * 保存済みワークフローの名前を検証します。無効ならエラーの文字列、有効なら null を返します。CLI の保存ダイアログと、ユーザー指定の名前を受け取る呼び出し元で共有します。
 */
export function validateWorkflowName(name: string): string | null {
  if (!name) return 'Workflow name is required.';
  if (!WORKFLOW_NAME_PATTERN.test(name)) {
    return (
      `Invalid workflow name "${name}". Use lower-case letters, digits, and ` +
      `hyphens only (must start with a letter, max 41 chars).`
    );
  }
  return null;
}

/**
 * Extension-name part of a qualified workflow name. Mirrors the extension
 * manifest's `validateName` so every installable extension can prefix one.
 *
 * 日本語
 * 修飾されたワークフロー名のうち、拡張機能の名前に当たる部分です。拡張機能のマニフェストの validateName と同じ規則を使い、インストール可能な拡張機能が名前の接頭辞を付けられるようにします。
 */
const EXTENSION_NAME_SOURCE = '[A-Za-z0-9._-]+';

// 【補足】WORKFLOW_NAME_PATTERN.source は正規表現の本体文字列。slice(1, -1) で先頭の ^ と末尾の $ を
// 取り除き、拡張機能名部分と連結して 1 つのパターンにしている。キャプチャ 1 = 拡張機能名、2 = ワークフロー名。
/** `<extension name>:<meta.name>` — how an extension workflow is addressed. （拡張機能のワークフローを <extension name>:<meta.name> で指定します。） */
export const EXTENSION_WORKFLOW_NAME_PATTERN = new RegExp(
  `^(${EXTENSION_NAME_SOURCE}):(${WORKFLOW_NAME_PATTERN.source.slice(1, -1)})$`,
);

const EXTENSION_NAME_PATTERN = new RegExp(`^${EXTENSION_NAME_SOURCE}$`);

/** Whether an extension name can prefix its workflows' names. （拡張機能の名前をワークフロー名の接頭辞として使えるかを返します。） */
export function isValidWorkflowExtensionName(extensionName: string): boolean {
  return EXTENSION_NAME_PATTERN.test(extensionName);
}

/** `gcp` + `deep-research` → `gcp:deep-research`. （拡張機能名とワークフロー名をコロンでつないだ修飾名を作ります。） */
export function qualifyExtensionWorkflowName(
  extensionName: string,
  workflowName: string,
): string {
  return `${extensionName}:${workflowName}`;
}

/** Split `<extension>:<meta.name>`; `null` when the name does not have that shape. （<extension>:<meta.name> を分割します。この形式に合わない場合は null を返します。） */
export function parseExtensionWorkflowName(
  name: string,
): { extensionName: string; workflowName: string } | null {
  const match = EXTENSION_WORKFLOW_NAME_PATTERN.exec(name);
  return match ? { extensionName: match[1], workflowName: match[2] } : null;
}

/**
 * Workflow definitions of the active extensions. The single place this tier
 * reads extension state from, so listing, name resolution, and the file
 * allowlist cannot disagree. Tolerates configs without extension support.
 *
 * 日本語
 * 有効な拡張機能のワークフロー定義です。拡張機能の状態はここだけで読み、一覧、名前の解決、ファイルの許可リストが食い違わないようにします。拡張機能をサポートしない設定も扱えます。
 */
export function getActiveExtensionWorkflows(
  config: Config,
): ExtensionWorkflowDefinition[] {
  // 【補足】`config.getActiveExtensions?.()` はメソッドが存在しないとき（テスト用の簡易 Config など）
  // undefined を返すオプショナル呼び出し。flatMap で各拡張機能の workflows 配列を 1 つに平坦化する。
  try {
    return (config.getActiveExtensions?.() ?? []).flatMap(
      (extension) => extension.workflows ?? [],
    );
  } catch {
    return [];
  }
}

/**
 * The active extension workflow a `scriptPath` names, for synchronous labels;
 * the approval dialog uses {@link findActiveExtensionWorkflowByPathCanonical}.
 * Picks a label only — the security check is the loader's allowlist.
 *
 * Discovered paths are real paths, so a spelling through a symlinked ancestor
 * (macOS `/var` → `/private/var`) misses the lexical comparison and is retried
 * against its real path. The disk is touched only when an active extension
 * workflow exists and the lexical spelling did not match.
 *
 * 日本語
 * scriptPath が指す有効な拡張機能のワークフローを取得し、同期的にラベルを付けます。承認ダイアログは findActiveExtensionWorkflowByPathCanonical を使います。ここはラベルを決めるだけで、アクセスの可否はローダーの許可リストで検証します。
 * 検出したパスは実パスです。祖先ディレクトリがシンボリックリンクの場合（macOS の /var から /private/var など）、文字列比較では一致しないため実パスで再確認します。ディスクにアクセスするのは、有効な拡張機能のワークフローがあり、パスの表記が一致しなかった場合だけです。
 */
export function findActiveExtensionWorkflowByPath(
  config: Config,
  scriptPath: string,
): ExtensionWorkflowDefinition | undefined {
  const workflows = getActiveExtensionWorkflows(config);
  if (workflows.length === 0) return undefined;
  const resolved = path.resolve(scriptPath);
  const lexical = workflows.find(
    (workflow) => path.resolve(workflow.scriptPath) === resolved,
  );
  if (lexical) return lexical;
  let real: string;
  try {
    real = realpathSync(scriptPath);
  } catch {
    return undefined;
  }
  return workflows.find((workflow) => workflow.scriptPath === real);
}

/** Like {@link findActiveExtensionWorkflowByPath}, comparing real paths. （findActiveExtensionWorkflowByPath と同様に検索し、パスの比較には実パスを使います。） */
export async function findActiveExtensionWorkflowByPathCanonical(
  config: Config,
  scriptPath: string,
): Promise<ExtensionWorkflowDefinition | undefined> {
  const workflows = getActiveExtensionWorkflows(config);
  if (workflows.length === 0) return undefined;
  let real: string;
  try {
    real = await fs.realpath(scriptPath);
  } catch {
    return undefined;
  }
  return workflows.find((workflow) => workflow.scriptPath === real);
}

// 【補足】プロジェクトスコープの保存先。対象ディレクトリ（getTargetDir）があれば <target>/.qwen/workflows、
// 無ければ Storage 側の既定パスを使う。後続処理は `path.resolve(dir, '..', '..')` でこの <target> を逆算する。
function getProjectWorkflowsDir(config: Config): string {
  const target = config.getTargetDir?.();
  return target
    ? path.join(target, '.qwen', 'workflows')
    : config.storage.getProjectWorkflowsDir();
}

/** Base scope directories only, project first. Ancestors require host trust. （基本スコープのディレクトリだけを、プロジェクトを先にして返します。祖先にはホストの信頼が必要です。） */
export function getSavedWorkflowDirs(config: Config): Array<{
  dir: string;
  source: SavedWorkflowScope;
}> {
  return [
    { dir: getProjectWorkflowsDir(config), source: 'project' },
    { dir: Storage.getUserWorkflowsDir(), source: 'user' },
  ];
}

/** Base path roots only; ancestor admission is limited to exact saved files. （基本の読み取りルートだけを返します。祖先では、保存済みファイルの正確なパスだけを許可します。） */
export function getWorkflowScriptRoots(config: Config): string[] {
  return [
    ...getSavedWorkflowDirs(config).map(({ dir }) => dir),
    config.storage.getGeneratedWorkflowsDir(),
  ];
}

// 【補足】dir 自体がシンボリックリンクなら true（存在しない等のエラーは false）。lstat はリンクを辿らずに
// リンクそのものの情報を返す。workflow-journal.ts / workflow-checkpoint.ts / tools/workflow/workflow.ts でも
// 「信頼ルートがリンクで外へ向けられていないか」の確認に使われる。
export async function isSymlinkedRoot(dir: string): Promise<boolean> {
  return fs
    .lstat(dir)
    .then((st) => st.isSymbolicLink())
    .catch(() => false);
}

// 【補足】探索・読み込みの基点となるディレクトリ 1 件。
// - source: 保存済みスコープ（生成ルートには無い）
// - ancestor: 信頼済み祖先由来の .qwen/workflows か
// - targetBoundary: プロジェクトルートの実パス。実体がこの外にあれば拒否する。null は「対象を検証できなかった」
//   を意味し、そのルートは常に拒否される（undefined は境界チェックなし）。
// - checked: checkRoot() の結果 Promise のキャッシュ（同じスナップショット内で何度も lstat しないため）。
interface WorkflowRoot {
  dir: string;
  source?: SavedWorkflowScope;
  ancestor?: boolean;
  targetBoundary?: string | null;
  checked?: Promise<WorkflowRootCheck>;
}

// 【補足】ルート検査の結果。real = 使用可能なときの実パス、symlink = リンクだったため拒否、
// refused = 拒否理由。real も refused も無い空オブジェクトは「存在しない/ディレクトリではない」（単に使わない）。
interface WorkflowRootCheck {
  real?: string;
  symlink?: boolean;
  refused?: string;
}

// 【補足】1 回の一覧/解決処理で使うルート群のスナップショット。saved = 名前で探すルート（優先順）、
// roots = saved + 生成ルート（{scriptPath} 読み込みを許すルート）、extensions = 有効な拡張機能のワークフロー。
interface WorkflowSnapshot {
  saved: WorkflowRoot[];
  roots: WorkflowRoot[];
  extensions: ExtensionWorkflowDefinition[];
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// 【補足】スナップショットを組み立てる。手順:
// 1. プロジェクト/ユーザー/生成ルートと有効な拡張機能ワークフローを取得。
// 2. プロジェクトルート（.qwen/workflows の 2 つ上）を realpath で正規化。失敗したら targetBoundary=null
//    （＝プロジェクトルートは拒否扱い）。
// 3. 正規化できれば getTrustedWorkflowAncestors() で信頼済み祖先を得て、その .qwen/workflows を
//    プロジェクトとユーザーの間に挟む（ユーザーディレクトリと同一になるものは重複除外）。
async function workflowSnapshot(config: Config): Promise<WorkflowSnapshot> {
  const [projectDir, userDir, generated] = getWorkflowScriptRoots(config);
  const project = { dir: projectDir, source: 'project' as const };
  const user: WorkflowRoot = { dir: userDir, source: 'user' };
  const extensions = getActiveExtensionWorkflows(config);
  const target = path.resolve(project.dir, '..', '..');
  const canonicalTarget = await fs.realpath(target).catch(() => undefined);
  const ancestors = canonicalTarget
    ? await getTrustedWorkflowAncestors(
        canonicalTarget,
        config.getWorkflowAncestorTrustProvider?.(),
      )
    : [];
  const userReal = ancestors.length
    ? (await checkedRoot(user).catch(() => undefined))?.real
    : undefined;
  const saved: WorkflowRoot[] = [
    { ...project, targetBoundary: canonicalTarget ?? null },
    ...ancestors
      .map((dir) => path.join(dir, '.qwen', 'workflows'))
      .filter(
        (dir) => dir !== project.dir && dir !== user.dir && dir !== userReal,
      )
      .map((dir) => ({
        dir,
        source: 'project' as const,
        ancestor: true,
      })),
    user,
  ];
  return {
    saved,
    roots: [...saved, { dir: generated }],
    extensions,
  };
}

// 【補足】ルートが安全に使えるかを検査する。拒否条件:
// - targetBoundary が null（プロジェクトルートを検証できない）
// - 祖先ルートで親の .qwen がシンボリックリンク
// - workflows ディレクトリ自体がシンボリックリンク
// - 実パスがプロジェクトルートの外（targetBoundary 指定時）
// - 祖先ルートで実パスと表記が異なる（途中にリンクがある）
// 存在しない場合は {}（使わないだけ）、それ以外の I/O エラーは例外にして呼び出し側に判断させる。
async function checkRoot(root: WorkflowRoot): Promise<WorkflowRootCheck> {
  const refuse = (reason: string, symlink = false): WorkflowRootCheck => {
    debugLogger.warn(
      `refusing saved-workflow directory '${root.dir}': ${reason}`,
    );
    return { refused: reason, ...(symlink ? { symlink: true } : {}) };
  };
  if (root.targetBoundary === null)
    return refuse('unverifiable project target');
  try {
    if (root.ancestor) {
      const qwen = await fs.lstat(path.dirname(root.dir));
      if (qwen.isSymbolicLink())
        return refuse('symlinked .qwen directory', true);
      if (!qwen.isDirectory()) return {};
    }
    const stat = await fs.lstat(root.dir);
    if (stat.isSymbolicLink())
      return refuse('symlinked workflows directory', true);
    if (!stat.isDirectory()) return {};
    const real = await fs.realpath(root.dir);
    if (root.targetBoundary && !isSubpath(root.targetBoundary, real)) {
      return refuse('outside project target');
    }
    if (root.ancestor && real !== root.dir)
      return refuse('non-canonical ancestor directory');
    return { real };
  } catch (error) {
    if (isMissing(error)) return {};
    throw new Error(`workflow directory '${root.dir}': ${String(error)}`);
  }
}

// 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。初回だけ checkRoot() を実行し、
// その Promise を root.checked にキャッシュして以後は同じ結果を返す（メモ化）。
const checkedRoot = (root: WorkflowRoot) => (root.checked ??= checkRoot(root));

// 【補足】root 内の `<name>.js` が正規の保存済みワークフローならそのパスを返す。
// 名前が規則に合わない・ルートが使えない・ファイルが無い・通常ファイルでない（リンク含む）・
// 実パスのファイル名が一致しない（【推測】大文字小文字を区別しない FS での別名など）場合は undefined。
async function savedCandidate(
  root: WorkflowRoot,
  name: string,
): Promise<string | undefined> {
  if (!WORKFLOW_NAME_PATTERN.test(name) || !(await checkedRoot(root)).real) {
    return undefined;
  }
  const file = path.join(root.dir, `${name}.js`);
  let stat;
  try {
    stat = await fs.lstat(file);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new Error(`workflow file '${file}': ${String(error)}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
  const real = await fs.realpath(file);
  return path.basename(real) === `${name}.js` ? file : undefined;
}

// 【補足】スナップショットから一覧を作る。拡張機能を先に登録し、続いて saved ルートを優先順に走査して
// 未登録の名前だけ追加する（先勝ち＝上位スコープが同名を隠す）。ルートの読み取りに失敗したら
// unavailable に診断を積んで走査を打ち切る（下の英語コメント参照）。結果は名前順にソート。
async function listSnapshot(
  snapshot: WorkflowSnapshot,
): Promise<{ entries: SavedWorkflowEntry[]; unavailable: string[] }> {
  const byName = new Map<string, SavedWorkflowEntry>();
  const unavailable: string[] = [];
  for (const workflow of snapshot.extensions) {
    byName.set(workflow.name, {
      name: workflow.name,
      scriptPath: workflow.scriptPath,
      source: 'extension',
      extensionName: workflow.extensionName,
      ...(workflow.extensionDisplayName
        ? { extensionDisplayName: workflow.extensionDisplayName }
        : {}),
      description: workflow.description,
      ...(workflow.whenToUse ? { whenToUse: workflow.whenToUse } : {}),
    });
  }
  for (const root of snapshot.saved) {
    try {
      if (!(await checkedRoot(root)).real) continue;
      let files: string[];
      try {
        files = await fs.readdir(root.dir);
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      for (const file of files) {
        if (!file.endsWith('.js')) continue;
        const name = file.slice(0, -3);
        const candidate = await savedCandidate(root, name);
        if (candidate && !byName.has(name)) {
          byName.set(name, {
            name,
            scriptPath: candidate,
            source: root.source!,
          });
        }
      }
    } catch (error) {
      const diagnostic = `workflow directory '${root.dir}': ${String(error)}`;
      unavailable.push(diagnostic);
      debugLogger.warn(`Could not list ${diagnostic}`);
      // Commands may execute listed paths directly. Do not expose farther
      // namesakes when this root's contents could not be determined.
      //
      // 日本語
      // コマンドは一覧に含まれるパスを直接実行できます。
      // このルートの内容を確かめられなかった場合は、優先順位の低い同名のコマンドを公開しません。
      break;
    }
  }
  return {
    entries: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    unavailable,
  };
}

// 【補足】「許可ルートの外のファイルは読めない」エラーを作る（投げはしない）。どのルートを確認したか、
// リンクのため拒否したルート、その他の理由で拒否したルート、拡張機能ファイル数を含めて、
// ユーザー/モデルが原因を特定しやすいメッセージにする。
async function outsideRoots(
  file: string,
  snapshot: WorkflowSnapshot,
): Promise<Error> {
  const checked = await Promise.all(
    snapshot.roots.map(async (root) => ({
      root,
      ...(await checkedRoot(root).catch(
        (error: unknown): WorkflowRootCheck => ({
          refused: String(error),
        }),
      )),
    })),
  );
  const dirs = checked.flatMap(({ root, real, refused }) =>
    refused ? [] : [real ?? path.resolve(root.dir)],
  );
  const refused = checked.flatMap(({ root, symlink }) =>
    symlink ? [root.dir] : [],
  );
  const refusedNote = refused.length
    ? `; refused symlinked ${refused.length === 1 ? 'root' : 'roots'}: ${refused.join(', ')}`
    : '';
  const refusedOther = checked.flatMap(({ root, refused, symlink }) =>
    refused && !symlink ? [`${root.dir} (${refused})`] : [],
  );
  const refusedOtherNote = refusedOther.length
    ? `; refused roots: ${refusedOther.join(', ')}`
    : '';
  const extensionNote = snapshot.extensions.length
    ? `; active extension workflow files: ${snapshot.extensions.length}`
    : '';
  return new Error(
    `refusing to load a workflow file outside the workflow script roots (checked: ${dirs.join(', ')}${refusedNote}${refusedOtherNote}${extensionNote}): '${file}'.`,
  );
}

// 【補足】ワークフローファイルを安全に読み込む中核関数。selectedRoot は名前解決で既にルートが
// 決まっている場合に渡される（{scriptPath} 指定時は undefined で、ここでルートを判定する）。大まかな流れ:
// 1. ファイルとその親ディレクトリの実パス、拡張機能ファイルとの一致を求める。
// 2. ルート未確定なら: まず基本ルート（プロジェクト/ユーザー/生成）で実パスが内側にあるものを探し、
//    無ければ祖先ルートで「保存済みファイルとして正確に一致する」ものだけを認める。
//    祖先ルートの配下を名乗るのに検証できないパスや、所属ルートの検査エラーは拒否/再送出する。
// 3. どのルートにも属さず拡張機能ファイルでもなければ outsideRoots() のエラー。
// 4. TOCTOU（検査してから使うまでの間にすり替えられる攻撃）対策: openNoFollow でリンクを辿らずに開き、
//    開いたハンドルの inode/デバイス番号・実パス・ルートの実パスが検査時と同じか再確認してから読む。
// 5. 戻り値: ソース本文、保存済み/拡張機能名（あれば）、提供元（source）。
async function readWorkflowFile(
  file: string,
  snapshot: WorkflowSnapshot,
  selectedRoot?: WorkflowRoot,
): Promise<{
  script: string;
  savedWorkflowName?: string;
  source?: SavedWorkflowSource;
}> {
  const real = await fs.realpath(file);
  const parent = await fs.realpath(path.dirname(file));
  const lexical = path.resolve(file);
  const extension = snapshot.extensions.find(
    (entry) => entry.scriptPath === real,
  );
  let root = selectedRoot;
  if (!root) {
    let owningRootError: unknown;
    const pathRoot = async (
      candidate: WorkflowRoot,
    ): Promise<WorkflowRootCheck> => {
      try {
        return await checkedRoot(candidate);
      } catch (error) {
        if (
          !extension &&
          (isSubpath(path.resolve(candidate.dir), lexical) ||
            isSubpath(candidate.dir, parent))
        )
          owningRootError ??= error;
        return {};
      }
    };
    // 【補足】spelling は「パス表記上どのルートに属すると名乗っているか」を判定するための正規化パス。
    // 祖先ルートがある場合だけ、`/.qwen/workflows/` より手前（所有ディレクトリ）を realpath で正規化し、
    // workflows ディレクトリ以下はリンクを解決しないまま残す（Windows は区切り文字・大文字小文字を緩く照合）。
    let spelling = lexical;
    if (snapshot.saved.some((candidate) => candidate.ancestor)) {
      const marker = `${path.sep}.qwen${path.sep}workflows${path.sep}`;
      const match =
        process.platform === 'win32'
          ? /[\\/]\.qwen[\\/]workflows[\\/]/i.exec(lexical)
          : undefined;
      const index =
        process.platform === 'win32'
          ? (match?.index ?? -1)
          : lexical.indexOf(marker);
      if (index !== -1) {
        // Preserve workflow-directory links while resolving aliases of their owner.
        //
        // 日本語
        // 所有元ディレクトリ（.qwen の親）の別名は解決しつつ、ワークフローディレクトリ側のリンクは解決せずそのまま残します。
        const owner = lexical.slice(0, index + 1);
        spelling = path.join(
          await fs.realpath(owner),
          '.qwen',
          'workflows',
          lexical.slice(index + (match?.[0].length ?? marker.length)),
        );
      }
    }
    const baseRoots = snapshot.roots.filter((candidate) => !candidate.ancestor);
    let baseOwnsSpelling = false;
    for (const candidate of baseRoots) {
      const checked = await pathRoot(candidate);
      if (
        checked.real &&
        isSubpath(checked.real, parent) &&
        (isSubpath(path.resolve(candidate.dir), spelling) ||
          isSubpath(checked.real, spelling))
      )
        baseOwnsSpelling = true;
      if (
        checked.real &&
        isSubpath(checked.real, real) &&
        isSubpath(checked.real, parent)
      ) {
        root = candidate;
        break;
      }
    }
    const ownsExtension =
      extension &&
      path.join(parent, path.basename(file)) === extension.scriptPath;
    if (!root && !ownsExtension) {
      for (const candidate of snapshot.saved.filter(
        (entry) => entry.ancestor,
      )) {
        const checked = await pathRoot(candidate);
        if (
          checked.real === parent &&
          path.dirname(real) === parent &&
          path.extname(file) === '.js' &&
          (await savedCandidate(candidate, path.basename(file, '.js')))
        ) {
          root = candidate;
          break;
        }
      }
    }
    const claimedAncestors = snapshot.saved.filter(
      (candidate) =>
        candidate.ancestor &&
        (isSubpath(candidate.dir, spelling) ||
          isSubpath(candidate.dir, parent)),
    );
    if (!root && !ownsExtension && owningRootError) throw owningRootError;
    if (
      !root &&
      !ownsExtension &&
      !baseOwnsSpelling &&
      claimedAncestors.length
    ) {
      throw await outsideRoots(file, snapshot);
    }
    for (const ancestor of claimedAncestors) {
      const ownsLexicalPath = root
        ? isSubpath(path.resolve(root.dir), spelling) ||
          isSubpath((await checkedRoot(root)).real!, spelling)
        : baseOwnsSpelling || spelling === extension?.scriptPath;
      if (
        isSubpath(ancestor.dir, spelling) &&
        !ownsLexicalPath &&
        !(await checkedRoot(ancestor)).real
      ) {
        throw await outsideRoots(file, snapshot);
      }
    }
    if (!root && !ownsExtension) {
      for (const candidate of baseRoots) {
        const checked = await pathRoot(candidate);
        if (checked.real && isSubpath(checked.real, real)) {
          root = candidate;
          break;
        }
      }
    }
  }
  // 【補足】ここからが最終確認と読み込み。ルート（または拡張機能ファイル）に属すること、通常ファイルであること、
  // 名前解決/祖先経由ではリンクファイルを拒否することを確かめる。
  const rootReal = root && (await checkedRoot(root)).real;
  if ((!rootReal || !isSubpath(rootReal, real)) && !extension) {
    throw await outsideRoots(file, snapshot);
  }
  const stat = await fs.lstat(file);
  if (!stat.isFile() && !stat.isSymbolicLink()) {
    throw new Error(`workflow file is not an ordinary file: '${file}'.`);
  }
  if ((selectedRoot || root?.ancestor) && stat.isSymbolicLink()) {
    throw new Error(`refusing symlinked workflow file: '${file}'.`);
  }
  const handle = await openNoFollow(
    selectedRoot || root?.ancestor ? file : real,
  );
  // 【補足】try/finally で、検査に失敗して例外になってもファイルハンドルを必ず閉じる（Java の try-with-resources 相当）。
  try {
    const opened = await handle.stat();
    const currentReal = await fs.realpath(file);
    if (
      !opened.isFile() ||
      (!stat.isSymbolicLink() &&
        (opened.ino !== stat.ino || opened.dev !== stat.dev)) ||
      currentReal !== real ||
      (root && (await checkRoot(root)).real !== rootReal)
    ) {
      throw new Error(`workflow file changed while reading: '${file}'.`);
    }
    const name = path.basename(real, '.js');
    const savedWorkflowName =
      root?.source && WORKFLOW_NAME_PATTERN.test(name) ? name : extension?.name;
    return {
      script: await handle.readFile('utf8'),
      ...(savedWorkflowName ? { savedWorkflowName } : {}),
      ...(root?.source
        ? { source: root.source }
        : extension
          ? { source: 'extension' as const }
          : {}),
    };
  } finally {
    await handle.close();
  }
}

/** Target, trusted ancestors, user, and namespaced active extensions. （対象のディレクトリ、信頼済みの祖先、ユーザー、有効な拡張機能の名前空間付きワークフローを対象にします。） */
export async function listSavedWorkflows(
  config: Config,
): Promise<SavedWorkflowEntry[]> {
  const { entries } = await listSnapshot(await workflowSnapshot(config));
  return entries;
}

/** Hex characters of the SHA-256 kept by {@link computeWorkflowScriptDigest}. （computeWorkflowScriptDigest が保持する SHA-256 の十六進文字数です。） */
export const WORKFLOW_SCRIPT_DIGEST_CHARS = 16;

/**
 * Short content digest of a workflow script: the first
 * {@link WORKFLOW_SCRIPT_DIGEST_CHARS} hex characters of its SHA-256. An
 * "always allow" grant for a saved or extension workflow and an extension's
 * install consent both record it, so a change to the script's code asks again.
 *
 * 日本語
 * ワークフロースクリプトの短い内容ダイジェストです。SHA-256 の先頭 WORKFLOW_SCRIPT_DIGEST_CHARS 個の十六進文字を使います。保存済みワークフローや拡張機能のワークフローの「常に許可」と、拡張機能のインストールへの同意の両方に記録するため、スクリプトのコードが変わると改めて確認します。
 */
export function computeWorkflowScriptDigest(script: string): string {
  return createHash('sha256')
    .update(script, 'utf8')
    .digest('hex')
    .slice(0, WORKFLOW_SCRIPT_DIGEST_CHARS);
}

/**
 * Resolve `workflow('<name>')` or `workflow({scriptPath})` to a loaded
 * script. The string form looks up `<name>.js` in project then user scope,
 * or an active extension's workflow when the name is `<extension>:<meta.name>`;
 * the `{scriptPath}` form reads the file at the given path directly, which
 * may sit in either saved scope or under the generated-scripts root.
 *
 * Throws with an actionable, available-names message on a miss — the
 * message text mirrors upstream so scripts written against either runtime
 * see the same error.
 *
 * 日本語
 * workflow('<name>') または workflow({scriptPath}) が指すスクリプトを解決し、読み込みます。名前を渡すと、プロジェクト、ユーザーの順に <name>.js を探します。<extension>:<meta.name> の場合は、有効な拡張機能のワークフローを探します。{scriptPath} では指定されたパスから直接読み込み、そのパスは保存済みのいずれかのスコープか生成用のルートに置けます。
 * 見つからなければ、使える名前を含む対処可能なメッセージを付けて例外を投げます。上流と文言をそろえ、どちらのランタイム用に書いたスクリプトも同じエラーを受け取ります。
 */
export async function resolveSavedWorkflowScript(
  nameOrRef: string | { scriptPath: string },
  config: Config,
): Promise<ResolvedSavedWorkflow> {
  // 【補足】引数は「名前文字列」か「{ scriptPath }」のユニオン型。typeof で分岐して型を絞り込む（型ガード）。
  // スクリプト（ユーザー作成の JS）から渡される値なので、型宣言に反する値も実行時に検査している。
  // 流れ: {scriptPath} → readWorkflowFile で直接読む / 'ext:name' → 拡張機能から探す /
  // 'name' → saved ルートを優先順に探す / 見つからなければ利用可能な名前一覧付きのエラー。
  if (typeof nameOrRef === 'object' && nameOrRef !== null) {
    const scriptPath = nameOrRef.scriptPath;
    if (typeof scriptPath !== 'string' || scriptPath.length === 0) {
      throw new Error(
        'workflow() expects a workflow name (string) or {scriptPath: string}.',
      );
    }
    try {
      const loaded = await readWorkflowFile(
        scriptPath,
        await workflowSnapshot(config),
      );
      return {
        name: path.basename(scriptPath).replace(/\.js$/, ''),
        scriptPath,
        ...loaded,
      };
    } catch (error) {
      throw new Error(
        `workflow({scriptPath: '${scriptPath}'}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (typeof nameOrRef !== 'string') {
    throw new Error(
      'workflow() expects a workflow name (string) or {scriptPath: string}.',
    );
  }
  const name = nameOrRef;
  const qualified = parseExtensionWorkflowName(name);
  if (!qualified) {
    const error = validateWorkflowName(name);
    if (error) throw new Error(`workflow('${name}'): ${error}`);
  }
  const snapshot = await workflowSnapshot(config);
  if (qualified) {
    const workflow = snapshot.extensions.find((entry) => entry.name === name);
    if (workflow) {
      try {
        return {
          name,
          scriptPath: workflow.scriptPath,
          ...(await readWorkflowFile(workflow.scriptPath, snapshot)),
          savedWorkflowName: name,
          source: 'extension',
        };
      } catch (error) {
        throw new Error(
          `workflow('${name}'): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } else {
    for (const root of snapshot.saved) {
      const scriptPath = await savedCandidate(root, name);
      if (scriptPath) {
        return {
          name,
          scriptPath,
          ...(await readWorkflowFile(scriptPath, snapshot, root)),
        };
      }
    }
  }
  const { entries, unavailable } = await listSnapshot(snapshot);
  const available = entries.map((entry) => entry.name);
  const diagnostic = unavailable.length
    ? ` Listing incomplete: ${unavailable.join('; ')}.`
    : '';
  throw new Error(
    `workflow('${name}'): no workflow with that name. Available: ${available.length ? available.join(', ') : '(none)'}.${diagnostic}`,
  );
}

/**
 * Save a workflow script to `.qwen/workflows/<name>.js` (project) or
 * `~/.qwen/workflows/<name>.js` (user). Powers the `/workflows` save dialog.
 *
 * Validates the name and refuses to clobber an existing file unless
 * `overwrite` is set (the dialog uses the `exists` result to prompt for
 * confirmation, then retries with `overwrite: true`). Returns a discriminated
 * result rather than throwing on the expected user-facing failures
 * (invalid name, empty script, name collision). Unverifiable or unsafe roots
 * and genuine I/O failures reject.
 *
 * 日本語
 * ワークフロースクリプトを、プロジェクトの .qwen/workflows/<name>.js またはユーザーの ~/.qwen/workflows/<name>.js に保存します。/workflows の保存ダイアログが使います。
 * 名前を検証し、overwrite が設定されていなければ既存のファイルを上書きしません。ダイアログは exists の結果を受けると上書きの確認を出し、overwrite: true で再試行します。無効な名前、空のスクリプト、名前の衝突など、想定内の利用者向けエラーでは種類を判別できる結果を返します。検証不能または安全でないルートや、実際の入出力エラーでは処理が失敗します。
 */
export async function saveWorkflowScript(
  config: Config,
  opts: {
    name: string;
    scope: SavedWorkflowScope;
    script: string;
    overwrite?: boolean;
  },
): Promise<WorkflowSaveResult> {
  const { name, scope, script, overwrite = false } = opts;
  const nameError = validateWorkflowName(name);
  if (nameError) return { status: 'invalid-name', error: nameError };
  if (!script || script.trim().length === 0) {
    return {
      status: 'empty-script',
      error: 'This run has no script source to save.',
    };
  }
  const dir =
    scope === 'project'
      ? getProjectWorkflowsDir(config)
      : Storage.getUserWorkflowsDir();
  const target = path.resolve(dir, '..', '..');
  const canonicalTarget =
    scope === 'project'
      ? await fs.realpath(target).catch(() => {
          throw new Error(
            `refusing to save into an unverifiable project target: '${target}'.`,
          );
        })
      : undefined;
  const root: WorkflowRoot = {
    dir,
    source: scope,
    targetBoundary: canonicalTarget,
  };
  // 【補足】保存先の安全確認。保存先ディレクトリがリンクでないこと、プロジェクトスコープなら
  // 存在する最も近い祖先の実パスがプロジェクトルートの内側であることを確かめる。
  // mkdir の前後で 2 回呼ぶのは、作成中にリンクへすり替えられるレースを検出するため。
  const assertSaveRoot = async () => {
    if (await isSymlinkedRoot(dir)) {
      throw new Error(
        `refusing to save into a symlinked saved-workflow directory: '${dir}'.`,
      );
    }
    if (canonicalTarget) {
      const qwen = path.dirname(dir);
      let cursor = qwen;
      while (true) {
        try {
          const real = await fs.realpath(cursor);
          if (!isSubpath(canonicalTarget, real)) {
            throw new Error(
              `refusing to save outside the project target: '${dir}'.`,
            );
          }
          break;
        } catch (error) {
          if (!isMissing(error)) throw error;
          const parent = path.dirname(cursor);
          if (parent === cursor) throw error;
          cursor = parent;
        }
      }
    }
  };
  await assertSaveRoot();
  await fs.mkdir(dir, { recursive: true });
  await assertSaveRoot();
  if (!(await checkRoot(root)).real) {
    throw new Error(
      `refusing to save into an invalid saved-workflow directory: '${dir}'.`,
    );
  }
  const filePath = path.join(dir, `${name}.js`);
  try {
    const existing = await fs.lstat(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(
        `refusing to overwrite a symlink or non-file workflow: '${filePath}'.`,
      );
    }
    if (!overwrite) return { status: 'exists', name, scope, path: filePath };
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  // 【補足】上書き時は一時ファイル＋リネームによる原子的書き込み（途中状態のファイルが見えない）。
  // 新規時は flag 'wx'（存在したら失敗）で、確認後に別プロセスが作ったファイルを上書きしないようにする。
  if (overwrite) {
    await atomicWriteFile(filePath, script, {
      encoding: 'utf8',
      noFollow: true,
    });
  } else {
    await fs.writeFile(filePath, script, { encoding: 'utf8', flag: 'wx' });
  }
  return { status: 'saved', name, scope, path: filePath };
}

/**
 * Whether `value` has the shape of a generated run id, `wf_<hex>`. A run id
 * becomes a path segment under the runs and inline-script directories, so an
 * id from outside — a client's `taskId`, a directory name — is checked with
 * this before it is joined into a path.
 *
 * 日本語
 * value が生成した実行 ID の形式 wf_<hex> に合うかを返します。実行 ID は実行用ディレクトリやインラインスクリプトのパスの一部になります。クライアントからの taskId やディレクトリ名など、外部から来る値は、パスに結合する前にここで検証します。
 */
export function isWorkflowRunId(value: string): boolean {
  return /^wf_[0-9a-f]+$/.test(value);
}

/**
 * Persist the source of an inline `Workflow({script})` run to
 * `<generated>/inline/<runId>.js` and return that path.
 *
 * The run is what matters, not the copy: this never throws and never blocks
 * a launch. A missing `storage`, a symlinked root, a full disk — each degrades
 * to `null`, which the caller reports by simply omitting the script path from
 * the result. Writing it is what lets a model resume a run (and edit the
 * script first) without re-sending the whole source, and lets a user read
 * what actually ran.
 *
 * `atomicWriteFile` does the write: temp-and-rename with `renameWithRetry`
 * (a transient Windows EPERM must not silently cost the result its script
 * path), `forceMode` so a resume heals a copy some earlier state left more
 * permissive than 0600, and `noFollow` so a symlink planted at the target is
 * replaced rather than written through.
 *
 * 日本語
 * インラインの Workflow({script}) で実行したソースを <generated>/inline/<runId>.js に保存し、そのパスを返します。
 * 保存できなくても実行を優先し、例外を投げたり起動を妨げたりしません。storage がない、ルートがシンボリックリンクである、ディスクに空きがない場合はいずれも null を返し、呼び出し元は結果からスクリプトのパスを省きます。書き込むことで、モデルはソース全体を再送せず、必要に応じて編集した上で実行を再開できます。ユーザーは実際に実行した内容を確認できます。
 * atomicWriteFile が一時ファイルに書いてから名前を変更します。renameWithRetry は Windows の一時的な EPERM でスクリプトのパスを失わないようにします。forceMode は過去に 0600 より緩い権限で残ったコピーを再開時に直します。noFollow により、書き込み先がシンボリックリンクの場合は、そのリンクをたどらず置き換えます。
 */
export async function persistInlineWorkflowScript(
  config: Config,
  runId: string,
  script: string,
): Promise<string | null> {
  if (!isWorkflowRunId(runId)) {
    debugLogger.warn(`refusing to persist a script for run id: ${runId}`);
    return null;
  }
  const storage = config.storage;
  if (!storage) return null;
  try {
    const filePath = storage.getInlineWorkflowScriptPath(runId);
    const dir = path.dirname(filePath);
    // Same refusal the loader makes: a symlinked generated root (or a
    // symlinked `inline/` inside it) would carry the write outside the
    // trusted root, and the loader would refuse to read back what we wrote.
    //
    // 日本語
    // ローダーと同じ拒否です。生成ルート（またはその中の `inline/`）がシンボリックリンクだと、
    // 書き込みが信頼ルートの外へ向かってしまい、書いた内容をローダーが読み戻すことも拒否されます。
    if (
      (await isSymlinkedRoot(storage.getGeneratedWorkflowsDir())) ||
      (await isSymlinkedRoot(dir))
    ) {
      debugLogger.warn(
        `refusing to persist an inline workflow script into a symlinked root: '${dir}'.`,
      );
      return null;
    }
    await fs.mkdir(dir, { recursive: true });
    await atomicWriteFile(filePath, script, {
      encoding: 'utf8',
      mode: 0o600,
      forceMode: true,
      noFollow: true,
    });
    return filePath;
  } catch (error) {
    debugLogger.warn(
      `failed to persist inline workflow script for ${runId}: ${error}`,
    );
    return null;
  }
}

/** Best-effort cleanup for a persisted inline workflow script. （保存したインラインワークフロースクリプトを、可能な範囲で後片付けします。） */
export async function deleteInlineWorkflowScript(
  config: Config,
  runId: string,
): Promise<boolean> {
  if (!isWorkflowRunId(runId)) return false;
  const storage = config.storage;
  if (!storage) return false;
  try {
    await fs.rm(storage.getInlineWorkflowScriptPath(runId), { force: true });
    return true;
  } catch (error) {
    debugLogger.warn(
      `failed to delete inline workflow script for ${runId}: ${error}`,
    );
    return false;
  }
}
