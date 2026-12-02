/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: enter_worktree ツールの定義。ユーザーが明示的に求めたときに、
// 隔離された git worktree（同じリポジトリの別作業ディレクトリ + 新ブランチ `worktree-<slug>`）を
// `worktree.root` 設定のディレクトリ（既定 `<projectRoot>/.qwen/worktrees/<slug>`）に作成し、その絶対パスを返す。
// 以後のファイル操作はモデルがそのパスを使って行う（cwd 自体は切り替えない）。
// 実処理は packages/core/src/services/gitWorktreeService.ts の GitWorktreeService に委譲し、
// セッション情報（--resume 用のサイドカー）を packages/core/src/services/worktreeSessionService.ts で保存する。
// 対になるツール: packages/core/src/tools/exit-worktree.ts（worktree の保持/削除）。

import type { ToolResult } from './tools.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { Config } from '../config/config.js';
import { ToolDisplayNames, ToolNames } from './tool-names.js';
import {
  GitWorktreeService,
  writeWorktreeSessionMarker,
} from '../services/gitWorktreeService.js';
import { writeWorktreeSession } from '../services/worktreeSessionService.js';
import {
  DEFAULT_WORKTREE_ROOT,
  isPathInsideWorktreeRoot,
  parseWorktreeRoot,
} from '../utils/worktree-root.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { raceWithAbort } from '../utils/race-with-abort.js';

const debugLogger = createDebugLogger('ENTER_WORKTREE');

// 【補足】モデルが渡す引数。name を省略すると自動生成の slug が使われる。
export interface EnterWorktreeParams {
  /**
   * Optional name (slug) for the worktree. Allowed characters:
   * letters, digits, dot, underscore, hyphen. Maximum 64 characters.
   * If omitted, an auto-generated `{adj}-{noun}-{4hex}` slug is used.
   *
   * 日本語
   * worktree の名前（slug）。省略可。使用できる文字: 英字、数字、ドット、アンダースコア、ハイフン。最大 64 文字。
   * 省略時は自動生成の `{形容詞}-{名詞}-{16進4桁}` 形式の slug を使う。
   */
  name?: string;
}

// 【補足】LLM 向けのツール説明文（使うべき場面/使うべきでない場面/挙動）。文字列は変更しないこと。
const enterWorktreeDescription = `Creates an isolated git worktree under the configured \`worktree.root\` directory (default \`<projectRoot>/.qwen/worktrees/<slug>\`) and returns its absolute path so subsequent file edits, shell commands, and other tools can operate inside it.

## When to Use

Only invoke this tool when the user **explicitly asks for a worktree** — e.g. "start a worktree", "use a worktree", "work in a worktree", "create a worktree".

## When NOT to Use

Do NOT call this tool when the user simply asks to fix a bug, implement a feature, create a branch, or check out code — those tasks belong to the regular working directory unless the user specifically mentions worktrees.

## Behavior

- Requires the current project to be a git repository.
- Creates a new branch \`worktree-<slug>\` based on the current branch.
- Returns the absolute \`worktreePath\`. From that point on, route every file path you create or edit through this directory; absolute paths are recommended.
- The worktree persists across the session until \`exit_worktree\` is invoked.
`;

// 【補足】成功時に llmContent として JSON 文字列化して返す内容（worktree の絶対パス・ブランチ名・案内文）。
interface EnterWorktreeOutput {
  worktreePath: string;
  worktreeBranch: string;
  message: string;
}

