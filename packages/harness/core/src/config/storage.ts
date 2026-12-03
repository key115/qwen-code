/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { BRAND_NAME } from './brand.js';
import { resolveGitRepositoryLayout } from '../utils/gitUtils.js';
import { stripBOM } from '../utils/stripBom.js';
import { computeIsolatedTaskOutputDir } from '../utils/task/diskOutput.js';
import {
  CONFIG_DIR,
  getConfigHomeDir,
  homedir,
  isSubpath,
  resolveToRealPath,
  normalizePath,
  sanitizePath,
} from '../utils/paths.js';

// 【補足】このファイルの役割: CLI が読み書きするファイル・ディレクトリのパスを一元管理する
// Storage クラスと、ローカル専用ファイルをグローバル gitignore に登録する関数。
// パスは大きく 3 種類:
// 1. グローバル（ユーザー単位）: `~/.qwen/` 配下（settings.json, skills, agents, tmp など）。static メソッド
// 2. プロジェクト内: `<プロジェクト>/.qwen/` や `<プロジェクト>/.agents/` 配下。インスタンスメソッド
// 3. プロジェクト別の一時/状態領域: `~/.qwen/tmp/<プロジェクトID>/` や `~/.qwen/projects/<プロジェクトID>/`
// プロジェクト ID は sanitizePath() で絶対パスの英数字以外を `-` に置き換えたもの
// （例: `/home/u/app` → `-home-u-app`）。
// Storage は packages/harness/core/src/config/config.ts の Config が保持するほか、
// CLI 側（packages/harness/cli/src/ui/hooks/useShellHistory.ts など）でも直接生成される。
// `.qwen` の部分は CONFIG_DIR / getConfigHomeDir() で製品ごとに変わり得る。

export const OAUTH_FILE = 'oauth_creds.json';
const TMP_DIR_NAME = 'tmp';
const BIN_DIR_NAME = 'bin';
const AGENTS_DIR_NAME = '.agents';

// 【補足】フィールドの意味:
// - targetDir: プロジェクトルート（作業ディレクトリ）
// - sessionId: 指定されると plans/tasks/tool-results をセッション別サブディレクトリに分ける
// - projectIdentifier: 一時ディレクトリ用のプロジェクト ID（initialize() 後に確定）
// - projectMemoryIdentifier: 自動メモリ用の ID。git worktree 間で共有するためリポジトリ単位で決まる
// - initPromise: initialize() の多重実行を防ぐため、初回の Promise をキャッシュする
export class Storage {
  private readonly targetDir: string;
  private readonly sessionId: string | undefined;
  private projectIdentifier: string | undefined;
  private projectMemoryIdentifier: string | undefined;
  private linkedWorktree = false;
  private initPromise: Promise<void> | undefined;
  private customPlansDir: string | undefined;

  constructor(targetDir: string, sessionId?: string) {
    this.targetDir = targetDir;
    this.sessionId = sessionId;
  }

  setCustomPlansDir(dir: string | undefined): void {
    this.customPlansDir = dir;
  }

  static getGlobalConfigDir(): string {
    return getConfigHomeDir();
  }

  static getGlobalAgentsDir(): string {
    const homeDir = homedir();
    if (!homeDir) {
      return '';
    }
    return path.join(homeDir, AGENTS_DIR_NAME);
  }

  static getMcpOAuthTokensPath(): string {
    return path.join(Storage.getGlobalConfigDir(), 'mcp-oauth-tokens.json');
  }

  static getGlobalSettingsPath(): string {
    return path.join(Storage.getGlobalConfigDir(), 'settings.json');
  }

  static getUserCommandsDir(): string {
    return path.join(Storage.getGlobalConfigDir(), 'commands');
  }

  static getUserSkillsDir(): string {
    return path.join(Storage.getGlobalConfigDir(), 'skills');
  }

  static getUserAgentSkillsDir(): string {
    return path.join(Storage.getGlobalAgentsDir(), 'skills');
  }

  static getGlobalMemoryFilePath(): string {
    return path.join(Storage.getGlobalConfigDir(), 'memory.md');
  }

  static getUserPoliciesDir(): string {
    return path.join(Storage.getGlobalConfigDir(), 'policies');
  }

