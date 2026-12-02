/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getProjectHash, QWEN_DIR, sanitizeCwd } from '../utils/paths.js';
import { FatalConfigError } from '../utils/errors.js';

export { QWEN_DIR } from '../utils/paths.js';
export const GOOGLE_ACCOUNTS_FILENAME = 'google_accounts.json';
export const OAUTH_FILE = 'oauth_creds.json';
export const SKILL_PROVIDER_CONFIG_DIRS = ['.qwen', '.agents'];
const TMP_DIR_NAME = 'tmp';
const BIN_DIR_NAME = 'bin';
const PROJECT_DIR_NAME = 'projects';
const IDE_DIR_NAME = 'ide';
const PLANS_DIR_NAME = 'plans';
const DEBUG_DIR_NAME = 'debug';
const ARENA_DIR_NAME = 'arena';

// Win32 and darwin default volumes equate names differing only in case,
// and realpath preserves the spelling it was given — so the same physical
// path can reach a comparison under two spellings. Fold case there, or a
// case-variant spelling slips past the containment guard.
//
// 日本語
// Win32 と macOS の既定のボリュームでは、大文字小文字だけが異なる名前を同一視する。
// realpath は指定された表記を保つため、物理的には同じパスでも、
// 二通りの表記で比較される場合がある。大文字と小文字を統一して比較し、
// 別表記で包含範囲の検査をすり抜けないようにする。
function platformFoldsCase(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin';
}

function isResolvedPathWithinDirectory(childPath: string, parentPath: string) {
  const child = platformFoldsCase() ? childPath.toLowerCase() : childPath;
  const parent = platformFoldsCase() ? parentPath.toLowerCase() : parentPath;
  const relativePath = path.relative(parent, child);
  return (
    relativePath === '' ||
    (!relativePath.startsWith(`..${path.sep}`) &&
      relativePath !== '..' &&
      !path.isAbsolute(relativePath))
  );
}

export class Storage {
  private readonly targetDir: string;
  private readonly runtimeBaseDir: string;

  /**
   * Custom runtime output base directory set via settings.
   * When null, falls back to getGlobalQwenDir().
   *
   * 日本語
   * 設定で指定する、ランタイム出力のカスタム基準ディレクトリ。null なら getGlobalQwenDir() に戻る。
   */
  private static runtimeBaseDir: string | null = null;
  private static readonly runtimeBaseDirContext = new AsyncLocalStorage<{
    dir: string | null;
    pinned: boolean;
  }>();

  constructor(
    targetDir: string,
    runtimeBaseDir: string = Storage.getRuntimeBaseDir(),
  ) {
    this.targetDir = targetDir;
    this.runtimeBaseDir = path.resolve(runtimeBaseDir);
  }

  /**
   * Expands tilde and resolves relative paths to absolute.
   *
   * 日本語
   * チルダを展開し、相対パスを絶対パスに解決する。
   */
  private static resolvePath(dir: string, cwd?: string): string {
    let resolved = dir;
    if (
      resolved === '~' ||
      resolved.startsWith('~/') ||
      resolved.startsWith('~\\')
    ) {
      const relativeSegments =
        resolved === '~'
          ? []
          : resolved
              .slice(2)
              .split(/[/\\]+/)
              .filter(Boolean);
      resolved = path.join(os.homedir(), ...relativeSegments);
    }
    if (!path.isAbsolute(resolved)) {
      resolved = cwd ? path.resolve(cwd, resolved) : path.resolve(resolved);
    }
    return resolved;
  }