class EnterWorktreeInvocation extends BaseToolInvocation<
  EnterWorktreeParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: EnterWorktreeParams,
  ) {
    super(params);
  }

  getDescription(): string {
    return this.params.name
      ? `Enter worktree "${this.params.name}"`
      : 'Enter a new worktree';
  }

  // 【補足】実行の流れ:
  //  1. worktree.root 設定を解析（不正ならエラー）
  //  2. 既に worktree 内にいるならエラー（入れ子の worktree を作らない）
  //  3. git が使えるか・リポジトリかを確認し、リポジトリのトップレベルを求める
  //  4. slug を決定・検証し、現在のブランチと HEAD コミットを記録
  //  5. worktree を作成し、セッション ID のマーカーと --resume 用のセッション情報を書き込む（いずれもベストエフォート）
  //  6. 作成した worktree のパスを JSON で返す
  // raceWithAbort(signal, fn) は fn の Promise と中断シグナルを競争させ、中断されたら即座に reject する補助関数。
  async execute(signal: AbortSignal): Promise<ToolResult> {
    signal.throwIfAborted();
    const cwd = this.config.getTargetDir();
    let parsedWorktreeRoot;
    try {
      parsedWorktreeRoot = parseWorktreeRoot(this.config.getWorktreeRoot?.());
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      debugLogger.warn(`enter_worktree: invalid worktree.root: ${reason}`);
      return errorResult(`Invalid worktree.root setting: ${reason}`);
    }
    const worktreeRoot = parsedWorktreeRoot.normalized;

    // 【補足】まず cwd が既定の worktree ルート（.qwen/worktrees）配下かを字面で確認し、入れ子作成を早期に拒否する。
    const nestedReason =
      'Already inside a git worktree. Call exit_worktree first, ' +
      'or return to the main repository checkout before creating a ' +
      'new worktree.';
    if (isPathInsideWorktreeRoot(cwd, DEFAULT_WORKTREE_ROOT)) {
      debugLogger.warn(`enter_worktree: ${nestedReason} (cwd=${cwd})`);
      return errorResult(nestedReason);
    }

    // First-pass service rooted at cwd, only to find the repo top-level.
    // We can't use cwd as the worktree anchor because launching from a
    // monorepo subdirectory would scatter worktrees under each package's
    // directory, and the startup sweep at `Config.initialize` would never
    // find them.
    //
    // 日本語
    // 最初は cwd を基点にしたサービスを作るが、これはリポジトリのトップレベルを見つけるためだけに使う。
    // cwd を worktree の基点にできないのは、モノレポのサブディレクトリから起動すると worktree が
    // 各パッケージのディレクトリ配下に散らばり、`Config.initialize` での起動時の掃除処理（sweep）が
    // それらを見つけられなくなるため。
    const probe = new GitWorktreeService(cwd, { worktreeRoot });

    const gitCheck = await raceWithAbort(signal, () =>
      probe.checkGitAvailable(),
    );
    if (!gitCheck.available) {
      const reason = gitCheck.error ?? 'Git is not available.';
      debugLogger.warn(`enter_worktree: ${reason}`);
      return errorResult(reason);
    }

    const isRepo = await raceWithAbort(signal, () => probe.isGitRepository());
    if (!isRepo) {
      const reason = `Cannot create a worktree: ${cwd} is not a git repository. Initialize the repo with \`git init\` first.`;
      debugLogger.warn(`enter_worktree: ${reason}`);
      return errorResult(reason);
    }

    // Resolve to the repo's top-level so worktrees always live under
    // `<repoRoot>/<worktree.root>/`, regardless of which subdirectory
    // the user invoked the tool from.
    //
    // 日本語
    // リポジトリのトップレベルに解決し、ユーザーがどのサブディレクトリからツールを呼んでも
    // worktree が常に `<repoRoot>/<worktree.root>/` 配下に置かれるようにする。
    // 【補足】続けて、cwd が linked worktree（git worktree で作られた作業ツリー）であるか、設定上の worktree ルート配下なら拒否する。
    const projectRoot =
      (await raceWithAbort(signal, () => probe.getRepoTopLevel())) ?? cwd;
    if (
      (await raceWithAbort(signal, () =>
        Promise.resolve(probe.isLinkedWorktree?.() ?? false),
      )) ||
      isPathInsideWorktreeRoot(cwd, worktreeRoot, projectRoot)
    ) {
      debugLogger.warn(`enter_worktree: ${nestedReason} (cwd=${cwd})`);
      return errorResult(nestedReason);
    }
    const service =
      projectRoot === cwd
        ? probe
        : new GitWorktreeService(projectRoot, { worktreeRoot });

    // Treat an empty `name` ('') the same as undefined — some models pass
    // `{ name: '' }` when the schema marks `name` as optional, expecting
    // the auto-generated slug. Without this, validation would reject the
    // empty string before reaching the auto-slug path.
    //
    // 日本語
    // 空の `name`（''）は undefined と同じに扱う — スキーマで `name` が省略可能となっているとき、
    // 自動生成の slug を期待して `{ name: '' }` を渡すモデルがあるため。これが無いと、
    // 自動 slug の処理に到達する前に検証で空文字列が拒否されてしまう。
    const requested =
      this.params.name && this.params.name.length > 0
        ? this.params.name
        : undefined;
    const slug = requested ?? GitWorktreeService.generateAutoSlug();
    const validation = GitWorktreeService.validateUserWorktreeSlug(slug);
    if (validation) {
      debugLogger.warn(`enter_worktree: invalid slug ${slug}: ${validation}`);
      return errorResult(validation);
    }

    // Anchor at the parent session's currently checked-out branch.
    // Without an explicit base, `createUserWorktree` falls back to
    // whichever branch the main working tree has checked out, which is
    // not necessarily where the user is working (e.g. they invoked
    // qwen from a feature branch but the main working tree still has
    // `main` checked out).
    //
    // 日本語
    // 親セッションで現在チェックアウトされているブランチを基点にする。明示的な基点がないと
    // `createUserWorktree` はメインの作業ツリーでチェックアウト中のブランチにフォールバックするが、
    // それはユーザーが作業している場所とは限らない（例: フィーチャーブランチから qwen を起動したが、
    // メインの作業ツリーではまだ `main` がチェックアウトされている場合）。
    // 【補足】取得に失敗しても中断以外は続行する（baseBranch は undefined のまま）。
    let baseBranch: string | undefined;
    try {
      baseBranch = await raceWithAbort(signal, () =>
        service.getCurrentBranch(),
      );
    } catch (error) {
      signal.throwIfAborted();
      debugLogger.warn(
        `enter_worktree: getCurrentBranch failed at ${projectRoot}: ${error}`,
      );
    }

    // Capture HEAD before creating the branch so WorktreeExitDialog can
    // count new commits created inside the worktree. Empty string when
    // rev-parse fails (e.g. unborn HEAD) — the dialog treats empty as
    // "unknown" and skips the commit-count display.
    //
    // 日本語
    // ブランチを作る前に HEAD を記録しておき、WorktreeExitDialog が worktree 内で作られた新規コミット数を
    // 数えられるようにする。rev-parse が失敗した場合（例: まだコミットが無い unborn HEAD）は空文字列になり、
    // ダイアログは空を「不明」として扱ってコミット数の表示を省略する。
    let originalHeadCommit = '';
    try {
      originalHeadCommit = await raceWithAbort(signal, () =>
        service.getCurrentCommitHash(),
      );
    } catch (error) {
      signal.throwIfAborted();
      debugLogger.warn(
        `enter_worktree: getCurrentCommitHash failed at ${projectRoot}: ${error}`,
      );
    }

    const result = await service.createUserWorktree(slug, baseBranch, {
      symlinkDirectories: this.config.getWorktreeSymlinkDirectories(),
      signal,
    });
    if (!result.success || !result.worktree) {
      const reason = result.error ?? 'Failed to create worktree.';
      debugLogger.warn(`enter_worktree: createUserWorktree failed: ${reason}`);
      return errorResult(reason);
    }

    // Tag the worktree with the current session id so a future
    // `exit_worktree action='remove'` from a different session refuses
    // to drop someone else's work. Best-effort: a write failure does
    // not abort the creation (the worktree is still usable; ownership
    // checks will treat unmarked worktrees as "owner unknown").
    //
    // 日本語
    // worktree に現在のセッション ID を記録しておき、別のセッションからの将来の
    // `exit_worktree action='remove'` が他人の作業を消さないよう拒否できるようにする。ベストエフォート:
    // 書き込みに失敗しても作成は中止しない（worktree は使える。所有者チェックはマーカーの無い worktree を
    // 「所有者不明」として扱う）。
    try {
      await writeWorktreeSessionMarker(
        result.worktree.path,
        this.config.getSessionId(),
      );
    } catch (error) {
      debugLogger.warn(
        `enter_worktree: failed to write session marker at ${result.worktree.path}: ${error}`,
      );
    }

    // Persist worktree session state so --resume can restore context,
    // the Footer can display the active worktree, and WorktreeExitDialog
    // knows what to operate on. Best-effort: a write failure does not
    // abort the creation (the worktree is still usable; the CLI just
    // loses visibility into it across resume).
    //
    // 日本語
    // worktree のセッション状態を永続化し、--resume でコンテキストを復元でき、フッターに使用中の worktree を
    // 表示でき、WorktreeExitDialog が操作対象を把握できるようにする。ベストエフォート: 書き込みに失敗しても
    // 作成は中止しない（worktree は使えるが、CLI が resume をまたいでそれを把握できなくなるだけ）。
    try {
      await writeWorktreeSession(
        this.config
          .getSessionService()
          .getWorktreeSessionPath(this.config.getSessionId()),
        {
          slug,
          worktreePath: result.worktree.path,
          worktreeBranch: result.worktree.branch,
          originalCwd: projectRoot,
          originalBranch: baseBranch ?? 'HEAD',
          originalHeadCommit,
          // Absent today (enter_worktree creates without carry); recorded for
          // the reaper's exemption if carry is ever enabled here (R9-6).
          // 現状は存在しない（enter_worktree は持ち込み（carry）なしで作成する）。将来ここで carry を
          // 有効にした場合に、回収処理（reaper）の除外判定で使えるよう記録しておく（R9-6）。
          carriedEntries: result.carriedEntries,
        },
      );
    } catch (error) {
      debugLogger.warn(
        `enter_worktree: failed to write WorktreeSession sidecar: ${error}`,
      );
    }

    const output: EnterWorktreeOutput = {
      worktreePath: result.worktree.path,
      worktreeBranch: result.worktree.branch,
      message:
        `Created worktree "${slug}" at ${result.worktree.path} on branch ${result.worktree.branch}. ` +
        `Use this absolute path for all subsequent file operations until you call ${ToolNames.EXIT_WORKTREE}.`,
    };

    debugLogger.debug(
      `Created user worktree: ${output.worktreePath} (branch=${output.worktreeBranch})`,
    );

    // 【補足】llmContent はモデル向けの JSON、returnDisplay は UI 向けの Markdown。
    return {
      llmContent: JSON.stringify(output),
      returnDisplay:
        `Worktree **${slug}** created on branch \`${result.worktree.branch}\`\n` +
        `\`${result.worktree.path}\``,
    };
  }
}