  static getUserKeybindingsPath(): string {
    return path.join(Storage.getGlobalConfigDir(), 'keybindings.json');
  }

  static getUserAgentsDir(): string {
    return path.join(Storage.getGlobalConfigDir(), 'agents');
  }

  static getGlobalTempDir(): string {
    return path.join(Storage.getGlobalConfigDir(), TMP_DIR_NAME);
  }

  static getGlobalBinDir(): string {
    return path.join(Storage.getGlobalTempDir(), BIN_DIR_NAME);
  }

  getConfigDir(): string {
    return path.join(this.targetDir, CONFIG_DIR);
  }

  getAgentsDir(): string {
    return path.join(this.targetDir, AGENTS_DIR_NAME);
  }

  /**
   * Checks if the current workspace storage location is the same as the global/user storage location.
   * This handles symlinks and platform-specific path normalization.
   *
   * 日本語
   * 現在のワークスペースの保存場所が、グローバル（ユーザー）の保存場所と同じかを確認する。
   * シンボリックリンクやプラットフォーム固有のパス正規化も考慮する。
   * 【補足】ホームディレクトリで CLI を起動した場合、`~/.qwen` がプロジェクト設定と
   * ユーザー設定の両方を兼ねてしまうため、二重読み込みなどを避ける判定に使う。
   */
  isWorkspaceHomeDir(): boolean {
    return (
      normalizePath(resolveToRealPath(this.targetDir)) ===
      normalizePath(resolveToRealPath(homedir()))
    );
  }

  getProjectTempDir(): string {
    const identifier = this.getProjectIdentifier();
    const tempDir = Storage.getGlobalTempDir();
    return path.join(tempDir, identifier);
  }

  /** 任意项目根对应的临时目录，供未初始化 Storage 的跨项目清理使用。 */
  // 日本語: 任意のプロジェクトルートに対応する一時ディレクトリを返す。初期化していない Storage でも
  // 使えるよう static にしてあり、プロジェクトをまたいだ後片付けで使う
  // （例: packages/harness/cli/src/acp/acpServer.ts）。
  static getProjectTempDirForProjectRoot(projectRoot: string): string {
    return path.join(Storage.getGlobalTempDir(), sanitizePath(projectRoot));
  }

  ensureProjectTempDirExists(): void {
    fs.mkdirSync(this.getProjectTempDir(), { recursive: true });
  }

  static getOAuthCredsPath(): string {
    return path.join(Storage.getGlobalConfigDir(), OAUTH_FILE);
  }

  getProjectRoot(): string {
    return this.targetDir;
  }

  // 【補足】initialize() 前に呼ぶと例外。プロジェクト一時ディレクトリ系のメソッドは
  // すべてこれを経由するので、初期化忘れをすぐ検出できる。
  private getProjectIdentifier(): string {
    if (!this.projectIdentifier) {
      throw new Error('Storage must be initialized before use');
    }
    return this.projectIdentifier;
  }