  /**
   * Sanitizes a session id for use as a plan filename.
   *
   * Plan files are keyed by session id, but the raw id is public SDK input.
   * Strip directory separators and Windows-invalid filename characters so a
   * hostile value cannot escape the plans directory.
   *
   * 日本語
   * プランのファイル名に使えるように、セッション ID を正規化する。
   * プランはセッション ID で識別するが、未加工の ID は公開 SDK から渡せる入力である。ディレクトリ区切りと Windows のファイル名に使えない文字を取り除き、不正な値でプランディレクトリの外に出ないようにする。
   */
  static sanitizePlanSessionId(sessionId: string): string {
    const safeName = path
      .basename(sessionId.replace(/\\/g, '/'))
      .replace(/^\.+/g, '_')
      // eslint-disable-next-line no-control-regex
      .replace(/[<>:"|?*\x00-\x1F]/g, '_');
    return safeName || '_';
  }

  private static resolveRuntimeBaseDir(
    dir: string | null | undefined,
    cwd?: string,
  ): string | null {
    if (!dir) {
      return null;
    }
    return Storage.resolvePath(dir, cwd);
  }

  /**
   * Sets the custom runtime output base directory.
   * Handles tilde (~) expansion and resolves relative paths to absolute.
   * Pass null/undefined/empty string to reset to default (getGlobalQwenDir()).
   *
   * 日本語
   * ランタイム出力のカスタム基準ディレクトリを設定する。チルダ（~）を展開し、相対パスを絶対パスに解決する。null、undefined、空文字列を渡すと既定の getGlobalQwenDir() に戻る。
   * @param dir - The directory path, or null/undefined to reset
   *
   * ディレクトリのパス。null または undefined でリセットする。
   * @param cwd - Base directory for resolving relative paths (defaults to process.cwd()).
   *              Pass the project root so that relative values like ".qwen" resolve
   *              per-project, enabling a single global config to work across all projects.
   *
   * 相対パスの基準ディレクトリ。既定は process.cwd()。プロジェクトルートを渡すと、".qwen" などの相対値をプロジェクトごとに解決でき、一つのグローバル設定をすべてのプロジェクトで使える。
   */
  static setRuntimeBaseDir(dir: string | null | undefined, cwd?: string): void {
    Storage.runtimeBaseDir = Storage.resolveRuntimeBaseDir(dir, cwd);
  }

  /**
   * Runs function execution in an async context with a specific runtime output dir.
   * This is used to isolate runtime output paths between concurrent sessions.
   *
   * 日本語
   * 指定のランタイム出力ディレクトリを持つ非同期コンテキストの中で、関数を実行する。同時に動くセッションのランタイム出力先を互いに分けるために使う。
   */
  static runWithRuntimeBaseDir<T>(
    dir: string | null | undefined,
    cwd: string | undefined,
    fn: () => T,
  ): T {
    if (Storage.runtimeBaseDirContext.getStore()?.pinned) {
      return fn();
    }
    const resolved = Storage.resolveRuntimeBaseDir(dir, cwd);
    return Storage.runtimeBaseDirContext.run(
      { dir: resolved, pinned: false },
      fn,
    );
  }

  static runWithResolvedRuntimeBaseDir<T>(dir: string, fn: () => T): T {
    // A managed workspace runtime owns this root for its full lifetime.
    // Unlike the configurable context above, later process-env reloads must
    // not redirect storage created inside this context.
    //
    // 日本語
    // 管理ワークスペースのランタイムは、存続期間を通してこのルートを所有する。
    // 上の変更可能なコンテキストと違い、後でプロセス環境を読み直しても、
    // このコンテキスト内で作るストレージの保存先を変更してはいけない。
    return Storage.runtimeBaseDirContext.run(
      { dir: path.resolve(dir), pinned: true },
      fn,
    );
  }

  static hasRuntimeBaseDirContext(): boolean {
    return Storage.runtimeBaseDirContext.getStore() !== undefined;
  }

  /**
   * Returns the base directory for all runtime output (temp files, debug logs,
   * session data, todos, insights, etc.).
   *
   * Priority: pinned runtime context > QWEN_RUNTIME_DIR env var > configurable context > setRuntimeBaseDir() value > getGlobalQwenDir()
   *
   * 日本語
   * 一時ファイル、デバッグログ、セッションデータ、Todo、insight など、すべてのランタイム出力の基準ディレクトリを返す。
   * 優先順は固定したランタイムコンテキスト、環境変数 QWEN_RUNTIME_DIR、変更可能なコンテキスト、setRuntimeBaseDir() による値、getGlobalQwenDir()。
   * @returns Absolute path to the runtime output base directory
   *
   * ランタイム出力の基準ディレクトリの絶対パス。
   */
  static getRuntimeBaseDir(): string {
    const contextualDir = Storage.runtimeBaseDirContext.getStore();
    if (contextualDir?.pinned) {
      return contextualDir.dir ?? Storage.getGlobalQwenDir();
    }
    const envDir = process.env['QWEN_RUNTIME_DIR'];
    if (envDir) {
      return (
        Storage.resolveRuntimeBaseDir(envDir) ?? Storage.getGlobalQwenDir()
      );
    }

    if (contextualDir !== undefined) {
      return contextualDir.dir ?? Storage.getGlobalQwenDir();
    }
    if (Storage.runtimeBaseDir) {
      return Storage.runtimeBaseDir;
    }
    return Storage.getGlobalQwenDir();
  }

  static getGlobalQwenDir(): string {
    const envDir = process.env['QWEN_HOME'];
    if (envDir) {
      return Storage.resolvePath(envDir);
    }
    const homeDir = os.homedir();
    if (!homeDir) {
      return path.join(os.tmpdir(), '.qwen');
    }
    return path.join(homeDir, QWEN_DIR);
  }

  static getMcpOAuthTokensPath(): string {
    return path.join(Storage.getGlobalQwenDir(), 'mcp-oauth-tokens.json');
  }

  static getGlobalSettingsPath(): string {
    return path.join(Storage.getGlobalQwenDir(), 'settings.json');
  }

  static getInstallationIdPath(): string {
    return path.join(Storage.getGlobalQwenDir(), 'installation_id');
  }

  static getGoogleAccountsPath(): string {
    return path.join(Storage.getGlobalQwenDir(), GOOGLE_ACCOUNTS_FILENAME);
  }

  static getUserCommandsDir(): string {
    return path.join(Storage.getGlobalQwenDir(), 'commands');
  }

  static getGlobalMemoryFilePath(): string {
    return path.join(Storage.getGlobalQwenDir(), 'memory.md');
  }

  static getGlobalTempDir(): string {
    return path.join(Storage.getRuntimeBaseDir(), TMP_DIR_NAME);
  }

  static getGlobalDebugDir(): string {
    return path.join(Storage.getRuntimeBaseDir(), DEBUG_DIR_NAME);
  }

  static getDebugLogPath(sessionId: string): string {
    return path.join(Storage.getGlobalDebugDir(), `${sessionId}.txt`);
  }

  static getGlobalIdeDir(): string {
    // Pinned to the global Qwen dir so the VS Code companion (which only
    // sees env vars, not settings-based runtimeOutputDir) finds the same
    // lock-file location as the CLI.
    //
    // 日本語
    // グローバルの Qwen ディレクトリに固定する。VS Code コンパニオンは
    // 環境変数しか参照せず、設定の runtimeOutputDir は見えないため、
    // CLI と同じ場所のロックファイルを見つけられるようにする。
    return path.join(Storage.getGlobalQwenDir(), IDE_DIR_NAME);
  }

  /**
   * Resolves pathToResolve by realpathing its deepest existing ancestor and
   * appending the not-yet-created remainder.
   *
   * 日本語
   * pathToResolve の最も深い既存の祖先を realpath で解決し、その後にまだ作成されていない残りの部分を付ける。
   */
  private static resolvePathThroughExistingAncestor(
    pathToResolve: string,
  ): string {
    let candidate = pathToResolve;
    while (true) {
      try {
        const realCandidate = fs.realpathSync(candidate);
        const remainder = path.relative(candidate, pathToResolve);
        return path.join(realCandidate, remainder);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
        const parent = path.dirname(candidate);
        if (parent === candidate) {
          return pathToResolve;
        }
        candidate = parent;
      }
    }
  }

  /**
   * Checks whether {@link childPath} resides within {@link parentPath},
   * resolving symbolic links to prevent traversal bypass attacks.
   *
   * 日本語
   * {@link childPath} が {@link parentPath} の内側にあるか確認する。シンボリックリンクを解決し、パストラバーサルによる迂回を防ぐ。
   */
  private static isPathWithinDirectory(
    childPath: string,
    parentPath: string,
  ): boolean {
    const realParent = Storage.resolvePathThroughExistingAncestor(parentPath);
    const realChild = Storage.resolvePathThroughExistingAncestor(childPath);

    return isResolvedPathWithinDirectory(realChild, realParent);
  }

  static assertPathWithinDirectory(
    childPath: string,
    parentPath: string,
    errorMessage: string,
  ): void {
    if (!Storage.isPathWithinDirectory(childPath, parentPath)) {
      throw new FatalConfigError(errorMessage);
    }
  }

  static getPlansDir(
    projectRoot?: string | null,
    plansDirectory?: string | null,
  ): string {
    const configuredPlansDirectory = plansDirectory?.trim();
    if (configuredPlansDirectory) {
      if (!projectRoot) {
        throw new FatalConfigError(
          'projectRoot is required when plansDirectory is configured.',
        );
      }

      const resolvedProjectRoot = path.resolve(projectRoot);
      const resolvedPlansDirectory = Storage.resolvePath(
        configuredPlansDirectory,
        resolvedProjectRoot,
      );

      Storage.assertPathWithinDirectory(
        resolvedPlansDirectory,
        resolvedProjectRoot,
        `plansDirectory must resolve within the project root.`,
      );

      return resolvedPlansDirectory;
    }

    return path.join(Storage.getGlobalQwenDir(), PLANS_DIR_NAME);
  }

  static getPlanFilePath(
    sessionId: string,
    projectRoot?: string | null,
    plansDirectory?: string | null,
  ): string {
    // Kept for tests and SDK callers that still use Storage helpers directly.
    //
    // 日本語
    // Storage のヘルパーを直接使う既存のテストや SDK の呼び出し元のために残す。
    return path.join(
      Storage.getPlansDir(projectRoot, plansDirectory),
      `${Storage.sanitizePlanSessionId(sessionId)}.md`,
    );
  }

  static getGlobalBinDir(): string {
    return path.join(Storage.getGlobalQwenDir(), BIN_DIR_NAME);
  }

  static getGlobalArenaDir(): string {
    return path.join(Storage.getGlobalQwenDir(), ARENA_DIR_NAME);
  }

  /**
   * Create or adopt the outside-repo landing for /audit reports and sidecars
   * when the audited repository's ignore state cannot keep them out of
   * version control. Per-user and per-project, honoring the QWEN_HOME
   * override; 0700 on POSIX so the quoted (possibly exploitable) module
   * content stays private to the user.
   *
   * 日本語
   * 監査対象のリポジトリの無視設定だけではバージョン管理から除外できない場合に、/audit レポートと補助ファイルのリポジトリ外保存先を作成するか、既存のものを使う。ユーザーおよびプロジェクトごとに分け、QWEN_HOME の上書きに従う。引用したモジュール内容には悪用可能な箇所が含まれ得るため、POSIX では 0700 にして利用者だけに公開する。
   */
  static ensureAuditFallbackDir(projectRoot: string): string {
    // Resolve symlinks before hashing so the fallback root is stable across
    // spellings of the same directory (macOS `/var` → `/private/var`):
    // plan-files, guard-check, and the SKILL relocation must all agree on
    // one root, or the relocation-containment check spuriously fails.
    //
    // 日本語
    // ハッシュを求める前にシンボリックリンクを解決し、同じディレクトリの表記差
    // （macOS の `/var` と `/private/var` など）で保存先が変わらないようにする。
    // plan-files、guard-check、SKILL の移動処理は同じルートを使う必要があり、
    // 食い違うと移動先の範囲検証が誤って失敗する。
    let resolved = projectRoot;
    try {
      resolved = fs.realpathSync(projectRoot);
    } catch {
      // Unresolvable (e.g. not yet created): hash the raw path.
      //
      // 日本語
      // まだ作成されていないなどの理由で解決できない場合は、未解決のパスをハッシュ化する。
    }
    if (platformFoldsCase()) {
      // Case-variant spellings of one physical root must share one leaf.
      //
      // 日本語
      // 同じ実体のルートは、大文字小文字の表記が違っても同じ末端ディレクトリを使う。
      resolved = resolved.toLowerCase();
    }
    const baseDir = Storage.getGlobalQwenDir();
    const dir = path.join(baseDir, 'audits', getProjectHash(resolved));
    // The landing exists to keep artifacts OUT of version control, so refuse
    // before creating anything when QWEN_HOME resolves inside the audited
    // repository.
    //
    // 日本語
    // 保存先は成果物をバージョン管理の外に置くためのものなので、
    // QWEN_HOME が監査対象リポジトリ内に解決される場合は、
    // 何かを作成する前に拒否する。
    Storage.assertAuditLandingIsOutsideRepo(dir, resolved);
    // Everything below validates a landing this process may have ADOPTED
    // rather than created. The path is fully predictable — the project hash
    // is a pure function of the root — and 0700 does not exclude the user's
    // own other processes, so "it exists already" is not evidence that this
    // tool made it. The landing is where relocation puts artifacts precisely
    // BECAUSE they must stay private, so adoption is validated, not assumed.
    //
    // Validation walks EVERY component this method creates, not just the
    // leaf. `mkdirSync(…, { recursive: true })` follows symlinks in every
    // component above the final one, and `lstat` refuses to follow only the
    // final one — so a leaf-only check cannot see a redirected parent. With
    // `audits` planted as a symlink (one `ln -s`, no race: `~/.qwen` exists
    // long before `audits` does), the leaf is created inside the planter's
    // directory, reports as a perfectly real directory, and every artifact
    // written "into the landing" lands wherever the link points. Binding
    // writes to "this root" later cannot help if the root itself moved.
    //
    // QWEN_HOME itself is deliberately NOT validated here: it is the user's
    // own configured location, not a path this method invents. It is created
    // recursively when missing — matching every other writer under it — and
    // only `audits` and the project leaf below are validated components.
    //
    // 日本語
    // 以下ではこのプロセスが作成した可能性も、既存の場所を採用した可能性もある保存先を検証する。
    // パスは完全に予測できる。プロジェクトのハッシュはルートだけから決まり、
    // 0700 でも利用者の他のプロセスを排除できない。既存の保存先があるだけでは、
    // このツールが作った証拠にならない。成果物を移すのは、
    // 内容を非公開に保つことが必要だからである。
    // 既存の場所をそのまま信用せず、採用前に検証する。
    //
    // このメソッドが作るすべてのパス構成要素を検証し、
    // 末端だけを見ない。`mkdirSync(…, { recursive: true })` は末端より上にある
    // シンボリックリンクをすべてたどり、`lstat` がたどらないのは末端だけ。
    // 末端だけの検査では、親の参照先が変わったことを検出できない。
    // `audits` が先にシンボリックリンクとして置かれていると、末端のディレクトリは
    // リンクを設置した側の場所に作られる。`~/.qwen` は `audits` よりずっと先に存在するため、
    // 競合がなくても起こり得る。末端自体は正規のディレクトリとして見え、
    // 成果物を保存先に書くつもりでも、すべてリンク先に書かれる。
    // ルート自体の参照先が変わっていれば、後で書き込みをそのルートに限定しても防げない。
    //
    // QWEN_HOME 自体はここでは意図的に検証しない。
    // このメソッドが決めたパスではなく、ユーザー自身が設定した場所である。
    // 下に書くほかの処理と同様に、なければ再帰的に作る。
    // 構成要素として検証するのは、以下の `audits` とプロジェクトの末端だけ。
    try {
      fs.mkdirSync(baseDir, { recursive: true });
    } catch (err) {
      // A dangling symlink, symlink loop, or symlink-to-file as the tail
      // fails resolution here, before any adoption check can own the state;
      // classify it like every other refusal this method owns.
      //
      // 日本語
      // パスの末尾が切れたシンボリックリンク、循環するリンク、またはファイルへのリンクの場合は、
      // 既存の場所を採用できるかの検査より前に、この解決処理で失敗する。
      // このメソッドが扱うほかの拒否と同様に分類する。
      throw new FatalConfigError(
        `audit: the QWEN_HOME base ${baseDir} could not be created as a ` +
          `directory (${(err as Error).message}) — remove what stands at ` +
          `that path and re-run.`,
      );
    }
    // Re-check now that the base exists: the check above resolves through
    // the deepest EXISTING ancestor, so a not-yet-existing QWEN_HOME passed
    // it, and a same-UID process can plant that tail as a symlink into the
    // audited repository between the check and this mkdir — which
    // mkdirSync(recursive) then follows.
    //
    // 日本語
    // 基準ディレクトリが存在するようになった段階で再確認する。上の確認では
    // 最も深い既存の祖先まで解決するため、未作成の QWEN_HOME でも通過する。
    // 確認から mkdir までの間に、同じ UID のプロセスがその末尾を監査対象リポジトリへの
    // シンボリックリンクにすり替えると、
    // 再帰的な mkdirSync はリンクをたどってしまう。
    Storage.assertAuditLandingIsOutsideRepo(dir, resolved);
    const auditsDir = Storage.adoptDirectory(
      path.join(baseDir, 'audits'),
      'the audit artifact directory',
    );
    Storage.adoptDirectory(dir, 'the fallback landing');
    Storage.assertAuditLandingIsClean(dir);
    // Every check above ran BEFORE the component it guards existed, so a
    // same-UID swap landing in a window between checks passes the check that
    // already ran. Re-validate with everything in place: re-adoption
    // lstat-refuses a swapped `audits` or leaf, the content re-check refuses
    // a child planted after the first snapshot, and the containment re-check
    // catches a swapped ancestor the lstats cannot see — failing closed when
    // the swap makes resolution itself impossible. The re-walk narrows the
    // race but cannot close the tail of a path-returning API: the artifact
    // writes must themselves stay contained in the returned root.
    //
    // 日本語
    // 上の検査はどれも対象の構成要素が存在する前に実行した。
    // 同じ UID のプロセスが検査の間に差し替えれば、実行済みの検査は通過したままになる。
    // 全要素が存在する時点で改めて検証する。再採用時の lstat で
    // 入れ替わった `audits` や末端を拒否する。内容の再検査では
    // 最初のスナップショット以降に置かれた子項目を拒否し、範囲の再検査では
    // lstat が見られない祖先の差し替えを検出する。
    // 差し替えでパスの解決自体ができなくなっても、安全側に倒して拒否する。
    // 再走査は競合の余地を狭めるが、パスを返す API では末尾の競合まで解消できない。
    // 成果物の書き込み側も、返されたルート内に書き込みを限定する必要がある。
    Storage.adoptDirectory(auditsDir, 'the audit artifact directory');
    Storage.adoptDirectory(dir, 'the fallback landing');
    Storage.assertAuditLandingIsClean(dir);
    Storage.assertAuditLandingIsOutsideRepo(dir, resolved, true);
    // The content and containment re-checks above FOLLOW the guarded
    // components, so a swap landing inside either passes every lstat that
    // already ran; re-adoption runs again after them to refuse that case.
    //
    // 日本語
    // 上の内容と範囲の再検査は、検査対象の構成要素のリンクをたどる。
    // その最中に差し替わると、すでに実行した lstat は通過したままになる。
    // 両方の再検査の後で、既存の構成要素を使えるかもう一度確認して拒否する。
    Storage.adoptDirectory(auditsDir, 'the audit artifact directory');
    Storage.adoptDirectory(dir, 'the fallback landing');
    return dir;
  }

  /**
   * Create one path component and return it only if what is there now is a
   * real directory (not a symlink). On POSIX a pre-existing component is
   * tightened to 0700; ownership itself is not checked.
   *
   * Non-recursive on purpose: `recursive: true` would silently walk (and
   * follow) anything already standing in the path. Creating exactly one
   * component at a time is what makes each component checkable.
   *
   * 日本語
   * パスの構成要素を一つ作り、そこがシンボリックリンクではない実ディレクトリの場合だけ返す。POSIX では既存の要素を 0700 に制限するが、所有者は検証しない。
   * 意図的に再帰作成を使わない。`recursive: true` は経路上に既存のものがあれば知らないまま通過し、リンクもたどる。構成要素を一つずつ作れば、各要素を検査できる。
   */
  private static adoptDirectory(dir: string, what: string): string {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (err) {
      // EEXIST is the adoption case the checks below exist for. Anything
      // else (a missing parent, a permission error) surfaces as itself.
      //
      // 日本語
      // EEXIST は既存の要素を採用するケースであり、下の検査で扱う。
      // 親がない場合や権限エラーなど、ほかの失敗はそのまま報告する。
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory()) {
      throw new FatalConfigError(
        `audit: ${what} ${dir} is not a directory (it may be a symlink ` +
          `planted ahead of the run) — remove it and re-run.`,
      );
    }
    // mkdirSync's mode applies only to directories it CREATES, so a
    // pre-existing component keeps whatever mode it was given. Normalize the
    // FULL mode, not just group/other: a missing owner-read bit (e.g. 0300)
    // is just as planted — listing needs r while creating entries needs only
    // w+x, so it would blind the content check below while writes still
    // succeed. Windows reports a mode that carries no POSIX bits and chmod
    // there is a no-op, so a pre-existing component keeps whatever DACL it
    // had — Node exposes no portable ACL enforcement.
    //
    // 日本語
    // mkdirSync のモードは、この呼び出しが作成したディレクトリだけに適用する。
    // 既存の要素には以前のモードが残る。グループとその他だけでなく、
    // モード全体を正規化する。所有者の読み取り権限を欠く 0300 なども、
    // 意図的な設定の可能性がある。内容の列挙には r が必要だが、
    // 項目の作成には w と x だけで足りるので、下の検査だけが失敗し、書き込みは通る。
    // Windows が返すモードには POSIX のビットがなく、chmod も何もしない。
    // 既存要素の DACL はそのままになる。
    // Node には移植性のある ACL の強制手段がない。
    if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o700) {
      fs.chmodSync(dir, 0o700);
    }
    return dir;
  }

  /**
   * Refuse a fallback landing whose CONTENTS would redirect writes out of it.
   *
   * Validating the leaf alone is not enough: artifacts land at paths BELOW it
   * (`audit-<ts>.sidecar/sidecar.json`, the dated report), and an
   * O_NOFOLLOW open only ever guards the final component. A planted symlink
   * child is therefore a complete escape — `mkdirSync` happily treats a
   * symlink-to-directory as the directory, and every artifact written
   * "inside" the landing lands wherever the link points, while the leaf
   * itself stays a perfectly valid directory that re-validation passes.
   * A hardlinked regular file is the same story for reads: an existing name
   * reopened with O_TRUNC writes into the planter's inode.
   *
   * Directory children are validated recursively: a planted real
   * subdirectory holding a symlinked file is the same escape. Entries that
   * are neither regular files nor directories (a FIFO, socket, or device)
   * are refused outright: opening one for the report would block, or stream
   * the content to whoever holds the other end.
   *
   * The landing is REUSED across runs (the report and its sidecar are the
   * durable artifacts), so this cannot refuse a non-empty landing — only
   * entries that are not what a previous run of this tool would have left.
   *
   * 日本語
   * 保存先の内容によって外部へ書き込みが転送される場合は、代替保存先を拒否する。
   * 成果物は末端より下にあるパス（`audit-<ts>.sidecar/sidecar.json` や日付付きレポート）へ書くので、末端の検証だけでは足りない。O_NOFOLLOW で開いても、そのパスの最後の要素しか保護できない。子がディレクトリへのシンボリックリンクなら、mkdirSync はディレクトリとして扱い、成果物はリンクが指す外部の場所に書き込まれる。末端自体は正しいディレクトリなので再検査にも通る。既存名にハードリンクした通常ファイルでも同様の問題があり、O_TRUNC で開くとリンク先と同じ inode に書く。
   * 実ディレクトリの中にシンボリックリンクがある場合も同じなので、子ディレクトリを再帰的に検証する。FIFO、ソケット、デバイスなど、通常ファイルでもディレクトリでもないものは拒否する。レポート用に開くと処理が止まったり、相手側を開いているプロセスへ内容が流れたりし得る。
   * レポートと補助ファイルは成果物として残すため、実行をまたいで同じ保存先を再利用する。単に空でないことを理由に拒否せず、過去の実行が残すはずのない項目だけを拒否する。
   */
  private static assertAuditLandingIsClean(dir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      // Fail closed: an unlistable landing cannot be validated, and
      // unreadable does NOT imply unwritable — listing needs r while
      // creating entries needs only w+x.
      //
      // 日本語
      // 安全側に倒して拒否する。内容を列挙できない保存先は検証できないが、
      // 読めないことが書けないことを意味するわけではない。
      // 列挙には r が必要だが、項目の作成には w と x だけで足りる。
      throw new FatalConfigError(
        `audit: the fallback landing ${dir} could not be listed for ` +
          `validation (${(err as Error).message}) — remove it and re-run.`,
      );
    }
    for (const entry of entries) {
      // The dirent type is a snapshot from the readdir above, and the
      // landing is reused across runs with predictable entry names: a
      // same-UID process can swap what a typed dirent names between the
      // snapshot and this loop reaching it. Lstat every entry fresh and
      // drive every arm — type AND nlink — from that one stat.
      //
      // 日本語
      // Dirent の種類は上の readdir で取得した時点の情報である。
      // 保存先は名前を予測できる状態で実行をまたいで再利用する。
      // 同じ UID のプロセスは、取得時からループで処理するまでに
      // その名前の項目を入れ替えられる。各項目の lstat を取り直し、
      // 種類と nlink を含むすべての分岐を、その一度の情報に基づいて選ぶ。
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(path.join(dir, entry.name));
      } catch {
        continue; // vanished between readdir and lstat（readdir と lstat の間に消えた。）
      }
      if (stat.isSymbolicLink()) {
        throw new FatalConfigError(
          `audit: the fallback landing ${dir} contains a symlink ` +
            `(${entry.name}) — artifacts written under it would land outside ` +
            `the landing. Remove it and re-run.`,
        );
      }
      if (stat.isDirectory()) {
        // Artifacts nest BELOW the leaf, so a directory child is validated
        // like the leaf itself — a planted real subdirectory holding a
        // symlinked file is the same escape.
        //
        // 日本語
        // 成果物は末端より下に入れ子で保存するので、
        // 子ディレクトリも末端と同様に検査する。実ディレクトリの中に
        // シンボリックリンクを置いた場合にも、同じように範囲外へ出られる。
        Storage.assertAuditLandingIsClean(path.join(dir, entry.name));
        // The recursion re-read this path with follow semantics, so a swap
        // for a symlink-to-directory during the walk validated the target.
        //
        // 日本語
        // 再帰処理はリンクをたどる方法でパスを再読するため、走査中に
        // ディレクトリへのリンクへ差し替えると、リンク先を検証してしまう。
        let childStat: fs.Stats;
        try {
          childStat = fs.lstatSync(path.join(dir, entry.name));
        } catch {
          continue; // vanished during the walk — nothing left to validate（走査中に消えたので、検証する対象は残っていない。）
        }
        if (!childStat.isDirectory()) {
          throw new FatalConfigError(
            `audit: the fallback landing ${dir} contains a symlink ` +
              `(${entry.name}) — artifacts written under it would land ` +
              `outside the landing. Remove it and re-run.`,
          );
        }
        continue;
      }
      if (!stat.isFile()) {
        throw new FatalConfigError(
          `audit: the fallback landing ${dir} contains a special file ` +
            `(${entry.name}) — a write to it would block or be captured by ` +
            `whoever holds the other end. Remove it and re-run.`,
        );
      }
      // A hardlink twin proves another name for the same inode exists
      // somewhere this check can never see.
      //
      // 日本語
      // 別のハードリンクがあることは、この検査では見つけられない場所にも、
      // 同じ inode を指す名前があると示している。
      if (stat.nlink > 1) {
        throw new FatalConfigError(
          `audit: the fallback landing ${dir} contains a hardlinked file ` +
            `(${entry.name}) — a write to it would also write through its ` +
            `twin. Remove it and re-run.`,
        );
      }
    }
  }

  /**
   * Refuse a fallback landing that resolves inside the audited repository.
   * A resolution failure (a non-directory component, a symlink loop, an
   * unreadable ancestor) falls through at the pre-adoption sites: such a
   * path cannot resolve to a usable landing, and the adoption checks that
   * still run afterwards own that state with the actionable message. At the
   * final site nothing runs afterwards, so the same failure fails closed
   * instead of returning an unvalidated landing.
   *
   * 日本語
   * 監査対象のリポジトリ内に解決される代替保存先は拒否する。ディレクトリでない構成要素、リンクの循環、読めない祖先などでパスを解決できない場合、既存の場所を使う前の検査では後続の処理へ進む。そのようなパスを有効な保存先として解決することはできず、後続の採用時の検査が対処方法の分かるメッセージを出す。最後の検査には後続処理がないので、同じ失敗は安全側に倒し、未検証の保存先を返さず拒否する。
   */
  private static assertAuditLandingIsOutsideRepo(
    dir: string,
    resolvedProjectRoot: string,
    finalCheck = false,
  ): void {
    let contained = false;
    try {
      contained = Storage.isPathWithinDirectory(dir, resolvedProjectRoot);
    } catch (err) {
      if (finalCheck) {
        throw new FatalConfigError(
          `audit: the fallback landing ${dir} could not be validated as ` +
            `outside the audited project root (${(err as Error).message}) — ` +
            `remove it and re-run.`,
        );
      }
      // Unresolvable: the adoption checks own this state (see above).
      //
      // 日本語
      // 解決できない場合は、既存の場所を使う際の検査が処理する。上の説明を参照。
    }
    if (contained) {
      throw new FatalConfigError(
        `audit: the fallback landing ${dir} resolves inside the audited ` +
          `project root — point QWEN_HOME outside the repository and re-run.`,
      );
    }
  }

  getQwenDir(): string {
    return path.join(this.targetDir, QWEN_DIR);
  }

  getRuntimeBaseDir(): string {
    return this.runtimeBaseDir;
  }

  getProjectDir(): string {
    const projectId = sanitizeCwd(this.getProjectRoot());
    const projectsDir = path.join(this.runtimeBaseDir, PROJECT_DIR_NAME);
    return path.join(projectsDir, projectId);
  }

  getProjectTempDir(): string {
    const hash = getProjectHash(this.getProjectRoot());
    const tempDir = path.join(this.runtimeBaseDir, TMP_DIR_NAME);
    const targetDir = path.join(tempDir, hash);
    return targetDir;
  }

  getToolResultsDir(): string {
    return path.join(this.getProjectTempDir(), 'tool-results');
  }

  ensureProjectTempDirExists(): void {
    fs.mkdirSync(this.getProjectTempDir(), { recursive: true });
  }

  static getOAuthCredsPath(): string {
    return path.join(Storage.getGlobalQwenDir(), OAUTH_FILE);
  }

  getProjectRoot(): string {
    return this.targetDir;
  }

  getWorkspaceSettingsPath(): string {
    return path.join(this.getQwenDir(), 'settings.json');
  }

  getProjectCommandsDir(): string {
    return path.join(this.getQwenDir(), 'commands');
  }

  /**
   * Project-level saved-workflow scripts directory: `<targetDir>/.qwen/workflows`.
   * Saved workflow scripts (`<name>.js`) here are surfaced as slash commands
   * and resolvable by `workflow('<name>')` from inside a running workflow.
   *
   * 日本語
   * プロジェクトに保存したワークフロースクリプトのディレクトリ `<targetDir>/.qwen/workflows`。ここにある `<name>.js` はスラッシュコマンドとして表示され、実行中のワークフローの `workflow('<name>')` からも解決できる。
   */
  getProjectWorkflowsDir(): string {
    return path.join(this.getQwenDir(), 'workflows');
  }

  /**
   * User-level saved-workflow scripts directory: `~/.qwen/workflows`. User
   * scope is lower-precedence than project scope when the same `<name>.js`
   * exists in both.
   *
   * 日本語
   * ユーザーが保存したワークフロースクリプトのディレクトリ `~/.qwen/workflows`。同じ `<name>.js` がプロジェクトにもあれば、プロジェクト側を優先する。
   */
  static getUserWorkflowsDir(): string {
    return path.join(Storage.getGlobalQwenDir(), 'workflows');
  }

  /**
   * Per-run workflow artifact directory: `<projectDir>/workflows`. Holds
   * completed-run snapshot JSON files (`<runId>.json`) for the `/workflows`
   * recent list, and per-run resume journals (`<runId>/journal.jsonl`).
   *
   * 日本語
   * ワークフローの実行成果物のディレクトリ `<projectDir>/workflows`。`/workflows` の履歴一覧に使う実行完了時のスナップショット JSON（`<runId>.json`）と、再開に使う実行別のジャーナル（`<runId>/journal.jsonl`）を保存する。
   */
  getWorkflowRunsDir(): string {
    return path.join(this.getProjectDir(), 'workflows');
  }

  /**
   * Generated-workflow scripts directory: `<projectDir>/workflows/generated`.
   * A trusted root for `Workflow({scriptPath})` / `workflow({scriptPath})`
   * that is NOT a saved-workflow scope: scripts here are never listed as
   * `/<name>` slash commands and cannot be reached by `workflow('<name>')`.
   * It exists for tooling that emits a script for one run (a CLI subcommand
   * generating a fan-out for the model to dispatch) — such a script has no
   * business in the user's command namespace, and the runtime dir keeps it
   * out of the project tree. Layout below the root is the writer's; the
   * loader trusts the whole subtree. A subprocess reaches it as
   * `$QWEN_CODE_PROJECT_DIR/workflows/generated`.
   *
   * 日本語
   * 生成したワークフロースクリプトのディレクトリ `<projectDir>/workflows/generated`。`Workflow({scriptPath})` や `workflow({scriptPath})` の信頼済みルートだが、保存済みワークフローのスコープには含まれない。ここにあるスクリプトは `/<name>` として一覧に出ず、`workflow('<name>')` からも呼び出せない。一回の実行用スクリプトを出力するツール（モデルに並列処理を任せる目的で生成する CLI サブコマンドなど）のための場所。利用者のコマンド名の空間から外し、ランタイムディレクトリに保存することでプロジェクトツリーにも置かない。ルート配下の構成は書き込み側が決め、読み込み側はサブツリー全体を信頼する。子プロセスからは `$QWEN_CODE_PROJECT_DIR/workflows/generated` で参照できる。
   */
  getGeneratedWorkflowsDir(): string {
    return path.join(this.getWorkflowRunsDir(), 'generated');
  }

  /**
   * Where an inline `Workflow({script})` run persists its script:
   * `<generated>/inline/<runId>.js`. Inside the generated root because that
   * root is already a trusted `{scriptPath}` source and is never resolvable
   * by name, so the persisted copy is re-runnable (and editable before a
   * resume) without entering the user's command namespace. The `inline/`
   * subdirectory keeps model-authored scripts apart from the one-run scripts
   * other tooling emits into the same root.
   *
   * 日本語
   * インラインの `Workflow({script})` がスクリプトを永続化する場所は `<generated>/inline/<runId>.js`。生成用のルートは、名前では解決できない信頼済みの `{scriptPath}` の読み取り元なので、利用者のコマンド名の空間に加えず、保存したコピーを再実行できる。再開前に編集することもできる。`inline/` サブディレクトリにより、モデルが書いたスクリプトと、ほかのツールが同じルートに出力する一回限りのスクリプトを分ける。
   */
  getInlineWorkflowScriptPath(runId: string): string {
    return path.join(this.getGeneratedWorkflowsDir(), 'inline', `${runId}.js`);
  }

  /**
   * Path to the persisted snapshot of a completed workflow run.
   *
   * 日本語
   * 完了したワークフローの永続化済みスナップショットのパス。
   */
  getWorkflowRunSnapshotPath(runId: string): string {
    return path.join(this.getWorkflowRunsDir(), `${runId}.json`);
  }

  /**
   * Path to the resume journal for an in-progress / resumable workflow run.
   *
   * 日本語
   * 実行中または再開可能なワークフローの、再開用ジャーナルへのパス。
   */
  getWorkflowRunJournalPath(runId: string): string {
    return path.join(this.getWorkflowRunsDir(), runId, 'journal.jsonl');
  }

  /**
   * Path to the runtime-status sidecar JSON for this session.
   *
   * Co-located with the per-session chat log under
   * `<projectDir>/chats/<sessionId>.runtime.json` so external observers
   * (terminal multiplexers, IDE integrations, status daemons) can scan
   * the same directory used for chat history to find live sessions.
   *
   * 日本語
   * このセッションのランタイム状態を記録する補助 JSON ファイルへのパス。
   * セッション別のチャットログと同じ `<projectDir>/chats/` に `<sessionId>.runtime.json` として置く。ターミナルマルチプレクサー、IDE 連携、状態デーモンなどの外部プログラムは、チャット履歴のディレクトリを走査して実行中のセッションを見つけられる。
   */
  getRuntimeStatusPath(sessionId: string): string {
    return path.join(
      this.getProjectDir(),
      'chats',
      `${sessionId}.runtime.json`,
    );
  }

  getProjectTempCheckpointsDir(): string {
    return path.join(this.getProjectTempDir(), 'checkpoints');
  }

  getExtensionsDir(): string {
    return path.join(this.getQwenDir(), 'extensions');
  }

  getExtensionsConfigPath(): string {
    return path.join(this.getExtensionsDir(), 'qwen-extension.json');
  }

  getUserSkillsDirs(): string[] {
    const homeDir = os.homedir() || os.tmpdir();
    return SKILL_PROVIDER_CONFIG_DIRS.map((dir) =>
      dir === QWEN_DIR
        ? path.join(Storage.getGlobalQwenDir(), 'skills')
        : path.join(homeDir, dir, 'skills'),
    );
  }

  /**
   * Returns the user-level extensions directory (~/.qwen/extensions/).
   * Extensions installed at user scope are stored here, as opposed to
   * project-level extensions which live in <project>/.qwen/extensions/.
   *
   * 日本語
   * ユーザースコープの拡張機能のディレクトリ（~/.qwen/extensions/）を返す。ユーザースコープの拡張機能はここに置き、プロジェクトスコープの拡張機能は <project>/.qwen/extensions/ に置く。
   */
  static getUserExtensionsDir(): string {
    return path.join(Storage.getGlobalQwenDir(), 'extensions');
  }

  getHistoryFilePath(): string {
    return path.join(this.getProjectTempDir(), 'shell_history');
  }
}