// 【補足】エラー用の ToolResult を作るヘルパー（llmContent・表示・error に同じメッセージを入れる）。
function errorResult(message: string): ToolResult {
  return {
    llmContent: `Error: ${message}`,
    returnDisplay: `Error: ${message}`,
    error: { message },
  };
}

// 【補足】enter_worktree ツールの宣言クラス。shouldDefer=true なので初期のツール一覧には含まれず、
// モデルは ToolSearch で見つけてから呼び出す（ユーザーが明示的に worktree を求めたときだけ使う想定のため）。
export class EnterWorktreeTool extends BaseDeclarativeTool<
  EnterWorktreeParams,
  ToolResult
> {
  static readonly Name: string = ToolNames.ENTER_WORKTREE;

  constructor(private readonly config: Config) {
    super(
      EnterWorktreeTool.Name,
      ToolDisplayNames.ENTER_WORKTREE,
      enterWorktreeDescription,
      Kind.Other,
      {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'Optional slug (letters, digits, dot, underscore, hyphen; max 64 chars). Auto-generated when omitted.',
          },
        },
        additionalProperties: false,
        $schema: 'http://json-schema.org/draft-07/schema#',
      },
      true, // isOutputMarkdown （出力を Markdown として表示する）
      false, // canUpdateOutput （実行中に出力を逐次更新しない）
      true, // shouldDefer — only invoked when the user explicitly asks for a worktree （遅延ロードする — ユーザーが明示的に worktree を求めたときだけ呼ばれる）
      false, // alwaysLoad （常時ロード指定なし）
      // 【補足】最後の引数は searchHint（ToolSearch でこのツールを見つけるための検索語）。
      'worktree git isolated branch new',
    );
  }

  override validateToolParams(params: EnterWorktreeParams): string | null {
    if (params.name !== undefined) {
      if (typeof params.name !== 'string') {
        return 'Parameter "name" must be a string.';
      }
      // Empty string is treated as "not provided" — `execute` falls back
      // to an auto-generated slug. Skip slug-format validation here so
      // the auto-slug path is reachable.
      //
      // 日本語
      // 空文字列は「指定なし」として扱う — `execute` が自動生成の slug にフォールバックする。
      // 自動 slug の処理に到達できるよう、ここでは slug 形式の検証をスキップする。
      if (params.name.length === 0) {
        return null;
      }
      const error = GitWorktreeService.validateUserWorktreeSlug(params.name);
      if (error) return error;
    }
    return null;
  }

  protected createInvocation(params: EnterWorktreeParams) {
    return new EnterWorktreeInvocation(this.config, params);
  }
}