  /**
   * Initializes checkout-local storage and resolves the repository-wide
   * identity used by project auto-memory.
   *
   * 日本語
   * チェックアウト（作業ツリー）ごとのストレージを初期化し、プロジェクトの自動メモリ
   * （auto-memory）が使う「リポジトリ全体で共通の識別子」を解決する。
   *
   * 【補足】処理の流れ:
   * 1. 既に初期化中/済みなら同じ Promise を返す（複数箇所から同時に呼ばれても 1 回だけ実行）
   * 2. git リポジトリ構成を調べ、プロジェクト ID は作業ディレクトリのパスから作る
   * 3. git 管理下なら、linked worktree かどうかを記録し、メモリ用 ID は
   *    リポジトリ共通ディレクトリ（commonDir）から作る
   * これにより、同じリポジトリの別 worktree で作業してもメモリを共有できる。
   * `(async () => { ... })()` は即時実行の async 関数で、その Promise を保持している。
   */
  async initialize(): Promise<void> {
    if (this.initPromise) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      const projectRoot = this.getProjectRoot();
      const repository = await resolveGitRepositoryLayout(projectRoot);
      this.projectIdentifier = sanitizePath(projectRoot);
      if (repository) {
        this.linkedWorktree = repository.isWorktree;
        // Keep the existing main checkout's memory directory for ordinary
        // clones. For bare or separate Git directories, the common directory
        // itself identifies the repository across all of its worktrees.
        // 通常の clone では、既存のメインチェックアウトのメモリディレクトリをそのまま使う。
        // bare リポジトリや Git ディレクトリを分離した構成では、共通ディレクトリ自体が
        // すべての worktree にまたがってリポジトリを識別する。
        // 【補足】例: commonDir が `/repo/.git` ならメモリ ID は `/repo` から作る（従来と同じ ID）。
        // commonDir が `/srv/repo.git` のような bare 構成ならそのパス自体から作る。
        const memoryRoot =
          path.basename(repository.commonDir) === '.git'
            ? path.dirname(repository.commonDir)
            : repository.commonDir;
        this.projectMemoryIdentifier = sanitizePath(memoryRoot);
      }
    })();

    return this.initPromise;
  }

  isLinkedWorktree(): boolean {
    return this.linkedWorktree;
  }

  getProjectMemoryDir(): string {
    return this.getProjectMemoryTempDir();
  }

  getProjectMemoryTempDir(): string {
    return this.resolveProjectMemoryDir(
      this.projectMemoryIdentifier ?? this.getProjectIdentifier(),
    );
  }

  // 【補足】初期化前なら例外を投げずに undefined を返す版。
  getInitializedProjectMemoryDir(): string | undefined {
    return this.projectIdentifier ? this.getProjectMemoryTempDir() : undefined;
  }

  // 【補足】旧方式（作業ディレクトリ単位の ID）のメモリディレクトリ。新方式（リポジトリ単位）と
  // ID が異なる場合だけ返す。packages/harness/core/src/memory/structured-memory-store.ts が
  // 旧ディレクトリのメモリを引き継ぐ（移行する）ために使う。
  getLegacyProjectMemoryDir(): string | undefined {
    if (
      this.projectIdentifier &&
      this.projectMemoryIdentifier &&
      this.projectIdentifier !== this.projectMemoryIdentifier
    ) {
      return this.resolveProjectMemoryDir(this.projectIdentifier);
    }
    return undefined;
  }

  private resolveProjectMemoryDir(identifier: string): string {
    return path.join(
      Storage.getGlobalConfigDir(),
      'projects',
      identifier,
      'memory',
    );
  }

  getProjectSkillsMemoryDir(): string {
    return path.join(this.getProjectMemoryTempDir(), 'skills');
  }

  /**
   * Project-scoped state root: `<globalConfigDir>/projects/<projectId>`.
   *
   * Static (and synchronously derived from the project root) because callers
   * such as Config.getGoalManager() run synchronously during startup, before
   * Storage.initialize() has necessarily resolved the project identifier. The
   * identifier uses the same `sanitizePath` rule as initialize(), so both
   * resolve to the same project directory.
   *
   * 日本語
   * プロジェクト単位の状態ディレクトリのルート: `<globalConfigDir>/projects/<projectId>`。
   *
   * static かつプロジェクトルートから同期的に導出するのは、Config.getGoalManager() のような
   * 呼び出し元が起動中に同期的に実行され、その時点で Storage.initialize() がプロジェクト識別子を
   * 解決し終えているとは限らないため。識別子には initialize() と同じ `sanitizePath` の規則を
   * 使うので、どちらも同じプロジェクトディレクトリに解決される。
   *
   * @param projectRoot Project root; defaults to the current working directory. （プロジェクトルート。省略時はカレントディレクトリ）
   */
  static getProjectStateDir(projectRoot?: string): string {
    const identifier = sanitizePath(projectRoot ?? process.cwd());
    return path.join(Storage.getGlobalConfigDir(), 'projects', identifier);
  }

  getWorkspaceSettingsPath(): string {
    return path.join(this.getConfigDir(), 'settings.json');
  }

  getWorkspaceLocalSettingsPath(): string {
    return path.join(this.getConfigDir(), 'settings.local.json');
  }

  getProjectCommandsDir(): string {
    return path.join(this.getConfigDir(), 'commands');
  }

  getProjectSkillsDir(): string {
    return path.join(this.getConfigDir(), 'skills');
  }

  getProjectAgentSkillsDir(): string {
    return path.join(this.getAgentsDir(), 'skills');
  }

  getProjectAgentsDir(): string {
    return path.join(this.getConfigDir(), 'agents');
  }

  getProjectTempLogsDir(): string {
    return path.join(this.getProjectTempDir(), 'logs');
  }

  getProjectTempPlansDir(): string {
    if (this.sessionId) {
      return path.join(this.getProjectTempDir(), this.sessionId, 'plans');
    }
    return path.join(this.getProjectTempDir(), 'plans');
  }

  // 【補足】プラン（plan モードで作る計画ファイル）の保存先を返す。
  // 設定でカスタムディレクトリが指定されていれば、プロジェクトルート基準で解決し、
  // シンボリックリンクを実体に解決したうえでプロジェクト外を指していないか検査する
  // （`../../etc` などでプロジェクト外に書き込ませないためのセキュリティチェック）。外なら例外。
  getPlansDir(): string {
    if (this.customPlansDir) {
      const resolvedPath = path.resolve(
        this.getProjectRoot(),
        this.customPlansDir,
      );
      const realProjectRoot = resolveToRealPath(this.getProjectRoot());
      const realResolvedPath = resolveToRealPath(resolvedPath);

      if (!isSubpath(realProjectRoot, realResolvedPath)) {
        throw new Error(
          `Custom plans directory '${this.customPlansDir}' resolves to '${realResolvedPath}', which is outside the project root '${realProjectRoot}'.`,
        );
      }

      return resolvedPath;
    }
    // Default: global shared plans directory (~/${CONFIG_DIR}/plans).
    // All sessions share this directory; files are distinguished by wordSlug
    // (e.g. tender-juggling-karp.md). This mirrors the ~/.claude/plans design.
    // 既定: グローバルで共有するプランディレクトリ（~/${CONFIG_DIR}/plans）。
    // すべてのセッションがこのディレクトリを共有し、ファイルは wordSlug
    // （例: tender-juggling-karp.md）で区別する。~/.claude/plans の設計にならっている。
    return path.join(Storage.getGlobalConfigDir(), 'plans');
  }

  getProjectTempTasksDir(): string {
    if (this.sessionId) {
      return path.join(this.getProjectTempDir(), this.sessionId, 'tasks');
    }
    return path.join(this.getProjectTempDir(), 'tasks');
  }

  /**
   * Spill directory for oversized MCP tool output. Must stay under the project
   * temp dir: tool path validation only allows workspace directories plus that
   * dir, so a system-tmpdir path would not be readable by the model.
   *
   * 日本語
   * 大きすぎる MCP ツール出力を退避（spill）するディレクトリ。プロジェクトの一時ディレクトリ配下に
   * 置く必要がある: ツールのパス検証はワークスペースのディレクトリとこのディレクトリしか許可しない
   * ため、システムの tmpdir に置くとモデルが（ファイル読み取りツールで）読めなくなる。
   * 【補足】出力が大きすぎてコンテキストに直接載せられないとき、ファイルに書き出してパスだけを
   * モデルに伝え、必要な部分を後から読ませる仕組み。
   */
  getProjectTempToolResultsDir(): string {
    if (this.sessionId) {
      return path.join(
        this.getProjectTempDir(),
        this.sessionId,
        'tool-results',
      );
    }
    return path.join(this.getProjectTempDir(), 'tool-results');
  }

  /**
   * Returns an isolated tasks directory under the system tmpdir.
   * This prevents grep self-chasing by placing .output files outside ~/.qwen/.
   *
   * 日本語
   * システムの tmpdir 配下にある、隔離されたタスク用ディレクトリを返す。
   * .output ファイルを ~/.qwen/ の外に置くことで、grep の自己追跡（self-chasing）を防ぐ。
   * 【補足】バックグラウンドタスクの出力ファイルが検索対象ディレクトリ内にあると、grep が
   * 自分自身の出力を読み込み → 出力が増え → さらに読む、という無限増殖が起きうるため。
   */
  getIsolatedTasksDir(): string {
    return computeIsolatedTaskOutputDir(
      this.getProjectIdentifier(),
      this.sessionId ?? 'default',
    );
  }

  // 【補足】プロジェクト一時ディレクトリ内の JSON ファイルを読み込んで型 T として返す
  // （ジェネリクス。Java の <T> T load(...) と同様だが、実行時の型検証はしない）。
  // ファイルが無ければ null、それ以外の I/O エラーや JSON 構文エラーはそのまま投げる。
  // stripBOM() で先頭の BOM（Windows のエディタが付けがちな不可視文字）を除いてから解析する。
  async loadProjectTempFile<T>(filePath: string): Promise<T | null> {
    const absolutePath = path.join(this.getProjectTempDir(), filePath);
    try {
      const content = await fs.promises.readFile(absolutePath, 'utf8');

      return JSON.parse(stripBOM(content)) as T;
    } catch (e) {
      // If file doesn't exist, return null
      // ファイルが存在しなければ null を返す（ENOENT = No such file or directory）
      if (
        e instanceof Error &&
        'code' in e &&
        (e as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        return null;
      }
      throw e;
    }
  }

  getExtensionsDir(): string {
    return path.join(this.getConfigDir(), 'extensions');
  }

  getExtensionsConfigPath(): string {
    return path.join(this.getExtensionsDir(), 'cli-extension.json');
  }

  getHistoryFilePath(): string {
    return path.join(this.getProjectTempDir(), 'shell_history');
  }
}

/**
 * Ensures local files (AGENTS.local.md, settings.local.json) are added to
 * the global gitignore (~/.config/git/ignore) so they are never accidentally
 * committed in any repository.
 *
 * This is a defense-in-depth measure. settings.local.json inside ${CONFIG_DIR}/
 * is typically already covered by .gitignore patterns, but AGENTS.local.md at
 * the project root is not.
 *
 * 日本語
 * ローカル専用ファイル（AGENTS.local.md, settings.local.json）をグローバル gitignore
 * （~/.config/git/ignore）に追加し、どのリポジトリでも誤ってコミットされないようにする。
 *
 * これは多層防御（defense-in-depth）の一環。${CONFIG_DIR}/ 内の settings.local.json は
 * たいてい既存の .gitignore パターンでカバーされているが、プロジェクトルートの
 * AGENTS.local.md はカバーされていない。
 *
 * 【補足】処理の流れ:
 * 1. XDG_CONFIG_HOME（未設定なら ~/.config）から git のグローバル ignore ファイルのパスを決める
 * 2. ディレクトリを作成し、既存内容を読む（無ければ空文字）
 * 3. まだ含まれていないパターンだけを、見出しコメント付きで末尾に追記する（何度呼んでも重複しない）
 * どの段階で失敗しても例外は握りつぶす（本機能は補助的なので CLI の動作を止めない）。
 * 【注意】判定は単純な部分文字列検索なので、既存内容に同じ文字列がコメント等で含まれていても追記されない。
 * 【注意: 実装との差異】説明では settings.local.json も挙げているが、追加パターンは
 * 'AGENTS.local.md' と '*.local.md' のみで、settings.local.json は含まれない。
 */
export async function ensureLocalFilesGitignored(): Promise<void> {
  const patterns = ['AGENTS.local.md', '*.local.md'];
  const xdgConfigHome =
    process.env['XDG_CONFIG_HOME'] || path.join(os.homedir(), '.config');
  const globalIgnorePath = path.join(xdgConfigHome, 'git', 'ignore');

  try {
    const ignoreDir = path.dirname(globalIgnorePath);
    await fsPromises.mkdir(ignoreDir, { recursive: true });

    let existingContent = '';
    try {
      existingContent = await fsPromises.readFile(globalIgnorePath, 'utf-8');
    } catch {
      // File doesn't exist yet, that's fine
      // ファイルがまだ無いのは問題ない
    }

    const linesToAdd = patterns.filter((p) => !existingContent.includes(p));

    if (linesToAdd.length > 0) {
      const separator =
        existingContent.endsWith('\n') || !existingContent ? '' : '\n';
      const addition = `${separator}# ${BRAND_NAME} local files (private, not committed)\n${linesToAdd.join('\n')}\n`;
      await fsPromises.appendFile(globalIgnorePath, addition);
    }
  } catch {
    // Non-fatal: if we can't write the global gitignore, just skip
    // 致命的ではない: グローバル gitignore に書き込めなければ何もせずスキップする
  }
}
